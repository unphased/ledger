import { expect, test } from 'claude-code/testing'
import { plotQuadrants, createPlotRasterCache, nearestPoint, plotLayout, priorityPoints, rasterPlot } from './plot'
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

test('effort metrics select event count, distinct exchanges, family events, or open lifetime', () => {
  const root = { ...item('root', 'agent', [1, 1, 3]), children: [{ id: 'child', rel: 'split' as const, n: 3 }] }
  const child = { ...item('child', 'done', [3, 4]), parents: [{ id: 'root', rel: 'split' as const, n: 3 }] }
  const other = item('other', 'user', [5, 6])
  const items = [root, child, other]
  const effort = (metric: 'events' | 'exchanges' | 'family' | 'lifetime') => priorityPoints(items, 6, 20, metric).find(p => p.id === 'root')!
  expect(effort('events').effort).toBe(3)
  expect(effort('exchanges').effort).toBe(2)
  expect(effort('family').effort).toBe(5)
  expect(effort('lifetime').effort).toBe(6)
  expect(effort('family').score).toBe(5 * 2 ** (-3 / 20))
})

test('family effort follows descendants and absorbed items, not ancestors or siblings', () => {
  const items: SnapshotItem[] = [
    { ...item('parent', 'agent', [1]), children: [{ id: 'target', rel: 'split', n: 2 }, { id: 'sibling', rel: 'split', n: 2 }] },
    { ...item('target', 'agent', [2, 3]), parents: [{ id: 'parent', rel: 'split', n: 2 }],
      children: [{ id: 'child', rel: 'followup', n: 3 }], absorbed: [{ id: 'merged', n: 4 }] },
    item('sibling', 'agent', [2, 3, 4]),
    { ...item('child', 'agent', [3]), parents: [{ id: 'target', rel: 'followup', n: 3 }],
      absorbed: [{ id: 'merged', n: 4 }] },
    { ...item('grandchild', 'done', [4, 5]), parents: [{ id: 'child', rel: 'split', n: 4 }] },
    { ...item('merged', 'dropped', [4, 5, 6]), into: 'target' },
    { ...item('merged-via-into', 'dropped', [5, 6]), into: 'child' },
  ]
  const effort = (id: string) => priorityPoints(items, 6, 20, 'family').find(p => p.id === id)!.effort
  expect(effort('target')).toBe(10)
  expect(effort('child')).toBe(8)
  expect(effort('sibling')).toBe(3)
  expect(effort('parent')).toBe(14)
})

test('axes use observed effort range and square root age', () => {
  const points = [1, 4, 9].map((effort, i) => ({ id: String(i), state: 'agent' as const, effort, age: [0, 25, 100][i]!, score: 0, rank: i }))
  const layout = plotLayout(points, 101, 101)
  expect(layout.find(p => p.id === '0')).toEqual({ id: '0', x: 8, y: 8 })
  expect(layout.find(p => p.id === '1')).toEqual({ id: '1', x: 50, y: 50 })
  expect(layout.find(p => p.id === '2')).toEqual({ id: '2', x: 92, y: 92 })
})

test('crowded coincident points remain within ring-safe bounds', () => {
  const points = Array.from({ length: 50 }, (_, i) => ({ id: String(i), state: 'agent' as const, effort: 1, age: 0, score: 1, rank: i }))
  for (const p of plotLayout(points, 30, 30)) {
    expect(p.x).toBeGreaterThan(4)
    expect(p.x).toBeLessThan(25)
    expect(p.y).toBeGreaterThan(4)
    expect(p.y).toBeLessThan(25)
  }
})

test('priority uses a 20-exchange half-life', () => {
  const points = priorityPoints([item('half', 'agent', [1, 1]), item('quarter', 'user', [1, 1])], 41)
  expect(points[0]!.score).toBe(0.5)
  expect(priorityPoints([item('half', 'agent', [1, 1])], 21)[0]!.score).toBe(1)
  expect(priorityPoints([item('half', 'agent', [1, 1])], 11, 10)[0]!.score).toBe(1)
})

test('raster is RGBA, places stale below and higher effort right, with dot colours', () => {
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
  expect(Math.max(...fresh.map(p => p[1]))).toBeLessThan(Math.min(...stale.map(p => p[1])))
  expect(stale.length).toBe(13)
  expect(fresh.length).toBe(13)
  expect(new Set(Array.from(image)).size).toBeGreaterThan(2)
})

test('background is translucent and the bottom-right quadrant is tinted', () => {
  const colors = { agent: [255, 0, 0, 255], working: [0, 255, 0, 255], user: [0, 0, 255, 255] } as const
  const image = rasterPlot([], 100, 80, colors)
  const pixel = (x: number, y: number) => Array.from(image.slice((y * 100 + x) * 4, (y * 100 + x) * 4 + 4))
  expect(pixel(10, 10)[3]!).toBeLessThan(255)
  expect(pixel(90, 70)).toEqual([87, 77, 44, 200])
  expect(plotQuadrants.map(q => q.label)).toEqual(['fresh · small', 'hot', 'stale', 'long-running'])
  for (const [i, [x, y]] of [[10, 10], [90, 10], [10, 70], [90, 70]].entries()) {
    expect(pixel(x!, y!)).toEqual(plotQuadrants[i]!.color)
  }
  expect(pixel(90, 70)).not.toEqual(pixel(90, 10))
  expect(pixel(90, 70)).not.toEqual(pixel(10, 70))
})

test('duplicate coordinates are separated sideways deterministically', () => {
  const colors = { agent: [255, 0, 0, 255], working: [0, 255, 0, 255], user: [0, 0, 255, 255] } as const
  const points = [{ id: 'a', state: 'agent' as const, effort: 1, age: 0, score: 1, rank: 1 },
    { id: 'b', state: 'user' as const, effort: 1, age: 0, score: 1, rank: 2 }]
  const image = rasterPlot(points, 100, 80, colors)
  expect(image).toEqual(rasterPlot(points, 100, 80, colors))
  const locations = (color: readonly number[]) => Array.from({ length: 8000 }, (_, i) => i)
    .filter(i => color.every((v, j) => image[i * 4 + j] === v))
  const a = locations(colors.agent), b = locations(colors.user)
  expect(a.length).toBe(13)
  expect(b.length).toBe(13)
  expect(Math.floor(a[0]! / 100)).toBe(Math.floor(b[0]! / 100))
})

test('layout gives the painted centers, including sorted same-spot offsets', () => {
  const colors = { agent: [255, 0, 0, 255], working: [0, 255, 0, 255], user: [0, 0, 255, 255] } as const
  const points = [{ id: 'b', state: 'user' as const, effort: 1, age: 0, score: 1, rank: 1 },
    { id: 'a', state: 'agent' as const, effort: 1, age: 0, score: 1, rank: 2 },
    { id: 'c', state: 'working' as const, effort: 0, age: 2, score: 0, rank: 3 }]
  const layout = plotLayout(points, 100, 80)
  const image = rasterPlot(points, 100, 80, colors)
  expect(layout.length).toBe(3)
  for (const point of points) {
    const center = layout.find(p => p.id === point.id)!
    const offset = (center.y * 100 + center.x) * 4
    expect(Array.from(image.slice(offset, offset + 4))).toEqual(colors[point.state])
  }
  expect(layout.find(p => p.id === 'b')!.x - layout.find(p => p.id === 'a')!.x).toBe(5)
})

test('highlight adds a bright ring without changing the dot center', () => {
  const colors = { agent: [255, 0, 0, 255], working: [0, 255, 0, 255], user: [0, 0, 255, 255] } as const
  const points = [{ id: 'a', state: 'agent' as const, effort: 1, age: 0, score: 1, rank: 1 }]
  const center = plotLayout(points, 100, 80)[0]!
  const normal = rasterPlot(points, 100, 80, colors)
  const highlighted = rasterPlot(points, 100, 80, colors, 'a')
  const pixel = (image: Uint8Array, x: number, y: number) => Array.from(image.slice((y * 100 + x) * 4, (y * 100 + x) * 4 + 4))
  expect(pixel(highlighted, center.x, center.y)).toEqual(colors.agent)
  expect(pixel(highlighted, center.x - 5, center.y)).not.toEqual(pixel(normal, center.x - 5, center.y))
  expect(pixel(highlighted, center.x - 5, center.y)).toEqual([255, 255, 255, 255])
  expect(rasterPlot(points, 100, 80, colors, 'missing')).toEqual(normal)
})

test('hover patches a cached base without rebuilding, including overlapping dots', () => {
  const colors = { agent: [255, 0, 0, 255], working: [0, 255, 0, 255], user: [0, 0, 255, 255] } as const
  const points = ['a', 'b'].map((id, i) => ({ id, state: 'agent' as const, effort: 1, age: 0, score: 1, rank: i + 1 }))
  const cache = createPlotRasterCache()
  const base = cache.render(points, 100, 80, colors, 'events')
  for (const id of ['a', 'b', undefined]) {
    const image = cache.render([...points], 100, 80, colors, 'events', id)
    expect(image).toEqual(rasterPlot(points, 100, 80, colors, id))
    expect(cache.rebuilds).toBe(1)
  }
  expect(base).toEqual(rasterPlot(points, 100, 80, colors))
  expect(cache.render(points, 100, 80, colors, 'events')).toBe(base)
  cache.render(points, 101, 80, colors, 'events')
  cache.render(points, 101, 80, colors, 'lifetime')
  cache.render([{ ...points[0]!, effort: 2 }], 101, 80, colors, 'lifetime')
  cache.render(points, 101, 80, { ...colors, agent: [1, 2, 3, 255] }, 'lifetime')
  expect(cache.rebuilds).toBe(5)
})

test('nearest point respects the distance threshold', () => {
  const layout = [{ id: 'a', x: 10, y: 10 }, { id: 'b', x: 30, y: 10 }]
  expect(nearestPoint(layout, 27, 10)).toBe('b')
  expect(nearestPoint(layout, 10, 24)).toBe('a')
  expect(nearestPoint(layout, 10, 25)).toBe(undefined)
  expect(nearestPoint(layout, 27, 10, 2)).toBe(undefined)
  expect(nearestPoint([], 0, 0)).toBe(undefined)
})

test('empty and tiny plots are well-defined', () => {
  expect(priorityPoints([], 0)).toEqual([])
  expect(rasterPlot([], 1, 1, { agent: [1, 2, 3, 255], working: [1, 2, 3, 255], user: [1, 2, 3, 255] }).length).toBe(4)
})
