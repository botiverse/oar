//! Successful version probes can be reused while the command, environment,
//! and native executable identity match. No credential values are retained.
use super::*;
use indexmap::IndexMap;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap},
    sync::{Arc, LazyLock},
    time::SystemTime,
};

#[derive(PartialEq, Eq)]
struct Stamp {
    file: PathBuf,
    len: u64,
    written: SystemTime,
    #[cfg(unix)]
    native: (u64, u64, i64, i64),
}
fn stamp(command: &Path) -> Option<Stamp> {
    let file = command.canonicalize().ok()?;
    for path in [command, &file] {
        let normalized = path
            .to_string_lossy()
            .to_ascii_lowercase()
            .replace('\\', "/");
        let parent = normalized.rsplit_once('/')?.0;
        if ["/shims", "/volta/bin", "/.volta/bin"]
            .iter()
            .any(|name| parent.ends_with(name))
        {
            return None;
        }
    }
    let name = file.file_stem()?.to_string_lossy().to_lowercase();
    if matches!(name.as_str(), "mise" | "asdf" | "rtx" | "volta-shim") {
        return None;
    }
    let m = file.metadata().ok()?;
    #[cfg(unix)]
    use std::os::unix::fs::MetadataExt;
    Some(Stamp {
        file,
        len: m.len(),
        written: m.modified().ok()?,
        #[cfg(unix)]
        native: (m.dev(), m.ino(), m.ctime(), m.ctime_nsec()),
    })
}
type Key = [u8; 32];
const CAPACITY: usize = 2048;
#[derive(Default)]
struct ProbeCache {
    verified: IndexMap<Key, (Stamp, String)>,
    running: HashMap<Key, Arc<tokio::sync::Mutex<()>>>,
}
impl ProbeCache {
    fn lookup(&mut self, key: Key, before: &Stamp) -> Option<String> {
        let (saved, version) = self.verified.shift_remove(&key)?;
        if saved != *before {
            return None;
        }
        self.verified.insert(key, (saved, version.clone()));
        Some(version)
    }
    fn remember(&mut self, key: Key, stamp: Stamp, version: String) {
        self.verified.shift_remove(&key);
        self.verified.insert(key, (stamp, version));
        if self.verified.len() > CAPACITY {
            self.verified.shift_remove_index(0);
        }
    }
}
static CACHE: LazyLock<parking_lot::Mutex<ProbeCache>> = LazyLock::new(Default::default);
pub fn clear_installation_cache() {
    *CACHE.lock() = ProbeCache::default();
}

// A caller may drop a probe at any await. Keep in-flight slots separate
// from the LRU so failed probes never evict a verified environment.
struct Slot {
    key: Key,
    lock: Arc<tokio::sync::Mutex<()>>,
}
impl Slot {
    fn new(key: Key) -> Self {
        let lock = CACHE.lock().running.entry(key).or_default().clone();
        Self { key, lock }
    }
    fn current(&self, cache: &ProbeCache) -> bool {
        cache
            .running
            .get(&self.key)
            .is_some_and(|lock| Arc::ptr_eq(lock, &self.lock))
    }
}
impl Drop for Slot {
    fn drop(&mut self) {
        let mut cache = CACHE.lock();
        if self.current(&cache) && Arc::strong_count(&self.lock) == 2 {
            cache.running.remove(&self.key);
        }
    }
}
fn cache_key(id: &str, command: &Path, env: &Environment, prefix: &[String]) -> Key {
    let mut effective: BTreeMap<OsString, OsString> = std::env::vars_os().collect();
    for (key, value) in env {
        if let Some(v) = value {
            effective.insert(key.into(), v.into());
        } else {
            effective.remove(std::ffi::OsStr::new(key));
        }
    }
    let mut hash = Sha256::new();
    let mut add = |v: &[u8]| {
        hash.update(v.len().to_le_bytes());
        hash.update(v)
    };
    add(id.as_bytes());
    add(command.as_os_str().as_encoded_bytes());
    add(&prefix.len().to_le_bytes());
    for arg in prefix {
        add(arg.as_bytes())
    }
    for (k, v) in effective {
        add(k.as_encoded_bytes());
        add(v.as_encoded_bytes())
    }
    hash.finalize().into()
}
pub(super) async fn probe(
    id: &str,
    command: PathBuf,
    shadowed: Vec<PathBuf>,
    options: &ProbeOptions,
    prefix: &[String],
) -> Result<Installation> {
    if matches!(
        id,
        "antigravity" | "devin" | "muse" | "fx" | "minimax-code" | "vibe" | "dim" | "bub" | "oi"
    ) {
        return uncached(id, command, shadowed, options, prefix).await;
    }
    let key = cache_key(id, &command, &options.env, prefix);
    let entry = Slot::new(key);
    // A caller with its own budget spends none of it waiting for other probes.
    let _guard = if options.timeout.is_none() {
        Some(entry.lock.lock().await)
    } else {
        None
    };
    let Some(before) = stamp(&command) else {
        return uncached(id, command, shadowed, options, prefix).await;
    };
    {
        let mut cache = CACHE.lock();
        if entry.current(&cache)
            && let Some(version) = cache.lookup(key, &before)
        {
            return Ok(Installation::Available {
                via: InstallationVia::Executable,
                command: Some(command),
                version: Some(version),
                shadowed,
            });
        }
    }
    let value = uncached(id, command.clone(), shadowed, options, prefix).await?;
    if let Installation::Available {
        version: Some(version),
        ..
    } = &value
        && stamp(&command).as_ref() == Some(&before)
    {
        let mut cache = CACHE.lock();
        if entry.current(&cache) {
            cache.remember(key, before, version.clone());
        }
    }
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_verified_versions_count_toward_the_lru() {
        let mut cache = ProbeCache::default();
        let key = |i: usize| Sha256::digest(i.to_le_bytes()).into();
        let stamp = |len: u64| Stamp {
            file: "app".into(),
            len,
            written: SystemTime::UNIX_EPOCH,
            #[cfg(unix)]
            native: (0, 0, 0, 0),
        };
        for i in 0..CAPACITY {
            cache.remember(key(i), stamp(1), format!("{i}"));
        }
        assert_eq!(cache.lookup(key(0), &stamp(1)).as_deref(), Some("0"));
        cache.remember(key(CAPACITY), stamp(1), "new".into());
        assert_eq!(cache.verified.len(), CAPACITY);
        assert!(cache.lookup(key(1), &stamp(1)).is_none());
        assert!(cache.lookup(key(0), &stamp(1)).is_some());
        assert!(cache.lookup(key(0), &stamp(2)).is_none());
        assert!(cache.lookup(key(0), &stamp(1)).is_none());
    }
}
