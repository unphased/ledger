import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { snapshotFor } from '../tests/gen-fixtures.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const maxBuffer = 128 * 1024 * 1024

function defaultLedgerDir() {
  if (process.env.LEDGER_DIR) return process.env.LEDGER_DIR
  if (process.env.XDG_STATE_HOME) return join(process.env.XDG_STATE_HOME, 'ledger')
  return join(process.env.HOME ?? '', '.local', 'state', 'ledger')
}

function firstDifference(expected, actual, path = '$') {
  if (Object.is(expected, actual)) return null
  if (expected === null || actual === null || typeof expected !== 'object' || typeof actual !== 'object') {
    return { path, expected, actual }
  }
  if (Array.isArray(expected) !== Array.isArray(actual)) return { path, expected, actual }
  if (Array.isArray(expected)) {
    if (expected.length !== actual.length) return { path: `${path}.length`, expected: expected.length, actual: actual.length }
    for (let index = 0; index < expected.length; index++) {
      const difference = firstDifference(expected[index], actual[index], `${path}[${index}]`)
      if (difference) return difference
    }
    return null
  }
  const keys = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort()
  for (const key of keys) {
    const inExpected = Object.prototype.hasOwnProperty.call(expected, key)
    const inActual = Object.prototype.hasOwnProperty.call(actual, key)
    if (!inExpected || !inActual) return { path: `${path}.${key}`, expected: inExpected ? expected[key] : '(missing)', actual: inActual ? actual[key] : '(missing)' }
    const difference = firstDifference(expected[key], actual[key], `${path}.${key}`)
    if (difference) return difference
  }
  return null
}

function normalizeSnapshot(snapshot) {
  delete snapshot.anomalies
  for (const exchange of snapshot.exchanges ?? []) {
    delete exchange.turns
    delete exchange.finalId
    delete exchange.finalLast
  }
  for (const item of snapshot.items ?? []) {
    for (const event of item.history ?? []) delete event.k
  }
  return snapshot
}

function main(transcripts) {
  if (transcripts.length === 0) {
    console.error('usage: node scripts/parity.mjs <transcript.jsonl> [...]')
    process.exitCode = 2
    return
  }

  const ledgerDir = resolve(defaultLedgerDir())
  for (const inputPath of transcripts) {
    const transcriptPath = resolve(inputPath)
    const sessionId = basename(transcriptPath).replace(/\.[^.]*$/, '')
    const logPath = join(ledgerDir, `${sessionId}.jsonl`)
    const logText = existsSync(logPath) ? readFileSync(logPath, 'utf8') : ''
    const tsSnapshot = snapshotFor(readFileSync(inputPath, 'utf8'), logText, sessionId, transcriptPath)
    const rustOutput = execFileSync('cargo', ['run', '-q', '--', 'show', transcriptPath, '--json'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, LEDGER_DIR: ledgerDir },
      maxBuffer,
    })
    const rustSnapshot = normalizeSnapshot(JSON.parse(rustOutput))
    const difference = firstDifference(normalizeSnapshot(tsSnapshot), rustSnapshot)
    if (difference) {
      console.error(`${transcriptPath}: ${difference.path}`)
      process.exitCode = 1
    } else {
      console.log(`ok ${transcriptPath}`)
    }
  }
}

try {
  main(process.argv.slice(2))
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
