use agent_ledger::Ledger;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicUsize, Ordering},
};
use unicode_width::UnicodeWidthStr;

#[derive(Deserialize, Serialize, PartialEq)]
struct Item {
    on: String,
    text: String,
    #[serde(default)]
    parents: Vec<(String, String)>,
    #[serde(default)]
    into: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Delivered {
    last_n: usize,
    compactions: usize,
    items: BTreeMap<String, Item>,
    anomalies: Vec<String>,
    #[serde(default)]
    amend_count: Option<usize>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    thread_batches: BTreeSet<String>,
    #[serde(default)]
    lineage: Vec<String>,
    /// Exchange count at the last stale digest (a reminder, never a state change).
    #[serde(default)]
    digest_n: usize,
    #[serde(default)]
    tree_event_count: Option<usize>,
    #[serde(default)]
    anchor_count: Option<usize>,
    #[serde(default)]
    user_focus: Vec<String>,
}

/// How often (in exchanges) a receipt also lists open items untouched for that long.
const STALE_DIGEST_EVERY: usize = 25;

fn normalize_topic(text: &str) -> String {
    text.to_lowercase()
        .chars()
        .filter(|c| c.is_alphanumeric() || c.is_whitespace())
        .collect::<String>()
        .split_whitespace()
        .filter(|word| !matches!(*word, "a" | "an" | "the"))
        .collect::<Vec<_>>()
        .join(" ")
}

/// Anomaly lines one receipt shows (~1k tokens); the rest are summarised in one line. Permanent.
const ANOMALY_BUDGET_BYTES: usize = 4000;

/// Prepare once, print once, then atomically acknowledge the delivered snapshot.
pub fn deliver(
    ledger: &Ledger,
    transcript: &str,
    state_path: &Path,
    dry_run: bool,
    print: impl FnOnce(&str) -> Result<(), String>,
) -> Result<(), String> {
    let snapshot = ledger.snapshot_without_view_models("", transcript);
    let items = snapshot["items"].as_array().unwrap();
    let anomalies = snapshot["anomalies"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let mut occurrences = HashMap::new();
    let keys: Vec<_> = anomalies
        .iter()
        .map(|a| {
            let key = a.to_string();
            let count = occurrences.entry(key.clone()).or_insert(0);
            *count += 1;
            format!("{key}:{count}")
        })
        .collect();
    let amendments = ledger.amends();
    let relabels = crate::threads_cli::relabel_lines(ledger);
    let mut current = Delivered {
        last_n: snapshot["exchanges"].as_array().unwrap().len(),
        compactions: snapshot["compactions"].as_array().unwrap().len(),
        items: items
            .iter()
            .map(|item| {
                (
                    item["id"].as_str().unwrap().to_owned(),
                    Item {
                        on: item["on"].as_str().unwrap().to_owned(),
                        text: item["text"].as_str().unwrap().to_owned(),
                        parents: item["parents"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(|parent| {
                                Some((
                                    parent["id"].as_str()?.to_owned(),
                                    parent["rel"].as_str()?.to_owned(),
                                ))
                            })
                            .collect(),
                        into: item["into"].as_str().map(str::to_owned),
                    },
                )
            })
            .collect(),
        anomalies: keys,
        amend_count: Some(amendments.len()),
        thread_batches: relabels.iter().map(|(id, _)| id.clone()).collect(),
        lineage: ledger.lineage_ids().to_vec(),
        digest_n: 0,
        tree_event_count: Some(ledger.tree_events().len()),
        anchor_count: Some(ledger.anchor_corrections().len()),
        user_focus: snapshot["focus"]["nodes"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect(),
    };
    let last_n = current.last_n;
    let previous: Option<Delivered> = match fs::read(state_path) {
        Ok(bytes) => serde_json::from_slice(&bytes).ok(),
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        Err(e) => return Err(format!("{}: {e}", state_path.display())),
    };
    let continued = !current.lineage.is_empty()
        && previous
            .as_ref()
            .is_some_and(|old| old.lineage != current.lineage);
    let mut lines = vec![];
    if continued {
        let parent = &current.lineage[0];
        lines.push(format!(
            "Ledger continued from {parent} ({} earlier exchanges).",
            ledger.earlier_exchanges()
        ));
    }
    // A fresh baseline (or a continuation) starts the digest clock at the current exchange.
    current.digest_n = previous
        .as_ref()
        .filter(|_| !continued)
        .map_or(last_n, |old| old.digest_n);
    if let Some(previous) = previous.filter(|_| !continued) {
        let amend_cursor = previous.amend_count.unwrap_or(0).min(amendments.len());
        let mut metadata = amendment_metadata(
            &amendments[amend_cursor..],
            snapshot["exchanges"].as_array().unwrap(),
        );
        // An ancestor can acquire a new batch ahead of already delivered child batches.
        metadata.extend(
            relabels
                .into_iter()
                .filter_map(|(id, line)| (!previous.thread_batches.contains(&id)).then_some(line)),
        );
        let corrections = ledger.anchor_corrections();
        let anchor_cursor = previous
            .anchor_count
            .unwrap_or(corrections.len())
            .min(corrections.len());
        metadata.extend(corrections[anchor_cursor..].iter().map(anchor_line));
        let old_anomalies: HashSet<_> = previous.anomalies.iter().collect();
        let new_anomalies: Vec<_> = anomalies
            .iter()
            .zip(&current.anomalies)
            .filter(|(_, key)| !old_anomalies.contains(key))
            // A receipt reports what happened since the last one, never a replay of history
            // (new anomaly kinds would otherwise flood the first receipt after an upgrade).
            // Side-log anomalies carry n 0 and belong to no exchange, so they always pass.
            .filter(|(a, _)| {
                a["n"]
                    .as_u64()
                    .is_none_or(|n| n == 0 || n as usize >= previous.last_n)
            })
            .map(|(a, _)| format!("! #{}: {}", a["n"], a["detail"].as_str().unwrap()))
            .collect();
        // Flood protection: a burst of anomalies never turns into runaway receipt tokens.
        let mut new_anomalies = new_anomalies;
        let mut used = 0;
        let fit = new_anomalies
            .iter()
            .take_while(|line| {
                used += line.len() + 1;
                used <= ANOMALY_BUDGET_BYTES
            })
            .count();
        if fit < new_anomalies.len() {
            let more = new_anomalies.len() - fit;
            new_anomalies.truncate(fit);
            new_anomalies.push(format!(
                "! …and {more} more anomalies; `agent-ledger show <session> --json` lists them all (.anomalies)"
            ));
        }
        let receipt_start = lines.len();
        let compacted = current.compactions > previous.compactions;
        if compacted {
            lines.push(ledger.brief(transcript));
            lines.extend(metadata);
            lines.extend(new_anomalies);
        } else {
            let mut states = String::new();
            for item in items {
                let id = item["id"].as_str().unwrap();
                let now = &current.items[id];
                match previous.items.get(id) {
                    None => {
                        let relation = now
                            .parents
                            .first()
                            .map(|(parent, rel)| format!(" ← {parent} ({rel})"))
                            .unwrap_or_default();
                        let suffix = if history_by_you(item, None) {
                            " (by you)"
                        } else {
                            ""
                        };
                        lines.push(format!(
                            "+ {id} [{}] {}{relation}{suffix}",
                            now.on, now.text
                        ));
                    }
                    Some(old) if old.on != now.on => {
                        let changed_by_you = history_by_you(item, Some("on"));
                        let archived_by_you =
                            matches!(now.on.as_str(), "done" | "dropped") && changed_by_you;
                        let mut change = match now.on.as_str() {
                            "working" => format!("◐ {id}"),
                            "done" => format!("✓ {id}"),
                            "dropped" => format!("✗ {id}"),
                            _ => format!("→ {id} [{}]", now.on),
                        };
                        if old.text != now.text {
                            let text_by_you = history_by_you(item, Some("text"));
                            if text_by_you != changed_by_you {
                                let suffix = if text_by_you { " (by you)" } else { "" };
                                lines.push(format!("✎ {id} {}{suffix}", now.text));
                            } else {
                                change.push_str(&format!(" {}", now.text));
                            }
                        }
                        if let Some(into) = &now.into {
                            change.push_str(&format!(" → {into}"));
                        }
                        if archived_by_you {
                            change.push_str(" (archived by you)");
                        } else if changed_by_you {
                            change.push_str(" (by you)");
                        }
                        if !states.is_empty() && states.width() + 3 + change.width() > 100 {
                            lines.push(std::mem::take(&mut states));
                        }
                        if !states.is_empty() {
                            states.push_str("   ");
                        }
                        states.push_str(&change);
                    }
                    Some(old) if old.into != now.into && now.into.is_some() => {
                        lines.push(format!(
                            "{} {id} → {}",
                            if now.on == "dropped" { "✗" } else { "✓" },
                            now.into.as_deref().unwrap()
                        ));
                    }
                    Some(old) if old.text != now.text => {
                        let suffix = if history_by_you(item, Some("text")) {
                            " (by you)"
                        } else {
                            ""
                        };
                        lines.push(format!("✎ {id} {}{suffix}", now.text));
                    }
                    _ => {}
                }
            }
            if !states.is_empty() {
                lines.push(states);
            }
            lines.extend(metadata);
            lines.extend(new_anomalies);
            let tree_start = previous
                .tree_event_count
                .unwrap_or_else(|| ledger.tree_events().len())
                .min(ledger.tree_events().len());
            lines.extend(tree_change_lines(ledger.tree_events(), tree_start));
            if previous.user_focus != current.user_focus {
                if current.user_focus.is_empty() {
                    lines.push("Focus cleared".into());
                } else {
                    lines.push(format!(
                        "Focus: {}",
                        focus_labels(&snapshot, &current.user_focus).join(", ")
                    ));
                }
            }
        }
        let digest_due = last_n >= current.digest_n + STALE_DIGEST_EVERY;
        if digest_due {
            current.digest_n = last_n;
            let exchanges = snapshot["exchanges"].as_array().unwrap();
            if let Some(thread) = exchanges
                .last()
                .and_then(|e| e["thread"].as_str())
                .filter(|s| !s.trim().is_empty())
            {
                let run = exchanges
                    .iter()
                    .rev()
                    .take_while(|e| e["thread"] == thread)
                    .count();
                let normalized = normalize_topic(thread);
                let matches_title = !normalized.is_empty()
                    && snapshot["session"]["title"]
                        .as_str()
                        .is_some_and(|title| normalize_topic(title) == normalized);
                if matches_title || run >= STALE_DIGEST_EVERY {
                    let action = match ledger.access_mode() {
                        agent_ledger::AccessMode::Tool => {
                            "the ledger tool action \"amend\" (at, thread)"
                        }
                        agent_ledger::AccessMode::Cli => {
                            "`agent-ledger amend <transcript> --at N --thread TEXT`"
                        }
                    };
                    lines.push(format!(
                        "Thread \"{thread}\" has run #{}–#{last_n}{}; if the work narrowed, set a sub-topic thread; retitle only if the whole session's purpose moved. Regroup earlier exchanges with {action}.",
                        last_n - run + 1,
                        if matches_title { " and matches the title" } else { "" },
                    ));
                }
            }
            let stale = stale_item_lines(items, last_n);
            if !stale.is_empty() {
                lines.push(format!(
                    "Still open, untouched {STALE_DIGEST_EVERY}+ exchanges (for reference; update or close what is stale):"
                ));
                lines.extend(stale);
            }
        }
        let unplaced = if digest_due {
            all_unplaced_open_items(items)
        } else {
            new_unplaced_open_items(items, &previous)
        };
        if !unplaced.is_empty() {
            lines.push(format!("Unplaced: {}", unplaced.join(", ")));
        }
        if !compacted && lines.len() > receipt_start {
            lines.insert(0, format!("Ledger receipt since #{}:", previous.last_n));
            let open = current
                .items
                .values()
                .filter(|i| matches!(i.on.as_str(), "agent" | "working" | "user"))
                .count();
            let working = current.items.values().filter(|i| i.on == "working").count();
            let user = current.items.values().filter(|i| i.on == "user").count();
            let mut parts = vec![];
            if working > 0 {
                parts.push(format!("◐{working}"));
            }
            if user > 0 {
                parts.push(format!("↩{user}"));
            }
            let summary = if parts.is_empty() {
                String::new()
            } else {
                format!(" ({})", parts.join(" "))
            };
            let drill_down = match ledger.access_mode() {
                agent_ledger::AccessMode::Tool => "ledger show | brief | exchange <n>",
                agent_ledger::AccessMode::Cli => {
                    "agent-ledger show | brief | exchange <transcript> <n>"
                }
            };
            lines.push(format!("Open {open}{summary}. Drill down: {drill_down}"));
            // Keep claimed in-progress work visible so a stale `working` gets noticed.
            let working: Vec<_> = items
                .iter()
                .filter(|item| item["on"] == "working")
                .map(|item| format!("{} (#{})", item["id"].as_str().unwrap(), item["changedN"]))
                .collect();
            if !working.is_empty() {
                lines.push(format!("Working: {}", working.join(", ")));
            }
        }
    }
    let output = lines.join("\n");
    // Stage before stdout so ordinary state I/O errors cannot emit an unacknowledged hook.
    let pending = if dry_run {
        None
    } else {
        Some(Pending::stage(state_path, &current)?)
    };
    print(&output)?;
    if let Some(pending) = pending {
        pending.commit(state_path)?;
    }
    Ok(())
}

fn tree_change_lines(events: &[Value], start: usize) -> Vec<String> {
    events
        .iter()
        .skip(start)
        .filter_map(|event| {
            let op = event["op"].as_str()?;
            let line = match op {
                "add-node" => {
                    let id = event["id"].as_str()?;
                    let label = event["label"].as_str()?;
                    let location = event["parent"].as_str().map_or_else(
                        || "top level".to_owned(),
                        |parent| format!("under {parent}"),
                    );
                    format!("+ node {id} — {label} ({location})")
                }
                "rename" => format!(
                    "✎ node {} → {}",
                    event["id"].as_str()?,
                    event["label"].as_str()?
                ),
                "move-node" => {
                    let parent = event["parent"].as_str();
                    match parent {
                        Some(parent) => format!("→ node {} under {parent}", event["id"].as_str()?),
                        None => format!("→ node {} to top level", event["id"].as_str()?),
                    }
                }
                "merge" => format!(
                    "⇢ node {} merged into {}",
                    event["from"].as_str()?,
                    event["into"].as_str()?
                ),
                "remove-node" => format!("✗ node {} removed", event["id"].as_str()?),
                _ => return None,
            };
            Some(line)
        })
        .collect()
}

fn focus_labels(snapshot: &Value, nodes: &[String]) -> Vec<String> {
    nodes
        .iter()
        .map(|id| {
            snapshot["tree"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|node| node["id"].as_str() == Some(id.as_str()))
                .and_then(|node| node["label"].as_str())
                .unwrap_or(id)
                .to_owned()
        })
        .collect()
}

fn all_unplaced_open_items(items: &[Value]) -> Vec<String> {
    items
        .iter()
        .filter(|item| open(&item["on"]))
        .filter(|item| item["nodes"].as_array().is_none_or(Vec::is_empty))
        .filter_map(|item| item["id"].as_str().map(str::to_owned))
        .collect()
}

fn new_unplaced_open_items(items: &[Value], previous: &Delivered) -> Vec<String> {
    items
        .iter()
        .filter(|item| open(&item["on"]))
        .filter(|item| item["nodes"].as_array().is_none_or(Vec::is_empty))
        .filter(|item| {
            previous
                .items
                .get(item["id"].as_str().unwrap())
                .is_none_or(|old| matches!(old.on.as_str(), "done" | "dropped"))
        })
        .filter_map(|item| item["id"].as_str().map(str::to_owned))
        .collect()
}

fn open(on: &Value) -> bool {
    matches!(on.as_str(), Some("agent" | "working" | "user"))
}

fn stale_item_lines(items: &[Value], last_n: usize) -> Vec<String> {
    items
        .iter()
        .filter(|item| open(&item["on"]))
        .filter(|item| {
            item["changedN"].as_u64().unwrap_or(0) as usize + STALE_DIGEST_EVERY <= last_n
        })
        .map(|item| {
            format!(
                "- {} [{}] {} (#{})",
                item["id"].as_str().unwrap(),
                item["on"].as_str().unwrap(),
                item["text"].as_str().unwrap(),
                item["changedN"]
            )
        })
        .collect()
}

/// One informational line per applied anchor correction.
fn anchor_line(correction: &Value) -> String {
    let (id, n, k) = (
        correction["id"].as_str().unwrap_or_default(),
        correction["n"].as_u64().unwrap_or(0),
        correction["k"].as_u64().unwrap_or(0),
    );
    match correction["text"].as_str() {
        Some(text) => {
            let mut quote: String = text.chars().take(40).collect();
            if quote.chars().count() < text.chars().count() {
                quote.push('…');
            }
            format!("⚓ {id} #{n}·{k} → \"{quote}\"")
        }
        None => format!("⚓ {id} #{n}·{k} anchor cleared"),
    }
}

fn amendment_metadata(amendments: &[Value], exchanges: &[Value]) -> Vec<String> {
    let mut lines = Vec::new();
    for amendment in amendments {
        if amendment["v"] == 3 || amendment["by"] != "you" {
            continue;
        }
        let n = amendment["at"]["promptId"]
            .as_str()
            .and_then(|prompt_id| {
                exchanges
                    .iter()
                    .position(|exchange| exchange["promptId"].as_str() == Some(prompt_id))
                    .map(|index| index + 1)
            })
            .or_else(|| amendment["at"]["n"].as_u64().map(|n| n as usize));
        let Some(n) = n else {
            continue;
        };
        for field in ["gist", "thread", "title"] {
            if let Some(text) = amendment[field].as_str() {
                lines.push(format!("✎ #{n} {field} (by you): {text}"));
            }
        }
    }
    lines
}

fn history_by_you(item: &Value, field: Option<&str>) -> bool {
    item["history"]
        .as_array()
        .and_then(|history| {
            history
                .iter()
                .rev()
                .find(|event| field.is_none_or(|field| event.get(field).is_some()))
        })
        .is_some_and(|event| event["by"] == "you")
}

fn private_options() -> OpenOptions {
    let mut options = OpenOptions::new();
    options.write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
}

/// Keep the lock file: unlinking it could let concurrent callers lock different inodes.
/// The OS releases the advisory lock on process exit, including crashes.
pub fn lock(path: &Path) -> Result<File, String> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let mut name = path.as_os_str().to_os_string();
    name.push(".lock");
    let file = private_options()
        .create(true)
        .truncate(false)
        .open(PathBuf::from(name))
        .map_err(|e| e.to_string())?;
    file.try_lock()
        .map_err(|e| format!("receipt state busy: {e}"))?;
    Ok(file)
}

struct Pending(PathBuf);
impl Pending {
    fn stage(path: &Path, state: &Delivered) -> Result<Self, String> {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let parent = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        let name = path
            .file_name()
            .ok_or("state path has no filename")?
            .to_string_lossy();
        let pending = Self(parent.join(format!(
            ".{name}.{}.{}.tmp",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        )));
        let mut options = private_options();
        let mut file = options
            .create_new(true)
            .open(&pending.0)
            .map_err(|e| e.to_string())?;
        serde_json::to_writer(&mut file, state).map_err(|e| e.to_string())?;
        file.write_all(b"\n")
            .and_then(|_| file.sync_all())
            .map_err(|e| e.to_string())?;
        Ok(pending)
    }
    fn commit(self, path: &Path) -> Result<(), String> {
        fs::rename(&self.0, path).map_err(|e| format!("{}: {e}", path.display()))
    }
}
impl Drop for Pending {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

pub fn write_stdout(output: &str) -> Result<(), String> {
    if output.is_empty() {
        return Ok(());
    }
    let mut stdout = io::stdout().lock();
    writeln!(stdout, "{output}")
        .and_then(|_| stdout.flush())
        .map_err(|e| e.to_string())
}

pub fn hook_output(output: &str) -> Result<(), String> {
    if output.is_empty() {
        return Ok(());
    }
    write_stdout(
        &serde_json::json!({"hookSpecificOutput": {
            "hookEventName": "UserPromptSubmit", "additionalContext": output
        }})
        .to_string(),
    )
}

pub fn transcript_path(input: &str) -> Result<PathBuf, String> {
    let input: Value = serde_json::from_str(input).map_err(|e| e.to_string())?;
    input["transcript_path"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .ok_or_else(|| "hook input requires transcript_path".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn acknowledge_only_after_print_and_keep_baseline_on_failure() {
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!("receipt-atomic-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("state.json");
        let ledger = Ledger::replay("", "");
        deliver(&ledger, "session.jsonl", &path, false, |text| {
            assert!(text.is_empty());
            assert!(
                !path.exists(),
                "baseline must not be acknowledged before printing"
            );
            Ok(())
        })
        .unwrap();
        let baseline = fs::read(&path).unwrap();
        use serde_json::json;
        let trailer = format!(
            "<!-- ledger {} -->",
            json!({"items":[{"id":"new","on":"agent","text":"Work"}]})
        );
        let transcript = [
            json!({"type":"user","uuid":"p","message":{"role":"user","content":"Next"}}),
            json!({"type":"assistant","uuid":"a","message":{"role":"assistant","content":[{"type":"text","text":trailer}]}}),
        ].iter().map(Value::to_string).collect::<Vec<_>>().join("\n");
        let changed = Ledger::replay(&transcript, "");
        let result = deliver(&changed, "session.jsonl", &path, false, |text| {
            assert!(text.contains("+ new [agent] Work"));
            assert_eq!(fs::read(&path).unwrap(), baseline);
            Err("simulated stdout failure".into())
        });
        assert!(result.is_err());
        assert_eq!(fs::read(&path).unwrap(), baseline);
        assert_eq!(
            fs::read_dir(&dir).unwrap().count(),
            1,
            "staging file cleaned up"
        );
        let result = deliver(
            &changed,
            "session.jsonl",
            &path.join("impossible"),
            false,
            |_| panic!("state I/O errors must happen before output"),
        );
        assert!(result.is_err());
        fs::remove_dir_all(dir).unwrap();
    }
}
