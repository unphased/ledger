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
    surface.onPointer(event => {
      const message = serializePlotPointer(event)
      if (message !== null) surface.post(message)
    })
    surface.setState(true)
  }
  return <Box />
}

export default PlotPointer
