import type { Exchange, ItemState, Ledger, ProvenanceRow, Snapshot, SnapshotItem, Thread, TreeAnomaly, TreeFocus, TreeNode } from '../types'

export type BackfillInput = { n: number; prompt: string; finalText: string }
export type BackfillAnnotation = { n: number; gist: string; thread: string }

export function stripLedgerTrailer(text: string) {
  if (!text.includes('<!-- ledger ')) return text
  let fenced = false
  return text.split('\n').filter(line => {
    const trimmed = line.trim()
    if (trimmed.startsWith('```')) {
      fenced = !fenced
      return true
    }
    return fenced || !trimmed.startsWith('<!-- ledger ') || !trimmed.endsWith(' -->')
  }).join('\n')
}

export function buildBackfillPrompt(exchanges: readonly BackfillInput[], previousThread: string) {
  const input = exchanges.map(({ n, prompt, finalText }) => ({ n, prompt, final: stripLedgerTrailer(finalText) }))
  return `Summarize each conversation exchange. For each, write a gist of at most 12 words and a short thread topic label; reuse the previous thread label while the topic continues. Return only a strict JSON array of objects with exactly n, gist, and thread.\nPrevious thread label: ${previousThread || '(none)'}\nExchanges: ${JSON.stringify(input)}`
}

function parseModelOutput(text: string): unknown {
  let source = text.trim()
  const fence = source.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i)
  if (fence) source = fence[1]!.trim()
  try {
    return JSON.parse(source)
  } catch {
    // Find a complete JSON value inside surrounding prose.
  }

  const nextOpening = (from: number) => {
    const arrayStart = source.indexOf('[', from)
    const objectStart = source.indexOf('{', from)
    return arrayStart < 0 ? objectStart : objectStart < 0 ? arrayStart : Math.min(arrayStart, objectStart)
  }
  let start = nextOpening(0)
  while (start >= 0) {
    const stack: string[] = []
    let inString = false
    let escaped = false
    let end = -1
    for (let i = start; i < source.length; i++) {
      const character = source[i]!
      if (inString) {
        if (escaped) escaped = false
        else if (character === '\\') escaped = true
        else if (character === '"') inString = false
      } else if (character === '"') inString = true
      else if (character === '[' || character === '{') stack.push(character)
      else if (character === ']' || character === '}') {
        const opening = stack.pop()
        if ((character === ']' && opening !== '[') || (character === '}' && opening !== '{')) break
        if (stack.length === 0) {
          end = i
          break
        }
      }
    }
    if (end >= 0) {
      try {
        return JSON.parse(source.slice(start, end + 1))
      } catch {
        start = nextOpening(end + 1)
        continue
      }
    }
    start = nextOpening(start + 1)
  }
  return JSON.parse(source)
}

export function validateBackfillOutput(text: string, batchNs: readonly number[]): BackfillAnnotation[] {
  let value: unknown
  try {
    value = parseModelOutput(text)
  } catch {
    return []
  }
  if (!Array.isArray(value)) return []
  const allowed = new Set(batchNs)
  const seen = new Set<number>()
  const annotations: BackfillAnnotation[] = []
  for (const item of value) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
    const row = item as Record<string, unknown>
    if (Object.keys(row).some(key => key !== 'n' && key !== 'gist' && key !== 'thread')) continue
    if (typeof row.n !== 'number' || !Number.isSafeInteger(row.n) || !allowed.has(row.n) || seen.has(row.n)) continue
    if (typeof row.gist !== 'string' || typeof row.thread !== 'string') continue
    const gist = row.gist.trim()
    const thread = row.thread.trim()
    if (!gist || gist.split(/\s+/).length > 12 || !thread || thread.length > 80) continue
    seen.add(row.n)
    annotations.push({ n: row.n, gist, thread })
  }
  return annotations
}

/** The Claude transcript file for the session's current working directory. */
export function transcriptPath(env: { configDir?: string; home?: string }, cwd: string, sessionId: string): string {
  const configDir = env.configDir || `${env.home ?? ''}/.claude`
  const slug = cwd.replace(/[^A-Za-z0-9]/g, '-')
  return `${configDir}/projects/${slug}/${sessionId}.jsonl`
}

const isItemState = (value: unknown): value is ItemState =>
  value === 'agent' || value === 'working' || value === 'user' || value === 'done' || value === 'dropped'
const isText = (value: unknown): value is string => typeof value === 'string'
const isOptionalText = (value: unknown) => value === undefined || isText(value)
const isColor = (value: unknown): value is string => typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value)
const isPositive = (value: number) => Number.isInteger(value) && value > 0

function validateTree(value: unknown): TreeNode[] {
  if (!Array.isArray(value)) throw new Error('Invalid snapshot tree')
  const ids = new Set<string>()
  const tree = value.map(node => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) throw new Error('Invalid snapshot tree node')
    const item = node as Record<string, unknown>
    const color = item.color as Record<string, unknown> | undefined
    const signals = item.signals as Record<string, unknown> | undefined
    if (!isText(item.id) || !isText(item.label) || !(item.parent === null || isText(item.parent)) ||
      !isPositive(item.depth as number) || !color || !isColor(color.fg) || !isColor(color.bg) || !signals ||
      !['waiting', 'owed', 'blocking'].every(key => Number.isInteger(signals[key]) && Number(signals[key]) >= 0) ||
      !['oldestOpen', 'lastActive'].every(key => signals[key] === null || isPositive(signals[key] as number))) {
      throw new Error('Invalid snapshot tree node')
    }
    if (ids.has(item.id)) throw new Error('Invalid snapshot tree node')
    ids.add(item.id)
    return node as unknown as TreeNode
  })
  if (tree.some(node => node.parent !== null && !ids.has(node.parent))) throw new Error('Invalid snapshot tree parent')
  return tree
}

function validateProvenance(value: unknown): ProvenanceRow[] {
  if (!Array.isArray(value)) throw new Error('Invalid snapshot provenance')
  return value.map(row => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('Invalid snapshot provenance row')
    const item = row as Record<string, unknown>
    const rollup = item.rollup as Record<string, unknown> | undefined
    if (!isText(item.id) || !(item.parent === null || isText(item.parent)) ||
      !(item.rel === null || item.rel === 'split' || item.rel === 'followup') ||
      !Number.isInteger(item.depth) || Number(item.depth) < 0 ||
      !Array.isArray(item.children) || item.children.some(id => !isText(id)) ||
      !Array.isArray(item.absorbed) || item.absorbed.some(id => !isText(id)) ||
      !Number.isInteger(item.size) || Number(item.size) < 0 || !rollup ||
      !['open', 'working', 'waiting', 'closed'].every(key => Number.isInteger(rollup[key]) && Number(rollup[key]) >= 0) ||
      !(rollup.lastActive === null || isPositive(rollup.lastActive as number))) {
      throw new Error('Invalid snapshot provenance row')
    }
    return row as unknown as ProvenanceRow
  })
}

function validateFocus(value: unknown, author: 'you' | 'agent' | null): TreeFocus {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid snapshot focus')
  const focus = value as Record<string, unknown>
  if (!Array.isArray(focus.nodes) || focus.nodes.some(node => !isText(node)) ||
    !(focus.by === author || (author === 'you' && focus.by === null))) throw new Error('Invalid snapshot focus')
  return { nodes: focus.nodes as string[], by: focus.by as TreeFocus['by'] }
}

/** Project the portable snapshot into the existing pane model, without transcript replay. */
export function fromSnapshot(value: unknown): Ledger {
  const s = value as Snapshot
  if (!s || s.v !== 1 || !s.session || !isText(s.session.id) || !isText(s.session.harness) ||
      !isText(s.session.transcript) || !isOptionalText(s.session.title) ||
      (s.session.parents !== undefined && (!Array.isArray(s.session.parents) || s.session.parents.some(parent =>
        !parent || !isText(parent.id) || !isText(parent.transcript)))) ||
      !Array.isArray(s.exchanges) || !Array.isArray(s.items) || !Array.isArray(s.threads) ||
      !Array.isArray(s.compactions) || !Array.isArray(s.titles)) {
    throw new Error('Invalid ledger snapshot')
  }
  if ((s.api ?? 0) >= 4 && s.provenance === undefined) throw new Error('Invalid snapshot provenance')
  const tree = validateTree(s.tree ?? [])
  const provenance = validateProvenance(s.provenance ?? [])
  const nodeIds = new Set(tree.map(node => node.id))
  const focus = validateFocus(s.focus ?? { nodes: [], by: null }, 'you')
  const suggestedFocus = s.suggestedFocus == null ? null : validateFocus(s.suggestedFocus, 'agent')
  if ([...focus.nodes, ...(suggestedFocus?.nodes ?? [])].some(id => !nodeIds.has(id))) throw new Error('Invalid snapshot focus node')
  const links = s.links ?? []
  if (!Array.isArray(links) || links.some(link => !link || !nodeIds.has(link.node) || !nodeIds.has(link.other))) {
    throw new Error('Invalid snapshot links')
  }
  const untagged = s.untagged ?? { items: 0, exchanges: 0 }
  if (!untagged || !Number.isInteger(untagged.items) || untagged.items < 0 ||
    !Number.isInteger(untagged.exchanges) || untagged.exchanges < 0) throw new Error('Invalid snapshot untagged counts')
  const anomalies = s.anomalies ?? []
  if (!Array.isArray(anomalies) || anomalies.some(anomaly => !anomaly || !isText(anomaly.kind) || !isText(anomaly.detail))) {
    throw new Error('Invalid snapshot anomalies')
  }
  const exchanges = s.exchanges.map((e, index): Exchange => {
    if (!e || e.n !== index + 1 || !isText(e.promptId) || !(e.finalId === null || isText(e.finalId)) ||
        !isText(e.prompt) || !isText(e.gist) || !isOptionalText(e.thread) || !isOptionalText(e.finalLast) || typeof e.pending !== 'boolean') {
      throw new Error('Invalid snapshot exchange')
    }
    if (e.nodes !== undefined && (!Array.isArray(e.nodes) || e.nodes.some(node => !isText(node) || !nodeIds.has(node)))) {
      throw new Error('Invalid snapshot exchange nodes')
    }
    if (!Array.isArray(e.turns) || e.turns.some((turn, index) => {
      return !turn || turn.k !== index + 1 || !['you', 'notification', 'interrupt', 'other'].includes(turn.trigger) ||
        !isText(turn.startId) || !(turn.finalId === null || isText(turn.finalId)) ||
        !isOptionalText(turn.gist) || !isOptionalText(turn.finalLast) || typeof turn.hasTrailer !== 'boolean' ||
        !Array.isArray(turn.items) || turn.items.some(item => !item || !isText(item.id) ||
          !['raised', 'state', 'text', 'from', 'into'].includes(item.kind) ||
          (item.on !== undefined && !isItemState(item.on)))
    })) {
      throw new Error('Invalid snapshot turns')
    }
    return { ...e, nodes: e.nodes ?? [], promptText: e.prompt, finalText: '' }
  })
  const byN = new Map(exchanges.map(e => [e.n, e]))
  const threads = s.threads.map(thread => {
    if (!thread || !isText(thread.label) || !Array.isArray(thread.exchanges) ||
        thread.exchanges.some(n => !isPositive(n) || !byN.has(n))) {
      throw new Error('Invalid snapshot threads')
    }
    return { label: thread.label, exchanges: thread.exchanges.map(n => byN.get(n)!) }
  })
  if (threads.flatMap(thread => thread.exchanges).some((exchange, index) => exchange.n !== index + 1) ||
      threads.reduce((count, thread) => count + thread.exchanges.length, 0) !== exchanges.length) {
    throw new Error('Invalid snapshot threads')
  }
  const open: Ledger['open'] = []
  const closed: Ledger['closed'] = []
  const items: SnapshotItem[] = []
  for (const item of s.items) {
    if (!item || !isText(item.id) || !isText(item.text) || !isItemState(item.on) ||
        !isPositive(item.n) || !isPositive(item.changedN) || !Array.isArray(item.history) || item.history.length === 0 ||
        (item.nodes !== undefined && (!Array.isArray(item.nodes) || item.nodes.some(node => !isText(node) || !nodeIds.has(node)))) ||
        !Array.isArray(item.turns) || item.turns.some(turn => !isText(turn) || !/^[0-9]+:[0-9]+$/.test(turn)) ||
        !Array.isArray(item.events) || item.events.some(event => !event || !isPositive(event.n) || !isPositive(event.k) ||
          !Array.isArray(event.changes) || event.changes.some(change => !change ||
            !['raised', 'state', 'text', 'from', 'into'].includes(change.kind) ||
            (change.on !== undefined && !isItemState(change.on)) || !isOptionalText(change.text) ||
            !isOptionalText(change.from) || !isOptionalText(change.into) || !isOptionalText(change.rel)) ||
          (event.line !== undefined && (!Number.isInteger(event.line) || event.line < 0)) ||
          !isOptionalText(event.lineId))) {
      throw new Error('Invalid snapshot item')
    }
    let raisedN = item.n
    let closedN: number | undefined
    for (const event of item.history) {
      if (!event || !byN.has(event.n) || (event.k !== undefined && !isPositive(event.k)) ||
          (event.on !== undefined && !isItemState(event.on)) || !isOptionalText(event.text)) {
        throw new Error('Invalid snapshot item history')
      }
      if (event.on === 'agent' || event.on === 'working' || event.on === 'user') {
        if (closedN !== undefined) raisedN = event.n
        closedN = undefined
      } else if (event.on) closedN = event.n
    }
    const raised = byN.get(raisedN)
    if (!raised) throw new Error('Invalid snapshot raising exchange')
    const base = { id: item.id, text: item.text, n: raisedN, promptId: raised.promptId }
    if (item.on === 'agent' || item.on === 'working' || item.on === 'user') open.push({ ...base, on: item.on })
    else {
      const resolving = byN.get(closedN!)
      if (!resolving) throw new Error('Invalid snapshot closing exchange')
      closed.push({ ...base, status: item.on, closedN: resolving.n, closedPromptId: resolving.promptId,
        ...(resolving.finalId ? { closedFinalId: resolving.finalId } : {}) })
    }
    items.push({ ...item, nodes: item.nodes ?? [] })
  }
  if (s.compactions.some(c => !c || !Number.isInteger(c.n) || c.n < 0 || (c.trigger !== 'auto' && c.trigger !== 'manual') ||
      !Number.isFinite(c.preTokens) || !Number.isFinite(c.postTokens)) ||
      s.titles.some(t => !t || !Number.isInteger(t.n) || t.n < 0 || !isText(t.title) || !['auto', 'agent', 'you'].includes(t.by))) {
    throw new Error('Invalid snapshot metadata')
  }
  return { title: s.session.title ?? null, count: exchanges.length, lastN: exchanges.at(-1)?.n ?? 0,
    threads, open, closed: closed.sort((a, b) => b.closedN - a.closedN || b.n - a.n),
    items, compactions: s.compactions, titles: s.titles,
    tree, links: [...links], provenance, focus, suggestedFocus, untagged, anomalies: [...anomalies] as TreeAnomaly[] }
}

type LedgerEnv = { ledgerDir?: string; xdgStateHome?: string; home?: string }

export function ledgerPath(env: LedgerEnv, sessionId: string): string {
  const root = env.ledgerDir || (env.xdgStateHome ? `${env.xdgStateHome}/ledger` : `${env.home ?? ''}/.local/state/ledger`)
  return `${root}/${sessionId}.jsonl`
}

/** Narrows the ledger to rows whose text holds every search term, case-insensitively. */
export function filterLedger(l: Ledger, query: string): Pick<Ledger, 'open' | 'closed' | 'threads'> {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  const hit = (...parts: (string | null | undefined)[]) => {
    const text = parts.join(' ').toLowerCase()
    return terms.every(term => text.includes(term))
  }
  return {
    open: l.open.filter(ask => hit(ask.text, ask.id)),
    closed: l.closed.filter(ask => hit(ask.text, ask.id, ask.status)),
    threads: l.threads.flatMap(thread => {
      const exchanges = thread.exchanges.filter(exchange => hit(thread.label, `#${exchange.n}`, exchange.gist, exchange.promptText))
      return exchanges.length > 0 ? [{ ...thread, exchanges }] : []
    }),
  }
}
