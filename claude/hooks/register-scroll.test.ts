import { expect, test } from 'claude-code/testing'
import type { EngineInterface, On } from 'claude-code'
import type { TranscriptRow } from './ledger'

import { parseLedger, toSnapshot } from './ledger'
import { register } from './register'

const TRANSCRIPT = '/cfg/projects/-work-demo/s1.jsonl'
const ROWS: TranscriptRow[] = [
  { uuid: 'p1', kind: 'prompt', text: 'Question' },
  { uuid: 'f1', kind: 'assistant', text: 'Answer' },
]
const snapshot = (gist = 'First', exchange = true, item = true) => {
  const rows = exchange ? ROWS : []
  const ledger = exchange ? JSON.stringify({ v: 1, n: 1, prompt_id: 'p1', final_id: 'f1', gist, thread: 'Test', ...(item ? { asks: [{ id: 'ask', text: 'A task' }] } : {}) }) : ''
  return JSON.stringify(toSnapshot(parseLedger(ledger, rows), rows, 's1', TRANSCRIPT))
}

type Hook = (engine: EngineInterface, event: any, next: (event: any) => Promise<any>) => any

// The native test kit's ui.scroll notification cannot observe direct $.ui.scroll calls.
async function harness(surface: 'terminal' | 'desktop') {
  const hooks = new Map<string, Hook>()
  const values = new Map<string, unknown>()
  const versions = new Map<string, number>()
  const scrolls: unknown[] = []
  const placedAtScroll: boolean[] = []
  const processCalls: string[][] = []
  let currentSnapshot = snapshot()
  let placed = false
  let failScroll = false
  let beforeRead: ((key: string) => Promise<void>) | undefined
  const keyOf = (ref: { plugin: string; key: string }) => `${ref.plugin}:${ref.key}`
  const engine = {
    state: {
      get: async (ref: { plugin: string; key: string }) => {
        const held = { value: values.get(keyOf(ref)), version: versions.get(keyOf(ref)) ?? 0 }
        await beforeRead?.(ref.key)
        return held
      },
      set: async (ref: { plugin: string; key: string }, value: unknown, options?: { ifVersion?: number }) => {
        const key = keyOf(ref)
        const version = versions.get(key) ?? 0
        if (options?.ifVersion !== undefined && options.ifVersion !== version) return { isSet: false, version }
        values.set(key, value)
        versions.set(key, version + 1)
        return { isSet: true, version: version + 1 }
      },
    },
    env: { get: async (name: string) => ({ HOME: '/h', CLAUDE_CONFIG_DIR: '/cfg' } as Record<string, string>)[name] },
    session: { id: async () => 's1', cwd: async () => '/work/demo' },
    fs: { read: async () => '', exists: async () => true, list: async () => [] },
    process: { run: async (argv: readonly string[]) => {
      processCalls.push([...argv])
      return { exitCode: 0, stdout: argv[1] === 'show' ? currentSnapshot : '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false }
    } },
    command: { register: async () => ({ command: 'ledger' }) },
    tool: { register: async () => ({ tool: 'mcp__ledger__ledger' }) },
    clock: { sleep: async () => {} },
    ui: {
      invalidate: () => {},
      scroll: async (args: unknown) => { scrolls.push(args); placedAtScroll.push(placed); if (failScroll) throw new Error('pane unavailable'); return {} },
    },
  } as unknown as EngineInterface
  const on = ((event: string, matcherOrHook: unknown, matchedHook?: Hook) => {
    const hook = typeof matcherOrHook === 'function' ? matcherOrHook as Hook : matchedHook
    if (hook) hooks.set(event, hook)
  }) as On
  register(on, {} as never)
  const invoke = async (name: string, event: any, result: any = {}) => hooks.get(name)!(engine, event, async nextEvent => {
    if (name === 'ui.open' && nextEvent.id === 'ledger') placed = true
    return result
  })
  await invoke('session.start', { cwd: '/work/demo', surface, isInteractive: true }, { cwd: '/work/demo' })
  return {
    scrolls,
    placedAtScroll,
    processCalls,
    invoke,
    setSnapshot: (value: string) => { currentSnapshot = value },
    setState: async (key: 'expanded' | 'inspected', value: string | number | null) => { await engine.state.set({ plugin: 'ledger', key }, value) },
    state: async (key: 'expanded' | 'inspected') => (await engine.state.get({ plugin: 'ledger', key })).value,
    failScroll: (value: boolean) => { failScroll = value },
    holdRead: (key: string) => {
      let release!: () => void
      let notify!: () => void
      const waiting = new Promise<void>(resolve => { release = resolve })
      const reached = new Promise<void>(resolve => { notify = resolve })
      let held = false
      beforeRead = async requested => {
        if (requested !== key || held) return
        held = true
        notify()
        await waiting
      }
      return { reached, release }
    },
  }
}

const turn = (reason: string) => ({ answer: 'Ordinary answer', isAborted: false, reason, turnId: 't1', durationMs: 1 })

for (const surface of ['terminal', 'desktop'] as const) {
  test(`imperative bottom following runs after pane placement and only for changed snapshots on ${surface}`, async () => {
    const h = await harness(surface)
    const other = { result: 'other pane' }
    expect(await h.invoke('ui.open', { id: 'other' }, other)).toBe(other)
    expect(h.scrolls).toEqual([])
    const opened = { result: 'opened' }
    expect(await h.invoke('ui.open', { id: 'ledger' }, opened)).toBe(opened)
    expect(h.scrolls).toEqual([{ to: 'end', in: 'ledger' }])
    expect(h.placedAtScroll).toEqual([true])
    const receipt = { answer: 'receipt' }
    expect(await h.invoke('turn.complete', turn('receipt'), receipt)).toBe(receipt)
    const answer = { answer: 'answer' }
    expect(await h.invoke('turn.complete', turn('answer'), answer)).toBe(answer)
    expect(h.scrolls).toHaveLength(1)
    h.setSnapshot(snapshot('Changed'))
    const changed = { answer: 'changed' }
    expect(await h.invoke('turn.complete', turn('answer'), changed)).toBe(changed)
    expect(h.scrolls).toEqual([{ to: 'end', in: 'ledger' }, { to: 'end', in: 'ledger' }])
    await h.invoke('turn.complete', turn('answer'))
    expect(h.scrolls).toHaveLength(2)
  })

  for (const [key, target] of [['expanded', 1], ['inspected', 'ask']] as const) {
    test(`${key} suppresses following until cleared, survives reload, and does not refetch on ${surface}`, async () => {
      const h = await harness(surface)
      await h.setState(key, target)
      await h.invoke('ui.open', { id: 'ledger' })
      h.setSnapshot(snapshot('Changed'))
      await h.invoke('turn.complete', turn('answer'))
      expect(h.scrolls).toEqual([])
      expect(await h.state(key)).toBe(target)
      expect(h.processCalls.filter(argv => argv[1] === 'exchange')).toEqual([])
      await h.setState(key, null)
      expect(h.scrolls).toEqual([])
      h.setSnapshot(snapshot('Changed again'))
      await h.invoke('turn.complete', turn('answer'))
      expect(h.scrolls).toEqual([{ to: 'end', in: 'ledger' }])
    })
  }

  for (const [key, target, gone] of [
    ['expanded', 1, snapshot('Gone', false)],
    ['inspected', 'ask', snapshot('Gone', true, false)],
  ] as const) {
    test(`a vanished ${key} target is cleared on load and following resumes on ${surface}`, async () => {
      const h = await harness(surface)
      await h.setState(key, target)
      h.setSnapshot(gone)
      await h.invoke('turn.complete', turn('answer'))
      expect(await h.state(key)).toBeNull()
      expect(h.scrolls).toEqual([{ to: 'end', in: 'ledger' }])
      h.setSnapshot(snapshot('Later'))
      await h.invoke('turn.complete', turn('answer'))
      expect(h.scrolls).toHaveLength(2)
    })
  }

  for (const [key, target] of [['expanded', 1], ['inspected', 'ask']] as const) {
    test(`an older load cannot clear ${key} restored by a newer load on ${surface}`, async () => {
      const h = await harness(surface)
      await h.setState(key, target)
      h.setSnapshot(snapshot('Gone', key !== 'expanded', false))
      const held = h.holdRead(key)
      const older = h.invoke('turn.complete', turn('answer'))
      await held.reached
      h.setSnapshot(snapshot('Restored'))
      await h.invoke('turn.complete', turn('answer'))
      held.release()
      await older
      expect(await h.state(key)).toBe(target)
      expect(h.scrolls).toEqual([])
    })
  }

  test(`scroll errors do not escape pane open or changed turns on ${surface}`, async () => {
    const h = await harness(surface)
    h.failScroll(true)
    const opened = { result: 'opened' }
    expect(await h.invoke('ui.open', { id: 'ledger' }, opened)).toBe(opened)
    h.setSnapshot(snapshot('Changed'))
    const changed = { answer: 'changed' }
    expect(await h.invoke('turn.complete', turn('answer'), changed)).toBe(changed)
    expect(h.scrolls).toHaveLength(2)
  })
}
