use super::*;
type Totals = HashMap<String, TokenTotals>;

pub(super) fn raw_tokens(v: &Value, include_cache: bool) -> Option<TokenTotals> {
    let cache_read = number(v, &["cache_read_input_tokens", "cacheReadInputTokens"]);
    let cache_write = number(
        v,
        &["cache_creation_input_tokens", "cacheCreationInputTokens"],
    );
    let input = number(v, &["input_tokens", "inputTokens"])?;
    Some(TokenTotals {
        input: if include_cache {
            input
                .saturating_add(cache_read.unwrap_or(0))
                .saturating_add(cache_write.unwrap_or(0))
        } else {
            input
        },
        output: number(v, &["output_tokens", "outputTokens"])?,
        cache_read,
        cache_write,
        reasoning: None,
    })
}
pub(super) fn main_loop(usage: &Value) -> Option<TokenTotals> {
    if !usage.is_object() {
        return None;
    }
    let mut v = usage.clone();
    for key in ["input_tokens", "output_tokens"] {
        if !v[key].is_number() {
            v[key] = 0.into()
        }
    }
    raw_tokens(&v, true)
}
fn model_map(v: &Value) -> Option<Totals> {
    v.as_object()?
        .iter()
        .map(|(k, entry)| Some((k.clone(), raw_tokens(entry, true)?)))
        .collect()
}
fn share(now: &Totals, before: &Totals) -> TokenTotals {
    now.iter().fold(TokenTotals::default(), |sum, (model, v)| {
        sum + (*v - before.get(model).copied().unwrap_or_default())
    })
}
#[derive(Default)]
pub(super) struct Usage {
    pub unknown: bool,
    baseline: Totals,
    last: Totals,
    carried: TokenTotals,
    lanes: HashMap<Vec<String>, TokenTotals>,
    sent: Option<Option<i64>>,
    model: Option<String>,
    ttl: Option<CacheWriteByTtl>,
}
impl Usage {
    pub fn baseline(&mut self, models: &Value) {
        if let Some(m) = model_map(models) {
            self.last = m.clone();
            self.baseline = m;
            self.unknown = false
        } else {
            self.unknown = true
        }
    }
    pub fn assistant(&mut self, body: &Value) {
        let u = &body["usage"];
        if !u.is_object() || body["model"] == "<synthetic>" {
            return;
        }
        if let Some(model) = text(body, "model") {
            self.model = Some(model)
        }
        self.sent = Some(Some(
            [
                "input_tokens",
                "cache_read_input_tokens",
                "cache_creation_input_tokens",
            ]
            .iter()
            .filter_map(|k| u[*k].as_i64())
            .fold(0i64, i64::saturating_add),
        ));
        let ttl = &u["cache_creation"];
        let ttl = CacheWriteByTtl {
            five_minutes: ttl["ephemeral_5m_input_tokens"].as_i64(),
            one_hour: ttl["ephemeral_1h_input_tokens"].as_i64(),
        };
        self.ttl = (ttl != CacheWriteByTtl::default()).then_some(ttl);
    }
    pub fn compacted(&mut self) {
        self.sent = Some(None);
        self.ttl = None
    }
    pub fn report(&mut self, v: &Value, path: &[String], runtime: &str) -> Option<EventBody> {
        let mut report = UsageReport::default();
        let u = &v["usage"];
        if runtime == "claude" {
            if let Some(sent) = self.sent.take() {
                let window = v["modelUsage"]
                    .as_object()
                    .and_then(|m| {
                        self.model
                            .as_ref()
                            .and_then(|k| m.get(k))
                            .or_else(|| m.values().next())
                    })
                    .and_then(|m| m["contextWindow"].as_i64());
                report.context = Some(context(sent, window));
                report.cache_write_by_ttl = self.ttl.take()
            }
            if !self.unknown {
                if let Some(tokens) = main_loop(u) {
                    let sum = self.lanes.entry(path.to_vec()).or_default();
                    *sum = *sum + tokens;
                    report.tokens = Some(*sum)
                }
                if let Some(m) = model_map(&v["modelUsage"])
                    && m.values().any(|n| n.input != 0 || n.output != 0)
                {
                    if self.last.iter().any(|(k, b)| {
                        m.get(k)
                            .is_none_or(|a| a.input < b.input || a.output < b.output)
                    }) {
                        self.carried = self.carried + share(&self.last, &self.baseline);
                        self.baseline.clear();
                    }
                    report.total = Some(self.carried + share(&m, &self.baseline));
                    self.last = m;
                }
            }
        } else if path.is_empty()
            && !self.unknown
            && let Some(n) = raw_tokens(u, runtime == "qoder")
        {
            if runtime == "qoder" {
                self.carried = self.carried + n;
                report.total = Some(self.carried)
            } else {
                report.total = Some(n)
            }
        }
        (report != UsageReport::default()).then_some(EventBody::Usage { usage: report })
    }
}
