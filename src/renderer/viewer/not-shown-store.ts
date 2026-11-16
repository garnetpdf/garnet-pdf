/**
 * Pages the engine has given up on, per open document (see src/engine/guard.ts). Filled from the engine
 * client's events by the runtime; read by the viewer, the thumbnails and the Organise grid, which show a calm
 * placeholder instead of drawing such a page, and by loops over pages (print, export) that leave it out.
 */
import { create } from 'zustand';
import type { PageId } from '../../shared/engine-api';

interface NotShownState {
  blocked: Record<string, PageId[]>;
  setBlocked: (docId: string, pages: PageId[]) => void;
  forget: (docId: string) => void;
}
export const useNotShown = create<NotShownState>((set) => ({
  blocked: {},
  setBlocked: (docId, pages) => set((s) => ({ blocked: { ...s.blocked, [docId]: pages } })),
  forget: (docId) =>
    set((s) => {
      const blocked = { ...s.blocked };
      delete blocked[docId];
      return { blocked };
    }),
}));

/**
 * "Try again" for a page: bound by the runtime to the engine client. Kept here, not imported from the runtime,
 * because plug-ins show the stand-in too and plug-ins never depend on the runtime.
 */
/**
 * Changes the reopen message is about to name as not applied, which a control has sent again by itself in the
 * meantime (a form field keeps what was typed and sends it to the field of the same name). The message leaves
 * those out: it says exactly what is missing, no more.
 */
const madeAgain: string[] = [];
export function madeAgainAfterReopen(name: string): void {
  madeAgain.push(name);
}
/** `names` without one entry for each change that was made again; the list of those is emptied. */
export function stillNotApplied(names: string[]): string[] {
  const left = [...names];
  for (const name of madeAgain.splice(0)) {
    const at = left.indexOf(name);
    if (at >= 0) left.splice(at, 1);
  }
  return left;
}

export const notShownActions: { retry?: (docId: string, pageId: PageId) => Promise<void> } = {};

/** True while the page is not drawn or read (until the user asks to try it again). */
export function usePageBlocked(docId: string, pageId: PageId): boolean {
  return useNotShown((s) => s.blocked[docId]?.includes(pageId) ?? false);
}

/** The pages of a document that are not drawn or read at the moment. */
export function blockedPages(docId: string): PageId[] {
  return useNotShown.getState().blocked[docId] ?? [];
}

/** "1 page" or "3 pages". */
export function pageCountText(count: number): string {
  return `${count} page${count === 1 ? '' : 's'}`;
}
