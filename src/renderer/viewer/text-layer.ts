import type { CSSProperties } from 'react';
import type { TextLine } from '../../shared/engine-api';

/**
 * Where a line of the text layer goes. A line that runs across the page fills its box. A line that runs any
 * other way (on a page turned a quarter or upside down, or set at an angle) is laid along its own direction from
 * where it starts, as long and as thick as its letters: what is selected then lies over the words it names.
 */
export function textLineStyle(line: TextLine, scale: number): CSSProperties {
  const fontSize = (line.chars[0]?.size || 12) * scale;
  const [dx, dy] = line.direction;
  if ((Math.abs(dy) < 1e-3 && dx > 0) || !line.chars.length) {
    const height = (line.bbox[3] - line.bbox[1]) * scale;
    return {
      left: line.bbox[0] * scale,
      top: line.bbox[1] * scale,
      width: (line.bbox[2] - line.bbox[0]) * scale,
      height,
      fontSize,
      lineHeight: `${height}px`,
    };
  }
  const length = Math.hypot(dx, dy) || 1;
  const ux = dx / length,
    uy = dy / length;
  // Every corner of every letter, measured along the line and across it (towards the foot of the letters).
  let along0 = Infinity,
    along1 = -Infinity,
    across0 = Infinity,
    across1 = -Infinity;
  for (const { quad } of line.chars)
    for (let k = 0; k < 8; k += 2) {
      const along = quad[k] * ux + quad[k + 1] * uy;
      const across = quad[k + 1] * ux - quad[k] * uy;
      along0 = Math.min(along0, along);
      along1 = Math.max(along1, along);
      across0 = Math.min(across0, across);
      across1 = Math.max(across1, across);
    }
  const thickness = (across1 - across0) * scale;
  return {
    // the corner where the line starts, on the side of the tops of its letters
    left: (along0 * ux - across0 * uy) * scale,
    top: (along0 * uy + across0 * ux) * scale,
    width: (along1 - along0) * scale,
    height: thickness,
    fontSize,
    lineHeight: `${thickness}px`,
    transform: `rotate(${Math.atan2(uy, ux)}rad)`,
  };
}
