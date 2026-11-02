// Runs the mod's real jq filter on a small transcript; the plugin tests only
// compare argv, so a filter jq cannot compile would otherwise pass them.
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import assert from 'node:assert/strict'
import { TRANSCRIPT_FILTER } from '../claude/hooks/ledger.ts'
import pluginSnapshots from '../claude/hooks/fixtures.ts'

const lines = [
  { type: 'user', uuid: 'u1', message: { role: 'user', content: 'first ask' } },
  { type: 'user', uuid: 'u2', message: { role: 'user', content: [{ type: 'text', text: '  \n ' }, { type: 'image' }] } },
  { type: 'user', uuid: 'u3', message: { role: 'user', content: '<task-notification>x</task-notification>' } },
  { type: 'user', uuid: 'u4', message: { role: 'user', content: '[Request interrupted by user]' } },
  { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } },
  { type: 'system', subtype: 'compact_boundary', uuid: 'c1', timestamp: '2026-01-01T00:00:00Z', compactMetadata: { trigger: 'auto', preTokens: 427000, postTokens: 14000 } },
  { type: 'ai-title', aiTitle: 'Auto named', sessionId: 's1' },
  { type: 'custom-title', customTitle: 'Hand named', sessionId: 's1' },
  { type: 'custom-title', customTitle: '', sessionId: 's1' },
]
const out = execFileSync('jq', ['-c', TRANSCRIPT_FILTER], { input: lines.map((l) => JSON.stringify(l)).join('\n') })
const rows = out.toString().trim().split('\n').map((l) => JSON.parse(l))
assert.deepEqual(rows, [
  { uuid: 'u1', kind: 'prompt', text: 'first ask' },
  { uuid: 'u2', kind: 'prompt', text: '[attachment]' },
  { uuid: 'a1', kind: 'assistant', text: 'done' },
  { uuid: 'c1', kind: 'compact', trigger: 'auto', preTokens: 427000, postTokens: 14000 },
  { kind: 'title', title: 'Auto named', source: 'ai' },
  { kind: 'title', title: 'Hand named', source: 'custom' },
])
const longReply = `${'x'.repeat(1700)}\n<!-- ledger {"gist":"early"} -->\n
documentation:\n\`\`\`\n<!-- ledger {"gist":"fenced"} -->\n\`\`\`\n${'y'.repeat(1600)}\n<!-- ledger {"thread":"latest"} -->`
const longOutput = execFileSync('jq', ['-c', TRANSCRIPT_FILTER], {
  input: JSON.stringify({
    type: 'assistant', uuid: 'long', message: { role: 'assistant', content: [{ type: 'text', text: longReply }] },
  }),
})
const longRow = JSON.parse(longOutput.toString())
assert.equal(longRow.text.length, 1500)
assert.equal(longRow.ledgerText, '<!-- ledger {"gist":"early"} -->\n<!-- ledger {"thread":"latest"} -->')

// Keep the sandbox-compatible plugin fixture bundle tied to the canonical snapshots.
const fixtures = new URL('../fixtures/', import.meta.url)
const snapshots = Object.fromEntries(readdirSync(fixtures).sort().map(name => [
  name, JSON.parse(readFileSync(new URL(`${name}/expected.json`, fixtures), 'utf8')),
]))
assert.deepEqual(pluginSnapshots, snapshots)

console.log('transcript filter + plugin fixture freshness: ok')
