/**
 * Where the Apply and Cancel bar goes while a paragraph is being edited.
 *
 * The bar must not hide text: not the text being typed, and not the paragraphs around it. It used to hang
 * right under the edit box, on top of the next paragraph. Now it takes the first of these places that is free
 * and in view:
 *
 * 1. under the box, above it, beside it;
 * 2. beside the box as a narrow upright strip, which fits in the margin of a page of dense text;
 * 3. the nearest free spot around the box;
 * 4. an empty corner inside the box (the end of a short last line);
 * 5. outside the sheet altogether, docked in the toolbar above the page, when nothing in view is free: a
 *    page zoomed in until its text fills the window has no margin left to put the bar in. It used to take
 *    the spot where it covered the least text, and hid the first letters of the lines next to it.
 *
 * It lines up with the side the text starts on, so it mirrors for right-to-left text.
 *
 * All boxes are in one coordinate system: pixels in the directions of the screen, from the top left corner of
 * the page overlay as it is seen (the overlay's own pixels, unless the view is turned). Nothing here touches
 * the window, so the rules can be tested by themselves.
 */
export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}
export interface Size {
  width: number;
  height: number;
}
export interface BarScene {
  /** The edit box. */
  frame: Box;
  /** Size of the bar with its buttons side by side. */
  row: Size;
  /** Size of the bar as an upright strip of buttons; absent when the bar cannot take that shape. */
  column?: Size;
  /** The part of the view the bar may use: what can be seen. */
  visible: Box;
  /** What the bar may never cover: the other paragraphs of the page, the other pages. */
  blocked: Box[];
  /** The lines of the text being edited, for a place inside the edit box. */
  ownText: Box[];
  /** Right-to-left text: the bar lines up with the right side and looks for room on the left first. */
  rtl: boolean;
  /** True when the bar can be docked outside the sheet (the toolbar above the page is there). */
  dock?: boolean;
}
/**
 * `outside`: clear of the edit box. `inside`: on an empty part of it. `docked`: not on the sheet at all,
 * because nowhere in view was free. `forced`: nowhere was free and there is no dock (the least text covered).
 */
export type BarSlot = 'outside' | 'inside' | 'docked' | 'forced';
export interface BarPlace {
  x: number;
  y: number;
  slot: BarSlot;
  /** True for the upright strip. */
  column: boolean;
  /** For a forced place: how much text the bar covers there (square pixels). */
  cover?: number;
}

/**
 * A view turned with View > Rotate view: by how many degrees clockwise. The page overlay turns with the page,
 * and so did the bar in it, which lay on its side or upside down. The bar is therefore placed in the
 * directions of the screen and turned back by the same angle, so it is always upright (see uprightPosition).
 */
export type ViewTurn = 0 | 90 | 180 | 270;
export function viewTurn(degrees: number): ViewTurn {
  const turn = ((Math.round(degrees / 90) % 4) + 4) % 4;
  return (turn * 90) as ViewTurn;
}
/**
 * From the overlay's own coordinates (the page as it lies in the overlay, `size` its width and height) to
 * the directions of the screen: x to the right and y down as seen, from the top left corner of the turned
 * overlay. The overlay is turned about its middle.
 */
export function toScreen(box: Box, turn: ViewTurn, size: Size): Box {
  const { width: w, height: h } = size;
  if (turn === 90)
    return { left: h - box.bottom, top: box.left, right: h - box.top, bottom: box.right };
  if (turn === 180)
    return { left: w - box.right, top: h - box.bottom, right: w - box.left, bottom: h - box.top };
  if (turn === 270)
    return { left: box.top, top: w - box.right, right: box.bottom, bottom: w - box.left };
  return { ...box };
}
/** The other way: from the directions of the screen to the overlay's own coordinates. */
export function toLocal(box: Box, turn: ViewTurn, size: Size): Box {
  const { width: w, height: h } = size;
  if (turn === 90)
    return { left: box.top, top: h - box.right, right: box.bottom, bottom: h - box.left };
  if (turn === 180)
    return { left: w - box.right, top: h - box.bottom, right: w - box.left, bottom: h - box.top };
  if (turn === 270)
    return { left: w - box.bottom, top: box.left, right: w - box.top, bottom: box.right };
  return { ...box };
}
/**
 * Where the bar goes in the overlay (its left and top before it is turned) so that, turned back by the view's
 * angle about its own middle, it is upright on screen with its top left corner at `at` (screen directions).
 */
export function uprightPosition(
  at: { x: number; y: number },
  bar: Size,
  turn: ViewTurn,
  overlay: Size,
): { left: number; top: number } {
  const local = toLocal(
    { left: at.x, top: at.y, right: at.x + bar.width, bottom: at.y + bar.height },
    turn,
    overlay,
  );
  return {
    left: (local.left + local.right) / 2 - bar.width / 2,
    top: (local.top + local.bottom) / 2 - bar.height / 2,
  };
}

/** Distance between the edit box and the bar. */
export const BAR_GAP = 6;
/** Room kept on the right of the edit box for its width handle. */
export const HANDLE_ROOM = 22;

const hits = (a: Box, b: Box) =>
  a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
const within = (a: Box, b: Box) =>
  a.left >= b.left - 0.5 &&
  a.right <= b.right + 0.5 &&
  a.top >= b.top - 0.5 &&
  a.bottom <= b.bottom + 0.5;
const grown = (box: Box, by: number): Box => ({
  left: box.left - by,
  top: box.top - by,
  right: box.right + by,
  bottom: box.bottom + by,
});
const clamp = (value: number, low: number, high: number) =>
  Math.max(low, Math.min(Math.max(low, high), value));

/** What the bar must stay clear of in a slot, besides the blocked boxes. */
function own(scene: BarScene, slot: BarSlot): Box[] {
  if (slot === 'outside') return [grown(scene.frame, BAR_GAP - 1)];
  if (slot === 'inside') return scene.ownText.map((line) => grown(line, 3));
  return [];
}
function free(scene: BarScene, size: Size, x: number, y: number, slot: BarSlot): boolean {
  const bar: Box = { left: x, top: y, right: x + size.width, bottom: y + size.height };
  if (!within(bar, scene.visible)) return false;
  if (scene.blocked.some((box) => hits(bar, box))) return false;
  return !own(scene, slot).some((box) => hits(bar, box));
}
/** Values from `from` outwards, both ways in turn, that lie between `low` and `high`. */
function slide(from: number, low: number, high: number, step: number): number[] {
  const values: number[] = [];
  for (let k = 0; ; k++) {
    const more = from + k * step,
      less = from - k * step;
    if (more > high && less < low) break;
    if (more <= high && more >= low) values.push(more);
    if (k && less >= low && less <= high) values.push(less);
  }
  return values;
}

/** How much text a bar at this place covers: of the paragraph being edited and of the others. */
function covered(scene: BarScene, size: Size, x: number, y: number): number {
  let area = 0;
  for (const box of [...scene.blocked, ...scene.ownText]) {
    const w = Math.min(x + size.width, box.right) - Math.max(x, box.left),
      h = Math.min(y + size.height, box.bottom) - Math.max(y, box.top);
    if (w > 0 && h > 0) area += w * h;
  }
  return area;
}

/**
 * True while a bar that was placed earlier may stay where it is: it is in view and covers no text. A bar
 * that had to cover some text stays while it is in view and covers no more than it did.
 */
export function barStillFits(scene: BarScene, place: BarPlace): boolean {
  // Docked, it stays docked for as long as this paragraph is edited: it covers nothing there, and a bar
  // that came back to the page whenever a margin scrolled into view would jump about.
  if (place.slot === 'docked') return scene.dock === true;
  const size = place.column ? scene.column : scene.row;
  if (!size) return false;
  if (place.slot !== 'forced') return free(scene, size, place.x, place.y, place.slot);
  const bar: Box = {
    left: place.x,
    top: place.y,
    right: place.x + size.width,
    bottom: place.y + size.height,
  };
  return (
    within(bar, scene.visible) && covered(scene, size, place.x, place.y) <= (place.cover ?? 0) + 1
  );
}

export function placeBar(scene: BarScene): BarPlace {
  const { frame, visible, row, column, rtl } = scene;
  const fitX = (x: number, size: Size) => clamp(x, visible.left, visible.right - size.width);
  const fitY = (y: number, size: Size) => clamp(y, visible.top, visible.bottom - size.height);
  // The side the text starts on: left, or right for right-to-left text.
  const startX = rtl ? frame.right - row.width : frame.left;
  const under = frame.bottom + BAR_GAP,
    above = frame.top - BAR_GAP - row.height;
  /** The two places beside the box for a bar of this size: after the text first, then before it. */
  const beside = (size: Size) => {
    const right = frame.right + HANDLE_ROOM,
      left = frame.left - BAR_GAP - size.width;
    return rtl ? [left, right] : [right, left];
  };
  const outside = (x: number, y: number, upright = false): BarPlace => ({
    x,
    y,
    slot: 'outside',
    column: upright,
  });
  // The edit box is out of view (scrolled away): the bar stays with it, under its start.
  if (!hits(grown(frame, 40), visible)) return outside(startX, under);
  // 1. Under the box, above it, beside it.
  const first: [number, number][] = [
    [fitX(startX, row), under],
    [fitX(startX, row), above],
    ...beside(row).map((x): [number, number] => [x, fitY(frame.top, row)]),
  ];
  for (const [x, y] of first) if (free(scene, row, x, y, 'outside')) return outside(x, y);
  /** Along the two sides of the box, `out` further away than right beside it. */
  const alongSides = (size: Size, out: number, upright: boolean): BarPlace | undefined => {
    const [nearer, further] = beside(size);
    for (const side of [nearer, further]) {
      const x = side + (side > frame.left ? out : -out);
      if (x < visible.left - 0.5 || x + size.width > visible.right + 0.5) continue;
      for (const y of slide(
        fitY(frame.top, size),
        Math.max(visible.top, frame.top - size.height - out),
        Math.min(visible.bottom - size.height, frame.bottom + out),
        12,
      ))
        if (free(scene, size, x, y, 'outside')) return outside(x, y, upright);
    }
    return undefined;
  };
  // 2. Beside the box as an upright strip: the margin of a page of dense text is wide enough for that.
  if (column) {
    const strip = alongSides(column, 0, true);
    if (strip) return strip;
  }
  // 3. The nearest free spot around the box: further out step by step, sliding along each side.
  for (let out = 0; out <= 480; out += 12) {
    for (const y of [under + out, above - out]) {
      if (y < visible.top - 0.5 || y + row.height > visible.bottom + 0.5) continue;
      for (const x of slide(
        fitX(startX, row),
        Math.max(visible.left, frame.left - row.width - out),
        Math.min(visible.right - row.width, frame.right + out),
        16,
      ))
        if (free(scene, row, x, y, 'outside')) return outside(x, y);
    }
    const found =
      alongSides(row, out, false) ?? (column && out ? alongSides(column, out, true) : undefined);
    if (found) return found;
  }
  // 4. Inside the box, where it holds no text: the end of a short last line first.
  const inner: Box = {
    left: Math.max(frame.left, visible.left) + 3,
    top: Math.max(frame.top, visible.top) + 3,
    right: Math.min(frame.right, visible.right) - 3,
    bottom: Math.min(frame.bottom, visible.bottom) - 3,
  };
  for (const size of column ? [row, column] : [row]) {
    if (inner.right - inner.left < size.width || inner.bottom - inner.top < size.height) continue;
    const xs = slide(
      rtl ? inner.left : inner.right - size.width,
      inner.left,
      inner.right - size.width,
      12,
    );
    for (let y = inner.bottom - size.height; y >= inner.top; y -= 10)
      for (const x of xs)
        if (free(scene, size, x, y, 'inside'))
          return { x, y, slot: 'inside', column: size === column };
  }
  // 5. Nowhere in view is free: the text fills the window. The bar leaves the sheet and is docked.
  if (scene.dock) return { x: 0, y: 0, slot: 'docked', column: false };
  // Without a dock the bar has to stay within reach, so it takes the spot in view where it covers the
  // least text, looking from the lower corner on the side the text starts on (where the bar is expected).
  let best: BarPlace = {
    x: fitX(startX, row),
    y: fitY(under, row),
    slot: 'forced',
    column: false,
    cover: Infinity,
  };
  for (const size of column ? [row, column] : [row]) {
    if (visible.right - visible.left < size.width || visible.bottom - visible.top < size.height)
      continue;
    const xs = slide(
      rtl ? visible.right - size.width : visible.left,
      visible.left,
      visible.right - size.width,
      12,
    );
    for (let y = visible.bottom - size.height; y >= visible.top; y -= 12)
      for (const x of xs) {
        const cover = covered(scene, size, x, y);
        if (cover < best.cover!) best = { x, y, slot: 'forced', column: size === column, cover };
      }
  }
  if (best.cover === Infinity) best.cover = covered(scene, row, best.x, best.y);
  return best;
}
