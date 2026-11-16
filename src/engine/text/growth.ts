import { flattenObjects, transformRect, type Matrix, type PageModel } from '@garnet/pdf-content';
import type { Paragraph, ParagraphLine } from './paragraphs';
import type { GrowthFrame } from './growth-frame';
import { layoutBasis } from './basis';

export { growthAnchor, growthBox, type GrowthAnchor, type GrowthFrame } from './growth-frame';

/**
 * True when the paragraph grows along its line instead of wrapping in a fixed width: any one-line paragraph
 * of the page, and a text box of ours that is as wide as its text (made with a click, or grown before).
 * A width set by the user (the width handle, a dragged box) always wins.
 */
export function growsAlongLine(
  p: Paragraph | undefined,
  args: { width?: number; box?: { autoWidth: boolean } },
): boolean {
  if (args.width !== undefined) return false;
  if (!p) return Boolean(args.box?.autoWidth);
  if (p.readOnly) return false;
  if (!p.boxTag) return p.lines.length === 1;
  if (p.autoWidth) return true;
  if (p.lines.length !== 1) return false;
  // A one-line box whose frame hugs its text: an edit by an earlier version, which stored no more than that.
  const ink = p.lines[0].layoutBBox;
  return Math.abs(p.layoutBBox[2] - p.layoutBBox[0] - (ink[2] - ink[0])) <= 1.5;
}

const finite = (rect: readonly number[]) => rect.every(Number.isFinite);

/**
 * The two ends of a line as the layout engine will measure it again: spaces at the reading end are dropped
 * there, so they are dropped here too (LibreOffice and others paint a space after the last word).
 */
function lineEnds(line: ParagraphLine, userToLayout: Matrix): [number, number] {
  const [left, , right] = line.layoutBBox;
  let inkLeft = Infinity,
    inkRight = -Infinity;
  for (const run of line.runs)
    for (const glyph of run.glyphs) {
      if (!glyph.unicode.trim() && glyph.unicode.length) continue;
      const box = transformRect(glyph.bbox, userToLayout);
      if (!finite(box)) continue;
      inkLeft = Math.min(inkLeft, box[0]);
      inkRight = Math.max(inkRight, box[2]);
    }
  if (!(inkRight > inkLeft)) return [left, right];
  return line.direction === 'rtl'
    ? [Math.max(left, Math.min(inkLeft, right)), right]
    : [left, Math.min(right, Math.max(inkRight, left))];
}

interface Subject {
  /** The paragraph being edited: its own text is not in its way. */
  skip?: Paragraph;
  from: number;
  to: number;
  /** The level of the line: where the letters are, between the tops of capitals and just under the baseline. */
  top: number;
  bottom: number;
  size: number;
  /**
   * A new text box, not yet on the page: nothing on its line is in its way (the user put it there, and sees
   * at once what it runs over), and an edge of the text closer than this is not worth wrapping at.
   */
  fresh?: number;
}

function room(model: PageModel, paragraphs: Paragraph[], subject: Subject): GrowthFrame {
  const { userToLayout, width: pageWidth } = layoutBasis(model);
  const { from, to, top, bottom, size } = subject;
  const margin = Math.min(36, pageWidth * 0.05);
  const hair = 0.05;
  // Other text of the page: where it starts and ends, and what stands on this line.
  let textLeft = Infinity,
    textRight = -Infinity,
    blockLeft = -Infinity,
    blockRight = Infinity,
    nextText: number | undefined;
  // Clear of the next text by half a letter height: closer, two texts read as one sentence.
  const textGap = size * 0.5;
  for (const other of paragraphs) {
    if (other === subject.skip) continue;
    for (const line of other.lines) {
      const box = line.layoutBBox;
      if (!finite(box) || box[2] <= 0 || box[0] >= pageWidth) continue;
      // Only letters on the sheet tell where the page's text ends: a line of spaces, or one that runs off
      // the paper (some files leave text there), put the edge at the paper's edge, and a footer grew to it.
      if (line.text.trim() && box[0] >= -1 && box[2] <= pageWidth + 1) {
        textLeft = Math.min(textLeft, box[0]);
        textRight = Math.max(textRight, box[2]);
      }
      if (subject.fresh) continue;
      const otherSize = line.runs[0]?.userSize || size;
      const level = [line.layoutBaseline - otherSize * 0.75, line.layoutBaseline + otherSize * 0.2];
      const shared = Math.min(bottom, level[1]) - Math.max(top, level[0]);
      if (!(shared > Math.min(size, otherSize) * 0.1)) continue;
      if (box[0] >= to - hair) {
        blockRight = Math.min(blockRight, box[0] - textGap);
        nextText = nextText === undefined ? box[0] : Math.min(nextText, box[0]);
      } else if (box[2] <= from + hair) blockLeft = Math.max(blockLeft, box[2] + textGap);
    }
  }
  // Drawings and pictures on this line. One that starts after the text stops it there; a tall one behind
  // the text (a table cell, a coloured band, a picture) keeps the text inside itself.
  const pad = Math.min(5, Math.max(2, size * 0.3));
  for (const object of subject.fresh ? [] : flattenObjects(model.objects)) {
    if (object.kind === 'text' || object.kind === 'form') continue;
    if (object.kind === 'path' && !object.paint.fill && !object.paint.stroke) continue;
    const box = transformRect(object.clipBBox ?? object.bbox, userToLayout);
    if (!finite(box)) continue;
    const height = box[3] - box[1];
    const shared = Math.min(bottom, box[3]) - Math.max(top, box[1]);
    const onLine =
      shared > size * 0.1 ||
      (shared >= 0 && height <= size * 0.1 && box[1] >= top && box[3] <= bottom);
    if (!onLine) continue;
    if (box[0] >= to - hair) blockRight = Math.min(blockRight, box[0] - pad);
    else if (box[2] <= from + hair) blockLeft = Math.max(blockLeft, box[2] + pad);
    // behind the text over most of the line's height: not a shape that only touches the line from below
    else if (height >= size * 0.6 && shared >= (bottom - top) * 0.7) {
      if (box[2] > to + hair) blockRight = Math.min(blockRight, box[2] - pad);
      if (box[0] < from - hair) blockLeft = Math.max(blockLeft, box[0] + pad);
    }
  }
  // The edge of the page's text on each side, measured from the other text. It counts when the text of the
  // page reaches that side at all: on a page with one short line there is no such edge, and the page edge
  // less a small margin takes its place. So it does for a line that already reaches past the other text by
  // more than a letter or two: that line is not held by their edge.
  const hasText = textRight > textLeft;
  let edgeRight =
    hasText && textRight >= pageWidth * 0.6 && to <= textRight + size
      ? Math.max(textRight, to)
      : Math.max(to, pageWidth - margin);
  // A new box close to the edge of the text goes on to the margin of the page, and is never squeezed into
  // a column of a word a line.
  if (subject.fresh && edgeRight - to < subject.fresh)
    edgeRight = Math.max(edgeRight, pageWidth - margin, to + Math.min(subject.fresh, size * 4));
  const edgeLeft =
    hasText && textLeft <= pageWidth * 0.4 && from >= textLeft - size
      ? Math.min(textLeft, from)
      : Math.min(from, margin);
  return {
    from,
    to,
    left: Math.min(from, Math.max(edgeLeft, blockLeft)),
    right: Math.max(to, Math.min(edgeRight, blockRight)),
    textRight: nextText,
  };
}

/** Room for a paragraph of the page that grows along its line (see growsAlongLine). */
export function growthFrame(model: PageModel, paragraphs: Paragraph[], p: Paragraph): GrowthFrame {
  const { userToLayout } = layoutBasis(model);
  const size = p.dominantStyle.size;
  const first = p.lines[0],
    last = p.lines[p.lines.length - 1];
  const [from, to] =
    p.boxTag || p.lines.length > 1
      ? [p.layoutBBox[0], p.layoutBBox[2]]
      : lineEnds(first, userToLayout);
  return room(model, paragraphs, {
    skip: p,
    from,
    to,
    top: first.layoutBaseline - size * 0.75,
    bottom: last.layoutBaseline + size * 0.2,
    size,
  });
}

/** Room for a new text box that starts at `x` with its first baseline at `baseline` (layout space). */
export function boxGrowthFrame(
  model: PageModel,
  paragraphs: Paragraph[],
  x: number,
  baseline: number,
  size: number,
): GrowthFrame {
  return room(model, paragraphs, {
    from: x,
    to: x,
    top: baseline - size * 0.75,
    bottom: baseline + size * 0.2,
    size,
    fresh: size * 12,
  });
}
