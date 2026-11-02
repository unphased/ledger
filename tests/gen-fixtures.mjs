import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { TRANSCRIPT_FILTER, parseFilteredRows, parseLedger, toSnapshot } from '../claude/hooks/ledger.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const maxBuffer = 128 * 1024 * 1024

/** Replay a raw fixture through jq and the same TypeScript parser used by the plugin. */
export function snapshotFor(transcriptText, logText, sessionId, transcriptPath) {
  const filtered = execFileSync('jq', ['-c', TRANSCRIPT_FILTER], {
    cwd: root,
    encoding: 'utf8',
    input: transcriptText,
    maxBuffer,
  })
  const rows = parseFilteredRows(filtered)
  return toSnapshot(parseLedger(logText, rows), rows, sessionId, transcriptPath)
}

export function generateFixtures() {
  const fixtures = join(root, 'fixtures')
  for (const name of readdirSync(fixtures).sort()) {
    const dir = join(fixtures, name)
    const transcriptFile = join(dir, 'transcript.jsonl')
    if (!existsSync(transcriptFile)) continue
    const transcriptPath = relative(root, transcriptFile)
    const logFile = join(dir, 'log.jsonl')
    const snapshot = snapshotFor(
      readFileSync(transcriptFile, 'utf8'),
      existsSync(logFile) ? readFileSync(logFile, 'utf8') : '',
      basename(transcriptFile).replace(/\.[^.]*$/, ''),
      transcriptPath,
    )
    writeFileSync(join(dir, 'expected.json'), `${JSON.stringify(snapshot, null, 2)}\n`)
    console.log(`generated ${transcriptPath}`)
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) generateFixtures()
