import { expect, test } from 'claude-code/testing'
import { createPerf, formatPerf, perfColor, utf8Bytes } from './perf'

test('show byte size counts UTF-8 without an encoded copy, including lone surrogates', () => {
  expect(utf8Bytes('show')).toBe(4)
  expect(utf8Bytes('é中😀')).toBe(9)
  expect(utf8Bytes('\ud800x\udc00')).toBe(7)
})

test('rolling spans retain last but expire counts, totals and max at five seconds', () => {
  let now = 0
  const perf = createPerf(() => now)
  perf.add('parse', 60)
  now = 1000
  perf.add('parse', 20)
  expect(perf.get('parse')).toEqual({ last: 20, count: 2, total: 80, max: 60, rate: 0.4, bytes: undefined })
  now = 5000
  expect(perf.get('parse')).toEqual({ last: 20, count: 1, total: 20, max: 20, rate: 0.2, bytes: undefined })
  now = 6000
  expect(perf.get('parse')).toEqual({ last: 20, count: 0, total: 0, max: 0, rate: 0, bytes: undefined })
})

test('sync and async spans account for success and failure without changing results', async () => {
  let now = 0
  const perf = createPerf(() => now)
  expect(perf.time('sync', () => { now += 12; return 7 })).toBe(7)
  expect(await perf.timeAsync('async', async () => { now += 30; return 'ok' })).toBe('ok')
  try { perf.time('sync', () => { now += 3; throw new Error('sync') }) } catch {}
  try { await perf.timeAsync('async', async () => { now += 4; throw new Error('async') }) } catch {}
  expect(perf.get('sync').total).toBe(15)
  expect(perf.get('async').total).toBe(34)
})

test('bar formatting shows spans, bytes, rates and strict colour thresholds; clips to width', () => {
  const perf = createPerf(() => 0)
  perf.add('engine:show', 410, 1_200_000)
  perf.add('parse', 50)
  perf.add('pane', 201)
  perf.add('assistant', 22)
  perf.add('invalidate', 0)
  const parts = formatPerf(perf, 1000)
  const text = parts.map(p => p.text).join('')
  expect(text).toContain('engine show 410ms 1.2MB')
  expect(text).toContain('parse 50')
  expect(text).toContain('hooks 0.2/s 22ms')
  expect(text).toContain('inv 0.2/s')
  expect(parts.find(p => p.text === '410')?.color).toBe('red')
  expect(perfColor(50)).toBeUndefined()
  expect(perfColor(50.1)).toBe('yellow')
  expect(perfColor(200)).toBe('yellow')
  expect(perfColor(200.1)).toBe('red')
  for (const width of [0, 1, 10, 80]) expect(formatPerf(perf, width).map(p => p.text).join('').length).toBeLessThanOrEqual(width)
})
