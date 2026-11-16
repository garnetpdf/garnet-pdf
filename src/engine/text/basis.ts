import {
  concat,
  flattenObjects,
  invert,
  transformRect,
  type Matrix,
  type PageModel,
} from '@garnet/pdf-content';

/**
 * The space text is read and typeset in: the page turned so that its text runs from left to right, with the
 * origin at the top left and y pointing down.
 *
 * Most pages need no turning. A landscape page is often stored on its side: the sheet is portrait, the text
 * is written running up it, and the page carries the instruction to show it turned by a quarter. On screen
 * such a page reads like any other, but in the page's own coordinates every line stands on end. Read
 * without turning, each word became a line of its own, and typed text was written across the lines.
 */
export interface LayoutBasis {
  /** How the text runs in the page's own coordinates, in quarter turns: 0 level, 1 up, 2 upside down, 3 down. */
  turn: 0 | 1 | 2 | 3;
  userToLayout: Matrix;
  layoutToUser: Matrix;
  /** From text space (x along the line, y up) to the page's own coordinates, without a place: for new text. */
  textToUser: Matrix;
  /** The size of the page in this space. */
  width: number;
  height: number;
}

// The linear part of the user-to-layout matrix for each quarter turn (see the derivation in the tests).
const turns: readonly (readonly [number, number, number, number])[] = [
  [1, 0, 0, -1],
  [0, 1, 1, 0],
  [-1, 0, 0, 1],
  [0, -1, -1, 0],
];
// The direction text runs in for each quarter turn, in the page's own coordinates (y up).
const directions: readonly (readonly [number, number])[] = [
  [1, 0],
  [0, 1],
  [-1, 0],
  [0, -1],
];

const known = new WeakMap<PageModel, LayoutBasis>();

function basisFor(model: PageModel, turn: 0 | 1 | 2 | 3): LayoutBasis {
  const crop = model.cropBox;
  const linear: Matrix = [...turns[turn], 0, 0];
  const box = transformRect(crop, linear);
  // A page that is not turned keeps the matrix it always had, to the last digit: the frames of text boxes
  // made by earlier versions are stored in this space.
  const userToLayout: Matrix =
    turn === 0 ? [1, 0, 0, -1, -crop[0], crop[3]] : [...turns[turn], -box[0], -box[1]];
  const layoutToUser = invert(userToLayout);
  // text space has y up, layout space y down
  const textToUser = concat(
    [1, 0, 0, -1, 0, 0],
    [layoutToUser[0], layoutToUser[1], layoutToUser[2], layoutToUser[3], 0, 0],
  );
  return {
    turn,
    userToLayout,
    layoutToUser,
    textToUser,
    width: turn === 0 ? crop[2] - crop[0] : box[2] - box[0],
    height: turn === 0 ? crop[3] - crop[1] : box[3] - box[1],
  };
}

/**
 * The basis of a page: the way most of its letters run, of those that run along or across the sheet. Text
 * at any other angle (a watermark across the page, a stamp) has no say: it is not what the page is set in.
 * A page with no such text takes the way that reads level on screen, and so does a page on which no other
 * way has clearly more letters than that one.
 */
export function layoutBasis(model: PageModel): LayoutBasis {
  const cached = known.get(model);
  if (cached) return cached;
  const letters = [0, 0, 0, 0];
  for (const object of flattenObjects(model.objects)) {
    if (object.kind !== 'text' || !object.glyphs.length) continue;
    if (model.fonts[object.fontKey]?.wmode === 1) continue;
    const drawn = concat(object.textMatrix, object.ctm);
    if (!Number.isFinite(drawn[0]) || !Number.isFinite(drawn[1]) || (!drawn[0] && !drawn[1]))
      continue;
    const angle = Math.atan2(drawn[1], drawn[0]) / (Math.PI / 2);
    const quarter = Math.round(angle);
    // within about three degrees of a quarter turn (the same slack as for "level" in paragraphs.ts)
    if (Math.abs(angle - quarter) * (Math.PI / 2) > Math.atan(0.05)) continue;
    let count = 0;
    for (const glyph of object.glyphs) if (glyph.unicode.trim()) count++;
    letters[((quarter % 4) + 4) % 4] += count;
  }
  // the way that reads level on screen: its direction, shown, points to the right
  const shown = model.userToPage;
  let level = 0;
  for (let turn = 0; turn < 4; turn++) {
    const [x, y] = directions[turn];
    if (x * shown[0] + y * shown[2] > 0.5 * Math.hypot(shown[0], shown[2]) + 1e-9) level = turn;
  }
  // Another way wins only when it has clearly more letters than the way that reads level on screen: when
  // in doubt the text a reader sees level stays the text that can be changed.
  let best = level;
  for (let turn = 0; turn < 4; turn++)
    if (
      turn !== level &&
      letters[turn] > letters[level] * 1.5 &&
      (best === level || letters[turn] > letters[best])
    )
      best = turn;
  const basis = basisFor(model, best as 0 | 1 | 2 | 3);
  known.set(model, basis);
  return basis;
}
