import type { SnapshotItem } from '../types'

type OpenState = 'agent' | 'working' | 'user'
type Color = readonly [number, number, number, number]
export type PriorityPoint = { id: string; state: OpenState; effort: number; age: number; score: number; rank: number }

// Index = right half + 2 × bottom half: effort increases right, age increases down.
export const plotQuadrants = [
  { label: 'fresh · small', color: [49, 69, 94, 200] },
  { label: 'hot', color: [91, 57, 66, 200] },
  { label: 'stale', color: [42, 79, 68, 200] },
  { label: 'long-running', color: [87, 77, 44, 200] },
] as const

export type EffortMetric = 'events' | 'exchanges' | 'family' | 'lifetime'

/** Rank open items by selected effort, exponentially decayed since their latest event. */
export function priorityPoints(items: readonly SnapshotItem[], currentN: number, halfLife = 20, metric: EffortMetric = 'events'): PriorityPoint[] {
  const byId = new Map(items.map(item => [item.id, item]))
  const links = new Map<string, Set<string>>()
  const link = (parent: string, child: string) => {
    if (!byId.has(parent) || !byId.has(child)) return
    if (!links.has(parent)) links.set(parent, new Set())
    links.get(parent)!.add(child)
  }
  for (const item of items) {
    for (const parent of item.parents ?? []) link(parent.id, item.id)
    for (const child of item.children ?? []) link(item.id, child.id)
    for (const absorbed of item.absorbed ?? []) link(item.id, absorbed.id)
    if (item.into) link(item.into, item.id)
  }
  const familyEffort = (id: string) => {
    const seen = new Set<string>(), pending = [id]
    let count = 0
    while (pending.length) {
      const next = pending.pop()!
      if (seen.has(next)) continue
      seen.add(next); count += byId.get(next)?.events?.length ?? 0
      for (const linked of links.get(next) ?? []) pending.push(linked)
    }
    return count
  }
  const points: PriorityPoint[] = []
  for (const item of items) {
    if (item.on === 'done' || item.on === 'dropped') continue
    const events = item.events ?? []
    const lastN = events.reduce((latest, event) => Math.max(latest, event.n), item.n)
    const effort = metric === 'events' ? events.length
      : metric === 'exchanges' ? new Set(events.map(event => event.n)).size
      : metric === 'family' ? familyEffort(item.id)
      : Math.max(0, currentN - item.n + 1)
    const age = Math.max(0, currentN - lastN)
    points.push({ id: item.id, state: item.on, effort, age, score: effort * 2 ** (-age / halfLife), rank: 0 })
  }
  points.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
  points.forEach((point, index) => { point.rank = index + 1 })
  return points
}

export type PlotLocation = { id: string; x: number; y: number }

function plotAxes(points: readonly PriorityPoint[], width: number, height: number) {
  const left = Math.min(8, Math.max(0, width - 1)), right = Math.max(left, width - 9)
  const top = Math.min(8, Math.max(0, height - 1)), bottom = Math.max(top, height - 9)
  const efforts = points.map(p => Math.sqrt(Math.max(0, p.effort)))
  const min = Math.min(...efforts), max = Math.max(...efforts)
  const maxAge = Math.max(0, ...points.map(p => Math.sqrt(Math.max(0, p.age))))
  return { left, right, top, bottom,
    x: (effort: number) => max > min ? left + (Math.sqrt(Math.max(0, effort)) - min) / (max - min) * (right - left) : (left + right) / 2,
    y: (age: number) => top + (maxAge ? Math.sqrt(Math.max(0, age)) / maxAge : 0) * (bottom - top) }
}

/** Dot centers, including deterministic horizontal offsets for coincident points. */
export function plotLayout(points: readonly PriorityPoint[], width: number, height: number): PlotLocation[] {
  width = Math.max(0, Math.floor(width)); height = Math.max(0, Math.floor(height))
  const { left, right, x: scaleX, y: scaleY } = plotAxes(points, width, height)
  const groups = new Map<string, PriorityPoint[]>()
  for (const point of points) {
    const x = Math.round(scaleX(point.effort))
    const y = Math.round(scaleY(point.age))
    const key = `${x},${y}`
    const group = groups.get(key) ?? []
    group.push(point); groups.set(key, group)
  }
  const layout: PlotLocation[] = []
  for (const [key, group] of groups) {
    const [baseX, y] = key.split(',').map(Number) as [number, number]
    group.sort((a, b) => a.id.localeCompare(b.id))
    const spacing = group.length > 1 ? Math.min(5, (right - left) / (group.length - 1)) : 0
    const span = (group.length - 1) * spacing
    const start = Math.max(left, Math.min(right - span, baseX - span / 2))
    group.forEach((point, index) => layout.push({ id: point.id, x: Math.round(start + index * spacing), y }))
  }
  return layout
}

/** Find the closest center within the inclusive pixel distance. */
export function nearestPoint(layout: readonly PlotLocation[], px: number, py: number, maxDistance = 14): string | undefined {
  let nearest: string | undefined
  let distance = maxDistance
  for (const point of layout) {
    const d = Math.hypot(point.x - px, point.y - py)
    if (d <= distance && (nearest === undefined || d < distance)) { nearest = point.id; distance = d }
  }
  return nearest
}

/** One base image per pane geometry/data/metric; hover only copies and patches ring pixels. */
export function createPlotRasterCache() {
  let key: string | undefined, base: Uint8Array = new Uint8Array(0), layout: PlotLocation[] = []
  let hovered: string | undefined, image = base, rebuilds = 0
  return {
    get rebuilds() { return rebuilds },
    render(points: readonly PriorityPoint[], width: number, height: number, colors: Record<OpenState, Color>, metric: EffortMetric, highlight?: string): Uint8Array {
      width = Math.max(0, Math.floor(width)); height = Math.max(0, Math.floor(height))
      const nextKey = JSON.stringify([points, width, height, colors, metric])
      if (key !== nextKey) {
        key = nextKey
        base = rasterPlot(points, width, height, colors)
        layout = plotLayout(points, width, height)
        hovered = undefined; image = base; rebuilds++
      }
      if (hovered === highlight) return image
      hovered = highlight
      const selected = layout.find(point => point.id === highlight)
      image = selected ? base.slice() : base
      if (selected) for (let dy = -5; dy <= 5; dy++) for (let dx = -5; dx <= 5; dx++) {
        const d = dx * dx + dy * dy, x = selected.x + dx, y = selected.y + dy
        // Dots are above the ring, including neighbors that overlap it.
        if (d < 16 || d > 25 || x < 0 || y < 0 || x >= width || y >= height ||
          layout.some(point => (point.x - x) ** 2 + (point.y - y) ** 2 <= 4)) continue
        image.set([255, 255, 255, 255], (y * width + x) * 4)
      }
      return image
    },
  }
}

/** Paint a standalone RGBA image. Effort is sqrt-scaled rightwards; older points are lower. */
export function rasterPlot(points: readonly PriorityPoint[], width: number, height: number,
  colors: Record<OpenState, Color>, highlight?: string): Uint8Array {
  width = Math.max(0, Math.floor(width)); height = Math.max(0, Math.floor(height))
  const pixels = new Uint8Array(width * height * 4)
  const set = (x: number, y: number, color: Color) => {
    x = Math.round(x); y = Math.round(y)
    if (x < 0 || y < 0 || x >= width || y >= height) return
    pixels.set(color, (y * width + x) * 4)
  }
  const { left, right, top, bottom, x, y } = plotAxes(points, width, height)
  const median = (values: number[]) => {
    values.sort((a, b) => a - b)
    const middle = Math.floor(values.length / 2)
    return values.length % 2 ? values[middle]! : (values[middle - 1]! + values[middle]!) / 2
  }
  const mx = points.length ? x(median(points.map(p => p.effort))) : (left + right) / 2
  const my = points.length ? y(median(points.map(p => p.age))) : (top + bottom) / 2
  const backgrounds = plotQuadrants.map(quadrant => quadrant.color)
  for (let py = 0; py < height; py++) for (let px = 0; px < width; px++) {
    set(px, py, backgrounds[(px >= mx ? 1 : 0) + (py >= my ? 2 : 0)]!)
  }
  const axis: Color = [100, 105, 110, 255]
  for (let px = left; px <= right; px++) set(px, bottom, axis)
  for (let py = top; py <= bottom; py++) set(left, py, axis)
  const layout = plotLayout(points, width, height)
  const selected = layout.find(point => point.id === highlight)
  if (selected) {
    for (let dy = -5; dy <= 5; dy++) for (let dx = -5; dx <= 5; dx++) {
      const d = dx * dx + dy * dy
      if (d >= 16 && d <= 25) set(selected.x + dx, selected.y + dy, [255, 255, 255, 255])
    }
  }
  const byId = new Map(points.map(point => [point.id, point]))
  for (const point of layout) {
    const color = colors[byId.get(point.id)!.state]
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) if (dx * dx + dy * dy <= 4) set(point.x + dx, point.y + dy, color)
  }
  return pixels
}
