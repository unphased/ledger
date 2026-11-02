use std::{
    env,
    ffi::OsString,
    fs::{self, File},
    io::{self, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    process::Command,
};

const DEFAULT_BACKGROUND: &str = "#262637";
const DEFAULT_THEME: &str = "dark";
const PNG_SIGNATURE: &[u8; 8] = b"\x89PNG\r\n\x1a\n";

pub fn run() -> i32 {
    match run_inner() {
        Ok(()) => 0,
        Err((status, message)) => {
            if !message.is_empty() {
                eprintln!("agent-ledger: {message}");
            }
            status
        }
    }
}

fn run_inner() -> Result<(), (i32, String)> {
    let mut args = env::args_os().skip(2);
    let (mut background, mut theme) = (DEFAULT_BACKGROUND.to_owned(), DEFAULT_THEME.to_owned());
    while let Some(arg) = args.next() {
        if arg == "--background" {
            background = option_value(args.next(), "--background")?;
        } else if arg == "--theme" {
            theme = option_value(args.next(), "--theme")?;
        } else {
            return Err((
                1,
                format!("unknown diagram argument: {}", arg.to_string_lossy()),
            ));
        }
    }

    let mut source = String::new();
    io::stdin()
        .read_to_string(&mut source)
        .map_err(|error| (1, format!("could not read Mermaid input: {error}")))?;

    let hash = fnv1a64(&theme, &background, &source);
    let cache_dir = cache_dir()?;
    fs::create_dir_all(&cache_dir)
        .map_err(|error| (1, format!("{}: {error}", cache_dir.display())))?;
    let png_path = cache_dir.join(format!("{hash:016x}.png"));
    if let Some((width, height)) = png_dimensions(&png_path) {
        return write_result(&png_path, width, height);
    }
    if png_path.exists() {
        fs::remove_file(&png_path)
            .map_err(|error| (1, format!("{}: {error}", png_path.display())))?;
    }

    let input_path = cache_dir.join(format!("{hash:016x}.mmd"));
    fs::write(&input_path, source.as_bytes())
        .map_err(|error| (1, format!("{}: {error}", input_path.display())))?;

    // A per-process staging file prevents failed or concurrent renders from exposing a partial PNG.
    let staging_path = cache_dir.join(format!("{hash:016x}.{}.tmp.png", std::process::id()));
    let renderer = env::var_os("AGENT_LEDGER_MMDC").unwrap_or_else(|| OsString::from("mmdc"));
    let output = match Command::new(renderer)
        .arg("-i")
        .arg(&input_path)
        .arg("-o")
        .arg(&staging_path)
        .arg("-t")
        .arg(&theme)
        .arg("-b")
        .arg(&background)
        .arg("-s")
        .arg("2")
        .arg("-q")
        .output()
    {
        Ok(output) => output,
        Err(error) => {
            let _ = fs::remove_file(&staging_path);
            return Err((3, format!("renderer unavailable: {error}")));
        }
    };

    if !output.status.success() {
        let _ = fs::remove_file(&staging_path);
        io::stderr()
            .write_all(&output.stderr)
            .map_err(|error| (4, format!("could not write renderer stderr: {error}")))?;
        return Err((4, String::new()));
    }

    let Some((width, height)) = png_dimensions(&staging_path) else {
        let _ = fs::remove_file(&staging_path);
        return Err((1, "renderer produced an invalid PNG".into()));
    };

    if let Err(error) = fs::rename(&staging_path, &png_path) {
        // Unix replaces atomically; Windows requires removing an existing destination first.
        if png_path.exists() {
            fs::remove_file(&png_path)
                .and_then(|()| fs::rename(&staging_path, &png_path))
                .map_err(|error| {
                    let _ = fs::remove_file(&staging_path);
                    (1, format!("{}: {error}", png_path.display()))
                })?;
        } else {
            let _ = fs::remove_file(&staging_path);
            return Err((1, format!("{}: {error}", png_path.display())));
        }
    }

    write_result(&png_path, width, height)
}

fn option_value(value: Option<OsString>, option: &str) -> Result<String, (i32, String)> {
    value
        .ok_or_else(|| (1, format!("{option} requires a value")))?
        .into_string()
        .map_err(|_| (1, format!("{option} value must be valid UTF-8")))
}

fn cache_dir() -> Result<PathBuf, (i32, String)> {
    #[cfg(target_os = "windows")]
    let fallback = env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .ok_or_else(|| (1, "LOCALAPPDATA is not set".into()));

    #[cfg(not(target_os = "windows"))]
    let fallback = env::var_os("HOME")
        .map(PathBuf::from)
        .map(|home| home.join(".cache"))
        .ok_or_else(|| (1, "HOME is not set".into()));

    let path = match env::var_os("XDG_CACHE_HOME").filter(|path| !path.is_empty()) {
        Some(path) => PathBuf::from(path),
        None => fallback?,
    }
    .join("agent-ledger")
    .join("diagrams");

    if path.is_absolute() {
        Ok(path)
    } else {
        env::current_dir()
            .map(|cwd| cwd.join(path))
            .map_err(|error| (1, format!("could not determine current directory: {error}")))
    }
}

fn fnv1a64(theme: &str, background: &str, source: &str) -> u64 {
    theme
        .bytes()
        .chain(background.bytes())
        .chain(source.bytes())
        .fold(0xcbf29ce484222325, |hash, byte| {
            (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3)
        })
}

fn png_dimensions(path: &Path) -> Option<(u32, u32)> {
    let mut file = File::open(path).ok()?;
    if file.metadata().ok()?.len() < 57 {
        return None;
    }
    let mut end = [0u8; 12];
    file.seek(SeekFrom::End(-12)).ok()?;
    file.read_exact(&mut end).ok()?;
    if end != *b"\0\0\0\0IEND\xaeB`\x82" {
        return None;
    }
    file.seek(SeekFrom::Start(0)).ok()?;
    let mut header = [0u8; 33];
    file.read_exact(&mut header).ok()?;
    if &header[..8] != PNG_SIGNATURE
        || u32::from_be_bytes(header[8..12].try_into().ok()?) != 13
        || &header[12..16] != b"IHDR"
        || crc32(&header[12..29]) != u32::from_be_bytes(header[29..33].try_into().ok()?)
    {
        return None;
    }

    let width = u32::from_be_bytes(header[16..20].try_into().ok()?);
    let height = u32::from_be_bytes(header[20..24].try_into().ok()?);
    let bit_depth = header[24];
    let color_type = header[25];
    let legal_depth = match color_type {
        0 => matches!(bit_depth, 1 | 2 | 4 | 8 | 16),
        2 => matches!(bit_depth, 8 | 16),
        3 => matches!(bit_depth, 1 | 2 | 4 | 8),
        4 | 6 => matches!(bit_depth, 8 | 16),
        _ => false,
    };
    if width == 0
        || height == 0
        || width > 0x7fff_ffff
        || height > 0x7fff_ffff
        || !legal_depth
        || header[26] != 0
        || header[27] != 0
        || header[28] > 1
    {
        return None;
    }
    Some((width, height))
}

fn crc32(bytes: &[u8]) -> u32 {
    let mut crc = !0u32;
    for byte in bytes {
        crc ^= u32::from(*byte);
        for _ in 0..8 {
            crc = (crc >> 1) ^ (0xedb88320 & (0u32.wrapping_sub(crc & 1)));
        }
    }
    !crc
}

fn write_result(path: &Path, width: u32, height: u32) -> Result<(), (i32, String)> {
    let json = serde_json::json!({
        "path": path.to_string_lossy(),
        "width": width,
        "height": height,
    });
    let stdout = io::stdout();
    let mut stdout = stdout.lock();
    serde_json::to_writer(&mut stdout, &json).map_err(|error| (1, error.to_string()))?;
    stdout
        .write_all(b"\n")
        .map_err(|error| (1, error.to_string()))
}
