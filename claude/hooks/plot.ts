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

const digits = ['111101101101111', '010110010010111', '111001111100111', '111001111001111',
  '101101111001001', '111100111001111', '111100111101111', '111001010010010',
  '111101111101111', '111101111001111']

/** Paint a standalone RGBA image. Older points are left; effort is sqrt-scaled upwards. */
export function rasterPlot(points: readonly PriorityPoint[], width: number, height: number,
  colors: Record<OpenState, Color>): Uint8Array {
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
  const x = (age: number) => right - age / maxAge * (right - left)
  const y = (effort: number) => bottom - Math.sqrt(effort) / maxEffort * (bottom - top)
  const median = (values: number[]) => {
    values.sort((a, b) => a - b)
    const middle = Math.floor(values.length / 2)
    return values.length % 2 ? values[middle]! : (values[middle - 1]! + values[middle]!) / 2
  }
  const mx = points.length ? x(median(points.map(p => p.age))) : (left + right) / 2
  const my = points.length ? y(median(points.map(p => p.effort))) : (top + bottom) / 2
  for (let py = 0; py < height; py++) for (let px = 0; px < width; px++) {
    const tint = (px < mx ? 1 : 0) + (py < my ? 2 : 0)
    const backgrounds: Color[] = [[24, 28, 35, 160], [31, 29, 35, 160], [25, 35, 34, 160], [34, 35, 32, 160]]
    set(px, py, backgrounds[tint]!)
  }
  const axis: Color = [100, 105, 110, 255]
  for (let px = left; px <= right; px++) set(px, bottom, axis)
  for (let py = top; py <= bottom; py++) set(left, py, axis)
  for (const point of points) {
    const px = Math.round(x(point.age)), py = Math.round(y(point.effort)), color = colors[point.state]
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) if (dx * dx + dy * dy <= 4) set(px + dx, py + dy, color)
    const label = String(point.rank), labelWidth = label.length * 8 - 2
    const labelX = px + 4 + labelWidth <= width ? px + 4 : px - 4 - labelWidth
    for (let i = 0; i < label.length; i++) {
      const glyph = digits[Number(label[i])]!
      for (let row = 0; row < 5; row++) for (let col = 0; col < 3; col++) {
        if (glyph[row * 3 + col] === '1') {
          for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++)
            set(labelX + i * 8 + col * 2 + dx, py - 2 + row * 2 + dy, color)
        }
      }
    }
  }
  return pixels
}
