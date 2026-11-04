use agent_ledger::{Ledger, Parent, default_log_path};
use memchr::memmem;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    borrow::Cow,
    collections::HashSet,
    env, fs,
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const MAX_PARENTS: usize = 8;
const NEGATIVE_CACHE_TTL: Duration = Duration::from_secs(60);

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CachedParent {
    id: String,
    transcript: PathBuf,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Cache {
    child: PathBuf,
    checked_at: u64,
    parents: Vec<CachedParent>,
}

#[derive(Deserialize)]
struct UuidField<'a> {
    #[serde(borrow)]
    uuid: Option<Cow<'a, str>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ContinuedIn<'a> {
    #[serde(rename = "type", borrow)]
    record_type: Option<Cow<'a, str>>,
    #[serde(borrow)]
    continued_in_session_id: Option<Cow<'a, str>>,
}

pub struct Loaded {
    pub ledger: Ledger,
    /// The replayed transcript text (ancestors stitched in), which image references index by line.
    pub source: String,
}

pub struct Transcript {
    pub path: PathBuf,
    pub session_id: String,
}

/// Resolve an explicit transcript path or a Claude/Pi session ID.
pub fn resolve(input: &Path) -> Result<Transcript, String> {
    if input.is_file() {
        let session_id = pi_header_id(input)
            .or_else(|| {
                input
                    .file_stem()
                    .map(|stem| stem.to_string_lossy().into_owned())
            })
            .ok_or("transcript has no file stem")?;
        return Ok(Transcript {
            path: input.to_path_buf(),
            session_id,
        });
    }
    let id = input.to_string_lossy().into_owned();
    if let Some(path) = find_pi_session(&id) {
        return Ok(Transcript {
            path,
            session_id: id,
        });
    }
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

fn pi_header_id(path: &Path) -> Option<String> {
    let line = BufReader::new(fs::File::open(path).ok()?)
        .lines()
        .next()?
        .ok()?;
    agent_ledger::pi::session_id(&line)
}

/// Search Pi's standard session store one directory below its root. Filenames
/// include the session ID suffix, so this stays bounded without scanning JSONL content.
fn find_pi_session(id: &str) -> Option<PathBuf> {
    let root = env::var_os("HOME")
        .map(PathBuf::from)?
        .join(".pi/agent/sessions");
    let suffix = format!("_{id}.jsonl");
    let mut matches = Vec::new();
    for entry in fs::read_dir(&root).ok()?.flatten() {
        let path = entry.path();
        if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            if let Ok(files) = fs::read_dir(path) {
                for file in files.flatten() {
                    let candidate = file.path();
                    if file.file_type().is_ok_and(|kind| kind.is_file())
                        && candidate
                            .file_name()
                            .is_some_and(|name| name.to_string_lossy().ends_with(&suffix))
                    {
                        matches.push((
                            fs::metadata(&candidate)
                                .and_then(|metadata| metadata.modified())
                                .unwrap_or(SystemTime::UNIX_EPOCH),
                            candidate,
                        ));
                    }
                }
            }
        } else if entry.file_type().is_ok_and(|kind| kind.is_file())
            && path
                .file_name()
                .is_some_and(|name| name.to_string_lossy().ends_with(&suffix))
        {
            matches.push((
                fs::metadata(&path)
                    .and_then(|metadata| metadata.modified())
                    .unwrap_or(SystemTime::UNIX_EPOCH),
                path,
            ));
        }
    }
    matches.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    matches.into_iter().next().map(|(_, path)| path)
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

/// Load a transcript and the explicit Claude continuation chain into one replay.
pub fn load(transcript: &Transcript, child_log: Option<PathBuf>) -> Result<Loaded, String> {
    let child_source = read_source(&transcript.path)?;
    let parents = if agent_ledger::pi::is_session(&child_source) {
        Vec::new()
    } else if first_continuation_uuid(&child_source).is_some() {
        discover(&transcript.path, &transcript.session_id)?
    } else {
        Vec::new()
    };

    let mut sources = Vec::with_capacity(parents.len());
    for parent in &parents {
        sources.push(read_source(&parent.transcript)?);
    }

    let mut source_uuid_sets = vec![HashSet::new(); parents.len()];
    let mut stitched;
    if parents.is_empty() {
        stitched = child_source;
    } else {
        stitched = String::new();
        let mut first = true;
        let mut seen = HashSet::new();
        for index in (0..parents.len()).rev() {
            let next_id = if index == 0 {
                transcript.session_id.as_str()
            } else {
                parents[index - 1].id.as_str()
            };
            for line in sources[index].lines() {
                if is_continued_in(line, next_id) {
                    break;
                }
                let uuid = record_uuid(line);
                if let Some(uuid) = &uuid {
                    source_uuid_sets[index].insert(uuid.to_string());
                }
                append_once(&mut stitched, &mut first, &mut seen, line, uuid);
            }
        }
        for line in child_source.lines() {
            append_once(
                &mut stitched,
                &mut first,
                &mut seen,
                line,
                record_uuid(line),
            );
        }
    }

    let mut ancestor_logs = Vec::with_capacity(parents.len());
    for parent in parents.iter().rev() {
        ancestor_logs.push(read_optional_log(&default_log_path(&parent.id))?);
    }
    let child_log = child_log.unwrap_or_else(|| default_log_path(&transcript.session_id));
    let child_log = read_optional_log(&child_log)?;

    let parent_metadata: Vec<_> = parents
        .iter()
        .map(|parent| Parent {
            id: parent.id.clone(),
            transcript: parent.transcript.to_string_lossy().into_owned(),
        })
        .collect();
    let parent_ids = parents.iter().map(|parent| parent.id.clone()).collect();
    let ancestor_uuid_sets: Vec<_> = source_uuid_sets.into_iter().rev().collect();
    let mut ledger = if parents.is_empty() {
        Ledger::replay(&stitched, &child_log)
    } else {
        Ledger::replay_with_ancestor_logs(
            &stitched,
            &ancestor_logs,
            &child_log,
            &ancestor_uuid_sets,
        )
    };
    let earlier_exchanges = ledger.earlier_exchanges();
    ledger.set_lineage(parent_metadata, parent_ids, earlier_exchanges);
    Ok(Loaded {
        ledger,
        source: stitched,
    })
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

/// Return the first UUID only when that record is a compact boundary.
fn first_continuation_uuid(source: &str) -> Option<String> {
    for line in source.lines() {
        let Ok(row) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let Some(uuid) = row.get("uuid").and_then(Value::as_str) else {
            continue;
        };
        return (row["type"] == "system" && row["subtype"] == "compact_boundary")
            .then(|| uuid.to_owned());
    }
    None
}

fn record_uuid(line: &str) -> Option<Cow<'_, str>> {
    if !line.trim_start().starts_with('{') {
        return None;
    }
    serde_json::from_str::<UuidField<'_>>(line).ok()?.uuid
}

fn is_continued_in(line: &str, session_id: &str) -> bool {
    // Cheap prefilter: the stitch loop calls this for every ancestor line.
    line.contains(session_id)
        && serde_json::from_str::<ContinuedIn<'_>>(line).is_ok_and(|record| {
            record.record_type.as_deref() == Some("continued-in")
                && record.continued_in_session_id.as_deref() == Some(session_id)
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

fn discover(child: &Path, session_id: &str) -> Result<Vec<CachedParent>, String> {
    let cache_path = crate::cache::dir()?.join(format!("{session_id}.lineage.json"));
    let canonical_child = canonical(child);
    if let Ok(bytes) = fs::read(&cache_path)
        && let Ok(cache) = serde_json::from_slice::<Cache>(&bytes)
        && cache.child == canonical_child
    {
        if !cache.parents.is_empty()
            && cache
                .parents
                .iter()
                .all(|parent| parent.transcript.is_file())
        {
            return Ok(cache.parents);
        }
        if cache.parents.is_empty()
            && now_seconds().saturating_sub(cache.checked_at) < NEGATIVE_CACHE_TTL.as_secs()
        {
            return Ok(Vec::new());
        }
    }

    let mut visited = HashSet::from([canonical_child.clone()]);
    let parents = discover_chain(child, session_id, 0, &mut visited);
    let cache = Cache {
        child: canonical_child,
        checked_at: now_seconds(),
        parents: parents.clone(),
    };
    if let Some(parent) = cache_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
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
    session_id: &str,
    depth: usize,
    visited: &mut HashSet<PathBuf>,
) -> Vec<CachedParent> {
    if depth >= MAX_PARENTS {
        return Vec::new();
    }
    let Some(parent_path) = find_parent(child, session_id, visited) else {
        return Vec::new();
    };
    let parent_path = canonical(&parent_path);
    if !visited.insert(parent_path.clone()) {
        return Vec::new();
    }
    let Some(id) = parent_path
        .file_stem()
        .map(|stem| stem.to_string_lossy().into_owned())
    else {
        return Vec::new();
    };
    let mut parents = vec![CachedParent {
        id: id.clone(),
        transcript: parent_path.clone(),
    }];
    if let Ok(source) = read_source(&parent_path)
        && first_continuation_uuid(&source).is_some()
    {
        parents.extend(discover_chain(&parent_path, &id, depth + 1, visited));
    }
    parents
}

fn find_parent(child: &Path, session_id: &str, visited: &HashSet<PathBuf>) -> Option<PathBuf> {
    let needle = format!("\"continuedInSessionId\":\"{session_id}\"");
    let needle = needle.as_bytes();
    let directory = sibling_directory(child);
    let child = canonical(child);
    let mut candidates: Vec<_> = fs::read_dir(directory)
        .ok()?
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.extension()
                .is_some_and(|extension| extension == "jsonl")
                && canonical(path) != child
                && !visited.contains(&canonical(path))
        })
        .collect();
    candidates.sort();
    for path in candidates {
        let Ok(bytes) = fs::read(&path) else {
            continue;
        };
        if memmem::find(&bytes, needle).is_none() {
            continue;
        }
        if bytes.split(|byte| *byte == b'\n').any(|line| {
            memmem::find(line, needle).is_some()
                && std::str::from_utf8(line)
                    .ok()
                    .is_some_and(|line| is_continued_in(line, session_id))
        }) {
            return Some(path);
        }
    }
    None
}

fn now_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn append_once(
    output: &mut String,
    first: &mut bool,
    seen: &mut HashSet<String>,
    line: &str,
    uuid: Option<Cow<'_, str>>,
) {
    if let Some(uuid) = uuid {
        if seen.contains(uuid.as_ref()) {
            return;
        }
        seen.insert(uuid.into_owned());
    }
    if !*first {
        output.push('\n');
    }
    output.push_str(line);
    *first = false;
}
