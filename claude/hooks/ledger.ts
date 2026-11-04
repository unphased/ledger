import type { Exchange, ItemState, Ledger, Snapshot, Thread } from '../types'

export type BackfillInput = { n: number; prompt: string; finalText: string }
export type BackfillAnnotation = { n: number; gist: string; thread: string }
export type TagExchange = { n: number; label: string; thread?: string }
export type TagAsk = { id: string; text: string }
export type AutoTagAsk = TagAsk & { n: number; status?: string }
export type AutoTagItem = { kind: 'exchange'; n: number; label: string } | { kind: 'ask'; id: string; text: string; n: number; status?: string }
export type SemanticTag = { name: string; axis: string; exchanges: number[]; asks: string[]; color?: number }
export type ReviewedItems = { exchanges: number[]; asks: string[] }
export type TagDocument = { tags: SemanticTag[]; auto: boolean; reviewed: ReviewedItems }

const MAX_TAG_NAME_LENGTH = 32
const TAG_COLORS = [
  { fg: '#89dceb', bg: '#395459' },
  { fg: '#a6e3a1', bg: '#435641' },
  { fg: '#f9e2af', bg: '#5d5646' },
  { fg: '#cba6f7', bg: '#4f435d' },
  { fg: '#89b4fa', bg: '#39475e' },
  { fg: '#f38ba8', bg: '#5b3a43' },
  { fg: '#fab387', bg: '#5e4739' },
  { fg: '#94e2d5', bg: '#3d5652' },
  { fg: '#f38b8b', bg: '#5b3a3a' },
  { fg: '#b4befe', bg: '#474a5f' },
  { fg: '#74c7ec', bg: '#334d59' },
  { fg: '#f2cdcd', bg: '#5b4f4f' },
] as const

const isTagColor = (color: unknown): color is number =>
  typeof color === 'number' && Number.isInteger(color) && color >= 0 && color < TAG_COLORS.length

function leastUsedTagColor(tags: readonly SemanticTag[]) {
  const counts = Array(TAG_COLORS.length).fill(0) as number[]
  for (const tag of tags) if (isTagColor(tag.color)) counts[tag.color] = counts[tag.color]! + 1
  return counts.indexOf(Math.min(...counts))
}

function assignTagColors(tags: readonly SemanticTag[]) {
  const assigned: SemanticTag[] = []
  for (const tag of tags) {
    const color = isTagColor(tag.color) ? tag.color : leastUsedTagColor(assigned)
    assigned.push({ ...tag, color })
  }
  return assigned
}

function cleanTagName(name: string) {
  return clipChars(name.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim(), MAX_TAG_NAME_LENGTH)
}

function clipChars(text: string, width: number) {
  return [...text].slice(0, width).join('')
}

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

export function parseModelOutput(text: string): unknown {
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

export function buildTagPrompt(
  request: string,
  existingTags: readonly SemanticTag[],
  exchanges: readonly TagExchange[],
  open: readonly TagAsk[],
  closed: readonly TagAsk[],
) {
  const items = {
    exchanges: exchanges.map(({ n, label, thread }) => ({ n, gist: label, ...(thread ? { thread } : {}) })),
    openItems: open,
    closedItems: closed,
  }
  return `You maintain topic tags over a work-session ledger. The user wrote a free-form instruction about which tags to introduce. Follow it literally. It may name tags exactly ("call it bugs"), describe one theme ("anything about herdr"), a contrast ("build vs plan"), a dimension to enumerate ("one tag per repo touched"), criteria, or refer to existing tags ("add the worktree work to cleanup").\n- Names: use the user's own names verbatim when given; otherwise 1–3 words. Reuse an existing tag name exactly when the instruction refers to it or means the same concept.\n- Count: as many tags as the instruction implies — often one; at most 12.\n- Membership: include an item only when its text clearly matches the tag; items may be in several tags or none; never pad to cover everything.\nReturn only JSON: [{"name":"...","exchanges":[1],"asks":["id"]}], using only the numbers and ids below.\nInstruction: ${request.trim()}\nExisting tags: ${JSON.stringify(existingTags.map(tag => tag.name))}\nItems: ${JSON.stringify(items)}`
}

export function validateTagOutput(
  text: string,
  request: string,
  exchangeNs: readonly number[],
  askIds: readonly string[],
  existingTags: readonly SemanticTag[] = [],
): SemanticTag[] {
  let value: unknown
  try {
    value = parseModelOutput(text)
  } catch {
    return []
  }
  if (!Array.isArray(value)) return []
  const allowedNs = new Set(exchangeNs)
  const allowedAsks = new Set(askIds)
  const existingByName = new Map(existingTags.map(tag => [tag.name.toLowerCase(), tag]))
  const seenNames = new Set<string>()
  const tags: SemanticTag[] = []
  for (const item of value) {
    if (tags.length >= 12) break
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
    const row = item as Record<string, unknown>
    if (Object.keys(row).some(key => key !== 'name' && key !== 'exchanges' && key !== 'asks')) continue
    if (typeof row.name !== 'string' || !Array.isArray(row.exchanges) || !Array.isArray(row.asks)) continue
    const name = cleanTagName(row.name)
    const known = existingByName.get(name.toLowerCase())
    const canonicalName = known?.name ?? name
    const normalized = canonicalName.toLowerCase()
    if (!name || seenNames.has(normalized)) continue
    const exchanges = [...new Set(row.exchanges.filter((n): n is number =>
      typeof n === 'number' && Number.isSafeInteger(n) && allowedNs.has(n),
    ))]
    const asks = [...new Set(row.asks.filter((id): id is string =>
      typeof id === 'string' && allowedAsks.has(id),
    ))]
    if (exchanges.length === 0 && asks.length === 0) continue
    seenNames.add(normalized)
    tags.push({ name: canonicalName, axis: known?.axis ?? request, exchanges, asks })
  }
  return tags
}

/** Parses stored tags and removes members that no longer exist in the loaded ledger. */
export function parseTagDocument(text: string, exchangeNs: readonly number[], askIds: readonly string[]): TagDocument {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return { tags: [], auto: false, reviewed: { exchanges: [], asks: [] } }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { tags: [], auto: false, reviewed: { exchanges: [], asks: [] } }
  const document = value as Record<string, unknown>
  const allowedNs = new Set(exchangeNs)
  const allowedAsks = new Set(askIds)
  const savedReview = typeof document.reviewed === 'object' && document.reviewed !== null && !Array.isArray(document.reviewed)
    ? document.reviewed as Record<string, unknown>
    : {}
  const reviewed = {
    exchanges: [...new Set((Array.isArray(savedReview.exchanges) ? savedReview.exchanges : []).filter((n): n is number =>
      typeof n === 'number' && Number.isSafeInteger(n) && allowedNs.has(n),
    ))],
    asks: [...new Set((Array.isArray(savedReview.asks) ? savedReview.asks : []).filter((id): id is string =>
      typeof id === 'string' && allowedAsks.has(id),
    ))],
  }
  if (!Array.isArray(document.tags)) return { tags: [], auto: document.auto === true, reviewed }
  const tags: SemanticTag[] = []
  const seen = new Set<string>()
  for (const item of document.tags) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
    const row = item as Record<string, unknown>
    if (Object.keys(row).some(key => !['name', 'axis', 'exchanges', 'asks', 'color'].includes(key))) continue
    if (typeof row.name !== 'string' || typeof row.axis !== 'string') continue
    const validated = validateTagOutput(JSON.stringify([{
      name: row.name,
      exchanges: row.exchanges,
      asks: row.asks,
    }]), row.axis, exchangeNs, askIds)
    const tag = validated[0]
    if (!tag || seen.has(tag.name.toLowerCase())) continue
    seen.add(tag.name.toLowerCase())
    tags.push({ ...tag, color: isTagColor(row.color) ? row.color : leastUsedTagColor(tags) })
  }
  return { tags, auto: document.auto === true, reviewed }
}
/** Incoming members union into matching tags while preserving their name, axis, and color identity. */
export function mergeTags(existing: readonly SemanticTag[], incoming: readonly SemanticTag[]): SemanticTag[] {
  const merged = assignTagColors(existing)
  for (const tag of incoming) {
    const index = merged.findIndex(current => current.name.toLowerCase() === tag.name.toLowerCase())
    if (index < 0) merged.push({ ...tag, color: leastUsedTagColor(merged) })
    else {
      const current = merged[index]!
      merged[index] = {
        ...current,
        exchanges: [...new Set([...current.exchanges, ...tag.exchanges])],
        asks: [...new Set([...current.asks, ...tag.asks])],
      }
    }
  }
  return merged
}

export type TagInput = { name: string; from?: string; axis?: string; exchanges: number[]; asks: string[] }

/**
 * The main agent's wholesale rewrite of the tag set. A tag keeps its color (and axis) by name, or by
 * `from` when renamed; members are limited to existing items; empty tags are dropped. Untagged items
 * Haiku already reviewed get another look only when a new name appears.
 */
export function replaceTags(
  existing: readonly SemanticTag[],
  reviewed: ReviewedItems,
  incoming: readonly TagInput[],
  exchangeNs: readonly number[],
  askIds: readonly string[],
): { tags: SemanticTag[]; reviewed: ReviewedItems } {
  const byName = new Map(existing.map(tag => [tag.name.toLowerCase(), tag]))
  const allowedNs = new Set(exchangeNs)
  const allowedAsks = new Set(askIds)
  const tags: SemanticTag[] = []
  for (const item of incoming) {
    if (tags.length >= TAG_COLORS.length) break
    const name = cleanTagName(item.name)
    const prior = byName.get(name.toLowerCase()) ?? (item.from ? byName.get(item.from.toLowerCase()) : undefined)
    const canonical = byName.get(name.toLowerCase())?.name ?? name
    if (!name || tags.some(tag => tag.name.toLowerCase() === canonical.toLowerCase())) continue
    const exchanges = [...new Set(item.exchanges.filter(n => allowedNs.has(n)))]
    const asks = [...new Set(item.asks.filter(id => allowedAsks.has(id)))]
    if (exchanges.length === 0 && asks.length === 0) continue
    tags.push({ name: canonical, axis: item.axis ?? prior?.axis ?? 'agent', exchanges, asks, ...(isTagColor(prior?.color) ? { color: prior.color } : {}) })
  }
  const grew = tags.some(tag => !byName.has(tag.name.toLowerCase()))
  return { tags: assignTagColors(tags), reviewed: grew ? { exchanges: [], asks: [] } : reviewed }
}

export function selectUntaggedItems(
  exchanges: readonly TagExchange[],
  asks: readonly AutoTagAsk[],
  tags: readonly SemanticTag[],
  reviewed: ReviewedItems = { exchanges: [], asks: [] },
): AutoTagItem[] {
  const taggedExchanges = new Set(tags.flatMap(tag => tag.exchanges))
  const taggedAsks = new Set(tags.flatMap(tag => tag.asks))
  const reviewedExchanges = new Set(reviewed.exchanges)
  const reviewedAsks = new Set(reviewed.asks)
  return [
    ...exchanges.filter(exchange => !taggedExchanges.has(exchange.n) && !reviewedExchanges.has(exchange.n)).map(exchange => ({ ...exchange, kind: 'exchange' as const })),
    ...asks.filter(ask => !taggedAsks.has(ask.id) && !reviewedAsks.has(ask.id)).map(ask => ({ ...ask, kind: 'ask' as const })),
  ].sort((a, b) => a.n - b.n)
}

export function buildAutoTagPrompt(existing: readonly SemanticTag[], items: readonly AutoTagItem[]) {
  const names = existing.map(({ name, axis }) => ({ name, axis }))
  const newLimit = Math.min(3, Math.max(0, 12 - existing.length))
  return `Assign these untagged ledger items to existing tags wherever they fit, reusing each existing name verbatim. Propose new short tags only for items that fit none, at most ${newLimit} new tags and 12 total. Aim for a healthy spread; do not make any tag swallow almost everything. Return only strict JSON array of objects with exactly name, exchanges, and asks, using only supplied ids and numbers. An item may belong to several tags or none.\nExisting tags: ${JSON.stringify(names)}\nItems: ${JSON.stringify(items)}`
}

export function validateAutoTagOutput(
  text: string,
  existing: readonly SemanticTag[],
  exchangeNs: readonly number[],
  askIds: readonly string[],
): SemanticTag[] {
  let value: unknown
  try {
    value = parseModelOutput(text)
  } catch {
    return []
  }
  if (!Array.isArray(value)) return []
  const existingByName = new Map(existing.map(tag => [tag.name, tag]))
  const existingFolded = new Set(existing.map(tag => tag.name.toLowerCase()))
  const allowedNs = new Set(exchangeNs)
  const allowedAsks = new Set(askIds)
  const seen = new Set<string>()
  const tags: SemanticTag[] = []
  let newCount = 0
  const newLimit = Math.min(3, Math.max(0, 12 - existing.length))
  for (const item of value) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
    const row = item as Record<string, unknown>
    if (Object.keys(row).some(key => key !== 'name' && key !== 'exchanges' && key !== 'asks')) continue
    if (typeof row.name !== 'string' || !Array.isArray(row.exchanges) || !Array.isArray(row.asks)) continue
    const rawName = row.name.trim()
    const name = cleanTagName(rawName)
    const folded = name.toLowerCase()
    if (!name || seen.has(folded)) continue
    const known = existingByName.get(rawName)
    if (!known && existingFolded.has(folded)) continue
    const exchanges = [...new Set(row.exchanges.filter((n): n is number =>
      typeof n === 'number' && Number.isSafeInteger(n) && allowedNs.has(n),
    ))]
    const asks = [...new Set(row.asks.filter((id): id is string =>
      typeof id === 'string' && allowedAsks.has(id),
    ))]
    if (exchanges.length === 0 && asks.length === 0) continue
    if (known) tags.push({ name: known.name, axis: known.axis, exchanges, asks })
    else {
      if (newCount >= newLimit) continue
      newCount++
      tags.push({ name, axis: 'auto', exchanges, asks })
    }
    seen.add(folded)
  }
  const matchedExchanges = new Set(tags.filter(tag => existingByName.has(tag.name)).flatMap(tag => tag.exchanges))
  const matchedAsks = new Set(tags.filter(tag => existingByName.has(tag.name)).flatMap(tag => tag.asks))
  return tags.flatMap(tag => {
    if (existingByName.has(tag.name)) return [tag]
    const exchanges = tag.exchanges.filter(n => !matchedExchanges.has(n))
    const asks = tag.asks.filter(id => !matchedAsks.has(id))
    return exchanges.length > 0 || asks.length > 0 ? [{ ...tag, exchanges, asks }] : []
  })
}

export function mergeAutoTags(existing: readonly SemanticTag[], incoming: readonly SemanticTag[]): SemanticTag[] {
  const merged = assignTagColors(existing)
  for (const tag of incoming) {
    const index = merged.findIndex(current => current.name === tag.name)
    if (index < 0) {
      if (merged.length < 12) merged.push({ ...tag, color: leastUsedTagColor(merged) })
      continue
    }
    const current = merged[index]!
    merged[index] = {
      ...current,
      exchanges: [...new Set([...current.exchanges, ...tag.exchanges])],
      asks: [...new Set([...current.asks, ...tag.asks])],
    }
  }
  return merged
}

export function tagScope(name: string) {
  let safe = ''
  for (const character of name.replace(/[\u0000-\u001f\u007f-\u009f]/g, '')) {
    if (safe.length + character.length > 60) break
    safe += character
  }
  return `tag:${safe}`
}

export function tagColor(index: number) {
  return TAG_COLORS[index] ?? TAG_COLORS[0]!
}

/** The Claude transcript file for the session's current working directory. */
export function transcriptPath(env: { configDir?: string; home?: string }, cwd: string, sessionId: string): string {
  const configDir = env.configDir || `${env.home ?? ''}/.claude`
  const slug = cwd.replace(/[^A-Za-z0-9]/g, '-')
  return `${configDir}/projects/${slug}/${sessionId}.jsonl`
}

const isItemState = (value: unknown): value is ItemState =>
  value === 'agent' || value === 'working' || value === 'user' || value === 'done' || value === 'dropped'

/** Project the portable snapshot into the existing pane model, without transcript replay. */
export function fromSnapshot(value: unknown): Ledger {
  const s = value as Snapshot
  const positive = (n: number) => Number.isInteger(n) && n > 0
  const text = (s: unknown) => typeof s === 'string'
  const optionalText = (s: unknown) => s === undefined || text(s)
  if (!s || s.v !== 1 || !s.session || !text(s.session.id) || !text(s.session.harness) ||
      !text(s.session.transcript) || !optionalText(s.session.title) ||
      (s.session.parents !== undefined && (!Array.isArray(s.session.parents) || s.session.parents.some(parent =>
        !parent || !text(parent.id) || !text(parent.transcript)))) ||
      !Array.isArray(s.exchanges) || !Array.isArray(s.items) || !Array.isArray(s.threads) ||
      !Array.isArray(s.compactions) || !Array.isArray(s.titles)) {
    throw new Error('Invalid ledger snapshot')
  }
  const exchanges = s.exchanges.map((e, index): Exchange => {
    if (!e || e.n !== index + 1 || !text(e.promptId) || !(e.finalId === null || text(e.finalId)) ||
        !text(e.prompt) || !text(e.gist) || !optionalText(e.thread) || !optionalText(e.finalLast) || typeof e.pending !== 'boolean') {
      throw new Error('Invalid snapshot exchange')
    }
    if (!Array.isArray(e.turns) || e.turns.some((turn, index) => {
      return !turn || turn.k !== index + 1 || !['you', 'notification', 'interrupt', 'other'].includes(turn.trigger) ||
        !text(turn.startId) || !(turn.finalId === null || text(turn.finalId)) ||
        !optionalText(turn.gist) || !optionalText(turn.finalLast) || typeof turn.hasTrailer !== 'boolean' ||
        !Array.isArray(turn.items) || turn.items.some(item => !item || !text(item.id) ||
          !['raised', 'state', 'text', 'from', 'into'].includes(item.kind) ||
          (item.on !== undefined && !isItemState(item.on)))
    })) {
      throw new Error('Invalid snapshot turns')
    }
    return { ...e, promptText: e.prompt, finalText: '' }
  })
  const byN = new Map(exchanges.map(e => [e.n, e]))
  const threads = s.threads.map(thread => {
    if (!thread || !text(thread.label) || !Array.isArray(thread.exchanges) ||
        thread.exchanges.some(n => !positive(n) || !byN.has(n))) {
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
  for (const item of s.items) {
    if (!item || !text(item.id) || !text(item.text) || !isItemState(item.on) ||
        !positive(item.n) || !positive(item.changedN) || !Array.isArray(item.history) || item.history.length === 0 ||
        !Array.isArray(item.turns) || item.turns.some(turn => !text(turn) || !/^[0-9]+:[0-9]+$/.test(turn)) ||
        !Array.isArray(item.events) || item.events.some(event => !event || !positive(event.n) || !positive(event.k) ||
          !Array.isArray(event.changes) || event.changes.some(change => !change ||
            !['raised', 'state', 'text', 'from', 'into'].includes(change.kind) ||
            (change.on !== undefined && !isItemState(change.on)) || !optionalText(change.text) ||
            !optionalText(change.from) || !optionalText(change.into) || !optionalText(change.rel)) ||
          (event.line !== undefined && (!Number.isInteger(event.line) || event.line < 0)) ||
          !optionalText(event.lineId))) {
      throw new Error('Invalid snapshot item')
    }
    let raisedN = item.n
    let closedN: number | undefined
    for (const event of item.history) {
      if (!event || !byN.has(event.n) || (event.k !== undefined && !positive(event.k)) ||
          (event.on !== undefined && !isItemState(event.on)) || !optionalText(event.text)) {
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
  }
  if (s.compactions.some(c => !c || !Number.isInteger(c.n) || c.n < 0 || (c.trigger !== 'auto' && c.trigger !== 'manual') ||
      !Number.isFinite(c.preTokens) || !Number.isFinite(c.postTokens)) ||
      s.titles.some(t => !t || !Number.isInteger(t.n) || t.n < 0 || !text(t.title) || !['auto', 'agent', 'you'].includes(t.by))) {
    throw new Error('Invalid snapshot metadata')
  }
  return { title: s.session.title ?? null, count: exchanges.length, lastN: exchanges.at(-1)?.n ?? 0,
    threads, open, closed: closed.sort((a, b) => b.closedN - a.closedN || b.n - a.n),
    items: s.items, compactions: s.compactions, titles: s.titles }
}

type LedgerEnv = { ledgerDir?: string; xdgStateHome?: string; home?: string }

export function ledgerPath(env: LedgerEnv, sessionId: string): string {
  const root = env.ledgerDir || (env.xdgStateHome ? `${env.xdgStateHome}/ledger` : `${env.home ?? ''}/.local/state/ledger`)
  return `${root}/${sessionId}.jsonl`
}

export function tagsPath(env: LedgerEnv, sessionId: string): string {
  return ledgerPath(env, sessionId).replace(/\.jsonl$/, '.tags.json')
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
