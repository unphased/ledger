use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Output, Stdio},
    sync::atomic::{AtomicUsize, Ordering},
};

const SOURCE: &str = "graph TD\n  A-->B\n";
const DEFAULT_BACKGROUND: &str = "#262637";
const DEFAULT_THEME: &str = "dark";
// FNV-1a64 over UTF-8(theme || background || source), with no separators.
const DEFAULT_CACHE_HASH: &str = "19516e5e47f1752b";
const TINY_PNG: &[u8] = &[
    137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0,
    0, 0, 31, 21, 196, 137, 0, 0, 0, 11, 73, 68, 65, 84, 120, 156, 99, 96, 0, 2, 0, 0, 5, 0, 1,
    122, 94, 171, 63, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
];
// Same valid PNG structure and checksums as TINY_PNG, but IHDR width is zero.
const ZERO_WIDTH_PNG: &[u8] = &[
    137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 0, 0, 0, 0, 1, 8, 6, 0,
    0, 0, 240, 215, 175, 183, 0, 0, 0, 11, 73, 68, 65, 84, 120, 156, 99, 96, 0, 2, 0, 0, 5, 0, 1,
    122, 94, 171, 63, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
];

static NEXT: AtomicUsize = AtomicUsize::new(0);

struct Sandbox {
    root: PathBuf,
    cache_home: PathBuf,
}

impl Sandbox {
    fn new() -> Self {
        let base = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target/diagram-tests");
        fs::create_dir_all(&base).unwrap();
        let root = loop {
            let candidate = base.join(format!(
                "diagram-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            match fs::create_dir(&candidate) {
                Ok(()) => break candidate,
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(error) => panic!("create {}: {error}", candidate.display()),
            }
        };
        let cache_home = root.join("cache-home");
        Self { root, cache_home }
    }

    fn cache_file(&self) -> PathBuf {
        self.cache_home
            .join("agent-ledger/diagrams")
            .join(format!("{DEFAULT_CACHE_HASH}.png"))
    }

    fn run(&self, args: &[&str], source: &str, renderer: Option<&Path>) -> Output {
        let mut command = Command::new(env!("CARGO_BIN_EXE_agent-ledger"));
        command
            .arg("diagram")
            .args(args)
            .current_dir(&self.root)
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("HOME", &self.root)
            .env("TMPDIR", &self.root)
            .env("XDG_CACHE_HOME", &self.cache_home)
            .env("ARGS_FILE", self.root.join("renderer-args.txt"))
            .env("SOURCE_FILE", self.root.join("renderer-source.mmd"))
            .env("PNG_FILE", self.root.join("valid.png"))
            .env("SVG_FILE", self.root.join("valid.svg"))
            .env("RENDERER_LOG", self.root.join("renderer-log.txt"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(renderer) = renderer {
            command.env("AGENT_LEDGER_MMDC", renderer);
        }
        let mut child = command.spawn().unwrap();
        // The binary may exit (e.g. on bad arguments) before reading stdin.
        if let Err(error) = child.stdin.take().unwrap().write_all(source.as_bytes()) {
            assert_eq!(error.kind(), std::io::ErrorKind::BrokenPipe, "{error}");
        }
        child.wait_with_output().unwrap()
    }

    fn write_cached_png(&self, bytes: &[u8]) {
        let path = self.cache_file();
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn assert_renderer_arg(args: &[String], flag: &str, value: &str) {
    assert!(
        args.windows(2)
            .any(|pair| pair[0] == flag && pair[1] == value),
        "expected {flag} {value:?} in renderer args: {args:?}"
    );
}

#[cfg(unix)]
fn write_script(path: &Path, script: &str) {
    use std::os::unix::fs::PermissionsExt;

    fs::write(path, script).unwrap();
    let mut permissions = fs::metadata(path).unwrap().permissions();
    permissions.set_mode(0o755);
    fs::set_permissions(path, permissions).unwrap();
}

#[cfg(unix)]
fn recording_renderer(sandbox: &Sandbox, script_body: &str) -> (PathBuf, PathBuf, PathBuf) {
    let renderer = sandbox.root.join("fake-mmdc.sh");
    let args_file = sandbox.root.join("renderer-args.txt");
    let source_file = sandbox.root.join("renderer-source.mmd");
    let script = format!(
        "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$ARGS_FILE\"\noutput=\nwhile [ \"$#\" -gt 0 ]; do\n  case \"$1\" in\n    -i) cp \"$2\" \"$SOURCE_FILE\"; shift 2 ;;\n    -o) output=$2; shift 2 ;;\n    *) shift ;;\n  esac\ndone\n{script_body}\n"
    );
    write_script(&renderer, &script);
    (renderer, args_file, source_file)
}

#[cfg(unix)]
fn args_from(path: &Path) -> Vec<String> {
    fs::read_to_string(path)
        .unwrap()
        .lines()
        .map(str::to_owned)
        .collect()
}

#[test]
fn cache_hit_accepts_png_and_does_not_spawn_renderer() {
    let sandbox = Sandbox::new();
    sandbox.write_cached_png(TINY_PNG);

    #[cfg(unix)]
    {
        let marker = sandbox.root.join("renderer-was-spawned");
        let renderer = sandbox.root.join("must-not-run.sh");
        write_script(
            &renderer,
            &format!(
                "#!/bin/sh\nprintf spawned > '{}'\nexit 91\n",
                marker.display()
            ),
        );
        let output = sandbox.run(&[], SOURCE, Some(&renderer));
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(!marker.exists(), "cache hit spawned the renderer");
    }

    #[cfg(not(unix))]
    {
        let nonexistent_renderer = sandbox.root.join("no-such-renderer");
        let output = sandbox.run(&[], SOURCE, Some(&nonexistent_renderer));
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
}

#[test]
fn missing_renderer_exits_three_with_unavailable_message() {
    let sandbox = Sandbox::new();
    let output = sandbox.run(&[], SOURCE, None);
    assert_eq!(output.status.code(), Some(3));
    assert!(
        String::from_utf8_lossy(&output.stderr).contains("renderer unavailable"),
        "stderr was: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn invalid_ihdr_is_not_used_as_a_cache_hit() {
    let sandbox = Sandbox::new();
    for invalid in [
        ZERO_WIDTH_PNG,
        &TINY_PNG[..33],
        &TINY_PNG[..TINY_PNG.len() - 1],
    ] {
        sandbox.write_cached_png(invalid);
        let output = sandbox.run(&[], SOURCE, None);
        assert_eq!(output.status.code(), Some(3));
        assert!(
            String::from_utf8_lossy(&output.stderr).contains("renderer unavailable"),
            "an invalid PNG was accepted as a cache hit: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
}

#[cfg(unix)]
#[test]
fn renderer_receives_defaults_scale_quiet_and_stdin_and_writes_stable_cache_file() {
    let sandbox = Sandbox::new();
    let (renderer, args_file, source_file) = recording_renderer(
        &sandbox,
        "[ -n \"$output\" ] || exit 98\ncp \"$PNG_FILE\" \"$output\"",
    );
    let png_file = sandbox.root.join("valid.png");
    fs::write(&png_file, TINY_PNG).unwrap();
    let output = sandbox.run(&[], SOURCE, Some(&renderer));

    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let args = args_from(&args_file);
    assert_renderer_arg(&args, "-b", DEFAULT_BACKGROUND);
    assert_renderer_arg(&args, "-t", DEFAULT_THEME);
    assert_renderer_arg(&args, "-s", "2");
    assert!(args.iter().any(|arg| arg == "-q"), "args: {args:?}");
    let json: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(
        json,
        serde_json::json!({ "path": sandbox.cache_file(), "width": 1, "height": 1 })
    );
    assert_eq!(String::from_utf8_lossy(&output.stdout).lines().count(), 1);
    assert_eq!(fs::read(source_file).unwrap(), SOURCE.as_bytes());
    assert_eq!(fs::read(sandbox.cache_file()).unwrap(), TINY_PNG);
}

#[cfg(unix)]
#[test]
fn renderer_accepts_background_and_theme_overrides() {
    let sandbox = Sandbox::new();
    let (renderer, args_file, _) = recording_renderer(
        &sandbox,
        "[ -n \"$output\" ] || exit 98\ncp \"$PNG_FILE\" \"$output\"",
    );
    let png_file = sandbox.root.join("valid.png");
    fs::write(&png_file, TINY_PNG).unwrap();
    let output = sandbox.run(
        &["--background", "#aabbcc", "--theme", "forest"],
        SOURCE,
        Some(&renderer),
    );

    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let args = args_from(&args_file);
    assert_renderer_arg(&args, "-b", "#aabbcc");
    assert_renderer_arg(&args, "-t", "forest");
}

fn result_json(output: &Output) -> serde_json::Value {
    serde_json::from_slice(&output.stdout).unwrap_or_else(|error| {
        panic!(
            "invalid diagram result JSON: {error}; stdout was {:?}",
            String::from_utf8_lossy(&output.stdout)
        )
    })
}

#[cfg(unix)]
fn svg_renderer(sandbox: &Sandbox, svg: &str) -> PathBuf {
    fs::write(sandbox.root.join("valid.svg"), svg).unwrap();
    let (renderer, _, _) = recording_renderer(
        sandbox,
        "[ -n \"$output\" ] || exit 98\ncp \"$SVG_FILE\" \"$output\"",
    );
    renderer
}

#[cfg(unix)]
#[test]
fn svg_dimensions_accept_numeric_and_px_root_attributes() {
    let sandbox = Sandbox::new();
    let renderer = svg_renderer(
        &sandbox,
        r#"<svg xmlns="http://www.w3.org/2000/svg" width="640px" height="480"></svg>"#,
    );
    let output = sandbox.run(&["--format", "svg"], SOURCE, Some(&renderer));

    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let result = result_json(&output);
    assert_eq!(result["width"], 640);
    assert_eq!(result["height"], 480);
    assert!(result["path"].as_str().unwrap().ends_with(".svg"));
}

#[cfg(unix)]
#[test]
fn short_viewbox_does_not_panic_and_explicit_dimensions_take_precedence() {
    for view_box in ["", "0", "0 0", "0 0 800"] {
        let sandbox = Sandbox::new();
        let renderer = svg_renderer(
            &sandbox,
            &format!(r#"<svg width="640.5px" height="480" viewBox="{view_box}"></svg>"#),
        );
        let output = sandbox.run(&["--format", "svg"], SOURCE, Some(&renderer));
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(result_json(&output)["width"], 640.5);
        assert_eq!(result_json(&output)["height"], 480);
    }
    let sandbox = Sandbox::new();
    let renderer = svg_renderer(&sandbox, r#"<svg viewBox="0 0"></svg>"#);
    let output = sandbox.run(&["--format", "svg"], SOURCE, Some(&renderer));
    assert_eq!(output.status.code(), Some(1));
    assert!(output.stdout.is_empty());
}

#[cfg(unix)]
#[test]
fn svg_dimensions_fall_back_to_viewbox_when_renderer_uses_percent_size() {
    let sandbox = Sandbox::new();
    let renderer = svg_renderer(
        &sandbox,
        r#"<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%" viewBox="0 0 800 600"></svg>"#,
    );
    let output = sandbox.run(&["--format", "svg"], SOURCE, Some(&renderer));

    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let result = result_json(&output);
    assert_eq!(result["width"], 800);
    assert_eq!(result["height"], 600);
}

#[cfg(unix)]
#[test]
fn default_png_and_svg_formats_use_isolated_cache_entries() {
    let sandbox = Sandbox::new();
    let (renderer, _, _) = recording_renderer(
        &sandbox,
        "printf '%s\\n' \"$output\" >> \"$RENDERER_LOG\"\ncase \"$output\" in *.svg) cp \"$SVG_FILE\" \"$output\" ;; *) cp \"$PNG_FILE\" \"$output\" ;; esac",
    );
    fs::write(sandbox.root.join("valid.png"), TINY_PNG).unwrap();
    fs::write(
        sandbox.root.join("valid.svg"),
        r#"<svg width="320px" height="200px"></svg>"#,
    )
    .unwrap();

    let default_png = sandbox.run(&[], SOURCE, Some(&renderer));
    assert!(
        default_png.status.success(),
        "{}",
        String::from_utf8_lossy(&default_png.stderr)
    );
    let png_path = result_json(&default_png)["path"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(png_path.ends_with(".png"));
    assert_eq!(result_json(&default_png)["width"], 1);

    let explicit_png = sandbox.run(&["--format", "png"], SOURCE, Some(&renderer));
    assert!(
        explicit_png.status.success(),
        "{}",
        String::from_utf8_lossy(&explicit_png.stderr)
    );
    assert_eq!(result_json(&explicit_png)["path"], png_path);

    let svg = sandbox.run(&["--format", "svg"], SOURCE, Some(&renderer));
    assert!(
        svg.status.success(),
        "{}",
        String::from_utf8_lossy(&svg.stderr)
    );
    let svg_path = result_json(&svg)["path"].as_str().unwrap().to_owned();
    assert!(svg_path.ends_with(".svg"));
    assert_ne!(svg_path, png_path);
    assert_eq!(result_json(&svg)["width"], 320);

    let svg_cache_hit = sandbox.run(&["--format", "svg"], SOURCE, Some(&renderer));
    assert!(
        svg_cache_hit.status.success(),
        "{}",
        String::from_utf8_lossy(&svg_cache_hit.stderr)
    );
    assert_eq!(result_json(&svg_cache_hit)["path"], svg_path);
    assert_eq!(
        fs::read_to_string(sandbox.root.join("renderer-log.txt"))
            .unwrap()
            .lines()
            .count(),
        2
    );
}

#[test]
fn invalid_diagram_format_is_rejected() {
    let sandbox = Sandbox::new();
    let output = sandbox.run(&["--format", "pdf"], SOURCE, None);
    assert_eq!(output.status.code(), Some(1));
    assert!(output.stdout.is_empty());
    assert!(!output.stderr.is_empty());
}

#[cfg(unix)]
#[test]
fn malformed_svg_from_renderer_is_rejected() {
    let sandbox = Sandbox::new();
    let renderer = svg_renderer(&sandbox, r#"<svg width="10" height="20"><g></svg>"#);
    let output = sandbox.run(&["--format", "svg"], SOURCE, Some(&renderer));

    assert_eq!(output.status.code(), Some(1));
    assert!(output.stdout.is_empty());
    let stderr = String::from_utf8_lossy(&output.stderr).to_lowercase();
    assert!(
        stderr.contains("svg") || stderr.contains("invalid"),
        "stderr was: {stderr}"
    );
}

#[cfg(unix)]
#[test]
fn failed_renderer_exits_four_propagates_stderr_and_removes_partial_png() {
    let sandbox = Sandbox::new();
    let (renderer, _, _) = recording_renderer(
        &sandbox,
        "[ -n \"$output\" ] || exit 98\nprintf 'partial png' > \"$output\"\nprintf 'fake renderer exploded\\n' >&2\nexit 17",
    );
    let output = sandbox.run(&[], SOURCE, Some(&renderer));

    assert_eq!(output.status.code(), Some(4));
    assert!(
        String::from_utf8_lossy(&output.stderr).contains("fake renderer exploded"),
        "stderr was: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(
        !sandbox.cache_file().exists(),
        "partial cache PNG was retained"
    );
}
