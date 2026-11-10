import { expect, test } from 'claude-code/testing'
import { priorityPoints, rasterPlot } from './plot'
import type { SnapshotItem } from '../types'

const item = (id: string, on: SnapshotItem['on'], ns: number[]): SnapshotItem => ({
  id, on, text: id, n: ns[0] ?? 1, changedN: ns[ns.length - 1] ?? 1, history: [],
  events: ns.map(n => ({ n, k: 1, changes: [] })),
})

test('priority ranks open items by decayed event effort, using latest event', () => {
  const points = priorityPoints([item('old', 'agent', [1, 2, 3]), item('new', 'user', [8, 10]),
    item('working', 'working', [9]), item('closed', 'done', [10]), item('dropped', 'dropped', [10])], 10)
  expect(points.map(p => p.id)).toEqual(['old', 'new', 'working'])
  expect(points.map(p => [p.effort, p.age, p.rank])).toEqual([[3, 7, 1], [2, 0, 2], [1, 1, 3]])
  expect(points[0]!.score).toBe(3 * 2 ** (-7 / 20))
  expect(points[1]!.score).toBe(2)
  expect(priorityPoints([item('unordered', 'agent', [9, 2])], 10)[0]!.age).toBe(1)
})

test('priority uses a 20-exchange half-life', () => {
  const points = priorityPoints([item('half', 'agent', [1, 1]), item('quarter', 'user', [1, 1])], 41)
  expect(points[0]!.score).toBe(0.5)
  expect(priorityPoints([item('half', 'agent', [1, 1])], 21)[0]!.score).toBe(1)
  expect(priorityPoints([item('half', 'agent', [1, 1])], 11, 10)[0]!.score).toBe(1)
})

test('raster is RGBA, places stale on left and higher effort above, and draws rank and state colours', () => {
  const points = priorityPoints([item('stale', 'agent', [1]), item('fresh', 'user', [8, 9, 10, 10])], 10)
  const colors = { agent: [255, 0, 0, 255], working: [0, 255, 0, 255], user: [0, 0, 255, 255] } as const
  const image = rasterPlot(points, 100, 80, colors)
  expect(image instanceof Uint8Array).toBe(true)
  expect(image instanceof Uint8ClampedArray).toBe(false)
  expect(image.length).toBe(100 * 80 * 4)
  const locations = (color: readonly number[]) => {
    const result: [number, number][] = []
    for (let i = 0; i < image.length; i += 4) if (color.every ( (v, j) => image[i + j] === v)) result.push([(i / 4) % 100, Math.floor(i / 4 / 100)])
    return result
  }
  const stale = locations(colors.agent), fresh = locations(colors.user)
  expect(stale.length).toBeGreaterThan(1)
  expect(fresh.length).toBeGreaterThan(1)
  expect(Math.max(...stale.map(p => p[0]))).toBeLessThan(Math.min(...fresh.map(p => p[0])))
  expect(Math.min(...fresh.map(p => p[1]))).toBeLessThan(Math.min(...stale.map(p => p[1])))
  expect(new Set(Array.from(image)).size).toBeGreaterThan(2)
})

test('background is translucent and the top-left quadrant is tinted', () => {
  const colors = { agent: [255, 0, 0, 255], working: [0, 255, 0, 255], user: [0, 0, 255, 255] } as const
  const image = rasterPlot([], 100, 80, colors)
  const pixel = (x: number, y: number) => Array.from(image.slice((y * 100 + x) * 4, (y * 100 + x) * 4 + 4))
  expect(pixel(10, 10)[3]!).toBeLessThan(255)
  expect(pixel(10, 10)).not.toEqual(pixel(90, 10))
  expect(pixel(10, 10)).not.toEqual(pixel(10, 70))
})

test('rank glyphs use 2x2 pixels', () => {
  const colors = { agent: [255, 0, 0, 255], working: [0, 255, 0, 255], user: [0, 0, 255, 255] } as const
  const image = rasterPlot([{ id: 'a', state: 'agent', effort: 1, age: 0, score: 1, rank: 1 }], 100, 80, colors)
  const pixel = (x: number, y: number) => Array.from(image.slice((y * 100 + x) * 4, (y * 100 + x) * 4 + 4))
  // Point stays at (91, 8); the complete label fits to its left.
  expect(pixel(91, 8)).toEqual(colors.agent)
  expect(pixel(83, 6)).toEqual(colors.agent)
  expect(pixel(84, 7)).toEqual(colors.agent)
  expect(pixel(81, 14)).toEqual(colors.agent)
  expect(pixel(86, 15)).toEqual(colors.agent)
})

test('multi-digit ranks fit left of a right-edge point', () => {
  const colors = { agent: [255, 0, 0, 255], working: [0, 255, 0, 255], user: [0, 0, 255, 255] } as const
  const image = rasterPlot([{ id: 'a', state: 'agent', effort: 1, age: 0, score: 1, rank: 12 }], 100, 80, colors)
  const pixel = (x: number, y: number) => Array.from(image.slice((y * 100 + x) * 4, (y * 100 + x) * 4 + 4))
  expect(pixel(91, 8)).toEqual(colors.agent)
  expect(pixel(75, 6)).toEqual(colors.agent) // first digit
  expect(pixel(81, 6)).toEqual(colors.agent) // second digit
  expect(pixel(86, 15)).toEqual(colors.agent) // last glyph's bottom right
})

test('empty and tiny plots are well-defined', () => {
  expect(priorityPoints([], 0)).toEqual([])
  expect(rasterPlot([], 1, 1, { agent: [1, 2, 3, 255], working: [1, 2, 3, 255], user: [1, 2, 3, 255] }).length).toBe(4)
})
