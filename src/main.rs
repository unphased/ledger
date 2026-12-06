use agent_ledger::{AccessMode, ExchangePart, Ledger, default_log_path};
use std::{
    env,
    ffi::{OsStr, OsString},
    io::{self, Read, Write},
    path::PathBuf,
};

mod amend;
mod anchor;
mod cache;
mod diagram;
mod images;
mod lineage;
mod receipt;
mod table;
mod threads_cli;
mod tree_cli;

const USAGE: &str = "usage: agent-ledger tree <session> [view] [--at REV] [--json] [--log PATH]\n       agent-ledger tree <session> op <add|rename|move|merge|remove|place|unplace|link|focus> [--field VALUE]… [--by you|agent|model] [--note TEXT]\n       agent-ledger tree <session> apply --note TEXT [--by you|agent|model] < ops.json\n       agent-ledger tree <session> retract (--batch ID | --rev REV)\n       agent-ledger tree <session> log [--json]\n       agent-ledger show <transcript> [--json] [--log PATH]\n       agent-ledger exchange <transcript> <n> [--turn k] [--part prompt|reply] [--json] [--log PATH]\n       agent-ledger exchange <transcript> N·K [N·K]… --json [--log PATH]\n       agent-ledger images <transcript> <n> [--turn k] [--log PATH]\n       agent-ledger brief <transcript> [--log PATH]\n       agent-ledger delta <transcript> [--log PATH] [--state PATH] [--dry-run]\n       agent-ledger amend <transcript> [--log PATH] [--by you|agent] [--at N[·K]] [--item id=on[:text]]… [--from id] [--rel split|followup] [--into id] [--gist TEXT] [--thread TEXT] [--title TEXT]\n       agent-ledger anchor <transcript> --item ID --event N[·K] (--at TEXT | --line L | --clear) [--by you|agent] [--log PATH]\n       agent-ledger instruction [--access tool|cli]\n       agent-ledger hook claude-prompt\n       agent-ledger table --width N < table.md\n       agent-ledger diagram [--background CSS] [--theme THEME]";

fn run() -> Result<(), String> {
    let mut args = env::args_os().skip(1);
    let command = args.next().ok_or(USAGE)?;
    if command == "--help" || command == "-h" {
        println!("{USAGE}\n\n{}", threads_cli::USAGE);
        return Ok(());
    }
    if command == "instruction" {
        let access = match args.collect::<Vec<_>>().as_slice() {
            [] => AccessMode::from_env()?.unwrap_or(AccessMode::Tool),
            [flag, value] if flag == "--access" => {
                AccessMode::parse(value.to_str().ok_or("access must be tool or cli")?)?
            }
            _ => return Err("expected instruction [--access tool|cli]".into()),
        };
        return write!(io::stdout().lock(), "{}", access.instruction())
            .map_err(|error| error.to_string());
    }
    if !["show", "exchange", "images", "brief", "delta"]
        .iter()
        .any(|name| command == *name)
    {
        return Err(USAGE.into());
    }
    let mut positional: Vec<OsString> = vec![];
    let (mut json, mut log, mut state, mut dry_run) = (false, None, None, false);
    let mut turn = None;
    let mut part = None;
    while let Some(arg) = args.next() {
        if arg == "--json" && (command == "show" || command == "exchange") {
            json = true;
        } else if arg == "--turn" && (command == "exchange" || command == "images") {
            turn = Some(
                args.next()
                    .and_then(|s| s.to_str().and_then(|s| s.parse::<usize>().ok()))
                    .filter(|&k| k > 0)
                    .ok_or("turn number must be a positive integer")?,
            );
        } else if arg == "--part" && command == "exchange" {
            part = Some(
                match args.next().and_then(|s| s.into_string().ok()).as_deref() {
                    Some("prompt") => ExchangePart::Prompt,
                    Some("reply") => ExchangePart::Reply,
                    _ => return Err("--part must be prompt or reply".into()),
                },
            );
        } else if arg == "--log" {
            log = Some(PathBuf::from(args.next().ok_or("--log requires a path")?));
        } else if arg == "--state" && command == "delta" {
            state = Some(PathBuf::from(args.next().ok_or("--state requires a path")?));
        } else if arg == "--dry-run" && command == "delta" {
            dry_run = true;
        } else if arg.to_string_lossy().starts_with('-') {
            return Err(format!(
                "unknown option: {}\n{USAGE}",
                arg.to_string_lossy()
            ));
        } else {
            positional.push(arg);
        }
    }
    if part.is_some() && turn.is_none() {
        return Err("--part requires --turn".into());
    }
    if json && part.is_some() {
        return Err("--json cannot be combined with --part".into());
    }
    let expected = if command == "exchange" || command == "images" {
        2
    } else {
        1
    };
    // `exchange <t> N·K N·K … --json` answers several turns from one replay.
    let many = command == "exchange"
        && (positional.len() > 2
            || positional
                .get(1)
                .is_some_and(|ref_| ref_.to_string_lossy().contains('·')));
    if many && (!json || turn.is_some()) {
        return Err("several N·K refs need --json and no --turn".into());
    }
    if positional.len() != expected && !(many && positional.len() > 2) {
        return Err(USAGE.into());
    }
    let transcript = lineage::resolve(&PathBuf::from(&positional[0]))?;
    let session_id = &transcript.session_id;
    let state = if command == "delta" {
        Some(match state {
            Some(path) => path,
            None => cache::dir()?.join(format!("{session_id}.delivered.json")),
        })
    } else {
        None
    };
    let _lock = match state.as_ref().filter(|_| !dry_run) {
        Some(path) => Some(receipt::lock(path)?),
        None => None,
    };
    let log = log.unwrap_or_else(|| default_log_path(session_id));
    if command == "images" {
        let n: usize = positional[1]
            .to_str()
            .and_then(|s| s.parse().ok())
            .ok_or("exchange number must be a positive integer")?;
        let loaded = lineage::load(&transcript, Some(log))?;
        let output = images::list(&loaded.ledger, &loaded.source, n, turn)?;
        return writeln!(io::stdout().lock(), "{output}").map_err(|e| e.to_string());
    }
    let ledger = load(&transcript, log)?;
    let path = transcript.path.to_string_lossy();
    if let Some(state) = state {
        return receipt::deliver(&ledger, &path, &state, dry_run, receipt::write_stdout);
    }
    let output = if command == "show" {
        if json {
            serde_json::to_string(&ledger.snapshot(session_id, &path)).map_err(|e| e.to_string())?
        } else {
            ledger.show()
        }
    } else if command == "brief" {
        ledger.brief(&path)
    } else if many {
        let mut selected = vec![];
        for ref_ in &positional[1..] {
            let ref_ = ref_.to_string_lossy();
            let bad = || format!("{ref_}: expected N·K");
            let (n, k) = ref_.split_once('·').ok_or_else(bad)?;
            let n: usize = n.parse().map_err(|_| bad())?;
            let k: usize = k.parse().ok().filter(|&k| k > 0).ok_or_else(bad)?;
            selected.push(
                ledger
                    .exchange_json(n, Some(k))
                    .ok_or_else(|| format!("exchange #{n} or turn #{n}·{k} is out of range"))?,
            );
        }
        serde_json::to_string(&selected).map_err(|error| error.to_string())?
    } else {
        let n: usize = positional[1]
            .to_str()
            .and_then(|s| s.parse().ok())
            .ok_or("exchange number must be a positive integer")?;
        if json {
            let k = turn.unwrap_or(1);
            let selected = ledger.exchange_json(n, turn);
            serde_json::to_string(
                &selected
                    .ok_or_else(|| format!("exchange #{n} or turn #{n}·{k} is out of range"))?,
            )
            .map_err(|error| error.to_string())?
        } else {
            let selected = match (turn, part) {
                (Some(k), Some(part)) => ledger.exchange_turn_part(n, k, part),
                _ => ledger.exchange_turn(n, turn),
            };
            selected.ok_or_else(|| match turn {
                Some(k) => format!("exchange #{n} or turn #{n}·{k} is out of range"),
                None => format!("exchange #{n} is out of range"),
            })?
        }
    };
    let result = writeln!(io::stdout().lock(), "{output}");
    match result {
        Err(e) if e.kind() != io::ErrorKind::BrokenPipe => Err(e.to_string()),
        _ => Ok(()),
    }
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

fn load(transcript: &lineage::Transcript, log_path: PathBuf) -> Result<Ledger, String> {
    Ok(lineage::load(transcript, Some(log_path))?.ledger)
}

fn hook() -> Result<(), String> {
    match env::args_os().skip(2).collect::<Vec<_>>().as_slice() {
        [name] if name == "claude-prompt" => claude_prompt_hook(),
        [name] if name == "claude-session" => claude_session_hook(),
        _ => Err("expected hook claude-prompt or hook claude-session".into()),
    }
}

fn claude_prompt_hook() -> Result<(), String> {
    let mut input = String::new();
    io::stdin()
        .read_to_string(&mut input)
        .map_err(|e| e.to_string())?;
    let transcript = lineage::resolve(&receipt::transcript_path(&input)?)?;
    let sid = &transcript.session_id;
    let state = cache::dir()?.join(format!("{sid}.delivered.json"));
    let _lock = receipt::lock(&state)?;
    let ledger = load(&transcript, default_log_path(sid))?;
    receipt::deliver(
        &ledger,
        &transcript.path.to_string_lossy(),
        &state,
        false,
        receipt::hook_output,
    )
}

fn claude_session_hook() -> Result<(), String> {
    if env::var_os("CLAUDE_CODE_ENTRYPOINT").as_deref() != Some(OsStr::new("claude-desktop"))
        || env::var_os("LEDGER_INSTRUCTION").as_deref() == Some(OsStr::new("shim"))
    {
        return Ok(());
    }

    let mut input = String::new();
    io::stdin()
        .read_to_string(&mut input)
        .map_err(|error| error.to_string())?;
    let _: serde_json::Value = serde_json::from_str(&input).map_err(|error| error.to_string())?;

    let output = serde_json::json!({
        "hookSpecificOutput": {
            "hookEventName": "SessionStart",
            "additionalContext": AccessMode::from_env().ok().flatten().unwrap_or(AccessMode::Tool).instruction(),
        }
    });
    let stdout = io::stdout();
    let mut stdout = stdout.lock();
    serde_json::to_writer(&mut stdout, &output).map_err(|error| error.to_string())?;
    stdout.write_all(b"\n").map_err(|error| error.to_string())
}

fn main() {
    if env::args_os().nth(1).as_deref() == Some(OsStr::new("threads")) {
        if let Err(error) = threads_cli::run() {
            eprintln!("agent-ledger: {error}");
            std::process::exit(2);
        }
        return;
    }
    if env::args_os().nth(1).as_deref() == Some(OsStr::new("tree")) {
        if let Err(error) = tree_cli::run() {
            eprintln!("agent-ledger: {error}");
            std::process::exit(2);
        }
        return;
    }
    if env::args_os().nth(1).as_deref() == Some(OsStr::new("anchor")) {
        if let Err(error) = anchor::run() {
            eprintln!("agent-ledger: {error}");
            std::process::exit(2);
        }
        return;
    }
    if env::args_os().nth(1).as_deref() == Some(OsStr::new("amend")) {
        if let Err(error) = amend::run() {
            eprintln!("agent-ledger: {error}");
            std::process::exit(2);
        }
        return;
    }
    if env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("hook")) {
        if let Err(error) = hook() {
            if env::var_os("AGENT_LEDGER_DEBUG").is_some() {
                eprintln!("agent-ledger: {}", error.replace(['\r', '\n'], " "));
            }
        }
        return;
    }
    if env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("table")) {
        std::process::exit(table::run());
    }
    if env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("diagram")) {
        std::process::exit(diagram::run());
    }
    if let Err(error) = run() {
        eprintln!("agent-ledger: {error}");
        std::process::exit(1);
    }
}
