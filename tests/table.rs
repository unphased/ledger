use serde_json::Value;
use std::{
    io::Write,
    process::{Command, Output, Stdio},
};

fn run(width: usize, input: &str) -> Output {
    let mut child = Command::new(env!("CARGO_BIN_EXE_agent-ledger"))
        .args(["table", "--width", &width.to_string()])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(input.as_bytes())
        .unwrap();
    child.wait_with_output().unwrap()
}

fn result(output: Output) -> Value {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let value: Value = serde_json::from_slice(&output.stdout).unwrap();
    let object = value.as_object().expect("result must be a JSON object");
    assert_eq!(object.len(), 1, "unexpected result fields: {object:?}");
    for line in object["lines"].as_array().expect("lines must be an array") {
        for span in line.as_array().expect("each line must be an array") {
            let span = span.as_object().expect("each span must be an object");
            assert!(span.get("text").and_then(Value::as_str).is_some());
            for (key, value) in span {
                assert!(matches!(key.as_str(), "text" | "bold" | "italic" | "code"));
                if key != "text" {
                    assert_eq!(value, true, "style flags must be omitted when false");
                }
            }
        }
    }
    value
}

fn lines(value: &Value) -> Vec<String> {
    value["lines"]
        .as_array()
        .unwrap()
        .iter()
        .map(|line| {
            line.as_array()
                .unwrap()
                .iter()
                .map(|span| span["text"].as_str().unwrap())
                .collect()
        })
        .collect()
}

fn has_style(value: &Value, text: &str, style: &str) -> bool {
    value["lines"].as_array().unwrap().iter().any(|line| {
        line.as_array().unwrap().iter().any(|span| {
            span["text"] == text && span.get(style).and_then(Value::as_bool) == Some(true)
        })
    })
}

#[test]
fn boxed_tables_wrap_at_the_minimum_and_keep_full_width_when_available() {
    let input = "| H |\n| --- |\n| alpha beta |\n";
    assert_eq!(
        lines(&result(run(9, input))),
        [
            "┌───────┐",
            "│ H     │",
            "├───────┤",
            "│ alpha │",
            "│ beta  │",
            "└───────┘",
        ]
    );
    assert_eq!(
        lines(&result(run(14, input))),
        [
            "┌────────────┐",
            "│ H          │",
            "├────────────┤",
            "│ alpha beta │",
            "└────────────┘",
        ]
    );
}

#[test]
fn stacked_fallback_uses_strict_minimum_width_boundary() {
    let input = "| Name |\n| --- |\n| Short |\n";
    assert_eq!(
        lines(&result(run(9, input))),
        [
            "┌───────┐",
            "│ Name  │",
            "├───────┤",
            "│ Short │",
            "└───────┘",
        ]
    );
    assert_eq!(lines(&result(run(8, input))), ["Name:", "Short"]);
}

#[test]
fn left_center_and_right_alignment_are_visible_in_cell_padding() {
    let value = result(run(
        25,
        "Left | Center | Right\n:--- | :---: | ---:\nx | x | x\n",
    ));
    assert_eq!(
        lines(&value)[3],
        format!("│ {} │ {} │ {} │", "x   ", "  x   ", "    x")
    );
}

#[test]
fn inline_styles_include_bold_headers_and_omit_false_flags() {
    let value = result(run(
        40,
        "**Bold** | _Italic_ | `Code`\n--- | --- | ---\nplain | *emphasis* | `literal`\n",
    ));
    assert!(has_style(&value, "Bold", "bold"));
    assert!(has_style(&value, "Italic", "italic"));
    assert!(has_style(&value, "Code", "code"));
    assert!(has_style(&value, "emphasis", "italic"));
    assert!(has_style(&value, "literal", "code"));
    let plain = value["lines"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|line| line.as_array().unwrap())
        .find(|span| span["text"] == "plain")
        .expect("plain cell text should be present");
    assert_eq!(plain.as_object().unwrap().len(), 1);
}

#[test]
fn escaped_pipes_and_pipes_inside_code_do_not_split_cells() {
    let value = result(run(40, "A\\|B | Code\n--- | ---\nx\\|y | `a|b`\n"));
    let output = lines(&value);
    assert_eq!(output.len(), 5, "expected a two-column boxed table");
    assert!(output[1].contains("A|B"));
    assert!(output[3].contains("x|y"));
    assert!(output[3].contains("a|b"));
    assert!(has_style(&value, "a|b", "code"));
}

#[test]
fn every_rendered_line_fits_tiny_widths_and_unicode_graphemes_stay_intact() {
    let input = "A | B\n--- | ---\n界 | e\u{301} 👩‍💻\n";
    for width in 0..=40 {
        let value = result(run(width, input));
        let rendered = lines(&value);
        if width == 0 {
            assert_eq!(rendered, [""]);
        }
        for line in &rendered {
            assert!(
                display_width(line) <= width,
                "line {line:?} exceeds requested width {width}"
            );
            assert!(
                !line.starts_with('\u{301}'),
                "detached combining mark: {line:?}"
            );
        }
        if width > 0 {
            let all = rendered.concat();
            assert!(
                all.contains("e\u{301}"),
                "combining grapheme was split or lost"
            );
        }
        if width == 1 {
            assert!(rendered.concat().contains('�'));
        }
        if width == 2 {
            let all = rendered.concat();
            assert!(all.contains("界"));
            assert!(all.contains("👩‍💻"));
        }
    }
}

#[test]
fn cjk_words_can_wrap_in_a_box_instead_of_forcing_stacked_layout() {
    let value = result(run(6, "| H |\n| --- |\n| 中文表格 |\n"));
    assert_eq!(
        lines(&value),
        [
            "┌────┐",
            "│ H  │",
            "├────┤",
            "│ 中 │",
            "│ 文 │",
            "│ 表 │",
            "│ 格 │",
            "└────┘"
        ]
    );
}

#[test]
fn non_table_stdin_exits_with_status_two() {
    for input in [
        "ordinary text, not a table\n",
        "H\n---\nvalue\n",
        "| A |\n| --- |\n\nextra prose\n",
    ] {
        let output = run(20, input);
        assert_eq!(output.status.code(), Some(2));
        assert!(!output.stderr.is_empty());
    }
}

// Width accounting for the representative wide, combining, and joined graphemes
// used above; box-drawing characters are single-column.
fn display_width(text: &str) -> usize {
    let mut width = 0;
    let mut grapheme_width: usize = 0;
    let mut join_next = false;
    for character in text.chars() {
        if character == '\u{200d}' {
            join_next = true;
            continue;
        }
        if matches!(character as u32, 0x0300..=0x036f | 0xfe00..=0xfe0f) {
            continue;
        }
        let character_width = if is_wide(character) { 2 } else { 1 };
        if join_next {
            grapheme_width = grapheme_width.max(character_width);
            join_next = false;
        } else {
            width += grapheme_width;
            grapheme_width = character_width;
        }
    }
    width + grapheme_width
}

fn is_wide(character: char) -> bool {
    matches!(
        character as u32,
        0x1100..=0x11ff
            | 0x2e80..=0xa4cf
            | 0xa960..=0xa97f
            | 0xac00..=0xd7ff
            | 0xf900..=0xfaff
            | 0xfe30..=0xfe4f
            | 0xff00..=0xffef
            | 0x1aff0..=0x1afff
            | 0x1b000..=0x1b16f
            | 0x20000..=0x323af
            | 0x1f000..=0x1faff
    )
}
