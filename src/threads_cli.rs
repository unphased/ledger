use crate::{
    amend::{LockedLog, audit_batch},
    lineage,
};
use agent_ledger::default_log_path;
use serde_json::json;
use std::{collections::HashMap, env, path::PathBuf};

const USAGE: &str = "usage: agent-ledger threads <session> relabel --from N --to M --label TEXT [--note TEXT] [--by you|agent|model] [--log PATH]";

pub fn run() -> Result<(), String> {
    let mut args = env::args_os().skip(2);
    let input = PathBuf::from(args.next().ok_or(USAGE)?);
    let mode = args.next().ok_or(USAGE)?;
    let allowed: &[&str] = match mode.to_str() {
        Some("relabel") => &["--from", "--to", "--label", "--note", "--by"],
        _ => return Err(USAGE.into()),
    };
    let mut options = HashMap::new();
    let mut log_path = None;
    while let Some(flag) = args.next() {
        let flag = flag.into_string().map_err(|_| USAGE)?;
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

    let transcript = lineage::resolve(&input)?;
    let log_path = log_path.unwrap_or_else(|| default_log_path(&transcript.session_id));
    let writer = LockedLog::open(&log_path)?;
    let ledger = lineage::load(&transcript, Some(log_path.clone()))?.ledger;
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
        let mut record = batch.clone();
        record["at"] = target.at;
        record["thread"] = json!(label);
        record["undo"] = json!({"thread":target.prior.map(|(label, _)| label)});
        records.push(record);
    }
    if !skipped.is_empty() {
        eprintln!("skipped you-pinned exchanges: {}", skipped.join(", "));
    }
    if records.is_empty() {
        return Err("all exchanges in the range are pinned".into());
    }
    writer.append(&records)?;
    println!("{}", batch["batch"]["id"].as_str().unwrap());
    Ok(())
}
