import type { RenderElement, RenderNode } from 'claude-code'

type Elements = Record<'Box' | 'Text' | 'Button' | 'Markdown', any>

const TINT = '#2a2d33'
const LABEL = 'Ledger as a task engine: tables and links'
// A real page, so cmd+click visibly lands somewhere.
const link = (text: string, row: string) => `[${text}](https://example.com/?ledger-lab=${row})`

/** A test surface for ways to make pane rows clickable. It touches no ledger data. */
export function renderLab({ Box, Text, Button, Markdown }: Elements, presses: readonly string[], onPress: (what: string) => void): RenderElement {
  const section = (key: string, title: string, lines: string[]) => <Box key={`lab:${key}`} flexDirection="column">
    <Text weight="bold">{`── ${title}`}</Text>
    {lines.map((line, index) => <Text key={`lab:${key}:${index}`} wrap="wrap">{line}</Text>)}
  </Box>
  const sample = (row: string, title: string, note: string, body: RenderNode, tintAll = false) =>
    <Box key={`lab:row-${row}`} flexDirection="column" {...(tintAll ? { hover: { backgroundColor: TINT } } : {})}>
      <Text weight="bold" wrap="wrap">{`${row}. ${title}`}</Text>
      <Text dimColor wrap="wrap">{note}</Text>
      {body}
    </Box>
  const line = (key: string, chip: RenderNode, text: RenderNode) =>
    <Box key={key} flexDirection="row" columnGap={1} hover={{ backgroundColor: TINT }}>{chip}{text}</Box>
  return <Box key="lab" flexDirection="column" rowGap={1}>
    <Text weight="bold">∴ Interaction lab</Text>
    {section('purpose', 'What this is for', [
      'A developer test page for ledger itself. It compares ways to make a pane row clickable, so a style can be tried by hand before ledger\'s real rows adopt it.',
      'The rows below are samples. Pressing one only adds a line to the press log; it never changes your ledger.',
    ])}
    {section('usage', 'How to use it', [
      '1. Move the pointer over each row, including its heading and note.',
      '2. Click each part. The log at the bottom names what received the click.',
      '3. Cmd+click the links in B and C. The terminal should open example.com, and nothing should be logged.',
    ])}
    {section('compare', 'What to look for', [
      '• Does the hover colour flash or invert, or stay calm?',
      '• Is it clear which part can be clicked?',
      '• Does a click register at once, or lag?',
      '• Does it behave the same in another terminal, or inside tmux?',
    ])}
    {sample('A', 'Whole row is a button', 'The host inverts its colours under the pointer. The terminal sees plain text, so cmd+click has no link to open.',
      <Button key="lab:button" plain label={`▸ #12 ${LABEL}`} onPress={() => onPress('A whole-row button')} />)}
    {sample('B', 'Whole row is a link', 'The tint covers the heading and note too, but only the link text is clickable.',
      <Markdown key="lab:link-row" text={link(`▸ #12 ${LABEL}`, 'b')} onLinkPress={() => onPress('B whole-row link')} />, true)}
    {sample('C', 'Small link, plain text', 'Only the #12 chip is clickable. The rest of the row just tints.',
      line('lab:row-C-line', <Markdown key="lab:link-chip" text={link('▸ #12', 'c')} onLinkPress={() => onPress('C link chip')} />,
        <Text hover={{ bold: true }}>{LABEL}</Text>))}
    {sample('D', 'Small button, plain text', 'As C, but with a button, so the inversion stays inside the chip.',
      line('lab:row-D-line', <Button key="lab:chip-button" plain label="▸ #12" onPress={() => onPress('D button chip')} />,
        <Text>{LABEL}</Text>))}
    <Box key="lab:presses" flexDirection="column">
      <Text weight="bold">── Press log (newest first)</Text>
      {presses.length ? presses.map((press, index) => <Text key={`lab:press:${index}`}>{press}</Text>) : <Text dimColor>none yet</Text>}
    </Box>
    {section('findings', 'What we know so far', [
      '• Links are real terminal hyperlinks: the terminal draws their hover cue and handles cmd+click.',
      '• So a link can do two things: a plain click acts in the pane, and cmd+click opens a URL.',
      '• Buttons exist only inside Claude Code and always invert under the pointer.',
      '• Still open: which URL types cmd+click accepts (file://, editor links), and which ledger rows should use them.',
    ])}
  </Box>
}
