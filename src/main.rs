use agent_ledger::{Ledger, default_log_path};
use std::{
    env,
    ffi::OsString,
    fs,
    io::{self, Write},
    path::PathBuf,
};

mod diagram;
mod table;

const USAGE: &str = "usage: agent-ledger show <transcript> [--json] [--log PATH]\n       agent-ledger exchange <transcript> <n> [--log PATH]\n       agent-ledger brief <transcript> [--log PATH]\n       agent-ledger table --width N < table.md\n       agent-ledger diagram [--background CSS] [--theme THEME]";

fn run() -> Result<(), String> {
    let mut args = env::args_os().skip(1);
    let command = args.next().ok_or(USAGE)?;
    if command == "--help" || command == "-h" {
        println!("{USAGE}");
        return Ok(());
    }
    if command != "show" && command != "exchange" && command != "brief" {
        return Err(USAGE.into());
    }
    let mut positional: Vec<OsString> = vec![];
    let (mut json, mut log) = (false, None);
    while let Some(arg) = args.next() {
        if arg == "--json" && command == "show" {
            json = true;
        } else if arg == "--log" {
            log = Some(PathBuf::from(args.next().ok_or("--log requires a path")?));
        } else if arg.to_string_lossy().starts_with('-') {
            return Err(format!(
                "unknown option: {}\n{USAGE}",
                arg.to_string_lossy()
            ));
        } else {
            positional.push(arg);
        }
    }
    let expected = if command == "exchange" { 2 } else { 1 };
    if positional.len() != expected {
        return Err(USAGE.into());
    }
    let transcript = PathBuf::from(&positional[0]);
    let session_id = transcript
        .file_stem()
        .ok_or("transcript has no file stem")?
        .to_string_lossy();
    let log_path = log.unwrap_or_else(|| default_log_path(&session_id));
    let source =
        fs::read_to_string(&transcript).map_err(|e| format!("{}: {e}", transcript.display()))?;
    let log = match fs::read_to_string(&log_path) {
        Ok(text) => text,
        Err(e) if e.kind() == io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(format!("{}: {e}", log_path.display())),
    };
    let ledger = Ledger::replay(&source, &log);
    let path = transcript.to_string_lossy();
    let output = if command == "show" {
        if json {
            serde_json::to_string(&ledger.snapshot(&session_id, &path))
                .map_err(|e| e.to_string())?
        } else {
            ledger.show()
        }
    } else if command == "brief" {
        ledger.brief(&path)
    } else {
        let n: usize = positional[1]
            .to_str()
            .and_then(|s| s.parse().ok())
            .ok_or("exchange number must be a positive integer")?;
        ledger
            .exchange(n)
            .ok_or_else(|| format!("exchange #{n} is out of range"))?
    };
    let result = writeln!(io::stdout().lock(), "{output}");
    match result {
        Err(e) if e.kind() != io::ErrorKind::BrokenPipe => Err(e.to_string()),
        _ => Ok(()),
    }
}

fn main() {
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
