use agent_ledger::default_log_path;
use serde_json::json;
use std::{env, path::PathBuf};

/// `anchor <transcript> --item ID --event N[·K] (--at TEXT | --line L | --clear) [--by …] [--log PATH]`
pub fn run() -> Result<(), String> {
    let mut args = env::args_os().skip(2);
    let mut transcript = None;
    let (mut log_path, mut item, mut event, mut at) = (None, None, None, None);
    let (mut line, mut clear, mut by) = (None, false, "you".to_owned());
    while let Some(arg) = args.next() {
        let name = arg.to_string_lossy().into_owned();
        match name.as_str() {
            "--clear" => clear = true,
            "--log" | "--item" | "--event" | "--at" | "--line" | "--by" => {
                let value = args
                    .next()
                    .ok_or_else(|| format!("{name} requires a value"))?;
                if name == "--log" {
                    log_path = Some(PathBuf::from(value));
                    continue;
                }
                let value = value
                    .into_string()
                    .map_err(|_| "anchor values must be UTF-8")?;
                match name.as_str() {
                    "--item" => item = Some(value),
                    "--event" => event = Some(value),
                    "--at" => at = Some(value),
                    "--by" => by = value,
                    _ => {
                        line = Some(
                            value
                                .parse::<usize>()
                                .map_err(|_| "--line requires a zero-based line number")?,
                        )
                    }
                }
            }
            _ if name.starts_with('-') => return Err(format!("unknown anchor option: {name}")),
            _ if transcript.replace(PathBuf::from(arg)).is_some() => {
                return Err("anchor takes one transcript path".into());
            }
            _ => {}
        }
    }
    if !matches!(by.as_str(), "you" | "agent") {
        return Err("--by must be you or agent".into());
    }
    let item = item
        .filter(|id| !id.is_empty())
        .ok_or("--item is required")?;
    let event = event.ok_or("--event N[·K] is required")?;
    let (n, k) = event
        .split_once('·')
        .map_or((event.as_str(), None), |(n, k)| (n, Some(k)));
    let bad = "--event requires N[·K]";
    let n = n.parse::<usize>().map_err(|_| bad)?;
    let k = k.map(|k| k.parse::<usize>().map_err(|_| bad)).transpose()?;
    let transcript =
        crate::lineage::resolve(&transcript.ok_or("anchor requires a transcript path")?)?;
    let sid = &transcript.session_id;
    let log_path = log_path.unwrap_or_else(|| default_log_path(sid));
    let loaded = crate::lineage::load(&transcript, Some(log_path.clone()))?;
    let (n, k) = loaded
        .ledger
        .validate_anchor(&item, n, k, at.as_deref(), line, clear)?;
    let snapshot = loaded
        .ledger
        .snapshot_without_view_models(sid, &transcript.path.to_string_lossy());
    let mut record = json!({
        "v":2,"kind":"anchor","by":by,
        "target":{"id":item,"n":n,"k":k,"promptId":snapshot["exchanges"][n - 1]["promptId"]},
        "ts":crate::amend::timestamp(),
    });
    if let Some(at) = at {
        record["at"] = json!(at);
    } else if let Some(line) = line {
        record["line"] = json!(line);
    } else {
        record["clear"] = json!(true);
    }
    crate::amend::append_record(&log_path, &record)
}
