//! Inline marker lexing shared by replay and visible-text coordinates.
use super::{Diagnostic, Value, json};

pub(super) struct Marker {
    pub offset: usize,
    pub value: Option<Value>,
    pub raise: Option<bool>,
    pub span: Option<(usize, usize)>,
}
pub(super) struct Scan {
    pub visible: String,
    pub markers: Vec<Marker>,
    pub diagnostics: Vec<Diagnostic>,
    /// Raw byte ranges of recognised markup, in source order.
    pub markup: Vec<super::LedgerMarkup>,
    positions: Vec<usize>,
}
impl Scan {
    pub fn slice(&self, start: usize, end: usize) -> String {
        self.visible[self.positions[start]..self.positions[end]].to_owned()
    }
    pub fn point(&self, raw: usize) -> (usize, usize) {
        let prefix = &self.visible[..self.positions[raw]];
        (
            prefix.bytes().filter(|b| *b == b'\n').count(),
            prefix.rsplit('\n').next().unwrap_or("").chars().count(),
        )
    }
}
fn diagnostic(kind: &str, hint: &str) -> Diagnostic {
    Diagnostic {
        kind: kind.into(),
        id: None,
        detail: hint.into(),
    }
}
/// A span should wrap prose in place. One whose words already appear earlier in
/// its paragraph was retyped just to hold a marker, a visible non sequitur.
fn repeats_earlier_words(text: &str, opener: usize, close: usize) -> bool {
    let phrase = text[opener + '‹'.len_utf8()..close].trim();
    let paragraph = text[..opener].rfind("\n\n").map_or(0, |at| at + 2);
    phrase.split_whitespace().count() >= 2
        && phrase.chars().count() >= 8
        && text[paragraph..opener].contains(phrase)
}
fn id(s: &str) -> bool {
    !s.is_empty()
        && s.as_bytes()[0].is_ascii_alphanumeric()
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}
fn aliases(value: &mut Value) {
    if let Some(object) = value.as_object_mut() {
        for (short, long) in [
            ("i", "items"),
            ("t", "text"),
            ("g", "gist"),
            ("th", "thread"),
            ("ti", "title"),
            ("a", "anchors"),
        ] {
            if let Some(v) = object.remove(short) {
                object.entry(long).or_insert(v);
            }
        }
        if let Some(items) = object.get_mut("items").and_then(Value::as_array_mut) {
            for item in items {
                aliases(item);
            }
        }
    }
}
fn parse(body: &str) -> Option<(Option<Value>, Option<bool>, Option<Diagnostic>)> {
    if let Some(first) = body.chars().next() {
        if let Some(field) = match first {
            '=' => Some("gist"),
            '~' => Some("thread"),
            '#' => Some("title"),
            _ => None,
        } {
            return Some((
                Some(json!({field: body[first.len_utf8()..].trim()})),
                None,
                None,
            ));
        }
        if first == '{' {
            return Some(match serde_json::from_str::<Value>(body) {
                Ok(mut v) if v.is_object() => {
                    aliases(&mut v);
                    (Some(v), None, None)
                }
                _ => (
                    None,
                    None,
                    Some(diagnostic("v3-bad-json", "Supply a valid v2 JSON object")),
                ),
            });
        }
    }
    let mut words = body.split_whitespace();
    let token = words.next()?;
    let raise = token.starts_with('+');
    let name = token.strip_prefix('+').unwrap_or(token);
    let letter = words.next();
    if !raise && (!id(name) || letter.is_none()) {
        return None;
    }
    let fail = |kind, hint| Some((None, None, Some(diagnostic(kind, hint))));
    if !id(name) || letter.is_none() {
        return fail("v3-marker-grammar", "Correct the marker grammar");
    }
    let letter = letter.unwrap();
    let state = match letter {
        "a" => "agent",
        "w" => "working",
        "u" => "user",
        "d" => "done",
        "x" => "dropped",
        _ => {
            // Ordinary guillemet quotations are prose, not misspelled events.
            if !raise && letter.chars().count() != 1 {
                return None;
            }
            return fail("v3-unknown-state", "Use `a`, `w`, `u`, `d`, or `x`");
        }
    };
    let mut event = json!({"id":name,"on":state});
    let mut tail = vec![];
    let mut text_started = false;
    for word in words {
        if !text_started && (word.starts_with('<') || word.starts_with('>')) {
            let (key, target, follow) = if let Some(t) = word.strip_prefix("<<") {
                ("from", t, true)
            } else if let Some(t) = word.strip_prefix('<') {
                ("from", t, false)
            } else {
                ("into", &word[1..], false)
            };
            if !id(target) || !event[key].is_null() {
                return fail("v3-marker-grammar", "Correct the marker grammar");
            }
            event[key] = json!(target);
            if follow {
                event["rel"] = json!("followup");
            }
        } else {
            text_started = true;
            tail.push(word);
        }
    }
    if raise && tail.is_empty() {
        return fail("v3-raise-without-text", "Supply at most 10 words");
    }
    if !tail.is_empty() {
        event["text"] = json!(tail.join(" "));
    }
    let misuse = !event["into"].is_null() && !matches!(state, "done" | "dropped");
    if misuse {
        event.as_object_mut().unwrap().remove("into");
    }
    Some((
        Some(json!({"items":[event]})),
        Some(raise),
        misuse.then(|| diagnostic("v3-relation-misuse", "Use `d`/`x` or remove `>`")),
    ))
}

pub(super) fn scan(text: &str) -> Scan {
    let mut removed = vec![false; text.len()];
    let mut marker_starts = vec![false; text.len()];
    let mut markers = vec![];
    let mut diagnostics = vec![];
    let mut openers = vec![];
    let mut markup = vec![];
    let mut shared = None;
    let mut fence: Option<(u8, usize)> = None;
    let mut i = 0;
    while i < text.len() {
        if i == 0 || text.as_bytes()[i - 1] == b'\n' {
            let end = text[i..].find('\n').map_or(text.len(), |n| i + n + 1);
            let line = text[i..end].trim();
            let clean = line.trim_start_matches('>').trim_start();
            let byte = clean.as_bytes().first().copied().unwrap_or(0);
            let count = clean.bytes().take_while(|b| *b == byte).count();
            if let Some((open, n)) = fence {
                if byte == open && count >= n && clean[count..].trim().is_empty() {
                    fence = None;
                }
                i = end;
                continue;
            }
            let fence_start = matches!(byte, b'`' | b'~')
                && count >= 3
                && (byte != b'`' || !clean[count..].contains('`'));
            let block = line.is_empty()
                || line.starts_with("- ")
                || line.starts_with("* ")
                || line.starts_with("+ ")
                || line.starts_with('|')
                || line.starts_with('#')
                || (line.chars().next().is_some_and(|c| c.is_ascii_digit()) && line.contains(". "));
            if block || fence_start {
                for _ in openers.drain(..) {
                    diagnostics.push(diagnostic(
                        "v3-unclosed-span",
                        "End the span with a marker in that block",
                    ));
                }
                shared = None;
            }
            if fence_start {
                fence = Some((byte, count));
                i = end;
                continue;
            }
            if line.starts_with("<!-- ledger ") && line.ends_with(" -->") {
                let at = i + text[i..end].find('<').unwrap_or(0);
                markup.push(super::LedgerMarkup {
                    range: at..at + line.len(),
                    kind: super::MarkupKind::TrailerLine,
                });
                removed[i..end].fill(true);
                if end == text.len() && !text.ends_with('\n') && i > 0 {
                    removed[i - 1] = true;
                }
                i = end;
                continue;
            }
        }
        let ch = text[i..].chars().next().unwrap();
        if ch == '`' {
            let count = text[i..].bytes().take_while(|b| *b == b'`').count();
            let mut search = i + count;
            let mut close = None;
            while let Some(n) = text[search..].find('`') {
                let start = search + n;
                let run = text[start..].bytes().take_while(|b| *b == b'`').count();
                if run == count {
                    close = Some(start + run);
                    break;
                }
                search = start + run;
            }
            if let Some(end) = close.filter(|end| {
                !text[i..*end]
                    .split('\n')
                    .skip(1)
                    .any(|line| line.trim().is_empty())
            }) {
                i = end;
            } else {
                i += count;
            }
            shared = None;
            continue;
        }
        if ch == '‹' {
            openers.push(i);
            shared = None;
            i += ch.len_utf8();
            continue;
        }
        let marker_start = if ch == '›' { i + ch.len_utf8() } else { i };
        if text[marker_start..].starts_with('«') {
            if let Some(n) = text[marker_start + 2..].find('»') {
                let end = marker_start + 2 + n + 2;
                let body = &text[marker_start + 2..end - 2];
                if let Some((value, raise, diag)) = parse(body) {
                    if let Some(d) = diag {
                        diagnostics.push(d);
                    }
                    if value.is_none() && !body.starts_with('{') {
                        markers.push(Marker {
                            offset: marker_start,
                            value,
                            raise,
                            span: None,
                        });
                        shared = None;
                        i = end;
                        continue;
                    }
                    let opener = if shared.is_some() && ch != '›' {
                        None
                    } else {
                        openers.pop()
                    };
                    let span = opener.map(|start| (start, i)).or(shared);
                    if let Some(start) = opener
                        && repeats_earlier_words(text, start, i)
                    {
                        diagnostics.push(diagnostic(
                            "v3-repeated-span",
                            "Wrap the words where they stand; don't retype them",
                        ));
                    }
                    if let Some(start) = opener {
                        removed[start..start + 3].fill(true);
                        markup.push(super::LedgerMarkup {
                            range: start..start + 3,
                            kind: super::MarkupKind::Delimiter,
                        });
                        markup.push(super::LedgerMarkup {
                            range: start + 3..i,
                            kind: super::MarkupKind::Passage,
                        });
                        if ch == '›' {
                            removed[i..marker_start].fill(true);
                            markup.push(super::LedgerMarkup {
                                range: i..marker_start,
                                kind: super::MarkupKind::Delimiter,
                            });
                        }
                    } else if ch == '›' {
                        diagnostics.push(diagnostic("v3-orphan-close", "Add `‹` or remove `›`"));
                    }
                    removed[marker_start..end].fill(true);
                    marker_starts[marker_start] = true;
                    let state = value
                        .as_ref()
                        .and_then(|v| v["items"][0]["on"].as_str())
                        .map(str::to_owned);
                    markup.push(super::LedgerMarkup {
                        range: marker_start..end,
                        kind: super::MarkupKind::Marker { state },
                    });
                    markers.push(Marker {
                        offset: marker_start,
                        value,
                        raise,
                        span,
                    });
                    shared = span;
                    i = end;
                    continue;
                }
            }
        }
        if ch == '›' {
            if openers.is_empty() {
                diagnostics.push(diagnostic("v3-orphan-close", "Add `‹` or remove `›`"));
            } else {
                diagnostics.push(diagnostic(
                    "v3-detached-close",
                    "Put the marker immediately after `›`",
                ));
                // This span cannot subsequently consume another marker.
                openers.pop();
            }
        }
        shared = None;
        i += ch.len_utf8();
    }
    for _ in openers {
        diagnostics.push(diagnostic(
            "v3-unclosed-span",
            "End the span with a marker in that block",
        ));
    }
    // Match the pane's whitespace tidy: marker-only lines disappear, and only
    // whitespace runs containing a marker are collapsed.
    for (start, line) in text.split_inclusive('\n').scan(0, |offset, line| {
        let start = *offset;
        *offset += line.len();
        Some((start, line))
    }) {
        let end = start + line.trim_end_matches('\n').len();
        let has_marker = marker_starts[start..end].iter().any(|b| *b);
        if !has_marker {
            continue;
        }
        let mut pos = start;
        let mut has_text = false;
        while pos < end {
            if removed[pos] || matches!(text.as_bytes()[pos], b' ' | b'\t' | b'\r') {
                let begin = pos;
                while pos < end
                    && (removed[pos] || matches!(text.as_bytes()[pos], b' ' | b'\t' | b'\r'))
                {
                    pos += 1;
                }
                if marker_starts[begin..pos].iter().any(|b| *b) {
                    let space = (begin..pos).find(|p| !removed[*p]);
                    removed[begin..pos].fill(true);
                    if has_text && pos < end {
                        if let Some(space) = space {
                            removed[space] = false;
                        }
                    }
                }
            } else {
                has_text = true;
                pos += 1;
            }
        }
        if !has_text {
            removed[start..start + line.len()].fill(true);
        }
    }
    let mut visible = String::new();
    let mut positions = vec![0; text.len() + 1];
    for (at, ch) in text.char_indices() {
        positions[at] = visible.len();
        if !removed[at] {
            visible.push(ch);
        }
    }
    positions[text.len()] = visible.len();
    markup.sort_by_key(|m| m.range.start);
    Scan {
        visible,
        markers,
        diagnostics,
        markup,
        positions,
    }
}
