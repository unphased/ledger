use agent_ledger::default_log_path;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    env, fs,
    fs::OpenOptions,
    io::Write,
    path::PathBuf,
    process::{Command, Stdio},
};

pub fn run() -> Result<(), String> {
    let mut args = env::args_os().skip(2);
    let input = args.next().ok_or(USAGE)?;
    let transcript = crate::lineage::resolve(&PathBuf::from(input))?;
    let mut args: Vec<_> = args.collect();
    let mode = if args.first().is_some_and(|arg| arg == "op" || arg == "auto") {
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
    let (mut log_path, mut by, mut command, mut axis) = (None, "you".to_owned(), None, None);
    let (mut json_output, mut dry_run) = (false, false);
    while let Some(arg) = args.first() {
        let key = arg.to_string_lossy().into_owned();
        args.remove(0);
        if !key.starts_with("--") {
            return Err(format!("unexpected tree argument {key:?}"));
        }
        let value = if key == "--json" && mode == "view" {
            json_output = true;
            continue;
        } else if key == "--dry-run" && mode == "auto" {
            dry_run = true;
            continue;
        } else {
            args.first()
                .ok_or_else(|| format!("{key} requires a value"))?
                .to_owned()
        };
        args.remove(0);
        match key.as_str() {
            "--log" => log_path = Some(PathBuf::from(value)),
            "--by" if mode == "op" => by = value.into_string().map_err(|_| "--by must be UTF-8")?,
            "--command" if mode == "auto" => {
                command = Some(value.into_string().map_err(|_| "--command must be UTF-8")?)
            }
            "--axis" if mode == "auto" => {
                axis = Some(value.into_string().map_err(|_| "--axis must be UTF-8")?)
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

    let log_path = log_path.unwrap_or_else(|| default_log_path(&transcript.session_id));
    let loaded = crate::lineage::load(&transcript, Some(log_path.clone()))?;
    let ledger = &loaded.ledger;
    let path = transcript.path.to_string_lossy();
    match mode.as_str() {
        "view" => {
            let state = ledger.tree_state();
            let view = ledger.tree_snapshot(&state);
            if json_output {
                println!("{}", view);
            } else {
                print!("{}", render(&view));
            }
            Ok(())
        }
        "op" => {
            if !matches!(by.as_str(), "you" | "agent" | "model") {
                return Err("--by must be you, agent, or model".into());
            }
            let (n, k, prompt_id) = ledger
                .tree_anchor()
                .ok_or("tree operations require at least one exchange")?;
            let event =
                operation_event(operation.as_deref().unwrap(), fields, by, n, k, &prompt_id)?;
            let mut state = ledger.tree_state();
            state.apply_event(&event, n)?;
            append_records(&log_path, &event.to_string())?;
            println!("{}", event);
            Ok(())
        }
        "auto" => {
            let (n, k, prompt_id) = ledger
                .tree_anchor()
                .ok_or("tree auto requires at least one exchange")?;
            auto(
                ledger,
                &transcript.session_id,
                &path,
                &log_path,
                command.as_deref(),
                axis.as_deref(),
                dry_run,
                n,
                k,
                &prompt_id,
            )
        }
        _ => Err(USAGE.into()),
    }
}

fn operation_event(
    operation: &str,
    fields: HashMap<String, std::ffi::OsString>,
    by: String,
    n: usize,
    k: usize,
    prompt_id: &str,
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
    let mut event = json!({
        "v":2,
        "kind":"tree",
        "op":op,
        "by":by,
        "at":{"n":n,"k":k,"promptId":prompt_id}
    });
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

fn auto(
    ledger: &agent_ledger::Ledger,
    session_id: &str,
    transcript: &str,
    log_path: &PathBuf,
    command: Option<&str>,
    axis: Option<&str>,
    dry_run: bool,
    n: usize,
    k: usize,
    prompt_id: &str,
) -> Result<(), String> {
    let snapshot = ledger.snapshot(session_id, transcript);
    let latest_model_n = latest_model_exchange(
        &read_log(log_path)?,
        snapshot["exchanges"].as_array().unwrap(),
    );
    let prompt = model_prompt(&snapshot, latest_model_n, axis);
    let command = command
        .map(str::to_owned)
        .or_else(|| env::var("AGENT_LEDGER_MODEL_COMMAND").ok())
        .unwrap_or_else(|| "claude -p --model haiku".into());
    let words = split_command(&command)?;
    let output = Command::new(&words[0])
        .args(&words[1..])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .and_then(|mut child| {
            // A command may answer without reading the prompt; its exit status and output decide.
            match child.stdin.take().unwrap().write_all(prompt.as_bytes()) {
                Err(error) if error.kind() != std::io::ErrorKind::BrokenPipe => return Err(error),
                _ => {}
            }
            child.wait_with_output()
        })
        .map_err(|error| format!("model command {command:?}: {error}"))?;
    if !output.status.success() {
        return Err(format!(
            "model command failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    let response = parse_operation_array(&String::from_utf8_lossy(&output.stdout))
        .map_err(|error| format!("model command must return a JSON operation array: {error}"))?;
    let operations = response
        .as_array()
        .or_else(|| response["operations"].as_array())
        .ok_or("model command must return a JSON array or {\"operations\":[…]}")?;

    let mut state = ledger.tree_state();
    let mut accepted = vec![];
    let mut rejected = vec![];
    for operation in operations {
        match model_event(operation, n, k, prompt_id) {
            Ok(event) => match state.apply_event(&event, n) {
                Ok(()) => accepted.push(event),
                Err(error) => rejected.push(json!({"operation":operation,"error":error})),
            },
            Err(error) => rejected.push(json!({"operation":operation,"error":error})),
        }
    }
    if dry_run {
        println!(
            "{}",
            json!({"dryRun":true,"accepted":accepted,"rejected":rejected})
        );
    } else {
        if !accepted.is_empty() {
            append_records(
                log_path,
                &accepted
                    .iter()
                    .map(Value::to_string)
                    .collect::<Vec<_>>()
                    .join("\n"),
            )?;
        }
        println!(
            "{}",
            json!({"dryRun":false,"accepted":accepted,"rejected":rejected})
        );
    }
    Ok(())
}

fn model_event(operation: &Value, n: usize, k: usize, prompt_id: &str) -> Result<Value, String> {
    let mut event = operation
        .as_object()
        .cloned()
        .map(Value::Object)
        .ok_or("each model operation must be a JSON object")?;
    let op = event["op"]
        .as_str()
        .ok_or("model operation requires op")?
        .to_owned();
    let canonical = match op.as_str() {
        "add" | "add-node" => "add-node",
        "rename" => "rename",
        "move" | "move-node" => "move-node",
        "merge" => "merge",
        "remove" | "remove-node" => "remove-node",
        "place" | "unplace" | "link" | "focus" => op.as_str(),
        _ => return Err(format!("unknown model tree operation {op:?}")),
    };
    event["v"] = json!(2);
    event["kind"] = json!("tree");
    event["op"] = json!(canonical);
    event["by"] = json!("model");
    event["at"] = json!({"n":n,"k":k,"promptId":prompt_id});
    Ok(event)
}

fn model_prompt(snapshot: &Value, latest_model_n: usize, axis: Option<&str>) -> String {
    let unplaced_exchanges: Vec<_> = snapshot["exchanges"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|exchange| {
            exchange["nodes"].as_array().is_none_or(Vec::is_empty)
                || exchange["n"].as_u64().unwrap_or(0) as usize > latest_model_n
        })
        .map(|exchange| {
            json!({
                "member":format!("x:{}",exchange["promptId"].as_str().unwrap_or("")),
                "kind":"exchange",
                "n":exchange["n"],
                "gist":exchange["gist"],
                "prompt":exchange["prompt"]
            })
        })
        .collect();
    let unplaced_items: Vec<_> = snapshot["items"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|item| {
            item["nodes"].as_array().is_none_or(Vec::is_empty)
                || item["n"].as_u64().unwrap_or(0) as usize > latest_model_n
        })
        .map(|item| {
            json!({
                "member":item["id"],
                "kind":"item",
                "n":item["n"],
                "on":item["on"],
                "text":item["text"]
            })
        })
        .collect();
    let placed_exchanges: Vec<_> = snapshot["exchanges"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|exchange| {
            exchange["nodes"]
                .as_array()
                .is_some_and(|nodes| !nodes.is_empty())
        })
        .map(|exchange| {
            json!({
                "member":format!("x:{}",exchange["promptId"].as_str().unwrap_or("")),
                "nodes":exchange["nodes"],
                "n":exchange["n"],
                "gist":exchange["gist"],
                "prompt":exchange["prompt"]
            })
        })
        .collect();
    let placed_items: Vec<_> = snapshot["items"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|item| {
            item["nodes"]
                .as_array()
                .is_some_and(|nodes| !nodes.is_empty())
        })
        .map(|item| {
            json!({
                "member":item["id"],
                "nodes":item["nodes"],
                "n":item["n"],
                "on":item["on"],
                "text":item["text"]
            })
        })
        .collect();
    let context = json!({
        "tree":snapshot["tree"],
        "links":snapshot["links"],
        "focus":snapshot["focus"],
        "suggestedFocus":snapshot["suggestedFocus"],
        "placedMembers":{"exchanges":placed_exchanges,"items":placed_items},
        "members":{"exchanges":unplaced_exchanges,"items":unplaced_items}
    });
    format!(
        "Propose a small incremental topic-tree diff. Return only a JSON array of operations. Use existing ids exactly; add-node ids must be stable lowercase kebab-case. Operations: add {{op,id,label,parent?}}, rename {{op,id,label}}, move {{op,id,parent?}}, merge {{op,from,into}}, remove {{op,id}}, place {{op,member,node}}, unplace {{op,member,node}}, link {{op,node,other}}. Do not emit focus. Exchanges use x:<promptId>; items use their id.\nRegroup axis: {}\nCurrent state and eligible unplaced/new members:\n{}\n",
        axis.unwrap_or("incrementally classify new and unplaced members"),
        serde_json::to_string_pretty(&context).unwrap()
    )
}

fn split_command(command: &str) -> Result<Vec<String>, String> {
    let mut words = vec![];
    let mut word = String::new();
    let mut quote = None;
    let mut escaped = false;
    let mut started = false;
    for character in command.chars() {
        if escaped {
            word.push(character);
            escaped = false;
            started = true;
            continue;
        }
        match quote {
            Some('\'') if character == '\'' => quote = None,
            Some('\'') => word.push(character),
            Some('"') if character == '"' => quote = None,
            Some('"') if character == '\\' => escaped = true,
            Some('"') => word.push(character),
            None if character == '\'' || character == '"' => {
                quote = Some(character);
                started = true;
            }
            None if character == '\\' => {
                escaped = true;
                started = true;
            }
            None if character.is_whitespace() => {
                if started {
                    words.push(std::mem::take(&mut word));
                    started = false;
                }
            }
            None => {
                word.push(character);
                started = true;
            }
            Some(_) => unreachable!("only single and double quotes are opened"),
        }
    }
    if escaped {
        return Err("model command ends with an incomplete escape".into());
    }
    if quote.is_some() {
        return Err("model command has an unmatched quote".into());
    }
    if started {
        words.push(word);
    }
    if words.is_empty() {
        return Err("model command cannot be empty".into());
    }
    Ok(words)
}

fn latest_model_exchange(log: &str, exchanges: &[Value]) -> usize {
    let prompt_numbers: HashMap<_, _> = exchanges
        .iter()
        .enumerate()
        .filter_map(|(index, exchange)| exchange["promptId"].as_str().map(|id| (id, index + 1)))
        .collect();
    log.lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|event| event["v"] == 2 && event["kind"] == "tree" && event["by"] == "model")
        .map(|event| {
            event["at"]["promptId"]
                .as_str()
                .and_then(|id| prompt_numbers.get(id).copied())
                .unwrap_or_else(|| event["at"]["n"].as_u64().unwrap_or(0) as usize)
        })
        .max()
        .unwrap_or(0)
}

fn read_log(path: &PathBuf) -> Result<String, String> {
    match fs::read_to_string(path) {
        Ok(log) => Ok(log),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(error) => Err(format!("{}: {error}", path.display())),
    }
}

fn append_records(path: &PathBuf, records: &str) -> Result<(), String> {
    let old = read_log(path)?;
    let mut bytes = Vec::new();
    if !old.is_empty() && !old.ends_with('\n') {
        bytes.push(b'\n');
    }
    bytes.extend_from_slice(records.as_bytes());
    bytes.push(b'\n');
    if let Some(parent) = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
    {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let mut options = OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(path)
        .map_err(|error| format!("{}: {error}", path.display()))?;
    let written = file.write(&bytes).map_err(|error| error.to_string())?;
    if written != bytes.len() {
        return Err("short append write".into());
    }
    Ok(())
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

#[cfg(test)]
mod tests {
    use super::split_command;

    #[test]
    fn command_arguments_support_quotes_without_shell_expansion() {
        assert_eq!(
            split_command("'/path with spaces/model' --flag \"two words\"").unwrap(),
            ["/path with spaces/model", "--flag", "two words"]
        );
        assert!(split_command("model 'unclosed").is_err());
    }
}

const USAGE: &str = "usage: agent-ledger tree <session> [--json] [--log PATH]\n       agent-ledger tree <session> op <add|rename|move|merge|remove|place|unplace|link|focus> [--field VALUE]… [--by you|agent|model] [--log PATH]\n       agent-ledger tree <session> auto [--command CMD] [--axis TEXT] [--dry-run] [--log PATH]";

/// Models often fence their JSON or add a sentence around it: take the outermost array.
fn parse_operation_array(text: &str) -> Result<Value, serde_json::Error> {
    serde_json::from_str(text.trim()).or_else(|error| match (text.find('['), text.rfind(']')) {
        (Some(start), Some(end)) if start < end => serde_json::from_str(&text[start..=end]),
        _ => Err(error),
    })
}
