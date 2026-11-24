use serde_json::Value;
use std::{
    io::Write,
    process::{Command, Output, Stdio},
};
use unicode_width::UnicodeWidthStr;

fn run(width: usize, input: &str) -> Output {
    let mut child = Command::new(env!("CARGO_BIN_EXE_agent-ledger"))
        .args(["table", "--width", &width.to_string()])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    // The binary may exit (e.g. on bad arguments) before reading stdin.
    if let Err(error) = child.stdin.take().unwrap().write_all(input.as_bytes()) {
        assert_eq!(error.kind(), std::io::ErrorKind::BrokenPipe, "{error}");
    }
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
                assert!(matches!(
                    key.as_str(),
                    "text" | "bold" | "italic" | "code" | "row"
                ));
                if key == "row" {
                    assert!(value.as_u64().is_some());
                } else if key != "text" {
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
fn table_lines_identify_source_rows_including_the_rule_above_each_row() {
    let value = result(run(40, "| Header |\n| --- |\n| first |\n| second |\n"));
    let output = value["lines"].as_array().unwrap();
    assert_eq!(output.len(), 7);
    for (line, expected) in
        output
            .iter()
            .zip([Some(0), Some(0), Some(1), Some(1), Some(2), Some(2), None])
    {
        for span in line.as_array().unwrap() {
            assert_eq!(span["row"].as_u64(), expected);
        }
    }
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
    assert_eq!(plain.as_object().unwrap().len(), 2);
    assert_eq!(plain["row"], 1);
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
        "| H |\n| --- |\n~~~ | info\n",
        "| H |\n| --- |\n```text\n",
    ] {
        let output = run(20, input);
        assert_eq!(output.status.code(), Some(2));
        assert!(!output.stderr.is_empty());
    }
}

fn display_width(text: &str) -> usize {
    UnicodeWidthStr::width(text)
}

#[test]
fn reference_parser_accepts_short_delimiters_and_pads_pipe_free_body_rows() {
    let value = result(run(30, "A | B\n| - | :-: |\nsolo\nx | y | ignored\n\n"));
    let output = lines(&value).join("\n");
    assert!(output.contains("│ solo │   │"));
    assert!(output.contains("│ x    │ y │"));
    assert!(!output.contains("ignored"));
    assert!(result(run(1, "| H |\n| - |\n"))["lines"].is_array());
}

#[test]
fn code_backslashes_do_not_escape_closing_ticks_and_other_markers_stay_literal() {
    let value = result(run(
        80,
        "A | B\n| - | - |\n`a|b\\` | __literal__ ~~strike~~ ***triple***\n",
    ));
    assert!(has_style(&value, "a|b\\", "code"));
    assert!(
        lines(&value)
            .join("\n")
            .contains("__literal__ ~~strike~~ ***triple***")
    );
}

#[test]
fn unmatched_backtick_runs_remain_literal() {
    let value = result(run(30, "| H |\n| - |\n| ``a` |\n"));
    assert!(lines(&value).join("\n").contains("``a`"));
    assert!(
        !value["lines"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|line| line.as_array().unwrap())
            .any(|span| span.get("code").is_some())
    );
}

#[test]
fn graphemes_crossing_style_boundaries_still_obey_width() {
    for cell in ["*❤*️", "*👩*‍💻", "*e*\u{301}"] {
        for width in 1..=20 {
            let value = result(run(width, &format!("| H |\n| - |\n| {cell} |\n")));
            for line in lines(&value) {
                assert!(
                    display_width(&line) <= width,
                    "{cell:?} at width {width}: {line:?}"
                );
            }
        }
    }
}

#[test]
fn invalid_width_arguments_exit_two() {
    for args in [
        vec!["table"],
        vec!["table", "--width", "-1"],
        vec!["table", "--width", "nope"],
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_agent-ledger"))
            .args(args)
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(2));
    }
}
