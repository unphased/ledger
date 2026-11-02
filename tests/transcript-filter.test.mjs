// Runs the mod's real jq filter on a small transcript; the plugin tests only
// compare argv, so a filter jq cannot compile would otherwise pass them.
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { TRANSCRIPT_FILTER } from '../claude/hooks/ledger.ts'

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
console.log('transcript filter: ok')
