use crate::{
    amend::{LockedLog, audit_batch},
    lineage, write_stdout,
};
use agent_ledger::{Ledger, ThreadTarget, default_log_path};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    env,
    io::Write,
    path::PathBuf,
};

const USAGE: &str = "usage: agent-ledger threads <session> relabel --from N --to M --label TEXT [--note TEXT] [--by you|agent|model] [--log PATH]\n       agent-ledger threads <session> retract --batch ID [--log PATH]\n       agent-ledger threads <session> log [--json] [--log PATH]";

pub fn run() -> Result<(), String> {
    let mut args = env::args_os().skip(2);
    let input = PathBuf::from(args.next().ok_or(USAGE)?);
    let mode = args.next().ok_or(USAGE)?;
    let allowed: &[&str] = match mode.to_str() {
        Some("relabel") => &["--from", "--to", "--label", "--note", "--by"],
        Some("retract") => &["--batch"],
        Some("log") => &[],
        _ => return Err(USAGE.into()),
    };
    let mut options = HashMap::new();
    let mut log_path = None;
    let mut json_output = false;
    while let Some(flag) = args.next() {
        let flag = flag.into_string().map_err(|_| USAGE)?;
        if mode == "log" && flag == "--json" && !json_output {
            json_output = true;
            continue;
        }
        if flag == "--log" && log_path.is_none() {
            log_path = Some(PathBuf::from(args.next().ok_or("--log requires a path")?));
            continue;
        }
        if !allowed.contains(&flag.as_str()) || options.contains_key(&flag) {
            return Err(format!("unknown or repeated threads option: {flag}"));
        }
        let value = args
            .next()
            .and_then(|value| value.into_string().ok())
            .ok_or_else(|| format!("{flag} requires a UTF-8 value"))?;
        options.insert(flag, value);
    }
    let transcript = lineage::resolve(&input)?;
    let log_path = log_path.unwrap_or_else(|| default_log_path(&transcript.session_id));
    if mode == "log" {
        return print_log(
            &lineage::load(&transcript, Some(log_path))?.ledger,
            json_output,
        );
    }
    let writer = LockedLog::open(&log_path)?;
    let ledger = lineage::load(&transcript, Some(log_path.clone()))?.ledger;
    let records = if mode == "relabel" {
        relabel(&ledger, &options)?
    } else {
        retract(
            &ledger,
            options
                .get("--batch")
                .ok_or("retract requires --batch ID")?,
        )?
    };
    writer.append(&records)?;
    drop(writer);
    write_stdout(|out| writeln!(out, "{}", records[0]["batch"]["id"].as_str().unwrap()))
}

fn relabel(ledger: &Ledger, options: &HashMap<String, String>) -> Result<Vec<Value>, String> {
    let exchange = |flag| {
        options
            .get(flag)
            .and_then(|n| n.parse::<usize>().ok())
            .filter(|n| *n > 0)
            .ok_or_else(|| format!("{flag} requires a positive exchange number"))
    };
    let from = exchange("--from")?;
    let to = exchange("--to")?;
    if from > to {
        return Err("--from must be at or before --to".into());
    }
    let label = options
        .get("--label")
        .filter(|label| !label.trim().is_empty())
        .ok_or("--label requires a non-empty label")?;
    let by = options.get("--by").map_or("you", String::as_str);
    if !matches!(by, "you" | "agent" | "model") {
        return Err("--by must be you, agent, or model".into());
    }

    if ledger.thread_target(to).is_none() {
        return Err(format!("exchange #{to} is out of range"));
    }
    let batch = audit_batch("amend", options.get("--note").map(String::as_str), by);
    let mut records = Vec::new();
    let mut skipped = Vec::new();
    for n in from..=to {
        let target = ledger.thread_target(n).unwrap();
        if by == "model" && target.pinned {
            skipped.push(format!("#{n}"));
            continue;
        }
        records.push(thread_record(&batch, target, json!(label)));
    }
    if !skipped.is_empty() {
        eprintln!("skipped you-pinned exchanges: {}", skipped.join(", "));
    }
    if records.is_empty() {
        return Err("all exchanges in the range are pinned".into());
    }
    Ok(records)
}

fn thread_record(batch: &Value, target: ThreadTarget<'_>, thread: Value) -> Value {
    let mut record = batch.clone();
    record["at"] = target.at;
    record["thread"] = thread;
    record["undo"] = json!({"thread":target.prior.map(|(label, _)| label)});
    if let Some((_, by)) = target.prior {
        record["undoThreadBy"] = json!(by);
    }
    record
}

struct Batch<'a> {
    id: String,
    first: &'a Value,
    writes: BTreeMap<usize, &'a Value>,
    retracted: bool,
}

impl Batch<'_> {
    fn range(&self) -> (usize, usize) {
        (
            *self.writes.first_key_value().unwrap().0,
            *self.writes.last_key_value().unwrap().0,
        )
    }

    fn label(&self) -> Option<&Value> {
        let label = &self.first["thread"];
        self.writes
            .values()
            .all(|record| &record["thread"] == label)
            .then_some(label)
    }

    fn retracts(&self) -> Option<&str> {
        (self.first["v"] == 3)
            .then(|| self.first["retracts"].as_str())
            .flatten()
    }
}

fn batches(ledger: &Ledger, start: usize) -> Vec<Batch<'_>> {
    let mut batches = Vec::<Batch>::new();
    for (offset, n, record) in ledger.thread_amends(start) {
        let explicit_id = record["batch"]["id"]
            .as_str()
            .filter(|id| record["v"] == 3 && !id.is_empty() && !id.starts_with("legacy:"));
        if let Some(last) = batches
            .last_mut()
            .filter(|last| explicit_id == Some(last.id.as_str()))
        {
            last.writes.insert(n, record);
        } else {
            batches.push(Batch {
                id: explicit_id.map_or_else(|| format!("legacy:{}", offset + 1), str::to_owned),
                first: record,
                writes: BTreeMap::from([(n, record)]),
                retracted: false,
            });
        }
    }
    let mut disabled = HashSet::new();
    for batch in batches.iter_mut().rev() {
        batch.retracted = disabled.contains(&batch.id);
        if !batch.retracted
            && let Some(id) = batch.retracts()
        {
            disabled.insert(id.to_owned());
        }
    }
    batches
}

fn print_log(ledger: &Ledger, json_output: bool) -> Result<(), String> {
    let batches = batches(ledger, 0);
    write_stdout(|out| {
        if json_output {
            let summaries: Vec<_> = batches
                .iter()
                .map(|batch| {
                    let (from, to) = batch.range();
                    let mut summary = json!({
                        "id":batch.id,"ts":batch.first["ts"],"by":batch.first["by"],
                        "note":batch.first["batch"]["note"],"from":from,"to":to,
                        "exchanges":batch.writes.keys().collect::<Vec<_>>(),"label":batch.label(),
                        "retracted":batch.retracted,"retracts":batch.retracts()
                    });
                    if batch.label().is_none() {
                        summary["labels"] = labels(batch);
                    }
                    summary
                })
                .collect();
            return writeln!(out, "{}", json!(summaries));
        }
        for batch in &batches {
            let (from, to) = batch.range();
            let label = batch.label().map_or_else(|| labels(batch), Value::clone);
            write!(
                out,
                "#{from}–{to}  {}  {}  {}  {label}",
                batch.id,
                batch.first["ts"].as_str().unwrap_or("-"),
                batch.first["by"].as_str().unwrap_or("-")
            )?;
            if let Some(note) = batch.first["batch"]["note"].as_str() {
                write!(out, "  note={note:?}")?;
            }
            if let Some(id) = batch.retracts() {
                write!(out, "  retracts={id}")?;
            }
            if batch.retracted {
                write!(out, "  [retracted]")?;
            }
            writeln!(out)?;
        }
        Ok(())
    })
}

fn labels(batch: &Batch<'_>) -> Value {
    Value::Object(
        batch
            .writes
            .iter()
            .map(|(n, record)| (n.to_string(), record["thread"].clone()))
            .collect(),
    )
}

pub fn relabel_lines(ledger: &Ledger, start: usize) -> Vec<String> {
    if start >= ledger.amends().len() {
        return vec![];
    }
    batches(ledger, start)
        .into_iter()
        .filter_map(|batch| {
            if batch.id.starts_with("legacy:") || batch.retracts().is_some() {
                return None;
            }
            let label = batch.label()?.as_str()?;
            let (from, to) = batch.range();
            let suffix = if batch.first["by"] == "you" {
                " (by you)"
            } else {
                ""
            };
            Some(format!("≡ threads #{from}–{to} → {}{suffix}", json!(label)))
        })
        .collect()
}

fn retract(ledger: &Ledger, id: &str) -> Result<Vec<Value>, String> {
    let batches = batches(ledger, 0);
    let (index, target) = batches
        .iter()
        .enumerate()
        .find(|(_, batch)| batch.id == id)
        .ok_or_else(|| format!("unknown thread batch {id:?}"))?;
    if target.retracted {
        return Err(format!("thread batch {id:?} is already retracted"));
    }
    if id.starts_with("legacy:")
        || target.writes.values().any(|event| {
            !event["undo"]
                .get("thread")
                .is_some_and(|label| label.is_string() || label.is_null())
        })
    {
        return Err(format!("thread batch {id:?} has no undo"));
    }
    let conflicts: Vec<_> = batches[index + 1..]
        .iter()
        .filter(|later| {
            !later.retracted && later.writes.keys().any(|n| target.writes.contains_key(n))
        })
        .map(|batch| batch.id.as_str())
        .collect();
    if !conflicts.is_empty() {
        return Err(format!(
            "conflicting thread batches: {}",
            conflicts.join(", ")
        ));
    }
    let mut batch = audit_batch("amend", None, "you");
    batch["retracts"] = json!(id);
    Ok(target
        .writes
        .iter()
        .map(|(&n, event)| {
            let mut record = thread_record(
                &batch,
                ledger.thread_target(n).unwrap(),
                event["undo"]["thread"].clone(),
            );
            if record["thread"].is_string() {
                record["threadBy"] = json!(event["undoThreadBy"].as_str().unwrap_or("agent"));
            }
            record
        })
        .collect())
}
