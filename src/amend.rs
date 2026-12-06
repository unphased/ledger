use agent_ledger::default_log_path;
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    env, fs,
    fs::OpenOptions,
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

pub fn run() -> Result<(), String> {
    let mut args = env::args_os().skip(2);
    let mut transcript = None;
    let (mut log_path, mut at) = (None, None);
    let mut by = "you".to_owned();
    let (mut from, mut rel, mut into) = (None, None, None);
    let mut items = vec![];
    let mut record = json!({"v":2,"kind":"amend"});
    while let Some(arg) = args.next() {
        if matches!(
            arg.to_str(),
            Some(
                "--log"
                    | "--by"
                    | "--at"
                    | "--item"
                    | "--gist"
                    | "--thread"
                    | "--title"
                    | "--from"
                    | "--rel"
                    | "--into"
            )
        ) {
            let value = args
                .next()
                .ok_or_else(|| format!("{} requires a value", arg.to_string_lossy()))?;
            if arg == "--log" {
                log_path = Some(PathBuf::from(value));
                continue;
            }
            let value = value
                .into_string()
                .map_err(|_| "amend values must be UTF-8")?;
            match arg.to_str().unwrap() {
                "--by" => by = value,
                "--at" => at = Some(value),
                "--from" => from = Some(value),
                "--rel" => {
                    if !matches!(value.as_str(), "split" | "followup") {
                        return Err("--rel must be split or followup".into());
                    }
                    rel = Some(value);
                }
                "--into" => into = Some(value),
                "--item" => {
                    let (id, change) = value
                        .split_once('=')
                        .ok_or("--item requires id=on[:text]")?;
                    let (on, text) = match change.split_once(':') {
                        Some((on, text)) => (on, Some(text)),
                        None => (change, None),
                    };
                    if id.is_empty()
                        || !matches!(on, "agent" | "working" | "user" | "done" | "dropped")
                    {
                        return Err(
                            "--item requires a nonempty id and on=agent|working|user|done|dropped"
                                .into(),
                        );
                    }
                    let mut item = json!({"id":id,"on":on});
                    if let Some(text) = text {
                        item["text"] = json!(text);
                    }
                    items.push(item);
                }
                field => record[&field[2..]] = json!(value),
            }
        } else if arg.to_string_lossy().starts_with('-') {
            return Err(format!("unknown amend option: {}", arg.to_string_lossy()));
        } else if transcript.replace(PathBuf::from(arg)).is_some() {
            return Err("amend takes one transcript path".into());
        }
    }
    if !matches!(by.as_str(), "you" | "agent") {
        return Err("--by must be you or agent".into());
    }
    if (from.is_some() || rel.is_some() || into.is_some()) && items.len() != 1 {
        return Err("--from, --rel, and --into require exactly one --item".into());
    }
    if rel.is_some() && from.is_none() {
        return Err("--rel requires --from".into());
    }
    if items.is_empty()
        && ["gist", "thread", "title"]
            .iter()
            .all(|key| record.get(key).is_none())
    {
        return Err("nothing to amend".into());
    }
    if let Some(item) = items.first_mut() {
        if let Some(from) = from {
            item["from"] = json!(from);
        }
        if let Some(rel) = rel {
            item["rel"] = json!(rel);
        }
        if let Some(into) = into {
            item["into"] = json!(into);
        }
    }
    let transcript =
        crate::lineage::resolve(&transcript.ok_or("amend requires a transcript path")?)?;
    let sid = &transcript.session_id;
    let log_path = log_path.unwrap_or_else(|| default_log_path(sid));
    let loaded = crate::lineage::load(&transcript, Some(log_path.clone()))?;
    let snapshot = loaded
        .ledger
        .snapshot_without_view_models(sid, &transcript.path.to_string_lossy());
    let exchanges = snapshot["exchanges"].as_array().unwrap();
    let (n, k) = match at {
        Some(at) => {
            let (n, k) = at
                .split_once('·')
                .map_or((at.as_str(), None), |(n, k)| (n, Some(k)));
            let n = n.parse::<usize>().map_err(|_| "--at requires N[·K]")?;
            let k = k
                .map(|k| k.parse::<usize>().map_err(|_| "--at requires N[·K]"))
                .transpose()?;
            (n, k)
        }
        None => (exchanges.len(), None),
    };
    let exchange = n
        .checked_sub(1)
        .and_then(|n| exchanges.get(n))
        .ok_or("--at exchange is out of range")?;
    let turns = exchange["turns"].as_array().unwrap().len();
    let k = k.unwrap_or(turns);
    if k == 0 || k > turns {
        return Err("--at turn is out of range".into());
    }
    // Validate against the requested point, not items first raised in its future.
    let mut known: HashSet<String> = snapshot["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|item| {
            item["history"].as_array().unwrap().iter().any(|event| {
                (
                    event["n"].as_u64().unwrap(),
                    event["k"].as_u64().unwrap_or(0),
                ) <= (n as u64, k as u64)
            })
        })
        .map(|item| item["id"].as_str().unwrap().to_owned())
        .collect();
    for item in &items {
        let id = item["id"].as_str().unwrap();
        if !known.contains(id) && item.get("text").is_none() {
            return Err(format!("unknown item {id:?} requires text"));
        }
        known.insert(id.to_owned());
    }
    record["by"] = json!(by);
    record["at"] = json!({"n":n,"k":k,"promptId":exchange["promptId"]});
    record["ts"] = json!(timestamp());
    record["items"] = Value::Array(items);
    append_record(&log_path, &record)
}

/// Append one record in a single O_APPEND write; never rewrites existing bytes.
pub(crate) fn append_record(log_path: &Path, record: &Value) -> Result<(), String> {
    LockedLog::open(log_path)?.append(std::slice::from_ref(record))
}

/// Cooperating side-log writers share a lock; audited batches hold it from replay through append.
/// The sidecar lets a failed validation leave a previously absent log absent.
pub(crate) struct LockedLog<'a> {
    path: &'a Path,
    _lock: fs::File,
}

fn private_options() -> OpenOptions {
    let mut options = OpenOptions::new();
    options.create(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
}

impl<'a> LockedLog<'a> {
    pub(crate) fn open(path: &'a Path) -> Result<Self, String> {
        if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let mut lock_path = path.as_os_str().to_owned();
        lock_path.push(".lock");
        let lock = private_options()
            .write(true)
            .open(lock_path)
            .map_err(|e| format!("{}: opening append lock: {e}", path.display()))?;
        lock.lock()
            .map_err(|e| format!("{}: locking log: {e}", path.display()))?;
        Ok(Self { path, _lock: lock })
    }

    pub(crate) fn append(&self, records: &[Value]) -> Result<(), String> {
        if records.is_empty() {
            return Ok(());
        }
        self.append_io(records)
            .map_err(|e| format!("{}: {e}", self.path.display()))
    }

    /// Publish the old bytes plus a complete batch in one rename under the side-log lock.
    /// Unlike a short O_APPEND write followed by rollback, readers cannot see a prefix.
    pub(crate) fn append_atomic_batch(&self, records: &[Value]) -> Result<(), String> {
        self.append_atomic_batch_io(records)
            .map_err(|e| format!("{}: {e}", self.path.display()))
    }

    fn append_atomic_batch_io(&self, records: &[Value]) -> std::io::Result<()> {
        let (path, mut contents, permissions) = match fs::symlink_metadata(self.path) {
            Ok(_) => {
                let path = fs::canonicalize(self.path)?;
                if !path.is_file() {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidInput,
                        "side log must be a regular file",
                    ));
                }
                let mut file = OpenOptions::new().read(true).write(true).open(&path)?;
                let mut contents = Vec::new();
                file.read_to_end(&mut contents)?;
                (path, contents, Some(file.metadata()?.permissions()))
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                (self.path.to_owned(), Vec::new(), None)
            }
            Err(error) => return Err(error),
        };
        if !contents.is_empty() && !contents.ends_with(b"\n") {
            contents.push(b'\n');
        }
        encode_records(&mut contents, records)?;
        let temporary = path.with_file_name(format!(".ledger-batch-{}.tmp", batch_id()));
        let mut file = private_options()
            .create_new(true)
            .write(true)
            .open(&temporary)?;
        let result = (|| {
            file.write_all(&contents)?;
            if let Some(permissions) = permissions {
                file.set_permissions(permissions)?;
            }
            file.sync_all()?;
            fs::rename(&temporary, path)
        })();
        if result.is_err() {
            let _ = fs::remove_file(temporary);
        }
        result
    }

    fn append_io(&self, records: &[Value]) -> std::io::Result<()> {
        let mut file = private_options().read(true).append(true).open(self.path)?;
        let len = file.metadata()?.len();
        let mut bytes = Vec::new();
        if len > 0 {
            file.seek(SeekFrom::End(-1))?;
            let mut last = [0];
            file.read_exact(&mut last)?;
            if last[0] != b'\n' {
                bytes.push(b'\n');
            }
        }
        encode_records(&mut bytes, records)?;
        // One O_APPEND write. If it writes a short prefix, roll back under the lock.
        if file.write(&bytes)? != bytes.len() {
            file.set_len(len)?;
            return Err(std::io::Error::new(
                std::io::ErrorKind::WriteZero,
                "short append write",
            ));
        }
        Ok(())
    }
}

fn encode_records(bytes: &mut Vec<u8>, records: &[Value]) -> std::io::Result<()> {
    for record in records {
        serde_json::to_writer(&mut *bytes, record)?;
        bytes.push(b'\n');
    }
    Ok(())
}

fn batch_id() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    format!("{nanos:x}-{:x}", std::process::id())
}

pub(crate) fn audit_batch(kind: &str, note: Option<&str>, by: &str) -> Value {
    let mut base = json!({
        "v":3,"kind":kind,"by":by,"ts":timestamp(),"batch":{"id":batch_id()}
    });
    if let Some(note) = note {
        base["batch"]["note"] = json!(note);
    }
    base
}

pub(crate) fn timestamp() -> String {
    utc(SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs())
}

// Gregorian civil date from Unix days; UTC needs no timezone database.
fn utc(seconds: u64) -> String {
    let days = (seconds / 86400) as i64 + 719468;
    let era = days / 146097;
    let doe = days - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let mut year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = mp + if mp < 10 { 3 } else { -9 };
    year += i64::from(month <= 2);
    let time = seconds % 86400;
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        time / 3600,
        time / 60 % 60,
        time % 60
    )
}

#[cfg(test)]
mod tests {
    use super::utc;
    #[test]
    fn utc_dates() {
        assert_eq!(utc(0), "1970-01-01T00:00:00Z");
        assert_eq!(utc(951827696), "2000-02-29T12:34:56Z");
        assert_eq!(utc(4107542400), "2100-03-01T00:00:00Z");
    }
}
