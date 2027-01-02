import { expect, test } from 'claude-code/testing'
import type { EngineInterface, On } from 'claude-code'
import type { Snapshot } from '../types'
import { register, transcriptRenderStats } from './register'

test('assistant redraws reuse the element without repeating the item rewrite', async () => {
  const h = await harness('terminal')
  const event = { component: 'AssistantMessage', requestId: 'reply', props: { text: 'see `item-1`', isFirstOfReply: true }, surface: 'terminal' }
  const before = transcriptRenderStats.rewrites
  // What core answers from next(e) when no plugin beneath redraws the reply.
  const engine = { type: 'engine', ref: 0 }
  const first = await h.invoke('ui.render', event, engine)
  const second = await h.invoke('ui.render', event, engine)
  expect(second).toBe(first)
  expect(transcriptRenderStats.rewrites - before).toBe(1)
  await h.invoke('ui.render', { ...event, props: { ...event.props, text: 'now `item-1`' } }, engine)
  expect(transcriptRenderStats.rewrites - before).toBe(2)
})

const TRANSCRIPT = '/cfg/projects/-work-demo/s1.jsonl'
// One immediate anchor plus the re-anchor schedule (50, 150, 400 ms) for each content-toggle press.
const ANCHORS_PER_PRESS = 4
type SnapshotOptions = { exchanges?: number; items?: number; turns?: boolean }
const projectSnapshot = (value: Snapshot): Snapshot => {
  type TimelineEvent = NonNullable<Snapshot['items'][number]['events']>[number]
  type TimelineChange = TimelineEvent['changes'][number]
  const items = value.items.map(item => {
    let on: Snapshot['items'][number]['on'] | undefined
    let text: string | undefined
    const events: NonNullable<Snapshot['items'][number]['events']> = []
    item.history.forEach((event, index) => {
      const changedOn = event.on !== undefined && event.on !== on ? event.on : undefined
      const changedText = event.text !== undefined && event.text !== text ? event.text : undefined
      on = event.on ?? on
      text = event.text ?? text
      const changes: TimelineChange[] = []
      if (index === 0) changes.push({ kind: 'raised', ...(changedOn ? { on: changedOn } : {}),
        ...(changedText !== undefined ? { text: changedText } : {}),
        ...(event.from ? { from: event.from, ...(event.rel ? { rel: event.rel } : {}) } : {}), ...(event.into ? { into: event.into } : {}) })
      else {
        if (changedOn) changes.push({ kind: 'state', on: changedOn, ...(event.into ? { into: event.into } : {}) })
        if (changedText !== undefined) changes.push({ kind: 'text', text: changedText })
        if (changedOn === undefined && event.from) changes.push({ kind: 'from', from: event.from, ...(event.rel ? { rel: event.rel } : {}) })
        if (changedOn === undefined && event.into) changes.push({ kind: 'into', into: event.into })
      }
      if (index !== 0 && changes.length === 0 && event.line === undefined) return
      const projected: TimelineEvent = { n: event.n, k: event.k ?? 1, changes,
        ...(event.line !== undefined ? { line: event.line, lineId: event.lineId } : {}) }
      const previous = events.at(-1)
      if (previous?.n === projected.n && previous.k === projected.k) {
        previous.changes.push(...projected.changes)
        if (projected.line !== undefined) { previous.line = projected.line; previous.lineId = projected.lineId }
      } else events.push(projected)
    })
    return { ...item, events, turns: [...new Set(item.history.map(event => `${event.n}:${event.k ?? 1}`))] }
  })
  const exchanges = value.exchanges.map(exchange => ({ ...exchange, turns: (exchange.turns ?? []).map(turn => ({
    ...turn,
    hasTrailer: turn.gist !== undefined || items.some(item => item.history.some(event => event.n === exchange.n && (event.k ?? 1) === turn.k)),
    items: items.flatMap(item => item.events?.filter(event => event.n === exchange.n && event.k === turn.k)
      .flatMap(event => event.changes.map(change => ({ id: item.id, kind: change.kind, ...(change.on ? { on: change.on } : {}) }))) ?? []),
  })) }))
  const threads: NonNullable<Snapshot['threads']> = []
  for (const exchange of exchanges) {
    const label = exchange.pending ? '(not yet in ledger)' : exchange.thread ?? ''
    const previous = threads.at(-1)
    if (previous?.label === label) previous.exchanges.push(exchange.n)
    else threads.push({ label, exchanges: [exchange.n] })
  }
  return { ...value, items, exchanges, threads, provenance: value.provenance ?? [] }
}

const snapshot = (gist = 'First', { exchanges: exchangeCount = 2, items: itemCount = 2, turns = true }: SnapshotOptions = {}) => {
  const value: Snapshot = {
    v: 1,
    api: 4,
    session: { id: 's1', harness: 'claude', transcript: TRANSCRIPT },
    exchanges: Array.from({ length: exchangeCount }, (_, index) => {
      const n = index + 1
      return {
        n, promptId: `p${n}`, finalId: `f${n}`, prompt: `Question ${n}`,
        gist: turns ? `${gist} reply ${n}` : '', thread: 'Test', pending: false,
        turns: [{ k: 1, trigger: 'you' as const, startId: `p${n}`, finalId: `f${n}`,
          ...(turns ? { gist: `${gist} reply ${n}` } : {}), hasTrailer: turns, items: [] }],
      }
    }),
    items: Array.from({ length: Math.min(itemCount, exchangeCount) }, (_, index) => {
      const n = index + 1
      return { id: `item-${n}`, on: 'agent' as const, text: `Task ${n}`, n, changedN: n,
        history: [{ n, k: 1, on: 'agent' as const, text: `Task ${n}` }],
        events: [{ n, k: 1, changes: [{ kind: 'raised', on: 'agent' as const, text: `Task ${n}` }] }],
        turns: [`${n}:1`] }
    }),
    threads: [],
    compactions: [],
    titles: [],
    tree: [], links: [], provenance: [], focus: { nodes: [], by: null }, suggestedFocus: null,
    untagged: { items: 0, exchanges: exchangeCount }, anomalies: [],
  }
  value.threads = value.exchanges.reduce<NonNullable<Snapshot['threads']>>((threads, exchange) => {
    const label = exchange.pending ? '(not yet in ledger)' : exchange.thread ?? ''
    const previous = threads.at(-1)
    if (previous?.label === label) previous.exchanges.push(exchange.n)
    else threads.push({ label, exchanges: [exchange.n] })
    for (const turn of exchange.turns ?? []) {
      turn.hasTrailer = turn.gist !== undefined || value.items.some(item => item.history.some(event => event.n === exchange.n && event.k === turn.k))
      turn.items = value.items.flatMap(item => item.events?.filter(event => event.n === exchange.n && event.k === turn.k)
        .flatMap(event => event.changes.map(change => ({ id: item.id, kind: change.kind, ...(change.on ? { on: change.on } : {}) }))) ?? [])
    }
    return threads
  }, [])
  return JSON.stringify(value)
}

for (const surface of ['terminal', 'desktop'] as const) {
  test(`${surface} exchange jumps are always shown and try host-drawn prompt ids`, async () => {
    const h = await harness(surface)
    const value = JSON.parse(snapshot('First', { exchanges: 4 })) as Snapshot
    value.compactions = [
      { n: 2, trigger: 'manual', preTokens: 100, postTokens: 10 },
      { n: 1, trigger: 'auto', preTokens: 100, postTokens: 10 },
    ]
    h.setSnapshot(JSON.stringify(value))
    await h.invoke('turn.complete', {})
    for (let n = 1; n <= 4; n++) expect(await h.hasKey(`exchange-jump:${n}`)).toBe(true)
    const drawing = { host: 'drawing' }
    const before = h.invalidations()
    const message = { component: 'UserMessage', requestId: 'p3', props: { text: 'Question 3' }, surface }
    expect(await h.invoke('ui.render', message, drawing)).toBe(drawing)
    await h.invoke('ui.render', message, drawing)
    await h.invoke('ui.render', { ...message, requestId: 'unrelated' }, drawing)
    expect(h.invalidations()).toBe(before)
    await h.advance(249)
    expect(h.invalidations()).toBe(before)
    await h.advance(1)
    expect(h.invalidations()).toBe(before + 1)
    await h.advance(250)
    expect(h.invalidations()).toBe(before + 1)
    expect(await h.buttonLabel('exchange-jump:3')).toBe('↖j')
    expect(await h.hasKey('exchange-jump:4')).toBe(true)
    await h.press('x:3')
    await h.press('exchange-jump:3')
    expect(h.scrolls.at(-1)).toEqual({ to: { requestId: 'p3' }, block: 'start' })
    value.compactions = []
    h.setSnapshot(JSON.stringify(value))
    await h.invoke('turn.complete', {})
    expect(await h.hasKey('exchange-jump:1')).toBe(true)
    h.failScroll(true)
    await h.press('exchange-jump:3')
    expect(await h.hasKey('exchange-jump:3')).toBe(true)
    h.failScroll(false)
    await h.invoke('ui.render', message, drawing)
    await h.restart('s2')
    expect(await h.hasKey('exchange-jump:3')).toBe(true)
  })
}

for (const surface of ['terminal', 'desktop'] as const) {
  test(`${surface} keeps drawn prompts across compactions, loads and pane opens`, async () => {
    // The host never redraws transcript rows it already drew, so forgetting one loses its jump for good.
    const h = await harness(surface)
    const message = { component: 'UserMessage', requestId: 'p2', props: { text: 'Question 2' }, surface }
    await h.invoke('ui.render', message)
    expect(await h.hasKey('exchange-jump:2')).toBe(true)
    const value = JSON.parse(snapshot()) as Snapshot
    value.compactions = [{ n: 1, trigger: 'auto', preTokens: 100, postTokens: 10 }]
    h.setSnapshot(JSON.stringify(value))
    await h.invoke('turn.complete', {})
    expect(await h.hasKey('exchange-jump:2')).toBe(true)
    await h.invoke('ui.open', { id: 'ledger' })
    expect(await h.hasKey('exchange-jump:2')).toBe(true)
  })
}

for (const surface of ['terminal', 'desktop'] as const) {
  test(`${surface} restores drawn prompt jumps after a plugin reload`, async () => {
    const h = await harness(surface)
    await h.invoke('ui.render', { component: 'UserMessage', requestId: 'p2', props: { text: 'Question 2' }, surface })
    await h.advance(250)
    for (let i = 0; i < 20; i++) await Promise.resolve()
    await h.reload()
    expect(await h.hasKey('exchange-jump:2')).toBe(true)
    await h.invoke('command.run', { command: 'ledger', args: 'reload' })
    expect(await h.hasKey('exchange-jump:2')).toBe(true)
    h.failScroll(true)
    await h.press('exchange-jump:2')
    await h.reload()
    expect(await h.hasKey('exchange-jump:2')).toBe(true)
    h.failScroll(false)
    await h.invoke('ui.render', { component: 'UserMessage', requestId: 'p2', props: { text: 'Question 2' }, surface })
    await h.advance(250)
    for (let i = 0; i < 20; i++) await Promise.resolve()
    await h.restart('s2')
    await h.reload()
    expect(await h.hasKey('exchange-jump:2')).toBe(true)
  })
}

for (const surface of ['terminal', 'desktop'] as const) {
  test(`${surface} learns jump boundaries, retries history and persists across reload`, async () => {
    const h = await harness(surface, 30, 60, true)
    h.setSnapshot(snapshot('First', { exchanges: 7 }))
    await h.invoke('turn.complete', {})
    const props = (n: number) => h.buttonLabel(`exchange-jump:${n}`, true)
    for (let n = 1; n <= 7; n++) expect((await props(n)).dimColor).toBe(true)
    await h.invoke('ui.render', { component: 'UserMessage', requestId: 'p5', props: { text: 'Question 5' }, surface })
    for (let n = 1; n <= 7; n++) expect(!!(await props(n)).dimColor).toBe(n < 5)
    h.failScroll(true)
    await h.press('exchange-jump:3')
    expect(h.scrolls.at(-1)).toEqual({ to: { requestId: 'p3' }, block: 'start' })
    expect(h.historyEntries).toEqual(['p3'])
    expect(await h.state('jumpReach')).toEqual({ reachableFrom: 5, historyThrough: 3 })
    for (let n = 1; n <= 3; n++) expect((await props(n)).color).toBe('#b48ead')
    expect((await props(4)).dimColor).toBe(true)
    await h.reload()
    expect((await props(3)).color).toBe('#b48ead')
    h.failScroll(false)
    await h.press('exchange-jump:2')
    expect(h.scrolls.at(-1)).toEqual({ to: { requestId: 'p2' }, block: 'start' })
    expect(await h.state('jumpReach')).toEqual({ reachableFrom: 2, historyThrough: 1 })
    for (let n = 2; n <= 7; n++) {
      expect(!!(await props(n)).dimColor).toBe(false)
      expect((await props(n)).color).toBeUndefined()
    }
    await h.reload()
    expect(await h.state('jumpReach')).toEqual({ reachableFrom: 2, historyThrough: 1 })
    h.failScroll(true)
    await h.press('exchange-jump:5')
    expect(await h.state('jumpReach')).toEqual({ reachableFrom: 6, historyThrough: 5 })
    await h.reload()
    expect((await props(5)).color).toBe('#b48ead')
    await h.press('exchange-jump:7')
    expect(await h.state('jumpReach')).toEqual({ reachableFrom: null, historyThrough: 7 })
    await h.restart('s2')
    expect((await props(3)).dimColor).toBe(true)
  })
}

type Hook = (engine: EngineInterface, event: any, next: (event: any) => Promise<any>) => any
type StateKey = 'jumpReach' | 'openExchanges' | 'openTurns' | 'inspected' | 'toggled' | 'search' | 'threadStates' | 'sessionId' | 'view' | 'semanticMembers' | 'collapsedNodes'

// The native test kit's ui.scroll notification cannot observe direct $.ui.scroll calls.
async function harness(surface: 'terminal' | 'desktop', bodyRows = 30, bodyColumns = 60, historyAvailable = false) {
  const hooks = new Map<string, Hook>()
  const transcriptHooks = new Map<string, Hook>()
  const values = new Map<string, unknown>()
  const versions = new Map<string, number>()
  const scrolls: unknown[] = []
  const placedAtScroll: boolean[] = []
  const processCalls: string[][] = []
  const historyEntries: string[] = []
  const promptFills: { text: string; mode: string }[] = []
  let currentSnapshot = snapshot()
  let recapStatus: unknown = { sessions: [] }
  let sessionId = 's1'
  let exchangeText: string | Promise<string> = ''
  let placed = false
  let failScroll = false
  let onScroll: (() => Promise<void>) | undefined
  let scrollOffset = 0
  let paneBodyRows = bodyRows
  let now = Date.parse('2025-01-01T00:00:00Z')
  let invalidations = 0
  const timers = new Set<{ ms: number; due: number; fn: () => void; canceled: boolean }>()
  let beforeRead: ((key: string) => Promise<void>) | undefined
  const keyOf = (ref: { plugin: string; key: string }) => `${ref.plugin}:${ref.key}`
  values.set('ledger:view', 'chrono')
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
    env: { get: async (name: string) => ({ HOME: '/h', CLAUDE_CONFIG_DIR: '/cfg',
      ...(historyAvailable ? { HERDR_ENV: '1', HERDR_BIN_PATH: '/bin/herdr' } : {}) } as Record<string, string>)[name] },
    session: { id: async () => sessionId, cwd: async () => '/work/demo' },
    prompt: { fill: async (input: { text: string; mode: string }) => { promptFills.push(input); return { isFilled: true } } },
    fs: { read: async () => '', exists: async () => true, list: async () => [] },
    process: { run: async (argv: readonly string[], options?: { env?: Record<string, string> }) => {
      processCalls.push([...argv])
      if (argv[0] === '/history/open-history.py') historyEntries.push(options!.env!.AGHIST_SELECT_ENTRY!)
      let stdout: string
      if (historyAvailable && argv[2] === 'command -v agent-history') stdout = '/bin/agent-history'
      else if (historyAvailable && argv[0] === '/bin/herdr') stdout = '- local.agent-history [local:/history]'
      else if (argv[1] === 'recap') stdout = argv[2] === 'status' ? JSON.stringify(recapStatus) : argv[2] === 'show' ? 'Now: Test recap' : '{"status":"current"}'
      else if (argv[1] === 'show') stdout = currentSnapshot
      else if (argv[1] === 'exchange' && argv.includes('--json')) {
        const n = Number(argv[3])
        const k = Number(argv[argv.indexOf('--turn') + 1])
        const snapshot = JSON.parse(currentSnapshot) as Snapshot
        const reply = await exchangeText
        stdout = JSON.stringify({ n, k, prompt: reply ? snapshot.exchanges[n - 1]?.prompt ?? '' : '',
          inputs: snapshot.exchanges[n - 1]?.turns?.[k - 1]?.inputs ?? [], reply,
          anchors: reply.split('\n').map((_, line) => ({ line, start: line, end: line })) })
      } else stdout = await exchangeText
      return { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false }
    } },
    command: { register: async () => ({ command: 'ledger' }) },
    tool: { register: async () => ({ tool: 'mcp__ledger__ledger' }) },
    clock: {
      now: async () => now,
      sleep: async () => {},
      every: (ms: number, fn: () => void) => {
        const timer = { ms, due: now + ms, fn, canceled: false }
        timers.add(timer)
        return { cancel: () => { timer.canceled = true; timers.delete(timer) } }
      },
    },
    ui: {
      invalidate: () => { invalidations++ },
      close: async () => { placed = false },
      open: async () => { placed = true },
      resolve: () => ({ Box: 'Box', Button: 'Button', Text: 'Text', Markdown: 'Markdown', Input: 'Input' }),
      scroll: async (args: unknown) => { scrolls.push(args); placedAtScroll.push(placed); await onScroll?.(); if (failScroll) throw new Error('pane unavailable'); return {} },
      panes: async () => placed ? [{ id: 'ledger', isShown: true, isFocused: true, isPlaced: true }] : [],
    },
  } as unknown as EngineInterface
  const on = ((event: string, matcherOrHook: unknown, matchedHook?: Hook) => {
    const hook = typeof matcherOrHook === 'function' ? matcherOrHook as Hook : matchedHook
    if (!hook) return { catch: () => {} }
    if (event === 'ui.render' && ['UserMessage', 'AssistantMessage'].includes((matcherOrHook as any)?.component)) {
      transcriptHooks.set((matcherOrHook as any).component, hook)
    } else hooks.set(event, hook)
    // A registration, as the host returns it: the pane hook chains a .catch on it.
    return { catch: () => {} }
  }) as unknown as On
  register(on, {} as never)
  const invoke = async (name: string, event: any, result: any = {}) => (name === 'ui.render' && transcriptHooks.has(event.component) ? transcriptHooks.get(event.component)! : hooks.get(name)!)(engine, event, async nextEvent => {
    if (name === 'ui.open' && nextEvent.id === 'ledger') placed = true
    return result
  })
  await invoke('session.start', { cwd: '/work/demo', surface, isInteractive: true }, { cwd: '/work/demo' })
  const render = () => invoke('ui.render', { surface, props: { bodyColumns, scroll: { offset: scrollOffset, bodyRows: paneBodyRows } } })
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
    buttonLabel: async (key: string, props = false) => {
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
      const children = button?.props?.children ?? button?.children
      const text = Array.isArray(children) ? children[0] : children
      return props ? { ...button?.props, color: text?.props?.color } : button?.props?.label
    },
    text: async (key?: string) => {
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
      const collect = (node: any): string => {
        if (typeof node === 'string' || typeof node === 'number') return String(node)
        if (!node || typeof node !== 'object') return ''
        const children = Array.isArray(node) ? node : node.props?.children ?? node.children ?? []
        return (Array.isArray(children) ? children : [children]).map(collect).join('') || node.text || ''
      }
      return collect(key ? find(tree) : tree)
    },
    scrolls,
    placedAtScroll,
    processCalls,
    historyEntries,
    promptFills,
    invoke,
    press: async (key: string, beforePress?: () => void) => {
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
      beforePress?.()
      await hooks.get('ui.press')!(engine, { plugin: 'ledger', component: 'Pane', requestId: 'ledger', element: key, surface }, async () => {
        await button.onPress()
        return { element: key }
      })
    },
    setRecap: (value: unknown) => { recapStatus = value },
    setSnapshot: (value: string) => {
      try { currentSnapshot = JSON.stringify(projectSnapshot(JSON.parse(value) as Snapshot)) }
      catch { currentSnapshot = value }
    },
    viewport: (offset: number, rows = bodyRows) => { scrollOffset = offset; paneBodyRows = rows },
    restart: async (id: string) => {
      sessionId = id
      await invoke('session.start', { cwd: '/work/demo', surface, isInteractive: true }, { cwd: '/work/demo' })
    },
    /** The host's in-process swap (/clear, /resume, /rewind): no session.start follows it. */
    swap: async (id: string, event: Record<string, unknown> = {}) => {
      const next = async () => { sessionId = id; return { id } }
      const hook = hooks.get('session.load')
      return hook ? hook(engine, event, next) : next()
    },
    reload: async () => {
      register(on, {} as never)
      await invoke('session.start', { cwd: '/work/demo', surface, isInteractive: true }, { cwd: '/work/demo' })
    },
    time: () => now,
    advance: async (ms: number) => {
      const target = now + ms
      while (true) {
        const due = [...timers].filter(timer => !timer.canceled && timer.due <= target).sort((a, b) => a.due - b.due)[0]
        if (!due) break
        now = due.due
        due.due += due.ms
        await due.fn()
      }
      now = target
    },
    timerPeriods: () => [...timers].filter(timer => !timer.canceled).map(timer => timer.ms),
    invalidations: () => invalidations,
    setExchangeText: (value: string | Promise<string>) => { exchangeText = value },
    setState: async (key: StateKey, value: unknown) => { await engine.state.set({ plugin: 'ledger', key }, value as never) },
    state: async (key: StateKey) => {
      const value = (await engine.state.get({ plugin: 'ledger', key })).value
      return value && typeof value === 'object' && 'shape' in value && 'value' in value ? value.value : value
    },
    failScroll: (value: boolean) => { failScroll = value },
    onScroll: (callback: (() => Promise<void>) | undefined) => { onScroll = callback },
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
const timestampAgo = (now: number, seconds: number) => new Date(now - seconds * 1000).toISOString()

for (const surface of ['terminal', 'desktop'] as const) {
  test(`same-session plugin reload preserves pane atoms and a new session resets them on ${surface}`, async () => {
    const h = await harness(surface)
    await h.setState('openExchanges', [1])
    await h.setState('openTurns', ['1:1:reply'])
    await h.setState('inspected', ['item-1'])
    await h.setState('toggled', [1])
    await h.setState('search', 'question')
    await h.restart('s1')
    for (const [key, value] of [
      ['openExchanges', [1]], ['openTurns', ['1:1:reply']], ['inspected', ['item-1']],
      ['toggled', [1]], ['search', 'question'], ['view', 'chrono'],
    ] as const) expect(await h.state(key)).toEqual(value)
    expect(await h.state('sessionId')).toBe('s1')
    await h.restart('s2')
    for (const [key, value] of [
      ['openExchanges', []], ['openTurns', []], ['inspected', []],
      ['toggled', []], ['search', ''], ['view', 'chrono'],
    ] as const) expect(await h.state(key)).toEqual(value)
    expect(await h.state('sessionId')).toBe('s2')
  })

  test(`/clear keeps the old ledger under a stale banner until the new session's first reply on ${surface}`, async () => {
    const h = await harness(surface)
    h.setSnapshot(snapshot())
    await h.invoke('turn.complete', turn('answer'))
    await h.setState('openExchanges', [1])
    expect(await h.text()).not.toContain('stale')
    expect(await h.swap('s2')).toEqual({ id: 's2' })
    expect(await h.text()).toContain('stale: session s1')
    expect(await h.state('openExchanges')).toEqual([1])
    // What the stale pane fetches still belongs to the session it shows.
    h.processCalls.length = 0
    await h.press('turn:1:1:reply')
    const fetched = h.processCalls.filter(argv => argv[1] === 'exchange')
    expect(fetched.length).toBeGreaterThan(0)
    expect(fetched.every(argv => argv.join(' ').includes('/s1.jsonl') && !argv.join(' ').includes('/s2.jsonl'))).toBe(true)
    // A second /clear before any reply still names the session on show.
    await h.swap('s3')
    expect(await h.text()).toContain('stale: session s1')
    h.processCalls.length = 0
    await h.invoke('turn.complete', turn('answer'))
    const shows = h.processCalls.filter(argv => argv[1] === 'show')
    expect(shows.length).toBeGreaterThan(0)
    expect(shows.every(argv => argv.join(' ').includes('/s3.jsonl'))).toBe(true)
    expect(await h.text()).not.toContain('stale')
    expect(await h.state('openExchanges')).toEqual([])
    expect(await h.state('sessionId')).toBe('s3')
  })

  test(`an in-process /resume loads the resumed session at once and a rewind keeps the view on ${surface}`, async () => {
    const h = await harness(surface)
    h.setSnapshot(snapshot())
    await h.invoke('turn.complete', turn('answer'))
    await h.setState('openExchanges', [1])
    h.processCalls.length = 0
    await h.swap('s1', { id: 's1', messages: [{}] })
    expect(h.processCalls.some(argv => argv[1] === 'show')).toBe(true)
    expect(await h.state('openExchanges')).toEqual([1])
    h.processCalls.length = 0
    await h.swap('s2', { id: 's2' })
    expect(h.processCalls.filter(argv => argv[1] === 'show').every(argv => argv.join(' ').includes('/s2.jsonl'))).toBe(true)
    expect(h.processCalls.some(argv => argv[1] === 'show')).toBe(true)
    expect(await h.text()).not.toContain('stale')
    expect(await h.state('openExchanges')).toEqual([])
    expect(await h.state('sessionId')).toBe('s2')
  })

  test(`an expanded reply shows its whole gist and what woke its turn on ${surface}`, async () => {
    const h = await harness(surface, 30, 60)
    const value = JSON.parse(snapshot())
    const gist = 'A gist long enough that one terminal row of sixty columns cannot ever hold it, ending in LASTWORD'
    const summary = 'Background command "Check edge cases" completed (exit code 0)'
    Object.assign(value.exchanges[0].turns[0], { gist, hasTrailer: true })
    value.exchanges[0].turns.push({ ...value.exchanges[0].turns[0], k: 2, trigger: 'notification', startId: 'n2', finalId: 'f2', gist: 'Second', summary, items: [], inputs: [] })
    h.setSnapshot(JSON.stringify(value))
    await h.invoke('turn.complete', turn('answer'))
    await h.setState('openExchanges', [1])
    expect(await h.text('turn-row:1:2:reply')).toContain(summary)
    if (surface === 'terminal') expect(await h.text('turn-row:1:1:reply')).not.toContain('LASTWORD')
    await h.press('turn:1:1:reply')
    expect(await h.text('turn-row:1:1:reply')).toContain('LASTWORD')
  })

  test(`same-session reload refetches text for restored turn panels and item previews on ${surface}`, async () => {
    const h = await harness(surface)
    await h.setState('openExchanges', [1])
    await h.setState('openTurns', ['1:1:reply'])
    await h.setState('inspected', ['item-1'])
    h.processCalls.length = 0
    await h.restart('s1')
    for (let i = 0; i < 200; i++) await Promise.resolve()
    const exchanges = h.processCalls.filter(argv => argv[1] === 'exchange').map(argv => argv.slice(3).join(' '))
    // Restored panels must not sit at "loading exchange…": their text is fetched again.
    expect(exchanges.some(args => args.includes('--turn 1') && args.includes('--json'))).toBe(true)
    expect(exchanges.every(args => args.includes('--json'))).toBe(true)
  })

  test(`legacy thread toggles migrate to absolute state and do not invert when a thread is added on ${surface}`, async () => {
    const h = await harness(surface)
    const value = JSON.parse(snapshot())
    value.exchanges[0].thread = 'Older'
    value.exchanges[1].thread = 'Latest'
    const append = (n: number, thread: string) => value.exchanges.push({ ...value.exchanges[1], n, promptId: `p${n}`, finalId: `f${n}`, thread,
      turns: [{ ...value.exchanges[1].turns[0], startId: `p${n}`, finalId: `f${n}` }] })
    append(3, 'Latest')
    h.setSnapshot(JSON.stringify(value))
    await h.setState('threadStates', null)
    await h.setState('toggled', [2]) // Latest was explicitly closed under the old latest-relative scheme.
    await h.restart('s1')
    expect(await h.state('threadStates')).toEqual({ '2': false })
    expect(await h.buttonLabel('thread:2')).toContain('▶ Latest')
    append(4, 'Newest')
    append(5, 'Newest')
    h.setSnapshot(JSON.stringify(value))
    await h.invoke('turn.complete', turn('answer'))
    expect(await h.buttonLabel('thread:2')).toContain('▶ Latest')
    expect(await h.buttonLabel('thread:4')).toBe('▼ Newest #4 ×2')
  })

  test(`thread headers keep the full age range when the name clips on ${surface}`, async () => {
    const h = await harness(surface, 30, 27)
    const value = JSON.parse(snapshot()) as Snapshot
    const name = 'A particularly long thread name that cannot fit'
    for (const exchange of value.exchanges) exchange.thread = name
    value.exchanges[0]!.turns![0]!.startTs = timestampAgo(h.time(), 5 * 86400)
    // Use the final timestamp of the last turn, not the first turn of the last exchange.
    const second = value.exchanges[1]!.turns!
    second[0]!.startTs = timestampAgo(h.time(), 4 * 3600)
    second.push({ ...second[0]!, k: 2, finalTs: timestampAgo(h.time(), 3 * 3600) })
    h.setSnapshot(JSON.stringify(value))
    await h.invoke('turn.complete', turn('answer'))
    await h.press('thread:1')
    for (const marker of ['▶', '▼']) {
      const text = await h.text()
      const header = text.match(new RegExp(`${marker} [^▶▼]*?#1 ×2 5d–3h ago`))?.[0]
      if (!header) throw new Error(text)
      expect(header!.length).toBeLessThanOrEqual(27)
      expect(header).not.toContain(name)
      if (marker === '▶') await h.press('thread:1')
    }
  })

  test(`thread and solo gaps respect visible exchange boundaries on ${surface}`, async () => {
    const h = await harness(surface)
    const value = JSON.parse(snapshot('First', { exchanges: 12, items: 0 })) as Snapshot
    const ages = [10, 9, 8.5, undefined, 7, 6, 5, 4.5, 4, 3, 2, 1]
    for (const [index, exchange] of value.exchanges.entries()) {
      exchange.thread = index < 5 ? 'First group' : index === 9 || index === 10 ? 'Second group' : `Solo ${exchange.n}`
      const age = ages[index]
      if (age !== undefined) exchange.turns![0]!.startTs = timestampAgo(h.time(), age * 3600)
    }
    h.setSnapshot(JSON.stringify(value))
    await h.invoke('turn.complete', turn('answer'))
    await h.press('thread:1')
    await h.press('thread:10')
    await h.setState('openExchanges', [1])
    expect(await h.text('solo-run:6')).toContain('≡ 4 one-exchange threads 6h–4h ago')
    for (const n of [2, 6, 7, 11, 12]) {
      expect((await h.text(`gap:${n}`)).trim()).toBe('┄ 1h later')
    }
    // No gap for the first row under an expanded header, missing timestamps, or intervals below an hour.
    for (const n of [1, 3, 4, 5, 8, 9, 10]) expect(await h.hasKey(`gap:${n}`)).toBe(false)
    expect(await h.text()).not.toContain('now')
    await h.press('thread:10')
    expect((await h.text('gap:10')).trim()).toBe('┄ 1h later') // Solo → collapsed thread.
    expect(await h.hasKey('gap:11')).toBe(false)
    expect((await h.text('gap:12')).trim()).toBe('┄ 1h later') // Collapsed thread → solo.
  })

  test(`equal elapsed gaps are all shown and missing timestamps don't start a timer on ${surface}`, async () => {
    const h = await harness(surface)
    const value = JSON.parse(snapshot('First', { exchanges: 4, items: 0 })) as Snapshot
    h.setSnapshot(JSON.stringify(value))
    await h.invoke('turn.complete', turn('answer'))
    expect(await h.buttonLabel('thread:1')).toBe('▼ Test #1 ×4')
    expect(h.timerPeriods()).toEqual([])
    for (const [index, exchange] of value.exchanges.entries()) {
      exchange.turns![0]!.startTs = timestampAgo(h.time(), (73 - index * 2) * 3600)
    }
    h.setSnapshot(JSON.stringify(value))
    await h.invoke('turn.complete', turn('answer'))
    for (const n of [2, 3, 4]) expect((await h.text(`gap:${n}`)).trim()).toBe('┄ 2h later')
    // After collapsing both multi-exchange threads, the gap uses the left thread's last final timestamp.
    value.exchanges[2]!.thread = value.exchanges[3]!.thread = 'Next'
    value.exchanges[1]!.turns![0]!.finalTs = timestampAgo(h.time(), 70 * 3600)
    h.setSnapshot(JSON.stringify(value))
    await h.invoke('turn.complete', turn('answer'))
    await h.press('thread:3')
    expect((await h.text('gap:3')).trim()).toBe('┄ 1h later')
    expect(await h.hasKey('gap:2')).toBe(false)
    expect(await h.hasKey('gap:4')).toBe(false)
  })

  test(`exchange rows show their age before the gist, collapsed or open, on ${surface}`, async () => {
    const h = await harness(surface)
    const value = JSON.parse(snapshot()) as Snapshot
    value.exchanges[0]!.turns![0]!.startTs = timestampAgo(h.time(), 5 * 3600)
    value.exchanges[1]!.turns![0]!.startTs = timestampAgo(h.time(), 30)
    h.setSnapshot(JSON.stringify(value))
    await h.invoke('turn.complete', turn('answer'))
    expect((await h.text('exchange-row:1')).trim()).toMatch(/^#1 5h ago [^·\s]/)
    expect((await h.text('exchange-row:2')).trim()).toMatch(/^#2 now [^·\s]/)
    await h.press('x:1')
    expect(await h.text()).toMatch(/#1 5h ago [^·\s]/)
  })

  test(`thread age refresh redraws only when a visible age changes on ${surface}`, async () => {
    const h = await harness(surface)
    const value = JSON.parse(snapshot()) as Snapshot
    value.exchanges[0]!.turns![0]!.startTs = timestampAgo(h.time(), 5 * 3600)
    value.exchanges[1]!.turns![0]!.startTs = timestampAgo(h.time(), 3 * 3600 + 58 * 60)
    h.setSnapshot(JSON.stringify(value))
    await h.invoke('turn.complete', turn('answer'))
    expect((await h.text('gap:2')).trim()).toBe('┄ 1h later')
    expect(await h.text()).toContain('#1 ×2 5h–3h ago')
    expect(h.timerPeriods()).toEqual([60000])
    const before = h.invalidations()
    await h.advance(60_000)
    expect(h.invalidations()).toBe(before)
    await h.advance(60_000)
    expect(h.invalidations()).toBe(before + 1)
    expect(await h.text()).toContain('#1 ×2 5h–4h ago')
    expect((await h.text('gap:2')).trim()).toBe('┄ 1h later')
    await h.press('threads-section-toggle')
    await h.render()
    expect(h.timerPeriods()).toEqual([])
  })

  test(`expanded turn previews show the appropriate age on ${surface}`, async () => {
    const h = await harness(surface)
    const value = JSON.parse(snapshot())
    const now = h.time()
    value.exchanges[0].turns[0] = {
      ...value.exchanges[0].turns[0],
      startTs: timestampAgo(now, 42),
      finalTs: timestampAgo(now, 2 * 60 * 60 + 34 * 60),
      inputs: [{ uuid: 'mid-turn', kind: 'you', text: 'Mid-turn input', ts: timestampAgo(now, 24 * 60 * 60) }],
    }
    h.setSnapshot(JSON.stringify(value))
    await h.invoke('turn.complete', turn('answer'))
    await h.setState('openExchanges', [1])
    // The thread's age range reads 'ago'; closed turn previews show none.
    expect(await h.text()).not.toMatch(/(?:you|reply) · \S+ ago/)
    for (const part of ['prompt', 'input:0', 'reply']) await h.press(`turn:1:1:${part}`)
    const text = await h.text()
    expect(text).toContain('you · <1m ago')
    expect(text).toContain('↪ you · 1d0h0m ago')
    expect(text).toContain('reply · 2h34m ago')
  })

  test(`terminal age labels take width from clipped body text`, async () => {
    if (surface !== 'terminal') return
    const h = await harness(surface, 30, 44)
    const value = JSON.parse(snapshot())
    value.exchanges[0].turns[0].finalTs = timestampAgo(h.time(), (2 * 365 + 302) * 24 * 60 * 60 + 5 * 60 * 60 + 23 * 60)
    h.setSnapshot(JSON.stringify(value))
    await h.invoke('turn.complete', turn('answer'))
    await h.setState('openExchanges', [1])
    const before = await h.buttonLabel('turn-text:1:1:reply')
    await h.press('turn:1:1:reply')
    const after = await h.buttonLabel('turn-text:1:1:reply')
    expect(after.length).toBeLessThan(before.length)
    expect(await h.text()).toContain('reply · 2y302d5h23m ago')
  })

  test(`opened preview clock ticks once a minute (never per second) and stops when closed on ${surface}`, async () => {
    // A per-second redraw replaces every Button handle, so clicks land on stale handles.
    const h = await harness(surface)
    const value = JSON.parse(snapshot())
    value.exchanges[0].turns[0].finalTs = timestampAgo(h.time(), 30)
    h.setSnapshot(JSON.stringify(value))
    await h.invoke('turn.complete', turn('answer'))
    await h.setState('openExchanges', [1])
    await h.setState('openTurns', ['1:1:reply'])
    await h.render()
    expect(h.timerPeriods()).toEqual([60000])
    const before = h.invalidations()
    await h.advance(59_999)
    expect(h.invalidations()).toBe(before)
    await h.advance(1)
    expect(h.invalidations()).toBe(before + 1)
    await h.press('turn:1:1:reply')
    expect(h.timerPeriods()).toEqual([])
  })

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

  test(`timeline event jumps target their own turn and item headers have no jump on ${surface}`, async () => {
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
    expect(await h.hasKey('item-jump:item-2')).toBe(false)
    expect(await h.hasKey('item-jump:item-2:2')).toBe(true)
    h.scrolls.length = 0
    await h.press('item-jump:item-2:2')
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

  test(`relation link back returns to its landing marker on ${surface}`, async () => {
    const h = await harness(surface)
    const value = JSON.parse(snapshot('First', { exchanges: 3 }))
    value.items = [
      { id: 'parent', on: 'agent', text: 'Parent', n: 1, changedN: 1,
        history: [{ n: 1, k: 1, on: 'agent', text: 'Parent' }],
        children: [{ id: 'child', rel: 'split', n: 2 }] },
      { id: 'child', on: 'dropped', text: 'Child', n: 2, changedN: 3,
        history: [
          { n: 2, k: 1, on: 'agent', text: 'Child', from: 'parent', rel: 'split' },
          { n: 3, k: 1, on: 'dropped', into: 'parent' },
        ],
        parents: [{ id: 'parent', rel: 'split', n: 2 }], into: 'parent' },
    ]
    h.setSnapshot(JSON.stringify(value))
    await h.invoke('turn.complete', turn('answer'))
    await h.press('ask:parent')
    h.scrolls.length = 0
    await h.press('relation-link:parent:child-split:child')
    expect(await h.hasKey('link-back')).toBe(true)
    h.scrolls.length = 0
    await h.press('link-back')
    expect(h.scrolls).toEqual([{ to: { key: 'relation-link:parent:child-split:child' }, in: 'ledger', block: 'center' }])
  })

  test(`item expand-all presses stay anchored on ${surface}`, async () => {
    const h = await harness(surface)
    await h.press('ask:item-1')
    h.scrolls.length = 0
    await h.press('item-expand-all:item-1')
    // Item toggles land at the top: expanding/collapsing reflows the timeline above.
    expect(h.scrolls).toEqual([
      ...Array.from({ length: ANCHORS_PER_PRESS }, () => ({ to: { key: 'item-expand-all:item-1' }, in: 'ledger', block: 'start' })),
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
    // ANCHORS_PER_PRESS per press while scrolling works; a failed first scroll skips the re-anchors.
    expect(h.scrolls).toEqual(Array.from({ length: 2 * ANCHORS_PER_PRESS + 2 }, () => (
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
      'ask:item-1',
      'thread:1', 'thread:1', 'expand-all', 'collapse-all', 'ask:item-2', 'open-collapse-all',
    ]) {
      h.scrolls.length = 0
      h.failScroll(key === 'open-collapse-all')
      await h.press(key)
      const anchor = key === 'open-collapse-all' ? 'open-items-header' : key
      // Anchored now and again after the host has redrawn: the first scroll meets the stale frame,
      // where the row is still visible, so rows inserted above it (an inspector closing) would push it off.
      const anchors = key === 'open-collapse-all' ? 1 : ANCHORS_PER_PRESS // a failed first scroll skips the re-anchors
      const block = /^(ask:|closed:|item-expand-all:)/.test(key) ? 'start' : 'nearest'
      expect(h.scrolls).toEqual(Array.from({ length: anchors }, () => ({ to: { key: anchor }, in: 'ledger', block })))
      expect(await h.hasKey(anchor)).toBe(true)
      await h.render()
      expect(h.scrolls).toHaveLength(anchors)
    }
  })

  test(`changed loads preserve a keyed top row or end position, but unchanged loads do not scroll on ${surface}`, async () => {
    const h = await harness(surface, 2)
    await h.invoke('ui.open', { id: 'ledger' })
    h.scrolls.length = 0
    h.viewport(0)
    await h.render()
    const value = JSON.parse(snapshot())
    value.exchanges[0].gist = 'Changed content'
    h.setSnapshot(JSON.stringify(value))
    await h.invoke('turn.complete', turn('answer'))
    expect(h.scrolls).toEqual([{ to: { key: 'thread:1' }, in: 'ledger', block: 'start' }])

    h.scrolls.length = 0
    await h.invoke('turn.complete', turn('answer'))
    expect(h.scrolls).toEqual([])

    h.viewport(0, 1000)
    await h.render()
    value.exchanges[0].gist = 'Changed again'
    h.setSnapshot(JSON.stringify(value))
    await h.invoke('turn.complete', turn('answer'))
    expect(h.scrolls).toEqual([{ to: 'end', in: 'ledger' }])
  })

  for (const [kind, gist] of [
    ['word boundaries', 'aaaaaaa bbbbbbb ccccccc ddddddd'],
    ['a long word', 'abcdefghijklmnopqrstuvwxyzabcdefghijklmn'],
    ['the reserved last column', 'abcdefghijklmn'],
  ] as const) test(`exchange gist with ${kind} leaves the next anchor on one row (${surface})`, async () => {
    const h = await harness(surface, 1, 20)
    const value = JSON.parse(snapshot('First', { exchanges: 2, items: 2 }))
    // Row 6 is the first exchange; clipped terminal text must not push row 7 down.
    value.exchanges[0].gist = gist
    h.setSnapshot(JSON.stringify(value))
    await h.invoke('turn.complete', turn('answer'))
    await h.invoke('ui.open', { id: 'ledger' })
    h.scrolls.length = 0
    h.viewport(7, 1)
    await h.render()
    value.exchanges[1].gist = 'Changed after layout'
    h.setSnapshot(JSON.stringify(value))
    await h.invoke('turn.complete', turn('answer'))
    expect(h.scrolls).toEqual([{ to: { key: 'x:2' }, in: 'ledger', block: 'start' }])
  })

  if (surface === 'terminal') {
    test('clipped exchange gist occupies one row when preserving the next exchange anchor', async () => {
      const h = await harness(surface, 1, 20)
      const value = JSON.parse(snapshot())
      value.exchanges[0].gist = 'A very long gist that is clipped rather than adding terminal rows'
      h.setSnapshot(JSON.stringify(value))
      await h.invoke('turn.complete', turn('answer'))
      await h.invoke('ui.open', { id: 'ledger' })
      h.scrolls.length = 0
      h.viewport(7, 1)
      await h.render()
      value.exchanges[1].gist = 'Changed'
      h.setSnapshot(JSON.stringify(value))
      await h.invoke('turn.complete', turn('answer'))
      expect(h.scrolls).toEqual([{ to: { key: 'x:2' }, in: 'ledger', block: 'start' }])
    })

    test('clipped item header occupies one row when preserving the next item anchor', async () => {
      const h = await harness(surface, 1, 20)
      // Extra items keep item 2 away from the bottom, where end-following takes precedence.
      const value = JSON.parse(snapshot('First', { exchanges: 3, items: 3 }))
      value.items.push({ ...value.items[2], id: 'item-4' })
      value.items[0].text = 'A very long item header that is clipped to one terminal row'
      h.setSnapshot(JSON.stringify(value))
      await h.invoke('turn.complete', turn('answer'))
      await h.invoke('ui.open', { id: 'ledger' })
      h.scrolls.length = 0
      h.viewport(13, 1)
      await h.render()
      value.exchanges[1].gist = 'Changed'
      h.setSnapshot(JSON.stringify(value))
      await h.invoke('turn.complete', turn('answer'))
      expect(h.scrolls).toEqual([{ to: { key: 'ask:item-4' }, in: 'ledger', block: 'start' }])
    })

  }

  test(`scroll estimation places the bottom search row after Open items on ${surface}`, async () => {
    const h = await harness(surface, 1)
    await h.invoke('ui.open', { id: 'ledger' })
    h.scrolls.length = 0
    h.viewport(9, 1)
    await h.render()
    const value = JSON.parse(snapshot())
    value.exchanges[0].gist = 'Updated near old end'
    h.setSnapshot(JSON.stringify(value))
    await h.invoke('turn.complete', turn('answer'))
    expect(h.scrolls).toEqual([{ to: { key: 'ask:item-2' }, in: 'ledger', block: 'start' }])
  })

  for (const [rows, block] of [[1, 'start'], [30, 'center']] as const) test(`priority list pivot adapts to ${rows} viewport rows on ${surface}`, async () => {
    const h = await harness(surface, rows)
    await h.press('view-priority')
    h.scrolls.length = 0
    h.onScroll(async () => { await h.render() })
    await h.press('priority:item:item-1')
    expect(await h.state('view')).toBe('chrono')
    expect(await h.state('inspected')).toEqual(['item-1'])
    expect(h.scrolls).toEqual([
      ...Array.from({ length: 4 }, () => ({ to: { key: block === 'center' ? 'item-inline:item-1' : 'ask:item-1' }, in: 'ledger', block })),
    ])
  })

  test(`newer view press supersedes a priority pivot held on inspected read on ${surface}`, async () => {
    const h = await harness(surface)
    await h.press('view-priority')
    await h.setState('inspected', ['item-2'])
    h.scrolls.length = 0
    let notifyHeld!: (hold: ReturnType<typeof h.holdRead>) => void
    const holdReady = new Promise<ReturnType<typeof h.holdRead>>(resolve => { notifyHeld = resolve })
    const oldPress = h.press('priority:item:item-1', () => { notifyHeld(h.holdRead('inspected')) })
    const held = await holdReady
    await held.reached
    try {
      await h.press('view-semantic')
    } finally {
      held.release()
    }
    await oldPress
    expect(await h.state('view')).toBe('semantic')
    expect(await h.state('inspected')).toEqual(['item-2'])
    expect(h.scrolls).toEqual([])
  })

  test(`priority pivot retries a failed scroll and remeasures after viewport changes on ${surface}`, async () => {
    const h = await harness(surface, 30)
    await h.press('view-priority')
    h.scrolls.length = 0
    h.onScroll(async () => {
      if (h.scrolls.length === 1) {
        await h.render()
        throw new Error('pane unavailable')
      }
      if (h.scrolls.length === 2) h.viewport(0, 1)
      await h.render()
    })
    await h.press('priority:item:item-1')
    expect(await h.state('inspected')).toEqual(['item-1'])
    expect(h.scrolls).toEqual(['center', 'center', 'start', 'start'].map(block => ({
      to: { key: block === 'center' ? 'item-inline:item-1' : 'ask:item-1' }, in: 'ledger', block,
    })))
  })

  test(`item inspector open and close keep its header at the top on ${surface}`, async () => {
    const h = await harness(surface)
    h.scrolls.length = 0
    await h.press('ask:item-1')
    await h.press('ask:item-1')
    expect(h.scrolls).toEqual(Array.from({ length: 2 * ANCHORS_PER_PRESS }, () => ({
      to: { key: 'ask:item-1' }, in: 'ledger', block: 'start',
    })))
  })

  test(`Threads paging anchors its button then its header, carries annotations and resets per session on ${surface}`, async () => {
    const h = await harness(surface, 2)
    const value = JSON.parse(snapshot('First', { exchanges: 60, items: 0 })) as Snapshot
    value.compactions = [{ n: 5, trigger: 'manual', preTokens: 100, postTokens: 10 }]
    value.titles = [{ n: 5, title: 'Old title', by: 'agent' }]
    h.setSnapshot(JSON.stringify(value))
    await h.invoke('turn.complete', turn('answer'))
    expect(await h.hasKey('x:35')).toBe(false)
    expect(await h.hasKey('x:36')).toBe(true)
    expect(await h.text()).not.toContain('compacted (manual)')
    expect(await h.text()).not.toContain('Old title')
    for (const anchor of ['thread-older:1', 'thread:1']) {
      h.scrolls.length = 0
      await h.press('thread-older:1')
      expect(h.scrolls).toEqual(Array.from({ length: ANCHORS_PER_PRESS }, () => ({ to: { key: anchor }, in: 'ledger', block: 'nearest' })))
      expect(await h.hasKey(anchor)).toBe(true)
    }
    expect(await h.hasKey('x:5')).toBe(true)
    expect(await h.text()).toContain('Old title')
    expect(await h.text()).toContain('compacted (manual) 100→10')
    await h.restart('s2')
    expect(await h.hasKey('x:5')).toBe(false)
    expect(await h.buttonLabel('thread-older:1')).toBe('≡ 25 older (35 more)')
  })

  test(`thread limits are independent and paging leaves collapse footer counts unchanged on ${surface}`, async () => {
    const h = await harness(surface, 2)
    const value = JSON.parse(snapshot('First', { exchanges: 120, items: 0 })) as Snapshot
    value.exchanges.forEach(exchange => { if (exchange.n > 60) exchange.thread = 'Latest' })
    h.setSnapshot(JSON.stringify(value))
    await h.invoke('turn.complete', turn('answer'))
    await h.press('expand-all')
    const footer = await h.buttonLabel('threads-section-collapse')
    expect(await h.buttonLabel('thread-older:1')).toBe('≡ 25 older (35 more)')
    expect(await h.buttonLabel('thread-older:61')).toBe('≡ 25 older (35 more)')
    await h.press('thread-older:1')
    expect(await h.buttonLabel('thread-older:1')).toBe('≡ 10 older (10 more)')
    expect(await h.buttonLabel('thread-older:61')).toBe('≡ 25 older (35 more)')
    expect(await h.hasKey('x:11')).toBe(true)
    expect(await h.hasKey('x:95')).toBe(false)
    expect(await h.hasKey('x:96')).toBe(true)
    expect(await h.buttonLabel('threads-section-collapse')).toBe(footer)
  })

  test(`item jump and numbered event presses reveal old thread exchanges on ${surface}`, async () => {
    const h = await harness(surface, 2)
    const value = JSON.parse(snapshot('First', { exchanges: 60, items: 2 })) as Snapshot
    value.exchanges.at(-1)!.thread = 'Latest'
    h.setSnapshot(JSON.stringify(value))
    await h.invoke('turn.complete', turn('answer'))
    expect(await h.buttonLabel('thread:1')).toContain('▶ Test')
    expect(await h.hasKey('x:1')).toBe(false)
    await h.press('ask:item-1')
    await h.press('item-jump:item-1:1')
    expect(await h.hasKey('x:1')).toBe(true)
    await h.restart('s2')
    expect(await h.hasKey('x:2')).toBe(false)
    await h.press('ask:item-2')
    await h.press('item-event:item-2:2')
    expect(await h.hasKey('x:2')).toBe(true)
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
      ['closed:archive-0:text', 'closed:archive-0:text'],
      ['open-collapse-all', 'archived-section-toggle'],
    ] as const) {
      h.scrolls.length = 0
      await h.press(key)
      // Anchored now and again after the host has redrawn: the first scroll meets the stale frame,
      // where the row is still visible, so rows inserted above it (an inspector closing) would push it off.
      const block = key.startsWith('closed:') ? 'start' : 'nearest'
      expect(h.scrolls).toEqual(Array.from({ length: ANCHORS_PER_PRESS }, () => ({ to: { key: anchor }, in: 'ledger', block })))
      expect(await h.hasKey(anchor)).toBe(true)
      await h.render()
      expect(h.scrolls).toHaveLength(ANCHORS_PER_PRESS)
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
    expect(h.scrolls).toEqual([{ to: 'end', in: 'ledger' }])
    h.scrolls.length = 0
    expect(await h.state('openTurns')).toEqual(['2:1:input:0'])
    await h.setState('openExchanges', [2])
    await h.press('turn-jump:2:1:input:0')
    expect(h.scrolls).toEqual([{ to: { requestId: 'mid-turn-uuid' }, block: 'start' }])
    expect(h.processCalls.filter(argv => argv[1] === 'exchange')).toEqual([])
    h.scrolls.length = 0
    await h.setState('openExchanges', [])
    value.exchanges[1].turns[0].inputs = []
    h.setSnapshot(JSON.stringify(value))
    await h.invoke('turn.complete', turn('answer'))
    expect(await h.state('openTurns')).toEqual([])
    expect(h.scrolls).toEqual([{ to: 'end', in: 'ledger' }])
  })

  test(`recap chips center open and archived rows on ${surface}`, async () => {
    const h = await harness(surface, 30, 60, true)
    const value = JSON.parse(snapshot()) as Snapshot
    value.items[1]!.on = 'done'
    value.items[1]!.history.push({ n: 2, k: 1, on: 'done' })
    h.setSnapshot(JSON.stringify(value))
    await h.invoke('turn.complete', turn('answer'))
    // Complete any tick that preceded the fixture, then reload status on this turn.
    for (let i = 0; i < 40; i++) await Promise.resolve()
    h.setRecap({ sessions: [{ session: 's1', covered: 2, total: 2, recaps: 1, ledger: {
      waiting: [{ id: 'item-1' }], closed: [{ id: 'item-2' }],
    } }] })
    await h.invoke('turn.complete', turn('answer'))
    for (let i = 0; i < 40; i++) await Promise.resolve()
    await h.press('open-section-toggle')
    await h.press('recap-chip:item-1')
    expect(h.scrolls.at(-1)).toEqual({ to: { key: 'ask:item-1' }, in: 'ledger', block: 'center' })
    await h.press('open-section-toggle')
    await h.press('recap-chip:item-1')
    expect(await h.buttonLabel('open-section-toggle')).toBe('▼')
    await h.press('recap-chip:item-2')
    expect(h.scrolls.at(-1)).toEqual({ to: { key: 'closed:item-2' }, in: 'ledger', block: 'center' })
    expect(await h.hasKey('closed:item-2:text')).toBe(true)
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
    // Turn completion may discover agent-history for auto recap, but successful transcript
    // jumps must not invoke the external history opener.
    expect(h.processCalls.some(argv => argv[0] === 'open' || argv[0]?.endsWith('/open-history.py'))).toBe(false)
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
