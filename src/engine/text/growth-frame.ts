import type { TextAlignment, TextDirection } from './paragraphs';

// The frame of a paragraph that grows along its line. No engine code in this file: the edit box in the
// window uses it too, to place itself exactly as the engine will place the text.

/**
 * Room for a paragraph that grows along its line, in unrotated layout space (points, top-left origin).
 *
 * A one-line paragraph (a heading, a label, a table cell, a caption) gets longer when words are added to it;
 * it does not wrap inside its old width. `from` and `to` are the two ends of the text as it stands; `left`
 * and `right` are how far it may reach before it has to wrap: the edge of the page's text on that side, or
 * the next thing on the same line (another text, a table rule, a picture), whichever comes first.
 */
export interface GrowthFrame {
  from: number;
  to: number;
  left: number;
  right: number;
  /** Start of the nearest other text on the same line to the right of the text, when there is one. */
  textRight?: number;
}
export type GrowthAnchor = 'left' | 'right' | 'centre';

/** Which point of the text stays where it is: the start of left-aligned text, the end of right-aligned
 * text, the middle of centred text. Justified text counts as starting at its reading side. */
export function growthAnchor(
  alignment: TextAlignment | undefined,
  direction: TextDirection,
): GrowthAnchor {
  if (alignment === 'centre') return 'centre';
  if (alignment === 'right') return 'right';
  if (alignment === 'left') return 'left';
  return direction === 'rtl' ? 'right' : 'left';
}

/** The frame the text is laid out in: as wide as it may get, placed so that the anchor does not move. */
export function growthBox(
  frame: GrowthFrame,
  anchor: GrowthAnchor,
): { left: number; width: number; at: number } {
  if (anchor === 'left')
    return { left: frame.from, width: Math.max(1, frame.right - frame.from), at: frame.from };
  if (anchor === 'right')
    return { left: frame.left, width: Math.max(1, frame.to - frame.left), at: frame.to };
  const at = (frame.from + frame.to) / 2;
  const half = Math.max(0.5, Math.min(at - frame.left, frame.right - at));
  return { left: at - half, width: half * 2, at };
}
