import { expect, test } from 'claude-code/testing'
import type { EngineInterface, On } from 'claude-code'
import type { Snapshot } from '../types'
import { register } from './register'

const TRANSCRIPT = '/cfg/projects/-work-demo/s1.jsonl'
type SnapshotOptions = { exchanges?: number; items?: number; turns?: boolean }
const snapshot = (gist = 'First', { exchanges: exchangeCount = 2, items: itemCount = 2, turns = true }: SnapshotOptions = {}) => {
  const value: Snapshot = {
    v: 1,
    session: { id: 's1', harness: 'claude', transcript: TRANSCRIPT },
    exchanges: Array.from({ length: exchangeCount }, (_, index) => {
      const n = index + 1
      return {
        n, promptId: `p${n}`, finalId: `f${n}`, prompt: `Question ${n}`,
        gist: turns ? `${gist} reply ${n}` : '', thread: 'Test', pending: false,
        ...(turns ? { turns: [{ k: 1, trigger: 'you' as const, startId: `p${n}`, finalId: `f${n}`, gist: `${gist} reply ${n}` }] } : {}),
      }
    }),
    items: Array.from({ length: Math.min(itemCount, exchangeCount) }, (_, index) => {
      const n = index + 1
      return { id: `item-${n}`, on: 'agent' as const, text: `Task ${n}`, n, changedN: n,
        history: [{ n, k: 1, on: 'agent' as const, text: `Task ${n}` }] }
    }),
    compactions: [],
    titles: [],
  }
  return JSON.stringify(value)
}

type Hook = (engine: EngineInterface, event: any, next: (event: any) => Promise<any>) => any
type StateKey = 'openExchanges' | 'openTurns' | 'inspected'

// The native test kit's ui.scroll notification cannot observe direct $.ui.scroll calls.
async function harness(surface: 'terminal' | 'desktop', bodyRows = 30) {
  const hooks = new Map<string, Hook>()
  const values = new Map<string, unknown>()
  const versions = new Map<string, number>()
  const scrolls: unknown[] = []
  const placedAtScroll: boolean[] = []
  const processCalls: string[][] = []
  const promptFills: { text: string; mode: string }[] = []
  let currentSnapshot = snapshot()
  let exchangeText: string | Promise<string> = ''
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
    prompt: { fill: async (input: { text: string; mode: string }) => { promptFills.push(input); return { isFilled: true } } },
    fs: { read: async () => '', exists: async () => true, list: async () => [] },
    process: { run: async (argv: readonly string[]) => {
      processCalls.push([...argv])
      return { exitCode: 0, stdout: argv[1] === 'show' ? currentSnapshot : await exchangeText, stderr: '', isStdoutTruncated: false, isStderrTruncated: false }
    } },
    command: { register: async () => ({ command: 'ledger' }) },
    tool: { register: async () => ({ tool: 'mcp__ledger__ledger' }) },
    clock: { sleep: async () => {} },
    ui: {
      invalidate: () => {},
      resolve: () => ({ Box: 'Box', Button: 'Button', Text: 'Text', Markdown: 'Markdown' }),
      scroll: async (args: unknown) => { scrolls.push(args); placedAtScroll.push(placed); if (failScroll) throw new Error('pane unavailable'); return {} },
    },
  } as unknown as EngineInterface
  const on = ((event: string, matcherOrHook: unknown, matchedHook?: Hook) => {
    const hook = typeof matcherOrHook === 'function' ? matcherOrHook as Hook : matchedHook
    if (!hook) return
    hooks.set(event, hook)
  }) as On
  register(on, {} as never)
  const invoke = async (name: string, event: any, result: any = {}) => hooks.get(name)!(engine, event, async nextEvent => {
    if (name === 'ui.open' && nextEvent.id === 'ledger') placed = true
    return result
  })
  await invoke('session.start', { cwd: '/work/demo', surface, isInteractive: true }, { cwd: '/work/demo' })
  const render = () => invoke('ui.render', { surface, props: { bodyColumns: 60, scroll: { offset: 0, bodyRows } } })
  return {
    render,
    hasKey: async (key: string, type?: string) => {
      const tree = await render()
      const visit = (node: any): boolean => {
        if (!node || typeof node !== 'object') return false
        if ((node.key ?? node.props?.key) === key && (!type || node.type === type)) return true
        const children = Array.isArray(node) ? node : node.props?.children ?? node.children ?? []
        return (Array.isArray(children) ? children : [children]).some(visit)
      }
      return visit(tree)
    },
    scrolls,
    placedAtScroll,
    processCalls,
    promptFills,
    invoke,
    press: async (key: string) => {
      const tree = await render()
      const find = (node: any): any => {
        if (!node || typeof node !== 'object') return undefined
        if ((node.key ?? node.props?.key) === key) return node
        const children = Array.isArray(node) ? node : node.props?.children ?? node.children ?? []
        for (const child of Array.isArray(children) ? children : [children]) {
          const found = find(child)
          if (found) return found
        }
      }
      const button = find(tree)
      if (!button) throw new Error(`Missing button ${key}: ${JSON.stringify(tree)}`)
      await hooks.get('ui.press')!(engine, { plugin: 'ledger', component: 'Pane', requestId: 'ledger', element: key, surface }, async () => {
        await button.onPress()
        return { element: key }
      })
    },
    setSnapshot: (value: string) => { currentSnapshot = value },
    setExchangeText: (value: string | Promise<string>) => { exchangeText = value },
    setState: async (key: StateKey, value: readonly (number | string)[]) => { await engine.state.set({ plugin: 'ledger', key }, value as number[] | string[]) },
    state: async (key: StateKey) => (await engine.state.get({ plugin: 'ledger', key })).value,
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
  test(`item links mark a landing, back centres the origin, and the next press clears it on ${surface}`, async () => {
    const h = await harness(surface)
    await h.press('x:1')
    await h.press('turn-item:1:1:item-1')
    expect(h.scrolls.at(-1)).toEqual({ to: { key: 'ask:item-1' }, in: 'ledger', block: 'center' })
    expect(await h.hasKey('link-back', 'Button')).toBe(true)
    await h.press('link-back')
    expect(h.scrolls.at(-1)).toEqual({ to: { key: 'turn-item:1:1:item-1' }, in: 'ledger', block: 'center' })
    expect(await h.hasKey('link-back')).toBe(false)
    await h.press('turn-item:1:1:item-1')
    await h.press('x:1')
    expect(await h.hasKey('link-back')).toBe(false)
  })

  test(`timeline jumps target their own turn and single-event jumps stay on the header on ${surface}`, async () => {
    const h = await harness(surface)
    const value = JSON.parse(snapshot())
    value.exchanges[0].turns.push({ k: 2, trigger: 'you', startId: 'p1b', finalId: 'f1b' })
    value.items[0].history[0].line = 0
    value.items[0].history[0].lineId = 'raised-paragraph'
    value.items[0].history.push({ n: 1, k: 2, on: 'user', line: 2, lineId: 'handoff-paragraph' })
    h.setSnapshot(JSON.stringify(value))
    await h.invoke('turn.complete', turn('answer'))
    await h.press('ask:item-1')
    h.scrolls.length = 0
    await h.press('item-jump:item-1:1·2')
    expect(h.scrolls).toEqual([{ to: { requestId: 'handoff-paragraph' }, block: 'start' }])
    await h.press('ask:item-2')
    h.scrolls.length = 0
    await h.press('item-jump:item-2')
    expect(h.scrolls).toEqual([{ to: { requestId: 'f2' }, block: 'start' }])
  })

  test(`grouped timeline jumps use the last anchored event from that turn on ${surface}`, async () => {
    const h = await harness(surface)
    const value = JSON.parse(snapshot())
    value.items[0].history = [
      { n: 1, k: 1, on: 'agent', text: 'Task 1', line: 0, lineId: 'first-paragraph' },
      { n: 1, k: 1, on: 'working', text: 'Task update', line: 1, lineId: 'last-paragraph' },
      { n: 2, k: 1, on: 'working', text: 'Task update' },
    ]
    h.setSnapshot(JSON.stringify(value))
    await h.invoke('turn.complete', turn('answer'))
    await h.press('ask:item-1')
    h.scrolls.length = 0
    await h.press('item-jump:item-1:1')
    expect(h.scrolls).toEqual([{ to: { requestId: 'last-paragraph' }, block: 'start' }])
  })

  test(`item expand-all presses stay anchored on ${surface}`, async () => {
    const h = await harness(surface)
    await h.press('ask:item-1')
    h.scrolls.length = 0
    await h.press('item-expand-all:item-1')
    expect(h.scrolls).toEqual([
      { to: { key: 'item-expand-all:item-1' }, in: 'ledger', block: 'nearest' },
      { to: { key: 'item-expand-all:item-1' }, in: 'ledger', block: 'nearest' },
    ])
  })

  test(`a newer pane press cancels a delayed link landing on ${surface}`, async () => {
    const h = await harness(surface)
    let release!: (text: string) => void
    h.setExchangeText(new Promise<string>(resolve => { release = resolve }))
    await h.press('x:1')
    const link = h.press('turn-item:1:1:item-1')
    while (!h.processCalls.some(argv => argv[1] === 'exchange')) await Promise.resolve()
    await h.press('x:1')
    h.scrolls.length = 0
    release('Delayed preview')
    await link
    expect(await h.hasKey('link-back')).toBe(false)
    expect(h.scrolls).toEqual([])
  })

  test(`only opening the pane scrolls to end, never reloads or updates on ${surface}`, async () => {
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
    expect(h.scrolls).toEqual([{ to: 'end', in: 'ledger' }])
    await h.invoke('turn.complete', turn('answer'))
    expect(h.scrolls).toHaveLength(1)
  })

  for (const { key, targets } of [
    { key: 'openExchanges', targets: [1, 2] },
    { key: 'openTurns', targets: ['1:1:reply', '2:1:reply'] },
    { key: 'inspected', targets: ['item-1', 'item-2'] },
  ] as const) {
    test(`${key} targets survive silent reloads and do not refetch on ${surface}`, async () => {
      const h = await harness(surface)
      await h.setState(key, [...targets])
      await h.invoke('ui.open', { id: 'ledger' })
      expect(h.scrolls).toEqual([{ to: 'end', in: 'ledger' }])
      h.scrolls.length = 0
      h.setSnapshot(snapshot('Changed'))
      await h.invoke('turn.complete', turn('answer'))
      expect(h.scrolls).toEqual([])
      expect(await h.state(key)).toEqual([...targets])
      expect(h.processCalls.filter(argv => argv[1] === 'exchange')).toEqual([])
      await h.setState(key, [])
      expect(h.scrolls).toEqual([])
      h.setSnapshot(snapshot('Changed again'))
      await h.invoke('turn.complete', turn('answer'))
      expect(h.scrolls).toEqual([])
    })
  }

  for (const { key, targets, gone, remaining } of [
    { key: 'openExchanges', targets: [1, 2], gone: snapshot('Gone', { exchanges: 1 }), remaining: [1] },
    { key: 'openTurns', targets: ['1:1:reply', '2:1:reply'], gone: snapshot('Gone', { exchanges: 1 }), remaining: ['1:1:reply'] },
    { key: 'inspected', targets: ['item-1', 'item-2'], gone: snapshot('Gone', { items: 1 }), remaining: ['item-1'] },
  ] as const) {
    test(`a load removes only vanished ${key} targets and retains valid targets on ${surface}`, async () => {
      const h = await harness(surface)
      await h.setState(key, [...targets])
      h.setSnapshot(gone)
      await h.invoke('turn.complete', turn('answer'))
      expect(await h.state(key)).toEqual([...remaining])
      expect(h.scrolls).toEqual([])
      await h.setState(key, [])
      h.setSnapshot(snapshot('Later'))
      await h.invoke('turn.complete', turn('answer'))
      expect(h.scrolls).toEqual([])
    })
  }

  for (const { key, targets, gone } of [
    { key: 'openExchanges', targets: [1, 2], gone: snapshot('Gone', { exchanges: 0 }) },
    { key: 'openTurns', targets: ['1:1:reply', '2:1:reply'], gone: snapshot('Gone', { turns: false }) },
    { key: 'inspected', targets: ['item-1', 'item-2'], gone: snapshot('Gone', { items: 0 }) },
  ] as const) {
    test(`an older load cannot clear ${key} targets preserved by a newer restored load on ${surface}`, async () => {
      const h = await harness(surface)
      await h.setState(key, [...targets])
      h.setSnapshot(gone)
      const held = h.holdRead(key)
      const older = h.invoke('turn.complete', turn('answer'))
      await held.reached
      h.setSnapshot(snapshot('Restored'))
      await h.invoke('turn.complete', turn('answer'))
      held.release()
      await older
      expect(await h.state(key)).toEqual([...targets])
      expect(h.scrolls).toEqual([])
    })
  }

  test(`bottom Archived collapse scrolls its header into view and swallows scroll errors on ${surface}`, async () => {
    const h = await harness(surface)
    const value = JSON.parse(snapshot())
    value.items[0].on = 'done'
    value.items[0].changedN = 2
    value.items[0].history.push({ n: 2, k: 1, on: 'done' })
    h.setSnapshot(JSON.stringify(value))
    await h.invoke('turn.complete', turn('answer'))
    h.scrolls.length = 0
    for (const fail of [false, true]) {
      h.failScroll(fail)
      await h.press('archived-section-toggle')
      await h.press('archived-section-collapse')
    }
    // Two anchors per press while scrolling works; a failed first scroll skips the re-anchor.
    expect(h.scrolls).toEqual(Array.from({ length: 6 }, () => (
      { to: { key: 'archived-section-toggle' }, in: 'ledger', block: 'nearest' }
    )))
  })

  test(`every content toggle anchors its pressed key or surviving section header on ${surface}`, async () => {
    const h = await harness(surface, 2)
    const value = JSON.parse(snapshot())
    value.items[0].history.push({ n: 1, k: 2, on: 'user', text: 'Changed in turn two' })
    value.exchanges[0].turns.push({ k: 2, trigger: 'you', startId: 'p1b', finalId: 'f1b' })
    h.setSnapshot(JSON.stringify(value))
    await h.invoke('turn.complete', turn('answer'))
    for (const key of [
      'x:2', 'turn:2:1:prompt', 'turn-text:2:1:prompt', 'x:2',
      'ask:item-1', 'item-insert:item-1', 'item-event:item-1:1', 'item-event:item-1:1',
      'focus-gap:2:2', 'focus-show-all', 'ask:item-1',
      'thread:1', 'thread:1', 'expand-all', 'collapse-all', 'ask:item-2', 'open-collapse-all',
    ]) {
      h.scrolls.length = 0
      h.failScroll(key === 'open-collapse-all')
      await h.press(key)
      const anchor = key === 'focus-show-all' ? 'threads-header' : key === 'open-collapse-all' ? 'open-items-header' : key
      // Anchored now and again after the host has redrawn: the first scroll meets the stale frame,
      // where the row is still visible, so rows inserted above it (an inspector closing) would push it off.
      const anchors = key === 'open-collapse-all' ? 1 : 2 // a failed first scroll skips the re-anchor
      expect(h.scrolls).toEqual(Array.from({ length: anchors }, () => ({ to: { key: anchor }, in: 'ledger', block: 'nearest' })))
      expect(await h.hasKey(anchor)).toBe(true)
      await h.render()
      expect(h.scrolls).toHaveLength(anchors)
    }
  })

  test(`Archived paging and each archived header zone anchor a surviving key on ${surface}`, async () => {
    const h = await harness(surface, 2)
    const value = JSON.parse(snapshot())
    const item = value.items[0]
    value.items = Array.from({ length: 51 }, (_, i) => ({ ...item, id: `archive-${i}`, on: 'done', changedN: 2,
      history: [...item.history, { n: 2, k: 1, on: 'done' }] }))
    h.setSnapshot(JSON.stringify(value))
    await h.invoke('turn.complete', turn('answer'))
    for (const [key, anchor] of [
      ['archived-section-toggle', 'archived-section-toggle'],
      ['archived-older', 'archived-older'],
      ['archived-older', 'archived-section-toggle'],
      ['closed:archive-0:raised', 'closed:archive-0:raised'],
      ['closed:archive-0:closed', 'closed:archive-0:closed'],
      ['closed:archive-0:text', 'closed:archive-0:text'],
      ['open-collapse-all', 'archived-section-toggle'],
    ] as const) {
      h.scrolls.length = 0
      await h.press(key)
      // Anchored now and again after the host has redrawn: the first scroll meets the stale frame,
      // where the row is still visible, so rows inserted above it (an inspector closing) would push it off.
      expect(h.scrolls).toEqual(Array.from({ length: 2 }, () => ({ to: { key: anchor }, in: 'ledger', block: 'nearest' })))
      expect(await h.hasKey(anchor)).toBe(true)
      await h.render()
      expect(h.scrolls).toHaveLength(2)
    }
  })

  test(`turn item links inspect without toggling and scroll to their own pane on ${surface}`, async () => {
    const h = await harness(surface, 2)
    const value = JSON.parse(snapshot())
    value.items[0].on = 'done'
    value.items[0].changedN = 2
    value.items[0].history.push({ n: 2, k: 1, on: 'done' })
    h.setSnapshot(JSON.stringify(value))
    await h.invoke('turn.complete', turn('answer'))
    await h.press('x:2')
    h.scrolls.length = 0
    for (let repeat = 0; repeat < 2; repeat++) await h.press('turn-item:2:1:item-1')
    expect(await h.state('inspected')).toEqual(['item-1'])
    expect(h.scrolls).toEqual([
      { to: { key: 'closed:item-1' }, in: 'ledger', block: 'center' },
      { to: { key: 'closed:item-1' }, in: 'ledger', block: 'center' },
    ])
    await h.press('turn-item:2:1:item-2')
    expect(await h.state('inspected')).toEqual(['item-1', 'item-2'])
    expect(h.scrolls.at(-1)).toEqual({ to: { key: 'ask:item-2' }, in: 'ledger', block: 'center' })
  })

  for (const { rows, text, fits } of [
    { rows: 11, text: '', fits: true }, // Includes the open inspector's archive control row.
    { rows: 10, text: '', fits: false },
    { rows: 11, text: 'a'.repeat(113), fits: false },
    { rows: 100, text: '```mermaid\nflowchart LR\nA-->B\n```', fits: false },
  ]) {
    test(`focus span uses viewport and wrapped bordered reply rows (${rows}, ${text.length}) on ${surface}`, async () => {
      const h = await harness(surface, rows)
      h.setExchangeText(text)
      await h.press('ask:item-1')
      h.scrolls.length = 0
      await h.render()
      expect(await h.hasKey('focus-show-all', 'Button')).toBe(surface === 'desktop' || !fits)
      expect(h.scrolls).toEqual([])
      await h.render()
      expect(h.scrolls).toEqual([])
    })
  }

  test(`input panels survive silent reloads, clean vanished keys and jump to their UUID on ${surface}`, async () => {
    const h = await harness(surface)
    const value = JSON.parse(snapshot())
    value.exchanges[1].turns[0].inputs = [
      { uuid: 'mid-turn-uuid', kind: 'you', text: 'Mid-turn input' },
      { uuid: 'notice-uuid', kind: 'notification', text: 'Not a row' },
    ]
    h.setSnapshot(JSON.stringify(value))
    await h.invoke('turn.complete', turn('answer'))
    await h.setState('openExchanges', [2])
    await h.press('turn:2:1:input:0')
    await h.setState('openExchanges', [])
    h.scrolls.length = 0
    await h.invoke('ui.open', { id: 'ledger' })
    expect(h.scrolls).toEqual([{ to: 'end', in: 'ledger' }])
    h.scrolls.length = 0
    value.exchanges[1].gist = 'Changed while input open'
    h.setSnapshot(JSON.stringify(value))
    await h.invoke('turn.complete', turn('answer'))
    expect(h.scrolls).toEqual([])
    expect(await h.state('openTurns')).toEqual(['2:1:input:0'])
    await h.setState('openExchanges', [2])
    await h.press('turn-jump:2:1:input:0')
    expect(h.scrolls).toEqual([{ to: { requestId: 'mid-turn-uuid' }, block: 'start' }])
    expect(h.processCalls.filter(argv => argv[1] === 'exchange')).toEqual([])
    await h.setState('openExchanges', [])
    value.exchanges[1].turns[0].inputs = []
    h.setSnapshot(JSON.stringify(value))
    await h.invoke('turn.complete', turn('answer'))
    expect(await h.state('openTurns')).toEqual([])
    expect(h.scrolls).toEqual([{ to: { requestId: 'mid-turn-uuid' }, block: 'start' }])
  })

  test(`turn jumps target the part's message UUID on ${surface}`, async () => {
    const h = await harness(surface)
    const value = JSON.parse(snapshot())
    value.exchanges[1].turns.push({ k: 2, trigger: 'notification', startId: 'notice-2', finalId: 'reply-2', gist: 'Later reply' })
    h.setSnapshot(JSON.stringify(value))
    await h.invoke('turn.complete', turn('answer'))
    await h.setState('openExchanges', [2])
    await h.setState('openTurns', ['2:1:prompt', '2:1:reply', '2:2:reply'])
    h.scrolls.length = 0
    await h.press('turn-jump:2:1:prompt')
    await h.press('turn-jump:2:1:reply')
    await h.press('turn-jump:2:2:reply')
    expect(h.scrolls).toEqual([
      { to: { requestId: 'p2' }, block: 'start' },
      { to: { requestId: 'f2' }, block: 'start' },
      { to: { requestId: 'reply-2' }, block: 'start' },
    ])
  })

  test(`scroll errors do not escape pane open or changed turns on ${surface}`, async () => {
    const h = await harness(surface)
    h.failScroll(true)
    const opened = { result: 'opened' }
    expect(await h.invoke('ui.open', { id: 'ledger' }, opened)).toBe(opened)
    h.setSnapshot(snapshot('Changed'))
    const changed = { answer: 'changed' }
    expect(await h.invoke('turn.complete', turn('answer'), changed)).toBe(changed)
    expect(h.scrolls).toHaveLength(1)
  })
}
