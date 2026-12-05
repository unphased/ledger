use crate::{amend::LockedLog, lineage};
use agent_ledger::{default_log_path, tree::RetractionTarget};
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap},
    env,
    io::{self, Write},
    path::PathBuf,
    time::{SystemTime, UNIX_EPOCH},
};

pub fn run() -> Result<(), String> {
    let mut args = env::args_os().skip(2);
    let input = args.next().ok_or(USAGE)?;
    let mut args: Vec<_> = args.collect();
    let mode = if args.first().is_some_and(|arg| {
        ["view", "op", "apply", "retract", "log"]
            .iter()
            .any(|mode| arg == mode)
    }) {
        args.remove(0).to_string_lossy().into_owned()
    } else {
        "view".into()
    };
    let mut operation = None;
    if mode == "op" {
        if args.is_empty() {
            return Err(
                "tree op requires add, rename, move, merge, remove, place, unplace, link, or focus"
                    .into(),
            );
        }
        operation = Some(
            args.remove(0)
                .into_string()
                .map_err(|_| "tree operation must be UTF-8")?,
        );
    }

    let mut fields = HashMap::new();
    let (mut log_path, mut by) = (None, "you".to_owned());
    let mut json_output = false;
    let (mut note, mut revoke_batch, mut revoke_revision, mut at) = (None, None, None, None);
    while let Some(arg) = args.first() {
        let key = arg.to_string_lossy().into_owned();
        args.remove(0);
        if !key.starts_with("--") {
            return Err(USAGE.into());
        }
        let value = if key == "--json" && matches!(mode.as_str(), "view" | "log") {
            json_output = true;
            continue;
        } else {
            args.first()
                .ok_or_else(|| format!("{key} requires a value"))?
                .to_owned()
        };
        args.remove(0);
        match key.as_str() {
            "--log" => log_path = Some(PathBuf::from(value)),
            "--by" if mode == "op" || mode == "apply" => {
                by = value.into_string().map_err(|_| "--by must be UTF-8")?
            }
            "--note" if mode == "op" || mode == "apply" => {
                note = Some(value.into_string().map_err(|_| "--note must be UTF-8")?)
            }
            "--at" if mode == "view" && at.is_none() => at = Some(parse_revision(&value, "--at")?),
            "--batch" if mode == "retract" && revoke_batch.is_none() => {
                revoke_batch = Some(value.into_string().map_err(|_| "--batch must be UTF-8")?)
            }
            "--rev" if mode == "retract" && revoke_revision.is_none() => {
                revoke_revision = Some(parse_revision(&value, "--rev")?)
            }
            field if mode == "op" => {
                let field = field
                    .strip_prefix("--")
                    .ok_or_else(|| format!("unknown option {key}"))?;
                if fields.insert(field.to_owned(), value).is_some() {
                    return Err(format!("{key} may only be specified once"));
                }
            }
            _ => return Err(format!("unknown tree option: {key}")),
        }
    }

    let transcript = lineage::resolve(&PathBuf::from(input))?;
    let log_path = log_path.unwrap_or_else(|| default_log_path(&transcript.session_id));
    let load = || lineage::load(&transcript, Some(log_path.clone()));
    match mode.as_str() {
        "view" => {
            let ledger = load()?.ledger;
            let mut state = ledger.tree_state();
            if let Some(revision) = at {
                state.seek(revision)?;
            }
            let mut view = ledger.tree_snapshot(&state);
            view["treeRevision"] = json!(state.revision());
            write_stdout(|out| {
                if json_output {
                    writeln!(out, "{view}")
                } else {
                    out.write_all(render(&view).as_bytes())
                }
            })
        }
        "log" => print_log(&load()?.ledger, json_output),
        "op" | "apply" => {
            if !matches!(by.as_str(), "you" | "agent" | "model") {
                return Err("--by must be you, agent, or model".into());
            }
            let single = mode == "op";
            let operations = if single {
                vec![operation_event(operation.as_deref().unwrap(), fields)?]
            } else {
                if note.is_none() {
                    return Err("tree apply requires --note TEXT".into());
                }
                serde_json::from_reader::<_, Vec<Value>>(io::stdin().lock()).map_err(|error| {
                    format!("tree apply requires a JSON operation array: {error}")
                })?
            };
            let writer = LockedLog::open(&log_path)?;
            let ledger = load()?.ledger;
            let (n, k, prompt_id) = ledger
                .tree_anchor()
                .ok_or("tree operations require at least one exchange")?;
            let mut state = ledger.tree_state();
            let batch = Batch::new(note.as_deref(), &by, n, k, &prompt_id);
            let mut accepted = vec![];
            for (i, operation) in operations.iter().enumerate() {
                let event = batch
                    .event(operation)
                    .and_then(|mut event| {
                        state.prepare_record(&mut event, n)?;
                        Ok(event)
                    })
                    .map_err(|error| format!("op {} ({}): {error}", i + 1, operation["op"]))?;
                accepted.push(event);
            }
            writer.append(&accepted)?;
            drop(writer);
            println!(
                "{}",
                if single {
                    accepted.remove(0)
                } else {
                    json!(accepted)
                }
            );
            Ok(())
        }
        "retract" => {
            let target = match (revoke_batch.as_deref(), revoke_revision) {
                (Some(id), None) => RetractionTarget::Batch(id),
                (None, Some(rev)) => RetractionTarget::Revision(rev),
                _ => {
                    return Err("tree retract requires exactly one of --batch ID or --rev N".into());
                }
            };
            let writer = LockedLog::open(&log_path)?;
            let ledger = load()?.ledger;
            let (n, k, prompt_id) = ledger
                .tree_anchor()
                .ok_or("tree retract requires at least one exchange")?;
            let batch = Batch::new(None, "you", n, k, &prompt_id);
            let records = ledger
                .tree_state()
                .prepare_retraction(&batch.0, n, target)?;
            writer.append(&records)?;
            drop(writer);
            println!("{}", json!(records));
            Ok(())
        }
        _ => Err(USAGE.into()),
    }
}

fn parse_revision(value: &std::ffi::OsStr, flag: &str) -> Result<usize, String> {
    value
        .to_str()
        .and_then(|n| n.parse().ok())
        .ok_or_else(|| format!("{flag} requires an integer revision"))
}

fn operation_event(
    operation: &str,
    fields: HashMap<String, std::ffi::OsString>,
) -> Result<Value, String> {
    let op = match operation {
        "add" => "add-node",
        "rename" => "rename",
        "move" => "move-node",
        "merge" => "merge",
        "remove" => "remove-node",
        "place" => "place",
        "unplace" => "unplace",
        "link" => "link",
        "focus" => "focus",
        other => return Err(format!("unknown tree operation {other:?}")),
    };
    let allowed: &[&str] = match op {
        "add-node" => &["id", "label", "parent"],
        "rename" => &["id", "label"],
        "move-node" => &["id", "parent"],
        "merge" => &["from", "into"],
        "remove-node" => &["id"],
        "place" | "unplace" => &["member", "node"],
        "link" => &["node", "other"],
        "focus" => &["nodes"],
        _ => unreachable!(),
    };
    let mut event = json!({"op":op});
    for (field, value) in fields {
        if !allowed.contains(&field.as_str()) {
            return Err(format!("--{field} is not used by tree {operation}"));
        }
        let value = value
            .into_string()
            .map_err(|_| "tree operation values must be UTF-8")?;
        if field == "nodes" {
            event["nodes"] = Value::Array(
                value
                    .split(',')
                    .filter(|node| !node.is_empty())
                    .map(|node| json!(node))
                    .collect(),
            );
        } else {
            event[&field] = json!(value);
        }
    }
    Ok(event)
}

struct Batch(Value);

impl Batch {
    fn new(note: Option<&str>, by: &str, n: usize, k: usize, prompt_id: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let mut base = json!({
            "v":3,"kind":"tree","by":by,"at":{"n":n,"k":k,"promptId":prompt_id},
            "ts":crate::amend::timestamp(),"batch":{"id":format!("{nanos:x}-{:x}", std::process::id())}
        });
        if let Some(note) = note {
            base["batch"]["note"] = json!(note);
        }
        Self(base)
    }

    fn event(&self, operation: &Value) -> Result<Value, String> {
        if !operation.is_object() {
            return Err("each tree operation must be a JSON object".into());
        }
        let op = operation["op"]
            .as_str()
            .ok_or("tree operation requires op")?;
        let (canonical, fields): (&str, &[&str]) = match op {
            "add" | "add-node" => ("add-node", &["id", "label", "parent"]),
            "rename" => (op, &["id", "label"]),
            "move" | "move-node" => ("move-node", &["id", "parent"]),
            "merge" => (op, &["from", "into"]),
            "remove" | "remove-node" => ("remove-node", &["id"]),
            "place" | "unplace" => (op, &["member", "node"]),
            "link" => (op, &["node", "other"]),
            "focus" => (op, &["nodes"]),
            _ => return Err(format!("unknown tree operation {op:?}")),
        };
        let mut event = self.0.clone();
        event["op"] = json!(canonical);
        for &field in fields {
            if let Some(value) = operation.get(field) {
                event[field] = value.clone();
            }
        }
        Ok(event)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BatchSummary<'a> {
    id: &'a str,
    first_revision: usize,
    last_revision: usize,
    ts: Option<&'a str>,
    by: Option<&'a str>,
    placer: Option<&'a str>,
    note: Option<&'a str>,
    op_counts: BTreeMap<&'a str, usize>,
    retracted: bool,
    retracted_count: usize,
    retracts: Option<&'a str>,
}

fn print_log(ledger: &agent_ledger::Ledger, json_output: bool) -> Result<(), String> {
    let state = ledger.tree_state();
    let retracted = state.retracted_revisions();
    let mut batches = Vec::<BatchSummary>::new();
    for (index, event) in ledger.tree_events().iter().enumerate() {
        let revision = index + 1;
        let id = state
            .batch_id_at(revision)
            .expect("ledger tree record has revision");
        if batches.last().is_none_or(|batch| batch.id != id) {
            batches.push(BatchSummary {
                id,
                first_revision: revision,
                last_revision: revision,
                ts: event["ts"].as_str(),
                by: event["by"].as_str(),
                placer: event["placer"].as_str(),
                note: event["batch"]["note"].as_str(),
                op_counts: BTreeMap::new(),
                retracted: false,
                retracted_count: 0,
                retracts: event["retracts"].as_str(),
            });
        }
        let batch = batches.last_mut().unwrap();
        batch.last_revision = revision;
        batch.retracted_count += usize::from(retracted.contains(&revision));
        batch.retracted = batch.retracted_count == revision - batch.first_revision + 1;
        *batch
            .op_counts
            .entry(event["op"].as_str().unwrap_or("unknown"))
            .or_default() += 1;
    }
    write_stdout(|out| {
        if json_output {
            return writeln!(out, "{}", json!(batches));
        }
        for batch in batches {
            let counts = batch
                .op_counts
                .iter()
                .map(|(op, count)| format!("{op}×{count}"))
                .collect::<Vec<_>>()
                .join(", ");
            write!(
                out,
                "{}–{}  {}  {}  {}  {counts}",
                batch.first_revision,
                batch.last_revision,
                batch.id,
                batch.ts.unwrap_or("-"),
                batch.by.unwrap_or("-")
            )?;
            if let Some(placer) = batch.placer {
                write!(out, "  placer={placer:?}")?;
            }
            if let Some(note) = batch.note {
                write!(out, "  note={note:?}")?;
            }
            if let Some(target) = batch.retracts {
                write!(out, "  retracts={target}")?;
            }
            if batch.retracted {
                write!(out, "  [retracted]")?;
            } else if batch.retracted_count != 0 {
                write!(out, "  [{} retracted]", batch.retracted_count)?;
            }
            writeln!(out)?;
        }
        Ok(())
    })
}

fn write_stdout(
    write: impl FnOnce(&mut io::StdoutLock<'_>) -> io::Result<()>,
) -> Result<(), String> {
    let mut out = io::stdout().lock();
    match write(&mut out).and_then(|()| out.flush()) {
        Err(error) if error.kind() != io::ErrorKind::BrokenPipe => Err(error.to_string()),
        _ => Ok(()),
    }
}

fn render(view: &Value) -> String {
    let mut lines = vec![];
    for node in view["tree"].as_array().into_iter().flatten() {
        let depth = node["depth"].as_u64().unwrap_or(1) as usize;
        let signals = &node["signals"];
        lines.push(format!(
            "{}- {} [{}] ↩ {} ◐ {} blocking {}",
            "  ".repeat(depth.saturating_sub(1)),
            node["label"].as_str().unwrap_or(""),
            node["id"].as_str().unwrap_or(""),
            signals["waiting"].as_u64().unwrap_or(0),
            signals["owed"].as_u64().unwrap_or(0),
            signals["blocking"].as_u64().unwrap_or(0)
        ));
    }
    let untagged = &view["untagged"];
    lines.push(format!(
        "Untagged at root: {} exchanges, {} items",
        untagged["exchanges"].as_u64().unwrap_or(0),
        untagged["items"].as_u64().unwrap_or(0)
    ));
    if let Some(nodes) = view["focus"]["nodes"]
        .as_array()
        .filter(|nodes| !nodes.is_empty())
    {
        lines.push(format!(
            "Focus: {}",
            nodes
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(", ")
        ));
    } else if let Some(nodes) = view["suggestedFocus"]["nodes"].as_array() {
        lines.push(format!(
            "Suggested focus: {}",
            nodes
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }
    if lines.is_empty() {
        "No topic nodes.\n".into()
    } else {
        format!("{}\n", lines.join("\n"))
    }
}

const USAGE: &str = "usage: agent-ledger tree <session> [view] [--at REV] [--json] [--log PATH]\n       agent-ledger tree <session> op <add|rename|move|merge|remove|place|unplace|link|focus> [--field VALUE]… [--by you|agent|model] [--note TEXT] [--log PATH]\n       agent-ledger tree <session> apply --note TEXT [--by you|agent|model] < ops.json\n       agent-ledger tree <session> retract (--batch ID | --rev REV)\n       agent-ledger tree <session> log [--json]";
