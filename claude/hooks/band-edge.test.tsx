import { expect, test } from 'claude-code/testing'
import type { ClientPointerEvent, ClientSurface } from 'claude-code'
import BandEdge from './band-edge'

for (const side of ['left', 'right'] as const) {
  test(`band ${side} edge posts enter and leave with precise positions`,  () => {
    let listener: (event: ClientPointerEvent) => void = () => { throw new Error('no listener') }
    const messages: unknown[] = []
    const surface = {
      elements: { Box: () => null, Text: () => null }, state: undefined,
      setState: () => {}, onPointer: (fn: typeof listener) => { listener = fn; return () => {} },
      post: (data: unknown) => messages.push(data),
    } as unknown as ClientSurface<boolean>
    BandEdge({ side, active: true }, surface)
    for (const type of ['enter', 'move', 'down', 'up', 'leave'] as const) listener({ type, x: 0, y: 0, fine: { x: 0.25, y: 0.5 } })
    expect(messages.map(message => JSON.parse(String(message)))).toEqual([
      { source: 'band-edge', type: 'enter', side, x: 0, y: 0, fx: 0.25, fy: 0.5 },
      { source: 'band-edge', type: 'leave', side, x: 0, y: 0, fx: 0.25, fy: 0.5 },
    ])
  })
}

test('band edge moves are throttled to 100ms and cannot replace enter/leave', () => {
  const original = performance
  let now = 0
  performance = { now: () => now }
  try {
    let listener: (event: ClientPointerEvent) => void = () => { throw new Error('no listener') }
    const messages: string[] = []
    const surface = {
      elements: { Box: () => null, Text: () => null }, state: undefined,
      setState: () => {}, onPointer: (fn: typeof listener) => { listener = fn; return () => {} },
      post: (data: unknown) => messages.push(String(data)),
    } as unknown as ClientSurface<boolean>
    BandEdge({ side: 'right', active: true }, surface)
    listener({ type: 'enter', x: 0, y: 0 })
    listener({ type: 'move', x: 1, y: 0 })
    expect(messages).toHaveLength(1)
    now = 100
    listener({ type: 'move', x: 2, y: 0, fine: { x: 2.5, y: 0.5 } })
    now = 199
    listener({ type: 'move', x: 3, y: 0 })
    expect(messages).toHaveLength(2)
    expect(JSON.parse(messages[1]!)).toEqual({ source: 'band-edge', side: 'right', type: 'move', x: 2, y: 0, fx: 2.5, fy: 0.5 })
    listener({ type: 'leave', x: 3, y: 0 })
    listener({ type: 'move', x: 4, y: 0 })
    expect(messages.map(message => JSON.parse(message).type)).toEqual(['enter', 'move', 'leave'])
  } finally {
    performance = original
  }
})

for (const side of ['left', 'right'] as const) for (const active of [false, true]) {
  test(`band ${side} edge glyph is ${active ? 'visible' : 'blank'} only with content that way`, () => {
    let text: { children?: string[]; dimColor?: boolean } = {}
    const surface = {
      state: true,
      elements: { Box: () => null, Text: (props: typeof text) => { text = props; return null } },
    } as unknown as ClientSurface<boolean>
    BandEdge({ side, active }, surface)
    expect(text.children).toEqual([active ? side === 'left' ? '‹' : '›' : ' '])
    expect(text.dimColor).toBe(true)
    BandEdge({ side, active, text: 'clipped', width: 7, fg: '#fff', bg: '#123' }, surface)
    expect(text.children).toEqual(['clipped'])
    expect(text.dimColor).toBe(false)
  })
}
