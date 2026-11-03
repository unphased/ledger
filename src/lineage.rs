use agent_ledger::{Ledger, Parent, default_log_path};
use memchr::memmem;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    env,
    fs::{self, File},
    io::Read,
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

const MAX_PARENTS: usize = 8;
const MAX_SIBLING_ENTRIES: usize = 256;
const MAX_SIBLING_CANDIDATES: usize = 64;
const MAX_SIBLING_SCAN_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_BOUNDARY_SCAN_BYTES: u64 = 8 * 1024 * 1024;
const CACHE_VERSION: u8 = 2;

struct DiscoveryBudget {
    entries: usize,
    candidates: usize,
    bytes: u64,
}

impl DiscoveryBudget {
    fn new() -> Self {
        Self {
            entries: MAX_SIBLING_ENTRIES * MAX_PARENTS,
            candidates: MAX_SIBLING_CANDIDATES,
            bytes: MAX_SIBLING_SCAN_BYTES,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CachedParent {
    id: String,
    transcript: PathBuf,
    fork_uuid: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Cache {
    version: u8,
    child: PathBuf,
    first_uuid: Option<String>,
    #[serde(default)]
    first_timestamp_nanos: Option<i128>,
    parents: Vec<CachedParent>,
    directory_mtime: Option<String>,
}

pub struct Loaded {
    pub ledger: Ledger,
}

pub struct Transcript {
    pub path: PathBuf,
    pub session_id: String,
}

/// Resolve either an explicit transcript path or a Claude session id.
pub fn resolve(input: &Path) -> Result<Transcript, String> {
    if input.is_file() {
        let session_id = input
            .file_stem()
            .ok_or("transcript has no file stem")?
            .to_string_lossy()
            .into_owned();
        return Ok(Transcript {
            path: input.to_path_buf(),
            session_id,
        });
    }
    let id = input.to_string_lossy().into_owned();
    let projects = claude_config_dir()?.join("projects");
    let mut matches = Vec::new();
    if let Ok(entries) = fs::read_dir(&projects) {
        for entry in entries.flatten() {
            if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                continue;
            }
            let candidate = entry.path().join(format!("{id}.jsonl"));
            if let Ok(metadata) = fs::metadata(&candidate) {
                matches.push((
                    metadata.modified().unwrap_or(SystemTime::UNIX_EPOCH),
                    candidate,
                ));
            }
        }
    }
    matches.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    if let Some((_, path)) = matches.into_iter().next() {
        return Ok(Transcript {
            path,
            session_id: id,
        });
    }
    let header = default_log_path(&id);
    if let Ok(log) = fs::read_to_string(&header) {
        for line in log.lines() {
            if let Ok(record) = serde_json::from_str::<Value>(line)
                && let Some(path) = record.get("transcript").and_then(Value::as_str)
                && Path::new(path).is_file()
            {
                return Ok(Transcript {
                    path: PathBuf::from(path),
                    session_id: id,
                });
            }
        }
    }
    Err(format!(
        "transcript session {id:?} was not found under {}",
        projects.display()
    ))
}

fn claude_config_dir() -> Result<PathBuf, String> {
    if let Some(path) = env::var_os("CLAUDE_CONFIG_DIR").filter(|path| !path.is_empty()) {
        return Ok(PathBuf::from(path));
    }
    env::var_os("HOME")
        .map(PathBuf::from)
        .map(|home| home.join(".claude"))
        .ok_or_else(|| "HOME is not set".to_owned())
}

/// Load transcript, ancestry and all corresponding logs into one effective replay.
pub fn load(transcript: &Transcript, child_log: Option<PathBuf>) -> Result<Loaded, String> {
    let path = &transcript.path;
    let session_id = &transcript.session_id;
    let child_source = read_source(path)?;
    let first_uuid = first_compact_uuid(&child_source);
    let first_timestamp = first_uuid
        .as_deref()
        .and_then(|uuid| timestamp_for_uuid(&child_source, uuid));
    let parents = discover(path, session_id, first_uuid.as_deref(), first_timestamp)?;

    let mut sources = Vec::new();
    let mut ancestor_uuids = HashSet::new();
    for parent in &parents {
        let source = read_source(&parent.transcript)?;
        for uuid in record_uuids(&source) {
            ancestor_uuids.insert(uuid);
        }
        sources.push((parent, source));
    }

    let mut stitched = Vec::new();
    let mut seen = HashSet::new();
    // Ancestors are nearest-first in metadata, but replay proceeds oldest-first.
    for (parent, source) in sources.iter().rev() {
        for line in through_fork(source, &parent.fork_uuid) {
            append_once(&mut stitched, &mut seen, line);
        }
    }
    // Parent records after the shared fork are intentionally discarded: the child
    // contains the copied tail from that boundary onward, followed by new records.
    for line in child_source.lines() {
        append_once(&mut stitched, &mut seen, line);
    }
    let effective_transcript = stitched.join("\n");

    let immediate_parent_transcript = if parents.is_empty() {
        String::new()
    } else {
        parent_effective_transcript(0, &parents, &sources)
    };
    let mut logs = Vec::new();
    let mut parent_amend_retained = Vec::new();
    for index in (0..parents.len()).rev() {
        let parent = &parents[index];
        let path = default_log_path(&parent.id);
        let log = read_optional_log(&path)?;
        let source_transcript = parent_effective_transcript(index, &parents, &sources);
        let (filtered, retained) = filter_parent_amends(
            &log,
            &source_transcript,
            &immediate_parent_transcript,
            &effective_transcript,
        );
        logs.push(filtered);
        parent_amend_retained.extend(retained);
    }
    let child_log = child_log.unwrap_or_else(|| default_log_path(session_id));
    logs.push(read_optional_log(&child_log)?);
    let effective_log = logs.join("\n");

    let parent_metadata: Vec<_> = parents
        .iter()
        .map(|parent| Parent {
            id: parent.id.clone(),
            transcript: parent.transcript.to_string_lossy().into_owned(),
        })
        .collect();
    let parent_ids = parents.iter().map(|parent| parent.id.clone()).collect();
    let mut ledger = Ledger::replay(&effective_transcript, &effective_log);
    let snapshot = ledger.snapshot(session_id, &path.to_string_lossy());
    let earlier_exchanges = snapshot["exchanges"]
        .as_array()
        .into_iter()
        .flatten()
        .take_while(|exchange| {
            exchange["promptId"]
                .as_str()
                .is_some_and(|id| ancestor_uuids.contains(id))
        })
        .count();
    ledger.set_lineage(
        parent_metadata,
        parent_ids,
        earlier_exchanges,
        parent_amend_retained,
    );
    Ok(Loaded { ledger })
}

fn parent_effective_transcript(
    index: usize,
    parents: &[CachedParent],
    sources: &[(&CachedParent, String)],
) -> String {
    let mut output = Vec::new();
    let mut seen = HashSet::new();
    for ancestor in (index + 1..parents.len()).rev() {
        for line in through_fork(&sources[ancestor].1, &parents[ancestor].fork_uuid) {
            append_once(&mut output, &mut seen, line);
        }
    }
    for line in sources[index].1.lines() {
        append_once(&mut output, &mut seen, line);
    }
    output.join("\n")
}

fn filter_parent_amends(
    log: &str,
    source_transcript: &str,
    parent_transcript: &str,
    effective_transcript: &str,
) -> (String, Vec<bool>) {
    let source_exchanges = Ledger::replay(source_transcript, "").snapshot("", "")["exchanges"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let exchange_map = |transcript: &str| -> HashMap<String, Value> {
        Ledger::replay(transcript, "").snapshot("", "")["exchanges"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|exchange| {
                Some((exchange["promptId"].as_str()?.to_owned(), exchange.clone()))
            })
            .collect()
    };
    let parent_exchanges = exchange_map(parent_transcript);
    let effective_exchanges = exchange_map(effective_transcript);
    let mut retained_amends = Vec::new();
    let filtered = log
        .lines()
        .filter(|line| {
            let Ok(record) = serde_json::from_str::<Value>(line) else {
                return true;
            };
            if record["v"] != 2 || record["kind"] != "amend" {
                return true;
            }
            if !matches!(record["by"].as_str(), Some("you" | "agent")) {
                return true;
            }
            let Some(n) = record["at"]["n"].as_u64().and_then(|n| n.checked_sub(1)) else {
                return false;
            };
            let Some(k) = record["at"]["k"].as_u64().and_then(|k| k.checked_sub(1)) else {
                return false;
            };
            let Some(source_exchange) = source_exchanges.get(n as usize) else {
                return false;
            };
            let Some(source_turn) = source_exchange["turns"].get(k as usize) else {
                return false;
            };
            let prompt_id = source_exchange["promptId"].as_str().unwrap_or_default();
            let Some(source_start) = source_turn["startId"].as_str() else {
                return false;
            };
            let matches_target = |exchanges: &HashMap<String, Value>| {
                exchanges
                    .get(prompt_id)
                    .and_then(|exchange| exchange["turns"].get(k as usize))
                    .and_then(|turn| turn["startId"].as_str())
                    .is_some_and(|start| start == source_start)
            };
            if !matches_target(&parent_exchanges) {
                return false;
            }
            let retained = matches_target(&effective_exchanges);
            retained_amends.push(retained);
            retained
        })
        .collect::<Vec<_>>()
        .join("\n");
    (filtered, retained_amends)
}

fn read_source(path: &Path) -> Result<String, String> {
    fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))
}

fn read_optional_log(path: &Path) -> Result<String, String> {
    match fs::read_to_string(path) {
        Ok(value) => Ok(value),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(error) => Err(format!("{}: {error}", path.display())),
    }
}

fn first_compact_uuid(source: &str) -> Option<String> {
    source
        .lines()
        .find_map(|line| {
            let row: Value = serde_json::from_str(line).ok()?;
            let uuid = row.get("uuid")?.as_str()?;
            if row["type"] == "system" && row["subtype"] == "compact_boundary" {
                Some(uuid.to_owned())
            } else {
                // The first uuid-bearing record is decisive, even if it is not a boundary.
                Some(String::new())
            }
        })
        .filter(|uuid| !uuid.is_empty())
}

fn timestamp_for_uuid(source: &str, uuid: &str) -> Option<SystemTime> {
    let row = source.lines().find_map(|line| {
        let row: Value = serde_json::from_str(line).ok()?;
        (row["uuid"].as_str() == Some(uuid)).then_some(row)
    })?;
    parse_rfc3339(row["timestamp"].as_str()?)
}

fn parse_rfc3339(value: &str) -> Option<SystemTime> {
    let timestamp = OffsetDateTime::parse(value, &Rfc3339)
        .ok()?
        .unix_timestamp_nanos();
    let magnitude = timestamp.unsigned_abs();
    let duration = Duration::new(
        u64::try_from(magnitude / 1_000_000_000).ok()?,
        (magnitude % 1_000_000_000) as u32,
    );
    if timestamp < 0 {
        UNIX_EPOCH.checked_sub(duration)
    } else {
        UNIX_EPOCH.checked_add(duration)
    }
}

fn system_time_nanos(time: SystemTime) -> i128 {
    match time.duration_since(UNIX_EPOCH) {
        Ok(duration) => duration.as_nanos() as i128,
        Err(error) => -(error.duration().as_nanos() as i128),
    }
}

fn record_uuids(source: &str) -> impl Iterator<Item = String> + '_ {
    source.lines().filter_map(|line| {
        serde_json::from_str::<Value>(line)
            .ok()?
            .get("uuid")?
            .as_str()
            .map(str::to_owned)
    })
}

fn canonical(path: &Path) -> PathBuf {
    path.canonicalize().unwrap_or_else(|_| path.to_path_buf())
}

fn sibling_directory(path: &Path) -> &Path {
    path.parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or(Path::new("."))
}

fn directory_mtime(path: &Path) -> Option<String> {
    fs::metadata(path)
        .ok()?
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|duration| duration.as_nanos().to_string())
}

fn discover(
    child: &Path,
    session_id: &str,
    first_uuid: Option<&str>,
    first_timestamp: Option<SystemTime>,
) -> Result<Vec<CachedParent>, String> {
    let cache_path = crate::cache::dir()?.join(format!("{session_id}.lineage.json"));
    if let Some(uuid) = first_uuid
        && let Ok(bytes) = fs::read(&cache_path)
        && let Ok(cache) = serde_json::from_slice::<Cache>(&bytes)
        && cache.version == CACHE_VERSION
        && cache.child == canonical(child)
        && cache.first_uuid.as_deref() == Some(uuid)
        && cache.first_timestamp_nanos == first_timestamp.map(system_time_nanos)
        && cache
            .parents
            .iter()
            .all(|parent| parent.transcript.is_file())
        && cache.directory_mtime == directory_mtime(sibling_directory(child))
    {
        return Ok(cache.parents);
    }

    let mut parents = Vec::new();
    if let Some(uuid) = first_uuid {
        let mut visited = HashSet::new();
        let mut budget = DiscoveryBudget::new();
        visited.insert(canonical(child));
        parents = discover_chain(child, uuid, first_timestamp, 0, &mut visited, &mut budget);
    }
    if let Some(parent) = cache_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let cache = Cache {
        version: CACHE_VERSION,
        child: canonical(child),
        first_uuid: first_uuid.map(str::to_owned),
        first_timestamp_nanos: first_timestamp.map(system_time_nanos),
        parents: parents.clone(),
        directory_mtime: directory_mtime(sibling_directory(child)),
    };
    if let Ok(bytes) = serde_json::to_vec(&cache) {
        let temp = cache_path.with_extension(format!("lineage.{}.tmp", std::process::id()));
        if fs::write(&temp, bytes).is_ok() {
            let _ = fs::rename(temp, cache_path);
        }
    }
    Ok(parents)
}

fn discover_chain(
    child: &Path,
    fork_uuid: &str,
    fork_timestamp: Option<SystemTime>,
    depth: usize,
    visited: &mut HashSet<PathBuf>,
    budget: &mut DiscoveryBudget,
) -> Vec<CachedParent> {
    if depth >= MAX_PARENTS {
        return Vec::new();
    }
    let Some(parent_path) = find_parent(child, fork_uuid, fork_timestamp, visited, budget) else {
        return Vec::new();
    };
    let parent_path = canonical(&parent_path);
    if !visited.insert(parent_path.clone()) {
        return Vec::new();
    }
    let Some(id) = parent_path
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
    else {
        return Vec::new();
    };
    let mut parents = vec![CachedParent {
        id,
        transcript: parent_path.clone(),
        fork_uuid: fork_uuid.to_owned(),
    }];
    if let Some((parent_fork, parent_timestamp)) = first_compact_uuid_in_file(&parent_path, budget)
    {
        parents.extend(discover_chain(
            &parent_path,
            &parent_fork,
            parent_timestamp,
            depth + 1,
            visited,
            budget,
        ));
    }
    parents
}

fn find_parent(
    child: &Path,
    uuid: &str,
    fork_timestamp: Option<SystemTime>,
    visited: &HashSet<PathBuf>,
    budget: &mut DiscoveryBudget,
) -> Option<PathBuf> {
    let directory = sibling_directory(child);
    let child = canonical(child);
    let mut candidates = Vec::new();
    let mut entries_seen = 0;
    for entry in fs::read_dir(directory)
        .ok()?
        .take(budget.entries.min(MAX_SIBLING_ENTRIES))
    {
        entries_seen += 1;
        let Ok(entry) = entry else {
            continue;
        };
        let path = entry.path();
        let candidate = canonical(&path);
        if candidate == child
            || visited.contains(&candidate)
            || path
                .extension()
                .is_none_or(|extension| extension != "jsonl")
        {
            continue;
        }
        let metadata = match fs::metadata(&path) {
            Ok(metadata) => metadata,
            Err(_) => continue,
        };
        candidates.push((metadata.modified().unwrap_or(SystemTime::UNIX_EPOCH), path));
    }
    budget.entries = budget.entries.saturating_sub(entries_seen);
    candidates.sort_by(|a, b| {
        let order = match fork_timestamp {
            Some(timestamp) => time_distance(a.0, timestamp).cmp(&time_distance(b.0, timestamp)),
            None => b.0.cmp(&a.0),
        };
        order.then_with(|| a.1.cmp(&b.1))
    });
    for (_, path) in candidates.into_iter().take(budget.candidates) {
        budget.candidates = budget.candidates.saturating_sub(1);
        if budget.bytes == 0 {
            break;
        }
        let Ok(file) = File::open(&path) else {
            continue;
        };
        let Ok(file_size) = file.metadata().map(|metadata| metadata.len()) else {
            continue;
        };
        if file_size > budget.bytes {
            continue;
        }
        budget.bytes -= file_size;
        let mut bytes = Vec::new();
        if file.take(file_size).read_to_end(&mut bytes).is_err()
            || memmem::find(&bytes, uuid.as_bytes()).is_none()
        {
            continue;
        }
        let Ok(text) = std::str::from_utf8(&bytes) else {
            continue;
        };
        if text.lines().any(|line| {
            serde_json::from_str::<Value>(line)
                .ok()
                .and_then(|row| row.get("uuid").and_then(Value::as_str).map(|id| id == uuid))
                .unwrap_or(false)
        }) {
            return Some(path);
        }
    }
    None
}

fn first_compact_uuid_in_file(
    path: &Path,
    budget: &mut DiscoveryBudget,
) -> Option<(String, Option<SystemTime>)> {
    if budget.bytes == 0 {
        return None;
    }
    let mut file = File::open(path).ok()?;
    let limit = budget.bytes.min(MAX_BOUNDARY_SCAN_BYTES);
    let mut read_total = 0;
    let mut chunk = [0u8; 8192];
    let mut line = Vec::new();
    while read_total < limit {
        let size = (limit - read_total).min(chunk.len() as u64) as usize;
        let read = file.read(&mut chunk[..size]).ok()?;
        if read == 0 {
            break;
        }
        read_total += read as u64;
        budget.bytes = budget.bytes.saturating_sub(read as u64);
        for byte in &chunk[..read] {
            if *byte == b'\n' {
                if let Some(result) = compact_uuid_record(&line) {
                    return result;
                }
                line.clear();
            } else {
                line.push(*byte);
            }
        }
    }
    compact_uuid_record(&line).flatten()
}

fn compact_uuid_record(line: &[u8]) -> Option<Option<(String, Option<SystemTime>)>> {
    let row: Value = serde_json::from_slice(line).ok()?;
    let uuid = row.get("uuid").and_then(Value::as_str)?;
    Some(
        (row["type"] == "system" && row["subtype"] == "compact_boundary").then(|| {
            (
                uuid.to_owned(),
                row["timestamp"].as_str().and_then(parse_rfc3339),
            )
        }),
    )
}

fn time_distance(left: SystemTime, right: SystemTime) -> u128 {
    system_time_nanos(left).abs_diff(system_time_nanos(right))
}

fn through_fork<'a>(source: &'a str, fork_uuid: &str) -> impl Iterator<Item = &'a str> {
    let mut found = false;
    source.lines().take_while(move |line| {
        if found {
            return false;
        }
        if serde_json::from_str::<Value>(line)
            .ok()
            .and_then(|row| {
                row.get("uuid")
                    .and_then(Value::as_str)
                    .map(|id| id == fork_uuid)
            })
            .unwrap_or(false)
        {
            found = true;
        }
        true
    })
}

fn append_once(output: &mut Vec<String>, seen: &mut HashSet<String>, line: &str) {
    if let Ok(row) = serde_json::from_str::<Value>(line)
        && let Some(uuid) = row.get("uuid").and_then(Value::as_str)
        && !seen.insert(uuid.to_owned())
    {
        return;
    }
    output.push(line.to_owned());
}
