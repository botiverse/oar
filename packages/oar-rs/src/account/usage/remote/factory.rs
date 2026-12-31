use super::*;

pub fn project_factory_usage(v: &Value, now: i64) -> Result<Snapshot> {
    let mut windows = vec![];
    let mut unlimited = false;
    let mut groups = false;
    for (key, prefix, scope) in [
        ("standard", "", Scope::Account),
        (
            "core",
            "Droid Core ",
            Scope::Models {
                name: "Droid Core".into(),
            },
        ),
    ] {
        let group = &v["limits"][key];
        if !group.is_object() {
            continue;
        }
        groups = true;
        for (tier, label, duration_ms) in [
            ("fiveHour", "5-hour", Some(5 * HOUR)),
            ("weekly", "Weekly", Some(WEEK)),
            ("monthly", "Monthly", None),
        ] {
            let row = &group[tier];
            if row["unlimited"] == true {
                unlimited = true;
                continue;
            }
            let Some(percent) = row["usedPercent"].as_f64().filter(|x| *x >= 0.) else {
                continue;
            };
            let end = instant(&row["windowEnd"]);
            if end.is_none() && !row["windowEnd"].is_null() {
                continue;
            }
            let resets_at = end.filter(|s| {
                chrono::DateTime::parse_from_rfc3339(s).is_ok_and(|d| d.timestamp_millis() > now)
            });
            let used_ratio = if resets_at.is_some() {
                used_ratio_from_percent(percent)
            } else {
                0.
            };
            windows.push(Window {
                id: Some(format!("{key}.{tier}")),
                scope: Some(scope.clone()),
                used_ratio,
                duration_ms,
                label: format!("{prefix}{label}"),
                resets_at,
            })
        }
    }
    if !groups && v["hasActiveSubscription"] == false {
        return Ok(Snapshot::unsupported(Unsupported::QuotaUnavailable));
    }
    if windows.is_empty() && !unlimited {
        return Err(Error::protocol("Factory returned no usable limit windows"));
    }
    let exhausted = windows
        .iter()
        .any(|w| w.scope == Some(Scope::Account) && w.used_ratio == 1.);
    let extra = v["overagePreference"] == "extraUsage"
        && v["extraUsageAllowed"] == true
        && v["extraUsageBalanceCents"].as_f64().is_some_and(|n| n > 0.);
    Ok(Snapshot::Available(AvailableUsage {
        windows,
        rate_limited: exhausted && !extra,
        ..Default::default()
    }))
}
struct Account {
    token: Zeroizing<String>,
    eu: bool,
    organization: Option<String>,
}
fn stored(sealed: &str, secret: &str) -> Result<Account> {
    use aes_gcm::{
        AesGcm, KeyInit,
        aead::{Aead, AeadCore, consts::U16, generic_array::GenericArray},
        aes::Aes256,
    };
    type Cipher = AesGcm<Aes256, U16>;
    let invalid = || Error::protocol("Droid could not read its stored login");
    let decode = |s: &str| STANDARD.decode(s).map_err(|_| invalid());
    let fields = sealed.trim().split(':').collect::<Vec<_>>();
    let [iv, tag, body] = fields.as_slice() else {
        return Err(invalid());
    };
    let iv = decode(iv)?;
    let tag = decode(tag)?;
    let mut cipher_text = decode(body)?;
    if iv.len() != 16 || tag.len() != 16 {
        return Err(invalid());
    }
    cipher_text.extend(tag);
    let key = Zeroizing::new(decode(secret.trim())?);
    let cipher = Cipher::new_from_slice(&key).map_err(|_| invalid())?;
    let nonce = GenericArray::<u8, <Cipher as AeadCore>::NonceSize>::from_slice(&iv);
    let plain = Zeroizing::new(
        cipher
            .decrypt(nonce, cipher_text.as_ref())
            .map_err(|_| invalid())?,
    );
    let record: Value = serde_json::from_slice(&plain).map_err(|_| invalid())?;
    let token = Zeroizing::new(trimmed(&record, "access_token").ok_or_else(invalid)?);
    let eu = trimmed(&record["whoami"], "region")
        .or_else(|| trimmed(&record, "region"))
        .as_deref()
        == Some("eu");
    Ok(Account {
        token,
        eu,
        organization: trimmed(&record, "active_organization_id"),
    })
}
pub(super) async fn usage(ins: &Installation, q: &QueryOptions) -> Result<Snapshot> {
    let root = dir(q, "FACTORY_HOME_OVERRIDE", "")?.join(".factory");
    let api = setting(q, "FACTORY_API_BASE_URL").unwrap_or_else(|| "https://api.factory.ai".into());
    let account = if let Some(s) = setting(q, "FACTORY_API_KEY") {
        let token = Zeroizing::new(s);
        let seed = read_json(root.join("api-key-identity/seed.json"))
            .await
            .ok()
            .flatten()
            .unwrap_or_default();
        let eu = seed["version"] == 2
            && seed["credentialId"] == format!("{:x}", Sha256::digest(token.as_bytes()))
            && seed["apiBaseUrl"] == api.trim_end_matches('/')
            && seed["routing"]["region"] == "eu";
        Account {
            token,
            eu,
            organization: None,
        }
    } else {
        let disable = setting(q, "FACTORY_DISABLE_KEYRING")
            .is_some_and(|s| !matches!(s.to_lowercase().as_str(), "0" | "false"));
        if !disable
            && ["auth.v2.keyring", "auth.v2.loginkeychain"]
                .iter()
                .any(|s| root.join(s).exists())
        {
            return Ok(Snapshot::unsupported(Unsupported::UnsupportedAuthStorage));
        }
        let Some(sealed) = file(root.join("auth.v2.file")).await? else {
            return Ok(Snapshot::reauth(Reauth::CredentialsMissing));
        };
        let Some(secret) = file(root.join("auth.v2.key")).await? else {
            return Ok(Snapshot::reauth(Reauth::CredentialsMissing));
        };
        stored(&sealed, &Zeroizing::new(secret))?
    };
    let base = if account.eu {
        setting(q, "FACTORY_API_BASE_URL_EU").unwrap_or_else(|| "https://api.eu.factory.ai".into())
    } else {
        api
    };
    let mut req = request(&client()?, &base, "/api/billing/limits", &account.token)?
        .header("X-Factory-Client", "cli");
    if let Some(version) = ins.version() {
        req = req.header("X-Client-Version", version)
    }
    if let Some(id) = account.organization {
        req = req.header("X-Factory-Org-Id", id)
    }
    match send(req).await? {
        Reply::Data(v) => project_factory_usage(&v, now_ms()),
        Reply::State(s) => Ok(s),
    }
}
