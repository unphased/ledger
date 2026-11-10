import { expect, test } from 'claude-code/testing'
import type { ClientPointerEvent, ClientSurface, JsonValue } from 'claude-code'
import PlotPointer from './plot-pointer'

for (const type of ['move', 'up', 'leave'] as const) {
  test(`a left down survives a ${type} before the next frame`, () => {
    let listener: (event: ClientPointerEvent) => void = () => { throw new Error('no pointer listener') }
    let pending: JsonValue | undefined
    const surface = {
      elements: { Box: () => null },
      state: undefined,
      setState: () => {},
      onPointer: (fn: typeof listener) => { listener = fn; return () => {} },
      // The host keeps only the last post until the frame is delivered.
      post: (data: JsonValue) => { pending = data },
    } as unknown as ClientSurface<boolean>
    PlotPointer(null, surface)

    const down: ClientPointerEvent = { type: 'down', button: 'left', x: 4, y: 2 }
    listener(down)
    listener({ type, x: 5, y: 2, ...(type === 'leave' ? {} : { button: 'left' as const }) })

    expect(pending).toBe(JSON.stringify({ type: 'down', x: 4, y: 2, button: 'left' }))
  })
}
