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
    let (mut background, mut theme, mut format) = (
        DEFAULT_BACKGROUND.to_owned(),
        DEFAULT_THEME.to_owned(),
        "png".to_owned(),
    );
    while let Some(arg) = args.next() {
        if arg == "--background" {
            background = option_value(args.next(), "--background")?;
        } else if arg == "--theme" {
            theme = option_value(args.next(), "--theme")?;
        } else if arg == "--format" {
            format = option_value(args.next(), "--format")?;
            if format != "png" && format != "svg" {
                return Err((1, format!("unsupported diagram format: {format}")));
            }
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
    let output_path = cache_dir.join(format!("{hash:016x}.{format}"));
    if let Some((width, height)) = dimensions(&output_path, &format) {
        return write_result(&output_path, width, height);
    }
    if output_path.exists() {
        fs::remove_file(&output_path)
            .map_err(|error| (1, format!("{}: {error}", output_path.display())))?;
    }

    let input_path = cache_dir.join(format!("{hash:016x}.mmd"));
    fs::write(&input_path, source.as_bytes())
        .map_err(|error| (1, format!("{}: {error}", input_path.display())))?;

    // A per-process staging file prevents failed or concurrent renders from exposing partial output.
    let staging_path = cache_dir.join(format!("{hash:016x}.{}.tmp.{format}", std::process::id()));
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

    let Some((width, height)) = dimensions(&staging_path, &format) else {
        let _ = fs::remove_file(&staging_path);
        return Err((
            1,
            format!("renderer produced an invalid {}", format.to_uppercase()),
        ));
    };

    if let Err(error) = fs::rename(&staging_path, &output_path) {
        // Unix replaces atomically; Windows requires removing an existing destination first.
        if output_path.exists() {
            fs::remove_file(&output_path)
                .and_then(|()| fs::rename(&staging_path, &output_path))
                .map_err(|error| {
                    let _ = fs::remove_file(&staging_path);
                    (1, format!("{}: {error}", output_path.display()))
                })?;
        } else {
            let _ = fs::remove_file(&staging_path);
            return Err((1, format!("{}: {error}", output_path.display())));
        }
    }

    write_result(&output_path, width, height)
}

fn option_value(value: Option<OsString>, option: &str) -> Result<String, (i32, String)> {
    value
        .ok_or_else(|| (1, format!("{option} requires a value")))?
        .into_string()
        .map_err(|_| (1, format!("{option} value must be valid UTF-8")))
}

fn cache_dir() -> Result<PathBuf, (i32, String)> {
    crate::cache::dir()
        .map(|root| root.join("diagrams"))
        .map_err(|error| (1, error))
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

fn dimensions(path: &Path, format: &str) -> Option<(serde_json::Value, serde_json::Value)> {
    if format == "png" {
        let (width, height) = png_dimensions(path)?;
        Some((serde_json::json!(width), serde_json::json!(height)))
    } else {
        let (width, height) = svg_dimensions(path)?;
        Some((json_dimension(width)?, json_dimension(height)?))
    }
}

fn json_dimension(value: f64) -> Option<serde_json::Value> {
    if !value.is_finite() || value <= 0.0 {
        return None;
    }
    if value.fract() == 0.0 && value < u64::MAX as f64 {
        Some(serde_json::json!(value as u64))
    } else {
        Some(serde_json::Value::Number(serde_json::Number::from_f64(
            value,
        )?))
    }
}

fn svg_dimensions(path: &Path) -> Option<(f64, f64)> {
    let svg = fs::read_to_string(path).ok()?;
    let attributes = svg_root_attributes(&svg)?;
    let view_box = attributes.get("viewBox").and_then(|value| {
        let numbers = value
            .split(|character: char| character == ',' || character.is_ascii_whitespace())
            .filter(|part| !part.is_empty())
            .map(str::parse::<f64>)
            .collect::<Result<Vec<_>, _>>()
            .ok()?;
        (numbers.len() == 4
            && numbers.iter().all(|number| number.is_finite())
            && numbers[2] > 0.0
            && numbers[3] > 0.0)
            .then(|| (numbers[2], numbers[3]))
    });
    let width = attributes
        .get("width")
        .and_then(|value| parse_svg_dimension(value))
        .or_else(|| view_box.map(|dimensions| dimensions.0))?;
    let height = attributes
        .get("height")
        .and_then(|value| parse_svg_dimension(value))
        .or_else(|| view_box.map(|dimensions| dimensions.1))?;
    Some((width, height))
}

fn parse_svg_dimension(value: &str) -> Option<f64> {
    let value = value.trim();
    let number = value.strip_suffix("px").unwrap_or(value).trim();
    let dimension = number.parse::<f64>().ok()?;
    (dimension.is_finite() && dimension > 0.0).then_some(dimension)
}

fn svg_root_attributes(svg: &str) -> Option<std::collections::HashMap<String, String>> {
    let bytes = svg.as_bytes();
    let (mut position, mut stack, mut root_attributes, mut root_closed) =
        (0, Vec::<String>::new(), None, false);
    while position < bytes.len() {
        if bytes[position] != b'<' {
            let end = svg[position..]
                .find('<')
                .map_or(bytes.len(), |offset| position + offset);
            if stack.is_empty() && !svg[position..end].trim().is_empty() {
                return None;
            }
            position = end;
            continue;
        }
        if svg[position..].starts_with("<!--") {
            position = svg[position + 4..]
                .find("-->")
                .map(|offset| position + 4 + offset + 3)?;
            continue;
        }
        if svg[position..].starts_with("<?") {
            position = svg[position + 2..]
                .find("?>")
                .map(|offset| position + 2 + offset + 2)?;
            continue;
        }
        if svg[position..].starts_with("<![CDATA[") {
            if stack.is_empty() {
                return None;
            }
            position = svg[position + 9..]
                .find("]]>")
                .map(|offset| position + 9 + offset + 3)?;
            continue;
        }
        if svg[position..].starts_with("<!DOCTYPE") {
            if root_attributes.is_some() {
                return None;
            }
            position += 9;
            let (mut quote, mut subset_depth) = (None, 0usize);
            while position < bytes.len() {
                let byte = bytes[position];
                if let Some(delimiter) = quote {
                    if byte == delimiter {
                        quote = None;
                    }
                } else if byte == b'\'' || byte == b'"' {
                    quote = Some(byte);
                } else if byte == b'[' {
                    subset_depth += 1;
                } else if byte == b']' {
                    subset_depth = subset_depth.checked_sub(1)?;
                } else if byte == b'>' && subset_depth == 0 {
                    break;
                }
                position += 1;
            }
            if position == bytes.len() || quote.is_some() {
                return None;
            }
            position += 1;
            continue;
        }
        if svg[position..].starts_with("</") {
            position += 2;
            let (name, end) = xml_name(bytes, position)?;
            position = skip_xml_space(bytes, end);
            if bytes.get(position) != Some(&b'>') || stack.pop()? != name {
                return None;
            }
            position += 1;
            if stack.is_empty() {
                root_closed = true;
            }
            continue;
        }
        if svg[position..].starts_with("<!") || root_closed {
            return None;
        }

        position += 1;
        let (name, end) = xml_name(bytes, position)?;
        position = end;
        let mut attributes = std::collections::HashMap::new();
        let self_closing;
        loop {
            position = skip_xml_space(bytes, position);
            match bytes.get(position)? {
                b'>' => {
                    self_closing = false;
                    position += 1;
                    break;
                }
                b'/' if bytes.get(position + 1) == Some(&b'>') => {
                    self_closing = true;
                    position += 2;
                    break;
                }
                _ => {}
            }
            let (attribute, end) = xml_name(bytes, position)?;
            position = skip_xml_space(bytes, end);
            if bytes.get(position) != Some(&b'=') {
                return None;
            }
            position = skip_xml_space(bytes, position + 1);
            let quote = *bytes.get(position)?;
            if quote != b'\'' && quote != b'"' {
                return None;
            }
            let start = position + 1;
            position = start;
            while position < bytes.len() && bytes[position] != quote {
                if bytes[position] == b'<' {
                    return None;
                }
                position += 1;
            }
            if position == bytes.len()
                || attributes
                    .insert(attribute, svg[start..position].to_owned())
                    .is_some()
            {
                return None;
            }
            position += 1;
        }

        if root_attributes.is_none() {
            if name != "svg" || !stack.is_empty() {
                return None;
            }
            root_attributes = Some(attributes);
        }
        if self_closing {
            if stack.is_empty() {
                root_closed = true;
            }
        } else {
            stack.push(name);
        }
    }
    if !stack.is_empty() || !root_closed {
        return None;
    }
    root_attributes
}

fn xml_name(bytes: &[u8], start: usize) -> Option<(String, usize)> {
    let mut end = start;
    while let Some(byte) = bytes.get(end) {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b':' | b'-' | b'.') {
            end += 1;
        } else {
            break;
        }
    }
    if end == start
        || !bytes[start].is_ascii_alphabetic() && bytes[start] != b'_' && bytes[start] != b':'
    {
        return None;
    }
    Some((
        std::str::from_utf8(&bytes[start..end]).ok()?.to_owned(),
        end,
    ))
}

fn skip_xml_space(bytes: &[u8], mut position: usize) -> usize {
    while bytes.get(position).is_some_and(u8::is_ascii_whitespace) {
        position += 1;
    }
    position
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

fn write_result(
    path: &Path,
    width: serde_json::Value,
    height: serde_json::Value,
) -> Result<(), (i32, String)> {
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
