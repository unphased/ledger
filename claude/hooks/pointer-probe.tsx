import type { ClientModule, ClientPointerEvent } from 'claude-code'

// Spike: does the pane's Client region receive pointer events, and with sub-cell (`fine`) positions?
// Boxed: lists the newest few events itself. Overlay: draws nothing (laid over the priority plot's
// Image, to see whether the picture survives under it) and posts each event to the hooks module.
type ProbeState = { log: string[] }
type ProbeProps = { overlay?: boolean } | null

export const describePointer = (e: ClientPointerEvent) =>
  [e.type, e.button, `cell ${e.x},${e.y}`, e.fine ? `fine ${e.fine.x.toFixed(2)},${e.fine.y.toFixed(2)}` : 'no fine',
    e.shift && 'shift', e.alt && 'alt', e.ctrl && 'ctrl'].filter(Boolean).join(' ')

const PointerProbe: ClientModule<ProbeProps, ProbeState> = (props, surface) => {
  const { Box, Text } = surface.elements
  if (surface.state === undefined) {
    surface.onPointer(event => props?.overlay
      ? surface.post(describePointer(event))
      : surface.setState({ log: [describePointer(event), ...(surface.state?.log ?? [])].slice(0, 6) }))
    surface.setState({ log: [] })
  }
  if (props?.overlay) return <Box />
  const log = surface.state?.log ?? []
  return <Box flexDirection="column" borderStyle="dashed" paddingX={1}>
    <Text dimColor>{`pointer probe ${surface.columns}×${surface.rows}: hover, click or drag in this box`}</Text>
    {/* Always six rows, so the region never resizes under the pointer. */}
    {Array.from({ length: 6 }, (_, index) => <Text key={String(index)} dimColor={!log[index]} wrap="truncate-end">
      {log[index] ?? (index === 0 ? '(no events yet)' : ' ')}</Text>)}
  </Box>
}

export default PointerProbe
