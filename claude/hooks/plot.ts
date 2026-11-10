import type { SnapshotItem } from '../types'

type OpenState = 'agent' | 'working' | 'user'
type Color = readonly [number, number, number, number]
export type PriorityPoint = { id: string; state: OpenState; effort: number; age: number; score: number; rank: number }

/** Effort is timeline event count, exponentially decayed by exchanges since activity. */
export function priorityPoints(items: readonly SnapshotItem[], currentN: number, halfLife = 20): PriorityPoint[] {
  const points: PriorityPoint[] = []
  for (const item of items) {
    if (item.on === 'done' || item.on === 'dropped') continue
    const events = item.events ?? []
    const lastN = events.reduce((latest, event) => Math.max(latest, event.n), item.n)
    const effort = events.length
    const age = Math.max(0, currentN - lastN)
    points.push({ id: item.id, state: item.on, effort, age, score: effort * 2 ** (-age / halfLife), rank: 0 })
  }
  points.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
  points.forEach((point, index) => { point.rank = index + 1 })
  return points
}

export type PlotLocation = { id: string; x: number; y: number }

/** Dot centers, including deterministic horizontal offsets for coincident points. */
export function plotLayout(points: readonly PriorityPoint[], width: number, height: number): PlotLocation[] {
  width = Math.max(0, Math.floor(width)); height = Math.max(0, Math.floor(height))
  const left = Math.min(8, Math.max(0, width - 1)), right = Math.max(left, width - 9)
  const top = Math.min(8, Math.max(0, height - 1)), bottom = Math.max(top, height - 9)
  const maxAge = Math.max(1, ...points.map(p => p.age))
  const maxEffort = Math.max(1, ...points.map(p => Math.sqrt(p.effort)))
  const groups = new Map<string, PriorityPoint[]>()
  for (const point of points) {
    const x = Math.round(left + Math.sqrt(point.effort) / maxEffort * (right - left))
    const y = Math.round(top + point.age / maxAge * (bottom - top))
    const key = `${x},${y}`
    const group = groups.get(key) ?? []
    group.push(point); groups.set(key, group)
  }
  const layout: PlotLocation[] = []
  for (const [key, group] of groups) {
    const [baseX, y] = key.split(',').map(Number) as [number, number]
    group.sort((a, b) => a.id.localeCompare(b.id))
    const start = Math.max(left, Math.min(right - (group.length - 1) * 5, baseX - (group.length - 1) * 2.5))
    group.forEach((point, index) => layout.push({ id: point.id, x: Math.round(start + index * 5), y }))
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
  const left = Math.min(8, Math.max(0, width - 1)), right = Math.max(left, width - 9)
  const top = Math.min(8, Math.max(0, height - 1)), bottom = Math.max(top, height - 9)
  const maxAge = Math.max(1, ...points.map(p => p.age))
  const maxEffort = Math.max(1, ...points.map(p => Math.sqrt(p.effort)))
  const x = (effort: number) => left + Math.sqrt(effort) / maxEffort * (right - left)
  const y = (age: number) => top + age / maxAge * (bottom - top)
  const median = (values: number[]) => {
    values.sort((a, b) => a - b)
    const middle = Math.floor(values.length / 2)
    return values.length % 2 ? values[middle]! : (values[middle - 1]! + values[middle]!) / 2
  }
  const mx = points.length ? x(median(points.map(p => p.effort))) : (left + right) / 2
  const my = points.length ? y(median(points.map(p => p.age))) : (top + bottom) / 2
  const backgrounds: Color[] = [[24, 28, 35, 160], [31, 29, 35, 160], [25, 35, 34, 160], [34, 35, 32, 160]]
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
