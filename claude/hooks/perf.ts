/** Passive five-second rolling measurements. No timers, I/O or invalidation. */
const WINDOW_MS = 5000
type Sample = { at: number; ms: number }
type Span = { last: number; bytes?: number; samples: Sample[] }
export function createPerf(now: () => number = () => performance.now()) {
  const spans = new Map<string, Span>()
  function prune(span: Span) {
    const cutoff = now() - WINDOW_MS
    let expired = 0
    while (expired < span.samples.length && span.samples[expired]!.at <= cutoff) expired++
    if (expired) span.samples.splice(0, expired)
  }
  function add(name: string, ms: number, bytes?: number) {
    const span = spans.get(name) ?? { last: 0, samples: [] }
    span.last = ms
    if (bytes !== undefined) span.bytes = bytes
    prune(span)
    span.samples.push({ at: now(), ms })
    spans.set(name, span)
  }
  return {
    add,
    time<T>(name: string, fn: () => T): T {
      const start = now()
      try { return fn() } finally { add(name, now() - start) }
    },
    async timeAsync<T>(name: string, fn: () => Promise<T>): Promise<T> {
      const start = now()
      try { return await fn() } finally { add(name, now() - start) }
    },
    get(name: string) {
      const span = spans.get(name)
      if (span) prune(span)
      const samples = span?.samples ?? []
      return { last: span?.last ?? 0, bytes: span?.bytes, count: samples.length,
        total: samples.reduce((sum, s) => sum + s.ms, 0),
        max: samples.reduce((max, s) => Math.max(max, s.ms), 0), rate: samples.length / (WINDOW_MS / 1000) }
    },
    names: () => [...spans.keys()],
  }
}
/** TextEncoder-compatible UTF-8 size without allocating a snapshot-sized byte array. */
export function utf8Bytes(text: string) {
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x80) bytes++
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) {
      bytes += 4
      i++
    } else bytes += 3
  }
  return bytes
}
export const perfColor = (ms: number) => ms > 200 ? 'red' : ms > 50 ? 'yellow' : undefined
export type PerfPart = { text: string; color?: 'red' | 'yellow' }
export function formatPerf(perf: ReturnType<typeof createPerf>, width: number): PerfPart[] {
  const parts: PerfPart[] = []
  const text = (text: string) => parts.push({ text })
  const ms = (value: number) => parts.push({ text: String(Math.round(value)), color: perfColor(value) })
  const last = (label: string, name: string) => { text(label); ms(perf.get(name).last) }
  text('perf  ')
  for (const name of perf.names().filter(n => n.startsWith('engine:'))) {
    last(`engine ${name.slice(7)} `, name)
    text('ms')
    const bytes = perf.get(name).bytes
    if (name === 'engine:show' && bytes !== undefined) text(bytes >= 1_000_000 ? ` ${(bytes / 1_000_000).toFixed(1)}MB` : ` ${(bytes / 1000).toFixed(1)}kB`)
    text(' · ')
  }
  last('parse ', 'parse'); last(' · pane ', 'pane')
  last(' (prep ', 'prep'); last(' open ', 'open'); last(' arch ', 'archived'); last(' thr ', 'threads')
  last(' sem ', 'semantic'); last(' plot ', 'plot'); last('/raster ', 'raster'); last(' chars ', 'treeChars'); text(')')
  last(' · band ', 'band')
  const assistant = perf.get('assistant'), user = perf.get('user')
  text(` · hooks ${Number((assistant.rate + user.rate).toFixed(1))}/s `)
  ms(assistant.total + user.total)
  text(`ms (A ${assistant.count}/`); ms(assistant.total)
  text(`ms U ${user.count}/`); ms(user.total)
  text(`ms per 5s) · inv ${Number(perf.get('invalidate').rate.toFixed(1))}/s`)
  let remaining = Math.max(0, Math.floor(width))
  return parts.flatMap(part => {
    const clipped = part.text.slice(0, remaining)
    remaining -= clipped.length
    return clipped ? [{ ...part, text: clipped }] : []
  })
}
