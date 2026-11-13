import type { ClientModule } from 'claude-code'

type EdgeProps = { side: 'left' | 'right'; active: boolean; text?: string; fg?: string; bg?: string; width?: number }

const BandEdge: ClientModule<EdgeProps, boolean> = ({ side, active, text, fg, bg, width = 1 }, surface) => {
  const { Box, Text } = surface.elements
  if (surface.state === undefined) {
    let lastPost = -Infinity
    surface.onPointer(event => {
      if (event.type !== 'enter' && event.type !== 'leave' && event.type !== 'move') return
      const now = performance.now()
      // Do not let a move replace an enter/leave in the host's coalesced post slot.
      if (event.type === 'move' && now - lastPost < 100) return
      lastPost = now
      surface.post(JSON.stringify({ source: 'band-edge', type: event.type, side, x: event.x, y: event.y,
        ...(event.fine ? { fx: event.fine.x, fy: event.fine.y } : {}) }))
    })
    surface.setState(true)
  }
  return <Box width={width} backgroundColor={bg}><Text color={fg} dimColor={text === undefined}>{text ?? (active ? side === 'left' ? '‹' : '›' : ' ')}</Text></Box>
}

export default BandEdge
