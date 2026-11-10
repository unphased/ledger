import type { ClientModule, ClientPointerEvent } from 'claude-code'

export function serializePlotPointer(event: ClientPointerEvent): string | null {
  if (!Number.isFinite(event.x) || !Number.isFinite(event.y)) return null
  return JSON.stringify({ type: event.type, x: event.x, y: event.y,
    ...(event.fine ? { fx: event.fine.x, fy: event.fine.y } : {}),
    ...(event.button ? { button: event.button } : {}) })
}

const PlotPointer: ClientModule<null, boolean> = (_props, surface) => {
  const { Box } = surface.elements
  if (surface.state === undefined) {
    // Posts coalesce within a frame. Protect a click from a subsequent move or
    // release until the surface clock advances to the next frame.
    let clickPending = false
    surface.every(16, () => { clickPending = false })
    surface.onPointer(event => {
      if (clickPending) return
      const message = serializePlotPointer(event)
      if (message !== null) {
        surface.post(message)
        if (event.type === 'down' && event.button === 'left') clickPending = true
      }
    })
    surface.setState(true)
  }
  return <Box />
}

export default PlotPointer
