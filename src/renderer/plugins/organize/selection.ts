/**
 * How clicks and keys change the page selection. Shared by the Organize grid and the thumbnail
 * sidebar, with no React and no engine, so the rules can be tested by themselves.
 */
import type { PageId } from '../../../shared/engine-api';
import type { DocSelection } from './state';

interface Listed {
  id: PageId;
}

export interface Modifiers {
  shift?: boolean;
  ctrl?: boolean;
}

function indexOf(pages: readonly Listed[], id: PageId | undefined): number {
  return id === undefined ? -1 : pages.findIndex((p) => p.id === id);
}

function between(pages: readonly Listed[], a: number, b: number): PageId[] {
  const [from, to] = a < b ? [a, b] : [b, a];
  return pages.slice(from, to + 1).map((p) => p.id);
}

/**
 * The selection after a click on a page.
 * `shown` is what the list shows as selected before the click: the selected pages, or the page
 * being viewed when none is selected (so Ctrl+click adds to what the user sees highlighted).
 */
export function clickSelection(
  pages: readonly Listed[],
  selection: DocSelection,
  shown: readonly PageId[],
  id: PageId,
  mods: Modifiers,
): DocSelection {
  const clicked = indexOf(pages, id);
  if (clicked < 0) return selection;
  if (mods.shift) {
    const anchor = indexOf(pages, selection.anchor) >= 0 ? indexOf(pages, selection.anchor) : indexOf(pages, shown[0]) >= 0 ? indexOf(pages, shown[0]) : clicked;
    const range = between(pages, anchor, clicked);
    const ids = mods.ctrl ? [...new Set([...shown, ...range])] : range;
    return { ids, anchor: pages[anchor].id, focus: id };
  }
  if (mods.ctrl) {
    const ids = shown.includes(id) ? shown.filter((x) => x !== id) : [...shown, id];
    return { ids, anchor: id, focus: id };
  }
  return { ids: [id], anchor: id, focus: id };
}

/** The selection after an arrow, Home, End or Page key moved the keyboard position to `target`. */
export function keySelection(pages: readonly Listed[], selection: DocSelection, from: number, target: number, mods: Modifiers): DocSelection {
  const page = pages[target];
  if (!page) return selection;
  if (mods.shift) {
    const anchor = indexOf(pages, selection.anchor) >= 0 ? indexOf(pages, selection.anchor) : Math.max(0, Math.min(pages.length - 1, from));
    return { ids: between(pages, anchor, target), anchor: pages[anchor].id, focus: page.id };
  }
  if (mods.ctrl) return { ...selection, focus: page.id };
  return { ids: [page.id], anchor: page.id, focus: page.id };
}

/**
 * The gap (0 = before the first page, count = after the last) that a block of pages lands in when
 * it is moved `delta` places up (negative) or down; null when it cannot move further.
 * Pages that are not next to each other are gathered at the new place.
 */
export function nudgeGap(pages: readonly Listed[], ids: readonly PageId[], delta: number): number | null {
  const indices = ids.map((id) => indexOf(pages, id)).filter((i) => i >= 0);
  if (!indices.length || !delta) return null;
  const first = Math.min(...indices);
  const last = Math.max(...indices);
  const together = last - first + 1 === indices.length;
  if (delta < 0) {
    if (first === 0 && together) return null;
    return Math.max(0, first + delta);
  }
  if (last === pages.length - 1 && together) return null;
  return Math.min(pages.length, last + 1 + delta);
}

/**
 * The gap under a pointer in a single column of thumbnails. `tops` and `heights` describe the
 * thumbnails in order; `y` is measured in the same space. The pointer chooses the gap on the near
 * side of the thumbnail's middle.
 */
export function gapAt(tops: (index: number) => number, heights: (index: number) => number, count: number, y: number): number {
  let low = 0;
  let high = count;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (tops(middle) + heights(middle) / 2 > y) high = middle;
    else low = middle + 1;
  }
  return low;
}
