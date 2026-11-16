//! `agent-ledger images`: an exchange's pictures as cached preview files.
//!
//! Each image becomes a PNG (longest side at most 1600px) for the terminal's `Image` element and
//! an SVG wrapping a JPEG thumbnail, small enough for the desktop's `Svg` element.

use agent_ledger::{ImageRef, Ledger};
use base64::{Engine, engine::general_purpose::STANDARD};
use image::{DynamicImage, GenericImageView, codecs::jpeg::JpegEncoder};
use serde_json::{Value, json};
use std::{fs, path::Path};

const PNG_MAX: u32 = 1600;
const SVG_LIMIT: usize = 131_072;
/// Thumbnail tries, largest first: longest side in pixels, then JPEG quality.
const THUMBS: [(u32, u8); 5] = [(480, 70), (400, 65), (320, 60), (240, 55), (160, 50)];

pub fn list(ledger: &Ledger, source: &str, n: usize, k: Option<usize>) -> Result<String, String> {
    let images = ledger.exchange_images(n, k).ok_or_else(|| match k {
        Some(k) => format!("exchange #{n} or turn #{n}·{k} is out of range"),
        None => format!("exchange #{n} is out of range"),
    })?;
    let dir = crate::cache::dir()?.join("images");
    fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let lines: Vec<&str> = source.lines().collect();
    let entries: Vec<Value> = images
        .iter()
        .filter_map(|(k, image)| {
            let data = block_data(&lines, image)?;
            let files = cached(&dir, &data)?;
            let mut entry =
                json!({"k": k, "role": image.role, "png": files["png"], "svg": files["svg"]});
            for (key, value) in [
                ("at", &image.at),
                ("tool", &image.tool),
                ("input", &image.input),
            ] {
                if let Some(value) = value {
                    entry[key] = json!(value);
                }
            }
            Some(entry)
        })
        .collect();
    serde_json::to_string(&entries).map_err(|e| e.to_string())
}

/// The base64 payload of the image block a reference points at.
fn block_data(lines: &[&str], image: &ImageRef) -> Option<String> {
    let value: Value = serde_json::from_str(lines.get(image.line)?).ok()?;
    let mut block = &value["message"]["content"];
    for (depth, &index) in image.path.iter().enumerate() {
        block = if depth == 0 {
            &block[index]
        } else {
            &block["content"][index]
        };
    }
    block["source"]["data"].as_str().map(str::to_owned)
}

/// The preview files for one picture, written once and keyed by a hash of its base64 text.
fn cached(dir: &Path, data: &str) -> Option<Value> {
    let hash = data.bytes().fold(0xcbf29ce484222325u64, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3)
    });
    let base = dir.join(format!("{hash:016x}"));
    let meta = base.with_extension("json");
    if let Some(files) = fs::read_to_string(&meta)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        && ["png", "svg"].iter().all(|kind| {
            files[kind]["path"]
                .as_str()
                .is_some_and(|path| Path::new(path).is_file())
        })
    {
        return Some(files);
    }
    let picture = image::load_from_memory(&STANDARD.decode(data).ok()?).ok()?;
    let png = if picture.width().max(picture.height()) > PNG_MAX {
        picture.thumbnail(PNG_MAX, PNG_MAX)
    } else {
        picture.clone()
    };
    let png_path = base.with_extension("png");
    write_atomic(&png_path, &encode(&png, image::ImageFormat::Png)?)?;
    let (svg, width, height) = svg_thumbnail(&picture)?;
    let svg_path = base.with_extension("svg");
    write_atomic(&svg_path, svg.as_bytes())?;
    let files = json!({
        "png": {"path": png_path, "width": png.width(), "height": png.height()},
        "svg": {"path": svg_path, "width": width, "height": height},
    });
    write_atomic(&meta, files.to_string().as_bytes())?;
    Some(files)
}

/// The largest JPEG-in-SVG thumbnail whose markup fits the desktop's `Svg` limit.
fn svg_thumbnail(picture: &DynamicImage) -> Option<(String, u32, u32)> {
    THUMBS.iter().find_map(|&(side, quality)| {
        let thumb = DynamicImage::ImageRgb8(picture.thumbnail(side, side).to_rgb8());
        let (width, height) = thumb.dimensions();
        let mut jpeg = vec![];
        thumb.write_with_encoder(JpegEncoder::new_with_quality(&mut jpeg, quality)).ok()?;
        let svg = format!(
            "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{width}\" height=\"{height}\" viewBox=\"0 0 {width} {height}\"><image width=\"{width}\" height=\"{height}\" href=\"data:image/jpeg;base64,{}\"/></svg>",
            STANDARD.encode(jpeg)
        );
        (svg.len() <= SVG_LIMIT).then_some((svg, width, height))
    })
}

fn encode(picture: &DynamicImage, format: image::ImageFormat) -> Option<Vec<u8>> {
    let mut bytes = std::io::Cursor::new(vec![]);
    picture.write_to(&mut bytes, format).ok()?;
    Some(bytes.into_inner())
}

/// Write beside the target, then rename, so a reader never sees half a file.
fn write_atomic(path: &Path, bytes: &[u8]) -> Option<()> {
    let staging = path.with_extension(format!(
        "{}.{}.tmp",
        path.extension()?.to_str()?,
        std::process::id()
    ));
    fs::write(&staging, bytes).ok()?;
    fs::rename(&staging, path).ok().or_else(|| {
        let _ = fs::remove_file(&staging);
        None
    })
}
