import type { Annotation, Compaction, Exchange, ItemEvent, ItemState, TitleChange, Ledger, OpenAsk, Snapshot, SnapshotItem, Thread } from '../types'

/** jq emits only the bounded, display-ready rows needed from Claude's JSONL transcript. */
export const TRANSCRIPT_FILTER = `
def text_blocks: [.message.content[]? | select(.type == "text") | .text | strings] | join("");
def strip_space: gsub("^\\\\s+|\\\\s+$"; "");
def ledger_lines: split("\\n") | reduce .[] as $line ({fenced: false, lines: []}; if ($line | strip_space | startswith("\`\`\`")) then .fenced = (.fenced | not) elif .fenced then . else ($line | strip_space) as $trimmed | if ($trimmed | startswith("<!-- ledger ")) and ($trimmed | endswith(" -->")) then .lines += [$trimmed] else . end end) | .lines | join("\\n");
def has_text: (.message.content | type) == "array" and any(.message.content[]?; .type == "text" and (.text | type) == "string");
def has_attachment: (.message.content | type) == "array" and any(.message.content[]?; .type == "image" or .type == "document");
def has_tool_result: (.message.content | type) == "array" and any(.message.content[]?; .type == "tool_result");
def body: if (.message.content | type) == "string" then .message.content elif (.message.content | type) == "array" then text_blocks else "" end;
def ignored_prompt: startswith("<task-notification>") or startswith("<system-reminder>") or startswith("<local-command") or startswith("<command-") or startswith("<bash-") or startswith("[Request interrupted");
if .type == "user" and (.uuid | type) == "string" and .message.role == "user" and
   ((.isMeta // false) | not) and ((.isCompactSummary // false) | not) and ((.isSidechain // false) | not) and
   (((.message.content | type) == "string") or has_text or has_attachment) and (has_tool_result | not)
then body as $text | if ($text | test("\\\\S") | not) then {uuid, kind: "prompt", text: "[attachment]"} elif ($text | ignored_prompt) then empty else {uuid, kind: "prompt", text: $text[0:300]} end
elif .type == "assistant" and (.uuid | type) == "string" and .message.role == "assistant" and ((.isSidechain // false) | not) and has_text
then text_blocks as $text | ($text | ledger_lines) as $ledger | {uuid, kind: "assistant", text: ($text[-1500:])} + (if $ledger == "" then {} else {ledgerText: $ledger} end)
elif .type == "system" and .subtype == "compact_boundary" and (.uuid | type) == "string" and
     (.compactMetadata.trigger == "auto" or .compactMetadata.trigger == "manual") and
     (.compactMetadata.preTokens | type) == "number" and (.compactMetadata.postTokens | type) == "number"
then {uuid, kind: "compact", trigger: .compactMetadata.trigger, preTokens: .compactMetadata.preTokens, postTokens: .compactMetadata.postTokens}
elif .type == "custom-title" and (.customTitle | type) == "string" and .customTitle != ""
then {kind: "title", title: .customTitle, source: "custom"}
elif .type == "ai-title" and (.aiTitle | type) == "string" and .aiTitle != ""
then {kind: "title", title: .aiTitle, source: "ai"}
else empty end
`.trim()

/** Transcript shape condensed to the fields the ledger uses. */
export type TranscriptRow = {
  uuid: string
  kind: 'prompt'
  text: string
} | {
  uuid: string
  kind: 'assistant'
  text: string
  /** Standalone trailer candidates preserved before display text is clipped. */
  ledgerText?: string
} | {
  uuid: string
  kind: 'compact'
  trigger: 'auto' | 'manual'
  preTokens: number
  postTokens: number
} | {
  /** Claude re-appends title records all session without ids; only their order places them. */
  kind: 'title'
  title: string
  source: 'custom' | 'ai'
}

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

function lastChars(text: string, width: number) {
  return [...text].slice(-width).join('')
}

function trailerLines(text: string) {
  const lines: string[] = []
  let inFence = false
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.startsWith('```')) inFence = !inFence
    else if (!inFence && /^<!-- ledger .* -->$/.test(trimmed)) lines.push(trimmed)
  }
  return lines.join('\n')
}

function recordRow(value: unknown): TranscriptRow | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (record.type === 'custom-title' && typeof record.customTitle === 'string' && record.customTitle) return { kind: 'title', title: record.customTitle, source: 'custom' }
  if (record.type === 'ai-title' && typeof record.aiTitle === 'string' && record.aiTitle) return { kind: 'title', title: record.aiTitle, source: 'ai' }
  if (typeof record.uuid !== 'string') return null
  if (record.type === 'system' && record.subtype === 'compact_boundary') {
    const metadata = record.compactMetadata
    if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) return null
    const compact = metadata as Record<string, unknown>
    if ((compact.trigger === 'auto' || compact.trigger === 'manual') && typeof compact.preTokens === 'number' && typeof compact.postTokens === 'number') {
      return { uuid: record.uuid, kind: 'compact', trigger: compact.trigger, preTokens: compact.preTokens, postTokens: compact.postTokens }
    }
    return null
  }
  const message = record.message
  if (typeof message !== 'object' || message === null || Array.isArray(message)) return null
  const content = (message as { content?: unknown; role?: unknown }).content
  const role = (message as { role?: unknown }).role
  if (record.type === 'user' && role === 'user' && !record.isMeta && !record.isCompactSummary && !record.isSidechain) {
    let text = ''
    if (typeof content === 'string') text = content
    else if (Array.isArray(content)) {
      if (content.some(block => typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'tool_result')) return null
      const blocks = content as { type?: unknown; text?: unknown }[]
      const textBlocks = blocks.filter(block => block?.type === 'text' && typeof block.text === 'string')
      const hasAttachment = blocks.some(block => block?.type === 'image' || block?.type === 'document')
      if (textBlocks.length === 0 && !hasAttachment) return null
      text = textBlocks.map(block => block.text as string).join('')
    } else return null
    if (/^(?:<task-notification>|<system-reminder>|<local-command|<command-|<bash-|\[Request interrupted)/.test(text)) return null
    return { uuid: record.uuid, kind: 'prompt', text: text.trim() ? clipChars(text, 300) : '[attachment]' }
  }
  if (record.type === 'assistant' && role === 'assistant' && !record.isSidechain && Array.isArray(content)) {
    const textBlocks = (content as { type?: unknown; text?: unknown }[])
      .filter(block => block?.type === 'text' && typeof block.text === 'string')
    if (textBlocks.length > 0) {
      const text = textBlocks.map(block => block.text as string).join('')
      const ledgerText = trailerLines(text)
      return { uuid: record.uuid, kind: 'assistant', text: lastChars(text, 1500), ...(ledgerText ? { ledgerText } : {}) }
    }
  }
  return null
}

/** Parses copy-shaped JSONL fixtures using the same row rules as TRANSCRIPT_FILTER. */
export function parseTranscriptRows(text: string): TranscriptRow[] {
  const rows: TranscriptRow[] = []
  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue
    try {
      const row = recordRow(JSON.parse(raw))
      if (row) rows.push(row)
    } catch {
      // A torn transcript line is not a row.
    }
  }
  return rows
}

/** Parses jq's one-small-object-per-line output, tolerating a truncated last row. */
export function parseFilteredRows(text: string): TranscriptRow[] {
  const rows: TranscriptRow[] = []
  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue
    try {
      const value: unknown = JSON.parse(raw)
      if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
      const row = value as Record<string, unknown>
      if (row.kind === 'title' && typeof row.title === 'string' && (row.source === 'custom' || row.source === 'ai')) {
        rows.push({ kind: 'title', title: row.title, source: row.source })
        continue
      }
      if (typeof row.uuid !== 'string') continue
      if (typeof row.text === 'string' && row.kind === 'prompt') {
        rows.push({ uuid: row.uuid, kind: 'prompt', text: row.text })
      } else if (typeof row.text === 'string' && row.kind === 'assistant') {
        rows.push({ uuid: row.uuid, kind: 'assistant', text: row.text,
          ...(typeof row.ledgerText === 'string' ? { ledgerText: row.ledgerText } : {}),
        })
      } else if ((row.kind === 'compact') && (row.trigger === 'auto' || row.trigger === 'manual') &&
        typeof row.preTokens === 'number' && typeof row.postTokens === 'number') {
        rows.push({ uuid: row.uuid, kind: 'compact', trigger: row.trigger, preTokens: row.preTokens, postTokens: row.postTokens })
      }
    } catch {
      // A truncated final output row is not usable.
    }
  }
  return rows
}

export function stripLedgerTrailer(text: string) {
  if (!text.includes('<!-- ledger ')) return text
  const visible = text.split('\n').flatMap(line => {
    if (/^\s*<!-- ledger .* -->\s*$/.test(line)) return []
    return [line.replace(/[ \t]*<!-- ledger .*? -->[ \t]*/g, (trailer, offset) => {
      const hasTextBefore = offset > 0
      const hasTextAfter = offset + trailer.length < line.length
      return hasTextBefore && hasTextAfter && /[ \t]/.test(trailer) ? ' ' : ''
    })]
  })
  return visible.join('\n')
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

/** One line of `ledger/<session-id>.jsonl`; the most recent matching line wins. */
type Line = Annotation & {
  n?: number
  prompt_id: string
  final_id?: string | null
  source?: string
}

const isLine = (value: unknown): value is Line => {
  if (typeof value !== 'object' || value === null) return false
  const line = value as Line
  return typeof line.prompt_id === 'string'
}

function linesFrom(text: string): Map<string, Line> {
  const byPrompt = new Map<string, Line>()
  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue
    try {
      const value: unknown = JSON.parse(raw)
      if (isLine(value)) byPrompt.set(value.prompt_id, value)
    } catch {
      // A torn or foreign line: skip it.
    }
  }
  return byPrompt
}

const isItemState = (value: unknown): value is ItemState =>
  value === 'agent' || value === 'working' || value === 'user' || value === 'done' || value === 'dropped'

function annotationOf(value: Record<string, unknown>): Annotation {
  const items: ItemEvent[] = []
  if (Array.isArray(value.items)) {
    for (const item of value.items) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
      const entry = item as Record<string, unknown>
      if (typeof entry.id !== 'string' || !isItemState(entry.on)) continue
      items.push({ id: entry.id, on: entry.on, ...(typeof entry.text === 'string' ? { text: entry.text } : {}) })
    }
  }
  if (Array.isArray(value.asks)) {
    for (const ask of value.asks) {
      if (typeof ask !== 'object' || ask === null || Array.isArray(ask)) continue
      const entry = ask as Record<string, unknown>
      if (typeof entry.id === 'string' && typeof entry.text === 'string') items.push({ id: entry.id, on: 'agent', text: entry.text })
    }
  }
  if (Array.isArray(value.updates)) {
    for (const update of value.updates) {
      if (typeof update !== 'object' || update === null || Array.isArray(update)) continue
      const entry = update as Record<string, unknown>
      if (typeof entry.id !== 'string' || (typeof entry.status !== 'string' && typeof entry.text !== 'string')) continue
      const on = entry.status === 'done' || entry.status === 'answered'
        ? 'done'
        : entry.status === 'declined' || entry.status === 'superseded' ? 'dropped' : undefined
      items.push({ id: entry.id, ...(on ? { on } : {}), ...(typeof entry.text === 'string' ? { text: entry.text } : {}) })
    }
  }
  return {
    ...(typeof value.gist === 'string' ? { gist: value.gist } : {}),
    ...(typeof value.thread === 'string' ? { thread: value.thread } : {}),
    ...(items.length > 0 ? { items } : {}),
    ...(typeof value.title === 'string' ? { title: value.title } : {}),
  }
}

function trailerOf(rows: readonly TranscriptRow[]): Annotation | null {
  const merged: Annotation = {}
  const items: ItemEvent[] = []
  let found = false
  let hasGist = false
  let hasThread = false

  for (const row of rows) {
    if (row.kind !== 'assistant') continue
    let inFence = false
    for (const line of (row.ledgerText ?? row.text).split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed.startsWith('```')) {
        inFence = !inFence
        continue
      }
      if (inFence) continue
      const match = trimmed.match(/^<!-- ledger ([\s\S]*?) -->$/)
      if (!match) continue
      try {
        const value: unknown = JSON.parse(match[1]!)
        if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
        found = true
        const annotation = annotationOf(value as Record<string, unknown>)
        if (!hasGist && Object.prototype.hasOwnProperty.call(annotation, 'gist')) {
          merged.gist = annotation.gist
          hasGist = true
        }
        if (!hasThread && Object.prototype.hasOwnProperty.call(annotation, 'thread')) {
          merged.thread = annotation.thread
          hasThread = true
        }
        if (annotation.items) items.push(...annotation.items)
        if (Object.prototype.hasOwnProperty.call(annotation, 'title')) merged.title = annotation.title
      } catch {
        // Ignore malformed trailer JSON.
      }
    }
  }
  if (items.length > 0) merged.items = items
  return found ? merged : null
}

function threadsOf(exchanges: Exchange[]): Thread[] {
  const threads: Thread[] = []
  for (const exchange of exchanges) {
    const label = exchange.pending ? '(not yet in ledger)' : exchange.thread ?? ''
    const last = threads[threads.length - 1]
    if (last?.label === label) last.exchanges.push(exchange)
    else threads.push({ label, exchanges: [exchange] })
  }
  return threads
}

/** Replays item state events; agent, working, and user are open states. */
function replay(exchanges: Exchange[]): Pick<Ledger, 'open' | 'closed' | 'title'> {
  const open = new Map<string, OpenAsk>()
  const closed = new Map<string, Ledger['closed'][number]>()
  let title: string | null = null
  for (const exchange of exchanges) {
    const annotation = exchange.annotation
    for (const item of annotation?.items ?? []) {
      const currentOpen = open.get(item.id)
      const currentClosed = closed.get(item.id)
      const current = currentOpen ?? currentClosed
      if (!current && (!item.on || typeof item.text !== 'string')) continue
      const base = current ?? { id: item.id, text: item.text!, n: exchange.n, promptId: exchange.promptId }
      const text = item.text ?? base.text

      if (!item.on) {
        if (currentOpen) open.set(item.id, { ...currentOpen, text })
        else if (currentClosed) closed.set(item.id, { ...currentClosed, text })
        continue
      }
      if (item.on === 'agent' || item.on === 'working' || item.on === 'user') {
        closed.delete(item.id)
        open.set(item.id, {
          id: item.id,
          text,
          on: item.on,
          n: currentClosed ? exchange.n : base.n,
          promptId: currentClosed ? exchange.promptId : base.promptId,
        })
      } else {
        open.delete(item.id)
        closed.delete(item.id)
        closed.set(item.id, {
          id: item.id,
          text,
          n: base.n,
          promptId: base.promptId,
          status: item.on,
          closedN: exchange.n,
          closedPromptId: exchange.promptId,
          ...(exchange.finalId ? { closedFinalId: exchange.finalId } : {}),
        })
      }
    }
    if (Object.prototype.hasOwnProperty.call(annotation ?? {}, 'title')) title = annotation!.title ?? null
  }
  return {
    title,
    open: [...open.values()],
    closed: [...closed.values()].sort((a, b) => b.closedN - a.closedN || b.n - a.n),
  }
}

/** Collapses Claude's repeated title records into changes; a custom title outranks the auto one. */
function titleChanges(rows: readonly TranscriptRow[], exchanges: readonly Exchange[]): TitleChange[] {
  const changes: TitleChange[] = []
  let n = 0
  let custom: string | null = null
  let auto: string | null = null
  for (const row of rows) {
    if (row.kind === 'prompt') n++
    if (row.kind !== 'title') continue
    if (row.source === 'custom') custom = row.title
    else auto = row.title
    const title = custom ?? auto!
    if (title === changes[changes.length - 1]?.title) continue
    const byLedger = row.source === 'custom' && exchanges.some(exchange => exchange.n <= n && exchange.annotation?.title === title)
    changes.push({ n, title, by: row.source === 'ai' && custom === null ? 'auto' : byLedger ? 'agent' : 'you' })
  }
  return changes
}

/** Derives one exchange per prompt row; unmatched file lines never enter the display. */
export function parseLedger(text: string, rows: readonly TranscriptRow[] = []): Ledger {
  const byPrompt = linesFrom(text)
  const exchanges: Exchange[] = []
  const compactions: Compaction[] = []
  let precedingPrompts = 0
  for (const row of rows) {
    if (row.kind === 'prompt') precedingPrompts++
    else if (row.kind === 'compact') compactions.push({ n: precedingPrompts, trigger: row.trigger, preTokens: row.preTokens, postTokens: row.postTokens })
  }
  let carriedThread = ''
  let promptIndex = 0

  for (let i = 0; i < rows.length; i++) {
    const prompt = rows[i]!
    if (prompt.kind !== 'prompt') continue
    promptIndex++
    const exchangeRows: TranscriptRow[] = []
    let finalId: string | null = null
    let finalText = ''
    for (let j = i + 1; j < rows.length && rows[j]!.kind !== 'prompt'; j++) {
      const candidate = rows[j]!
      if (candidate.kind === 'compact') continue
      exchangeRows.push(candidate)
      if (candidate.kind === 'assistant') {
        finalId = candidate.uuid
        finalText = candidate.text
      }
    }

    const fileLine = byPrompt.get(prompt.uuid)
    const trailer = trailerOf(exchangeRows)
    const fileAnnotation = fileLine ? annotationOf(fileLine) : null
    const annotation = fileAnnotation
      ? fileLine?.source === 'backfill' && trailer
        ? {
          ...fileAnnotation,
          ...trailer,
          ...((fileAnnotation.items?.length || trailer.items?.length)
            ? { items: [...(fileAnnotation.items ?? []), ...(trailer.items ?? [])] }
            : {}),
        }
        : fileAnnotation
      : trailer ?? {}
    if (Object.prototype.hasOwnProperty.call(annotation, 'thread')) carriedThread = annotation.thread ?? ''
    const thread = Object.prototype.hasOwnProperty.call(annotation, 'thread') ? annotation.thread : carriedThread
    const promptText = prompt.text.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? ''
    exchanges.push({
      n: promptIndex,
      promptId: prompt.uuid,
      finalId,
      gist: annotation.gist ?? '',
      thread,
      annotation,
      pending: !fileLine && trailer === null,
      promptText,
      prompt: prompt.text,
      finalText,
      finalLast: stripLedgerTrailer(finalText).split(/\r?\n/).map(line => line.trim()).filter(Boolean).at(-1),
    })
  }

  const lastN = exchanges.length
  const state = replay(exchanges)
  return { ...state, count: exchanges.length, lastN, threads: threadsOf(exchanges), compactions, titles: titleChanges(rows, exchanges) }
}

/** Project the portable snapshot into the existing pane model, without transcript replay. */
export function fromSnapshot(value: unknown): Ledger {
  const s = value as Snapshot
  const positive = (n: number) => Number.isInteger(n) && n > 0
  const text = (s: unknown) => typeof s === 'string'
  const optionalText = (s: unknown) => s === undefined || text(s)
  if (!s || s.v !== 1 || !s.session || !text(s.session.id) || !text(s.session.harness) ||
      !text(s.session.transcript) || !optionalText(s.session.title) ||
      !Array.isArray(s.exchanges) || !Array.isArray(s.items) || !Array.isArray(s.compactions) || !Array.isArray(s.titles)) {
    throw new Error('Invalid ledger snapshot')
  }
  const exchanges = s.exchanges.map((e, index): Exchange => {
    if (!e || e.n !== index + 1 || !text(e.promptId) || !(e.finalId === null || text(e.finalId)) ||
        !text(e.prompt) || !text(e.gist) || !optionalText(e.thread) || !optionalText(e.finalLast) || typeof e.pending !== 'boolean') {
      throw new Error('Invalid snapshot exchange')
    }
    if (e.turns !== undefined && (!Array.isArray(e.turns) || e.turns.some((turn, index) =>
      !turn || turn.k !== index + 1 || !['you', 'notification', 'interrupt', 'other'].includes(turn.trigger) ||
      !text(turn.startId) || !(turn.finalId === null || text(turn.finalId)) ||
      !optionalText(turn.gist) || !optionalText(turn.finalLast)))) {
      throw new Error('Invalid snapshot turns')
    }
    return { ...e, promptText: e.prompt, finalText: '' }
  })
  const byN = new Map(exchanges.map(e => [e.n, e]))
  const open: Ledger['open'] = []
  const closed: Ledger['closed'] = []
  for (const item of s.items) {
    if (!item || !text(item.id) || !text(item.text) || !isItemState(item.on) ||
        !positive(item.n) || !positive(item.changedN) || !Array.isArray(item.history) || item.history.length === 0) {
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
    threads: threadsOf(exchanges), open, closed: closed.sort((a, b) => b.closedN - a.closedN || b.n - a.n),
    items: s.items, compactions: s.compactions, titles: s.titles }
}

/** Portable replay snapshot. Item history retains every accepted event in raise order. */
export function toSnapshot(ledger: Ledger, rows: readonly TranscriptRow[], sessionId: string, transcriptPath: string) {
  const exchanges = ledger.threads.flatMap(thread => thread.exchanges)
  const items = new Map<string, SnapshotItem>()
  for (const exchange of ledger.items ? [] : exchanges) {
    for (const event of exchange.annotation?.items ?? []) {
      let item = items.get(event.id)
      if (!item) {
        if (!event.on || typeof event.text !== 'string') continue
        item = { id: event.id, on: event.on, text: event.text, n: exchange.n, changedN: exchange.n, history: [] }
        items.set(event.id, item)
      }
      if (event.on) item.on = event.on
      if (typeof event.text === 'string') item.text = event.text
      item.changedN = exchange.n
      const { id: _, ...change } = event
      item.history.push({ n: exchange.n, ...change })
    }
  }
  // titleChanges tracks harness provenance; the replay's title remains authoritative.
  void rows
  return {
    v: 1,
    session: { id: sessionId, harness: 'claude', transcript: transcriptPath, ...(ledger.title !== null ? { title: ledger.title } : {}) },
    exchanges: exchanges.map(exchange => {
      const finalLast = exchange.finalLast ?? stripLedgerTrailer(exchange.finalText).split(/\r?\n/).map(line => line.trim()).filter(Boolean).at(-1)
      return {
        n: exchange.n, promptId: exchange.promptId, finalId: exchange.finalId,
        prompt: exchange.promptText ?? '', gist: exchange.gist,
        ...(exchange.thread !== undefined ? { thread: exchange.thread } : {}),
        pending: exchange.pending ?? false, ...(finalLast ? { finalLast } : {}),
        ...(exchange.turns ? { turns: exchange.turns } : {}),
      }
    }),
    items: ledger.items ?? [...items.values()],
    compactions: ledger.compactions,
    titles: ledger.titles,
  }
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
