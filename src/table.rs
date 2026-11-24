use serde::Serialize;
use std::{
    env,
    io::{self, Read, Write},
};
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

const USAGE: &str = "usage: agent-ledger table --width N < table.md";

pub fn run() -> i32 {
    let args = env::args_os().skip(2).collect::<Vec<_>>();
    if args.len() == 1 && (args[0] == "--help" || args[0] == "-h") {
        println!("{USAGE}");
        return 0;
    }
    if args.len() != 2 || args[0] != "--width" {
        return fail(USAGE.into());
    }
    let Some(width) = args[1]
        .to_str()
        .and_then(|value| value.parse::<usize>().ok())
    else {
        return fail(format!("invalid table width\n{USAGE}"));
    };

    let mut input = String::new();
    if let Err(error) = io::stdin().read_to_string(&mut input) {
        return fail(format!("could not read stdin: {error}"));
    }
    let Some(table) = parse_table(&input) else {
        return fail("stdin must contain exactly one GFM table".into());
    };
    let lines = render(&table, width);
    let mut stdout = io::stdout().lock();
    if let Err(error) = serde_json::to_writer(&mut stdout, &Output { lines })
        .and_then(|_| stdout.write_all(b"\n").map_err(serde_json::Error::io))
        && error.io_error_kind() != Some(io::ErrorKind::BrokenPipe)
    {
        return fail(format!("could not write output: {error}"));
    }
    0
}

fn fail(message: String) -> i32 {
    eprintln!("agent-ledger: table: {message}");
    2
}

#[derive(Serialize)]
struct Output {
    lines: Vec<Vec<Span>>,
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
struct Style {
    bold: bool,
    italic: bool,
    code: bool,
}

#[derive(Clone, Serialize)]
struct Span {
    text: String,
    // Repeat line ownership on spans to preserve the existing array-of-spans wire format.
    #[serde(skip_serializing_if = "Option::is_none")]
    row: Option<usize>,
    #[serde(skip_serializing_if = "is_false")]
    bold: bool,
    #[serde(skip_serializing_if = "is_false")]
    italic: bool,
    #[serde(skip_serializing_if = "is_false")]
    code: bool,
}

fn is_false(value: &bool) -> bool {
    !value
}

impl Span {
    fn new(text: String, style: Style) -> Self {
        Self {
            text,
            row: None,
            bold: style.bold,
            italic: style.italic,
            code: style.code,
        }
    }

    fn style(&self) -> Style {
        Style {
            bold: self.bold,
            italic: self.italic,
            code: self.code,
        }
    }
}

#[derive(Clone, Copy)]
enum Alignment {
    Left,
    Center,
    Right,
}

struct Table {
    headers: Vec<String>,
    alignments: Vec<Alignment>,
    rows: Vec<Vec<String>>,
}

struct ParsedRow {
    cells: Vec<String>,
    separators: usize,
}

fn parse_table(input: &str) -> Option<Table> {
    let lines = input.lines().collect::<Vec<_>>();
    let header_line = *lines.first()?;
    if starts_block_construct(header_line) {
        return None;
    }
    let header = parse_row(header_line);
    if header.separators == 0 || header.cells.is_empty() {
        return None;
    }
    let delimiter_line = *lines.get(1)?;
    if starts_block_construct(delimiter_line) {
        return None;
    }
    let delimiter = parse_row(delimiter_line);
    if delimiter.separators == 0 || delimiter.cells.len() != header.cells.len() {
        return None;
    }
    let alignments = delimiter
        .cells
        .iter()
        .map(|cell| parse_alignment(cell))
        .collect::<Option<Vec<_>>>()?;

    let mut rows = Vec::new();
    let mut index = 2;
    while index < lines.len() {
        let line = lines[index];
        if line.trim().is_empty() || starts_block_construct(line) || starts_fence(line) {
            break;
        }
        let row = parse_row(line);
        let mut cells = row.cells;
        cells.truncate(header.cells.len());
        cells.resize_with(header.cells.len(), String::new);
        rows.push(cells);
        index += 1;
    }
    if lines[index..].iter().any(|line| !line.trim().is_empty()) {
        return None;
    }
    Some(Table {
        headers: header.cells,
        alignments,
        rows,
    })
}

fn starts_fence(line: &str) -> bool {
    let trimmed = line.trim_start_matches(' ');
    if line.len() - trimmed.len() > 3 {
        return false;
    }
    trimmed.starts_with("```") || trimmed.starts_with("~~~")
}

fn starts_block_construct(line: &str) -> bool {
    let indentation =
        line.chars()
            .take_while(|ch| matches!(ch, ' ' | '\t'))
            .fold(0, |column, ch| match ch {
                '\t' => (column / 4 + 1) * 4,
                _ => column + 1,
            });
    if indentation >= 4 {
        return true;
    }
    let trimmed = line.trim_start();
    if trimmed.starts_with('|') {
        return false;
    }

    let heading_marks = trimmed.chars().take_while(|&ch| ch == '#').count();
    let heading = (1..=6).contains(&heading_marks)
        && trimmed[heading_marks..]
            .chars()
            .next()
            .is_none_or(char::is_whitespace);
    let blockquote = trimmed.starts_with('>');
    let list = starts_list_marker(trimmed);
    let thematic = {
        let compact = trimmed
            .chars()
            .filter(|ch| !ch.is_whitespace())
            .collect::<String>();
        compact.len() >= 3
            && (compact.chars().all(|ch| ch == '-')
                || compact.chars().all(|ch| ch == '*')
                || compact.chars().all(|ch| ch == '_'))
    };
    heading || blockquote || list || thematic
}

fn starts_list_marker(line: &str) -> bool {
    let mut chars = line.chars();
    match chars.next() {
        Some('*' | '+' | '-') => chars.next().is_some_and(char::is_whitespace),
        Some(first) if first.is_ascii_digit() => {
            let mut rest = line;
            while let Some(ch) = rest.chars().next() {
                if ch.is_ascii_digit() {
                    rest = &rest[ch.len_utf8()..];
                } else {
                    break;
                }
            }
            rest.strip_prefix('.')
                .or_else(|| rest.strip_prefix(')'))
                .and_then(|tail| tail.chars().next())
                .is_some_and(char::is_whitespace)
        }
        _ => false,
    }
}

fn parse_row(line: &str) -> ParsedRow {
    let mut separators = Vec::new();
    let mut code_ticks = 0usize;
    let mut index = 0usize;
    while index < line.len() {
        let ch = line[index..].chars().next().unwrap();
        if ch == '`' {
            let run_len = line[index..].chars().take_while(|&ch| ch == '`').count();
            if code_ticks == 0 {
                if !is_escaped(line, index)
                    && find_closing(line, index + run_len, '`', run_len).is_some()
                {
                    code_ticks = run_len;
                }
            } else if code_ticks == run_len {
                code_ticks = 0;
            }
            index += run_len;
            continue;
        }
        if ch == '|' && code_ticks == 0 && !is_escaped(line, index) {
            separators.push(index);
        }
        index += ch.len_utf8();
    }
    if separators.is_empty() {
        return ParsedRow {
            cells: vec![line.trim().to_string()],
            separators: 0,
        };
    }

    let leading_pipe = line[..separators[0]].trim().is_empty();
    let trailing_pipe = line[separators[separators.len() - 1] + 1..]
        .trim()
        .is_empty();
    let mut starts = Vec::with_capacity(separators.len() + 1);
    let mut ends = Vec::with_capacity(separators.len() + 1);
    let mut start = 0;
    for &separator in &separators {
        starts.push(start);
        ends.push(separator);
        start = separator + 1;
    }
    starts.push(start);
    ends.push(line.len());

    let first = usize::from(leading_pipe);
    let end = ends.len() - usize::from(trailing_pipe);
    let cells = (first..end)
        .map(|cell_index| {
            line[starts[cell_index]..ends[cell_index]]
                .trim()
                .to_string()
        })
        .collect();
    ParsedRow {
        cells,
        separators: separators.len(),
    }
}

fn find_closing(text: &str, mut index: usize, marker: char, run_len: usize) -> Option<usize> {
    while index < text.len() {
        let ch = text[index..].chars().next()?;
        if ch == marker {
            let found_len = text[index..]
                .chars()
                .take_while(|&next| next == marker)
                .count();
            if found_len == run_len && (marker == '`' || !is_escaped(text, index)) {
                return Some(index);
            }
            index += found_len;
        } else {
            index += ch.len_utf8();
        }
    }
    None
}

fn is_escaped(text: &str, index: usize) -> bool {
    text[..index]
        .chars()
        .rev()
        .take_while(|&ch| ch == '\\')
        .count()
        % 2
        == 1
}

fn parse_alignment(cell: &str) -> Option<Alignment> {
    let cell = cell.trim();
    let left = cell.starts_with(':');
    let right = cell.ends_with(':');
    let start = usize::from(left);
    let end = cell.len().saturating_sub(usize::from(right));
    if start > end {
        return None;
    }
    let dashes = &cell[start..end];
    if dashes.is_empty() || !dashes.chars().all(|ch| ch == '-') {
        return None;
    }
    Some(match (left, right) {
        (true, true) => Alignment::Center,
        (false, true) => Alignment::Right,
        _ => Alignment::Left,
    })
}

fn inline_text(text: &str, base: Style) -> Vec<Span> {
    let mut spans = Vec::new();
    let mut plain = String::new();
    let mut index = 0;
    while index < text.len() {
        let ch = text[index..].chars().next().unwrap();
        if ch == '\\' {
            let next_index = index + 1;
            if let Some(next) = text.get(next_index..).and_then(|tail| tail.chars().next())
                && next.is_ascii_punctuation()
            {
                plain.push(next);
                index = next_index + next.len_utf8();
                continue;
            }
            plain.push(ch);
            index += ch.len_utf8();
            continue;
        }

        let (marker, run_len, style) = match ch {
            '`' => {
                let run = text[index..]
                    .chars()
                    .take_while(|&next| next == '`')
                    .count();
                ('`', run, Style { code: true, ..base })
            }
            '*' => {
                let run = text[index..]
                    .chars()
                    .take_while(|&next| next == '*')
                    .count();
                if run == 2 {
                    ('*', 2, Style { bold: true, ..base })
                } else {
                    (
                        '*',
                        run,
                        Style {
                            italic: true,
                            ..base
                        },
                    )
                }
            }
            '_' => {
                let run = text[index..]
                    .chars()
                    .take_while(|&next| next == '_')
                    .count();
                (
                    '_',
                    run,
                    Style {
                        italic: true,
                        ..base
                    },
                )
            }
            _ => {
                plain.push(ch);
                index += ch.len_utf8();
                continue;
            }
        };
        let supported_run = match marker {
            '`' => true,
            '*' => run_len == 1 || run_len == 2,
            '_' => run_len == 1,
            _ => false,
        };
        if !supported_run {
            plain.push_str(&text[index..index + run_len]);
            index += run_len;
            continue;
        }
        let Some(close) = find_closing(text, index + run_len, marker, run_len) else {
            plain.push_str(&text[index..index + run_len]);
            index += run_len;
            continue;
        };

        push_span(&mut spans, std::mem::take(&mut plain), base);
        let inner = &text[index + run_len..close];
        if marker == '`' {
            push_span(&mut spans, inner.to_string(), style);
        } else {
            let nested = inline_text(inner, style);
            for span in nested {
                let style = span.style();
                push_span(&mut spans, span.text, style);
            }
        }
        index = close + run_len;
    }
    push_span(&mut spans, plain, base);
    spans
}

fn push_span(spans: &mut Vec<Span>, text: String, style: Style) {
    if text.is_empty() {
        return;
    }
    if let Some(last) = spans.last_mut()
        && last.style() == style
    {
        last.text.push_str(&text);
    } else {
        spans.push(Span::new(text, style));
    }
}

fn visible_text(cell: &str) -> String {
    inline_text(cell, Style::default())
        .into_iter()
        .map(|span| span.text)
        .collect()
}

fn measure_column_widths(table: &Table) -> (Vec<usize>, Vec<usize>) {
    let mut maximums = table
        .headers
        .iter()
        .map(|header| UnicodeWidthStr::width(visible_text(header).as_str()).max(1))
        .collect::<Vec<_>>();
    let mut minimums = table
        .headers
        .iter()
        .map(|header| minimum_cell_width(&visible_text(header)).max(1))
        .collect::<Vec<_>>();
    for row in &table.rows {
        for (column, cell) in row.iter().enumerate() {
            let visible = visible_text(cell);
            maximums[column] = maximums[column].max(UnicodeWidthStr::width(visible.as_str()));
            minimums[column] = minimums[column].max(minimum_cell_width(&visible));
        }
    }
    (maximums, minimums)
}

fn minimum_cell_width(cell: &str) -> usize {
    cell.split_whitespace()
        .map(minimum_word_width)
        .max()
        .unwrap_or(0)
}

fn minimum_word_width(word: &str) -> usize {
    let mut minimum = 0;
    let mut unbreakable_width = 0;
    for grapheme in word.graphemes(true) {
        let grapheme_width = UnicodeWidthStr::width(grapheme);
        if grapheme.chars().any(is_cjk_character) {
            minimum = minimum.max(unbreakable_width).max(grapheme_width);
            unbreakable_width = 0;
        } else {
            unbreakable_width = unbreakable_width.saturating_add(grapheme_width);
        }
    }
    minimum.max(unbreakable_width)
}

fn is_cjk_character(character: char) -> bool {
    matches!(
        character as u32,
        0x1100..=0x11FF
            | 0x2E80..=0xA4CF
            | 0xA960..=0xA97F
            | 0xAC00..=0xD7FF
            | 0xF900..=0xFAFF
            | 0xFE30..=0xFE4F
            | 0xFF00..=0xFFEF
            | 0x1AFF0..=0x1AFFF
            | 0x1B000..=0x1B16F
            | 0x20000..=0x323AF
    )
}

fn render(table: &Table, width: usize) -> Vec<Vec<Span>> {
    if width == 0 {
        return vec![vec![Span::new(String::new(), Style::default())]];
    }
    let (maximums, minimums) = measure_column_widths(table);
    let available = width.saturating_sub(table.headers.len().saturating_mul(3).saturating_add(1));
    if minimums.iter().sum::<usize>() > available {
        render_stacked(table, width)
    } else {
        render_boxed(table, maximums, minimums, available)
    }
}

fn allocate_column_widths(maximums: &[usize], minimums: &[usize], budget: usize) -> Vec<usize> {
    if maximums.iter().sum::<usize>() <= budget {
        return maximums.to_vec();
    }
    let weights = maximums
        .iter()
        .zip(minimums)
        .map(|(maximum, minimum)| maximum.saturating_sub(*minimum))
        .collect::<Vec<_>>();
    let extras = distribute_proportionally(&weights, budget - minimums.iter().sum::<usize>());
    minimums
        .iter()
        .zip(extras)
        .map(|(minimum, extra)| minimum + extra)
        .collect()
}

fn distribute_proportionally(weights: &[usize], budget: usize) -> Vec<usize> {
    let weight_sum = weights.iter().map(|&weight| weight as u128).sum::<u128>();
    if weight_sum == 0 {
        return vec![0; weights.len()];
    }
    let mut shares = Vec::with_capacity(weights.len());
    let mut remainders = Vec::with_capacity(weights.len());
    let mut assigned = 0;
    for (index, &weight) in weights.iter().enumerate() {
        let product = (budget as u128) * (weight as u128);
        let share = (product / weight_sum) as usize;
        assigned += share;
        shares.push(share);
        remainders.push((index, product % weight_sum));
    }
    remainders.sort_by(|(left_index, left), (right_index, right)| {
        right.cmp(left).then_with(|| left_index.cmp(right_index))
    });
    for (index, _) in remainders.into_iter().take(budget - assigned) {
        shares[index] += 1;
    }
    shares
}

#[derive(Clone)]
struct Token {
    text: String,
    style: Style,
    width: usize,
    whitespace: bool,
    cjk_break: bool,
}

fn wrap(runs: &[Span], width: usize) -> Vec<Vec<Span>> {
    // A grapheme can cross Markdown style boundaries (e.g. a variation selector).
    // Segment the complete visible text, then combine styles touching each glyph.
    let text = runs
        .iter()
        .map(|span| span.text.as_str())
        .collect::<String>();
    let mut tokens = Vec::new();
    let mut run_index = 0;
    let mut run_start = 0;
    for (start, grapheme) in text.grapheme_indices(true) {
        while run_index < runs.len() && run_start + runs[run_index].text.len() <= start {
            run_start += runs[run_index].text.len();
            run_index += 1;
        }
        let mut style = Style::default();
        let mut offset = run_start;
        for run in &runs[run_index..] {
            if offset >= start + grapheme.len() {
                break;
            }
            style.bold |= run.bold;
            style.italic |= run.italic;
            style.code |= run.code;
            offset += run.text.len();
        }
        tokens.push(Token {
            text: grapheme.to_string(),
            style,
            width: UnicodeWidthStr::width(grapheme),
            whitespace: grapheme.chars().all(char::is_whitespace),
            cjk_break: grapheme.chars().any(is_cjk_character),
        });
    }

    let mut lines = Vec::new();
    let mut current = Vec::new();
    let mut current_width = 0usize;
    let mut pending_space = Vec::new();
    let mut index = 0;
    while index < tokens.len() {
        if tokens[index].whitespace {
            if !current.is_empty() {
                pending_space.push(tokens[index].clone());
            }
            index += 1;
            continue;
        }

        let mut end = index;
        let mut word_width = 0usize;
        while end < tokens.len() && !tokens[end].whitespace && !tokens[end].cjk_break {
            word_width = word_width.saturating_add(tokens[end].width);
            end += 1;
        }
        if end == index {
            word_width = tokens[index].width;
            end += 1;
        }
        let space_width = pending_space.iter().map(|token| token.width).sum::<usize>();
        if !current.is_empty()
            && current_width
                .saturating_add(space_width)
                .saturating_add(word_width)
                > width
        {
            lines.push(std::mem::take(&mut current));
            current_width = 0;
            pending_space.clear();
        } else if !current.is_empty() {
            for space in pending_space.drain(..) {
                current_width = current_width.saturating_add(space.width);
                push_span(&mut current, space.text, space.style);
            }
        }
        pending_space.clear();

        while index < end {
            let token = &tokens[index];
            let (text, token_width) = if token.width > width {
                ("�", 1)
            } else {
                (token.text.as_str(), token.width)
            };
            if !current.is_empty() && current_width.saturating_add(token_width) > width {
                lines.push(std::mem::take(&mut current));
                current_width = 0;
            }
            push_span(&mut current, text.to_string(), token.style);
            current_width = current_width.saturating_add(token_width);
            index += 1;
        }
    }
    if !current.is_empty() || lines.is_empty() {
        lines.push(current);
    }
    lines
}

fn spans_width(spans: &[Span]) -> usize {
    spans
        .iter()
        .map(|span| UnicodeWidthStr::width(span.text.as_str()))
        .sum()
}

fn render_boxed(
    table: &Table,
    maximums: Vec<usize>,
    minimums: Vec<usize>,
    available: usize,
) -> Vec<Vec<Span>> {
    let widths = allocate_column_widths(&maximums, &minimums, available);
    let mut output = vec![border(&widths, '┌', '┬', '┐')];
    let header_lines = table
        .headers
        .iter()
        .zip(&widths)
        .map(|(header, &column_width)| {
            wrap(
                &inline_text(
                    header,
                    Style {
                        bold: true,
                        ..Style::default()
                    },
                ),
                column_width,
            )
        })
        .collect::<Vec<_>>();
    output.extend(render_row(&header_lines, &widths, &table.alignments));
    mark_row(&mut output, 0);

    for (row_index, row) in table.rows.iter().enumerate() {
        let start = output.len();
        output.push(border(&widths, '├', '┼', '┤'));
        let cell_lines = row
            .iter()
            .zip(&widths)
            .map(|(cell, &column_width)| wrap(&inline_text(cell, Style::default()), column_width))
            .collect::<Vec<_>>();
        output.extend(render_row(&cell_lines, &widths, &table.alignments));
        mark_row(&mut output[start..], row_index + 1);
    }
    output.push(border(&widths, '└', '┴', '┘'));
    output
}

fn mark_row(lines: &mut [Vec<Span>], row: usize) {
    for span in lines.iter_mut().flatten() {
        span.row = Some(row);
    }
}

fn render_row(
    cells: &[Vec<Vec<Span>>],
    widths: &[usize],
    alignments: &[Alignment],
) -> Vec<Vec<Span>> {
    let height = cells.iter().map(Vec::len).max().unwrap_or(1).max(1);
    let mut output = Vec::with_capacity(height);
    for row_index in 0..height {
        let mut line = vec![Span::new("│ ".into(), Style::default())];
        for (column, &column_width) in widths.iter().enumerate() {
            let cell = cells
                .get(column)
                .and_then(|cell_lines| cell_lines.get(row_index));
            let used = cell.map_or(0, |spans| spans_width(spans));
            let padding = column_width.saturating_sub(used);
            let left = match alignments.get(column).copied().unwrap_or(Alignment::Left) {
                Alignment::Left => 0,
                Alignment::Center => padding / 2,
                Alignment::Right => padding,
            };
            if left > 0 {
                line.push(Span::new(" ".repeat(left), Style::default()));
            }
            if let Some(cell) = cell {
                line.extend(cell.iter().cloned());
            }
            let right = padding.saturating_sub(left);
            if right > 0 {
                line.push(Span::new(" ".repeat(right), Style::default()));
            }
            if column + 1 == widths.len() {
                line.push(Span::new(" │".into(), Style::default()));
            } else {
                line.push(Span::new(" │ ".into(), Style::default()));
            }
        }
        output.push(line);
    }
    output
}

fn border(widths: &[usize], left: char, join: char, right: char) -> Vec<Span> {
    let mut text = left.to_string();
    for (index, width) in widths.iter().enumerate() {
        text.push_str(&"─".repeat(width.saturating_add(2)));
        text.push(if index + 1 == widths.len() {
            right
        } else {
            join
        });
    }
    vec![Span::new(text, Style::default())]
}

fn render_stacked(table: &Table, width: usize) -> Vec<Vec<Span>> {
    let mut output = Vec::new();
    if table.rows.is_empty() {
        for header in &table.headers {
            let mut spans = inline_text(
                header,
                Style {
                    bold: true,
                    ..Style::default()
                },
            );
            push_span(
                &mut spans,
                ":".into(),
                Style {
                    bold: true,
                    ..Style::default()
                },
            );
            output.extend(wrap(&spans, width));
        }
        mark_row(&mut output, 0);
        return output;
    }
    for (row_index, row) in table.rows.iter().enumerate() {
        let start = output.len();
        if row_index > 0 {
            output.push(vec![Span::new(String::new(), Style::default())]);
        }
        for (header, cell) in table.headers.iter().zip(row) {
            let mut spans = inline_text(
                header,
                Style {
                    bold: true,
                    ..Style::default()
                },
            );
            push_span(
                &mut spans,
                ": ".into(),
                Style {
                    bold: true,
                    ..Style::default()
                },
            );
            for span in inline_text(cell, Style::default()) {
                let style = span.style();
                push_span(&mut spans, span.text, style);
            }
            output.extend(wrap(&spans, width));
        }
        mark_row(&mut output[start..], row_index + 1);
    }
    output
}
