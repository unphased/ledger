use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::{
    fs,
    io::Cursor,
    path::PathBuf,
    process::{Command, Output},
    sync::atomic::{AtomicUsize, Ordering},
};

static NEXT: AtomicUsize = AtomicUsize::new(0);
struct Session {
    dir: PathBuf,
    transcript: PathBuf,
}
impl Session {
    fn new(rows: Vec<Value>) -> Self {
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!(
                "agent-ledger-images-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
        fs::create_dir_all(&dir).unwrap();
        let transcript = dir.join("session.jsonl");
        let lines: Vec<_> = rows.iter().map(Value::to_string).collect();
        fs::write(&transcript, lines.join("\n")).unwrap();
        Self { dir, transcript }
    }
    fn images(&self, args: &[&str]) -> Output {
        Command::new(env!("CARGO_BIN_EXE_agent-ledger"))
            .arg("images")
            .arg(&self.transcript)
            .args(args)
            .env_remove("LEDGER_DIR")
            .env("HOME", &self.dir)
            .env_remove("XDG_STATE_HOME")
            .env("XDG_CACHE_HOME", self.dir.join("cache"))
            .output()
            .unwrap()
    }
    fn json(&self, args: &[&str]) -> Vec<Value> {
        let output = self.images(args);
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        serde_json::from_slice(&output.stdout).unwrap()
    }
}
impl Drop for Session {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

/// A solid-color picture, encoded as PNG or JPEG, base64.
fn picture(width: u32, height: u32, format: image::ImageFormat) -> String {
    let pixels = image::RgbImage::from_fn(width, height, |x, y| {
        image::Rgb([
            (x * 7 % 256) as u8,
            (y * 13 % 256) as u8,
            ((x ^ y) % 256) as u8,
        ])
    });
    let mut bytes = Cursor::new(vec![]);
    image::DynamicImage::ImageRgb8(pixels)
        .write_to(&mut bytes, format)
        .unwrap();
    STANDARD.encode(bytes.into_inner())
}
fn block(media: &str, data: &str) -> Value {
    json!({"type":"image","source":{"type":"base64","media_type":media,"data":data}})
}
/// A prompt that pastes an image beside its text.
fn pasted(id: &str, text: &str, data: &str) -> Value {
    json!({"type":"user","uuid":id,"message":{"role":"user","content":[{"type":"text","text":text},block("image/png", data)]}})
}
fn prompt(id: &str, text: &str) -> Value {
    json!({"type":"user","uuid":id,"message":{"role":"user","content":text}})
}
fn reply(id: &str, text: &str) -> Value {
    json!({"type":"assistant","uuid":id,"message":{"role":"assistant","content":[{"type":"text","text":text}]}})
}
/// The agent reads an image file: a tool call, then its result holding the picture.
fn read_image(id: &str, data: &str) -> Vec<Value> {
    vec![
        json!({"type":"assistant","uuid":format!("{id}-call"),"message":{"role":"assistant","content":[{"type":"tool_use","id":id,"name":"Read","input":{"file_path":"/tmp/shot.jpg"}}]}}),
        json!({"type":"user","uuid":format!("{id}-result"),"message":{"role":"user","content":[{"type":"tool_result","tool_use_id":id,"content":[block("image/jpeg", data)]}]}}),
    ]
}

#[test]
fn pasted_and_read_images_list_by_role_with_cached_png_and_svg() {
    let pasted_data = picture(3, 2, image::ImageFormat::Png);
    let read_data = picture(4, 4, image::ImageFormat::Jpeg);
    let mut rows = vec![pasted("p1", "Look at this", &pasted_data)];
    rows.extend(read_image("t1", &read_data));
    rows.push(reply("a1", "Seen both"));
    let s = Session::new(rows);
    let images = s.json(&["1"]);
    assert_eq!(images.len(), 2);
    assert_eq!(
        (images[0]["k"].clone(), images[0]["role"].clone()),
        (json!(1), json!("you"))
    );
    assert_eq!(
        (images[1]["k"].clone(), images[1]["role"].clone()),
        (json!(1), json!("reply"))
    );
    assert_eq!(
        (
            images[0]["png"]["width"].clone(),
            images[0]["png"]["height"].clone()
        ),
        (json!(3), json!(2))
    );
    assert_eq!(
        (
            images[1]["png"]["width"].clone(),
            images[1]["png"]["height"].clone()
        ),
        (json!(4), json!(4))
    );
    for image in &images {
        let png = fs::read(image["png"]["path"].as_str().unwrap()).unwrap();
        assert!(
            png.starts_with(b"\x89PNG\r\n\x1a\n"),
            "terminal previews are PNG files"
        );
        let svg = fs::read_to_string(image["svg"]["path"].as_str().unwrap()).unwrap();
        assert!(
            svg.starts_with("<svg") && svg.contains("data:image/jpeg;base64,"),
            "{svg}"
        );
        assert!(image["svg"]["width"].as_u64().unwrap() >= 1);
    }
    // Cached by content: a second call names the same files.
    assert_eq!(s.json(&["1"]), images);
}

#[test]
fn images_belong_to_their_own_exchange_and_turn() {
    let first = picture(2, 2, image::ImageFormat::Png);
    let second = picture(5, 3, image::ImageFormat::Png);
    let mut injected = prompt("n1", "<task-notification>done</task-notification>");
    injected["isMeta"] = json!(true);
    let s = Session::new(vec![
        pasted("p1", "One", &first),
        reply("a1", "First"),
        prompt("p2", "Two"),
        reply("a2", "Second, turn 1"),
        injected,
        read_image("t2", &second).remove(0),
        read_image("t2", &second).remove(1),
        reply("a3", "Second, turn 2"),
    ]);
    let one = s.json(&["1"]);
    assert_eq!(one.len(), 1);
    assert_eq!(one[0]["png"]["width"], json!(2));
    let two = s.json(&["2"]);
    assert_eq!(two.len(), 1);
    assert_eq!(
        (two[0]["k"].clone(), two[0]["role"].clone()),
        (json!(2), json!("reply"))
    );
    assert_eq!(s.json(&["2", "--turn", "1"]), Vec::<Value>::new());
    assert_eq!(s.json(&["2", "--turn", "2"]), two);
}

#[test]
fn large_screenshots_shrink_to_fit_the_svg_limit_and_cap_the_png() {
    let s = Session::new(vec![
        pasted("p1", "Big", &picture(3474, 2680, image::ImageFormat::Png)),
        reply("a1", "Ok"),
    ]);
    let images = s.json(&["1"]);
    let svg = fs::read_to_string(images[0]["svg"]["path"].as_str().unwrap()).unwrap();
    assert!(
        svg.chars().count() <= 131_072,
        "{} chars",
        svg.chars().count()
    );
    assert!(images[0]["png"]["width"].as_u64().unwrap() <= 1600);
    // The aspect ratio survives both reductions.
    let ratio = |kind: &str| {
        images[0][kind]["width"].as_f64().unwrap() / images[0][kind]["height"].as_f64().unwrap()
    };
    assert!((ratio("png") - 3474.0 / 2680.0).abs() < 0.01);
    assert!((ratio("svg") - 3474.0 / 2680.0).abs() < 0.01);
}

#[test]
fn an_exchange_without_images_lists_none_and_bad_numbers_fail() {
    let s = Session::new(vec![prompt("p1", "Plain"), reply("a1", "Text only")]);
    assert_eq!(s.json(&["1"]), Vec::<Value>::new());
    assert!(!s.images(&["2"]).status.success());
    assert!(!s.images(&[]).status.success());
}

#[test]
fn an_undecodable_image_is_skipped_not_fatal() {
    let good = picture(2, 2, image::ImageFormat::Png);
    let s = Session::new(vec![
        json!({"type":"user","uuid":"p1","message":{"role":"user","content":[{"type":"text","text":"Two"},block("image/png", "not base64!"),block("image/png", &good)]}}),
        reply("a1", "Ok"),
    ]);
    let images = s.json(&["1"]);
    assert_eq!(images.len(), 1);
    assert_eq!(images[0]["png"]["width"], json!(2));
}

#[test]
fn the_snapshot_api_level_announces_the_images_command() {
    assert!(agent_ledger::API_LEVEL >= 2);
}
