import type { ClientSurface } from 'claude-code';
import { smallAnimal } from './animals';
import type { Kind, Stance } from './animals';

// One worker's animal in the list, drawn by the terminal itself: its steps cost no
// redraw of the pane. It walks while the worker runs, someone looks and nobody
// asked for less motion. The pane keys it by its pose, so a clock never outlives a run.
export default function Animal({ id, kind, stance: { pose, mark }, isLight }: { id: string; kind: Kind; stance: Stance; isLight: boolean },
  surface: ClientSurface<number>) {
  const { Box, Text } = surface.elements;
  if (surface.state === undefined) {
    surface.setState(0);
    surface.onPointer(event => { if (event.type === 'down') surface.post(id); });
    if (pose === 'a') surface.every(700, () => {
      if (surface.isWindowFocused !== false && !surface.isMotionReduced) surface.setState(1 - (surface.state ?? 0));
    });
  }
  return <Box flexDirection="column">{smallAnimal(kind, pose === 'a' && surface.state ? 'b' : pose, isLight).map((spans, y) =>
    <Text wrap="truncate-end">{spans.map(span => <Text color={span.color} backgroundColor={span.background}>{span.text}</Text>)}
      {!y && mark ? <Text color={mark.color} bold>{mark.text}</Text> : ''}</Text>)}</Box>;
}
