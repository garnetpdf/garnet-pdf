import type { SearchHit } from '../../shared/engine-api';
import type { Tab } from '../store';
import { bounds, transformRect, viewMatrix } from '../plugin-host/geometry';

/** Match geometry is available even when its page has not been drawn yet. */
export function matchBox(hit: SearchHit, tab: Tab, viewer: HTMLElement): DOMRect | null {
  const page = tab.info.pages[hit.pageIndex];
  const sheet = viewer.querySelector(`[data-page-number="${hit.pageIndex + 1}"]`);
  if (!page || !sheet || !hit.quads.length) return null;
  const r = bounds(hit.quads.map((q) => [
    Math.min(q[0], q[2], q[4], q[6]), Math.min(q[1], q[3], q[5], q[7]),
    Math.max(q[0], q[2], q[4], q[6]), Math.max(q[1], q[3], q[5], q[7]),
  ]));
  const turned = transformRect(viewMatrix(page.width, page.height, tab.rotation), r);
  const origin = sheet.getBoundingClientRect();
  const scale = tab.zoom * 96 / 72;
  return new DOMRect(origin.left + turned[0] * scale, origin.top + turned[1] * scale,
    (turned[2] - turned[0]) * scale, (turned[3] - turned[1]) * scale);
}

/** Start at the first match at or below the top of the pages in view; wrap only at the end. */
export function firstMatchInView(hits: SearchHit[], tab: Tab): number {
  const viewer = document.querySelector<HTMLElement>('.viewer');
  const top = viewer?.getBoundingClientRect().top ?? 0;
  const index = hits.findIndex((hit) => {
    const box = viewer && matchBox(hit, tab, viewer);
    return box ? box.top >= top - 1 : hit.pageIndex >= tab.page;
  });
  return Math.max(0, index);
}

/** Keep a fully visible match still, otherwise place it a third down the unobscured page area. */
export function revealMatch(hit: SearchHit, tab: Tab, viewer: HTMLElement): boolean {
  const box = matchBox(hit, tab, viewer);
  if (!box) return false;
  const area = viewer.getBoundingClientRect();
  const bar = document.querySelector('.findbar')?.getBoundingClientRect();
  const covered = bar && box.left < bar.right && box.right > bar.left && box.top < bar.bottom && box.bottom > bar.top;
  if (box.top >= area.top && box.bottom <= area.bottom && box.left >= area.left && box.right <= area.right && !covered)
    return true;
  const top = bar ? Math.max(area.top, bar.bottom + 8) : area.top;
  viewer.scrollTop += box.top - (top + (area.bottom - top) / 3);
  if (box.left < area.left || box.right > area.right)
    viewer.scrollLeft += box.left - area.left - Math.max(0, (area.width - box.width) / 2);
  return true;
}
