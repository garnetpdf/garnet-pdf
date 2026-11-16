/**
 * Keeps the view and the selection with the same pages when the page list changes.
 *
 * The shell remembers the page being viewed by its place in the document. After pages are moved,
 * inserted, deleted or brought back by Undo, that place can hold a different page. These rules run
 * on every change of the page list, whoever made it:
 *  - the page being viewed stays the page being viewed, wherever it now sits;
 *  - pages that come back or appear through Undo, Redo or the History panel are selected and
 *    shown, so it is clear what the step did (page commands choose their own selection);
 *  - outside the Organize grid, a selection that is just the page in view moves with the view,
 *    so the highlighted thumbnail follows the document as it is read.
 */
import { useApp, type AppState, type Tab } from '../../store';
import { selectionOf, useOrganize } from './state';

let commands = 0;
/** True while this file itself corrects the place of the viewed page (that is not a move of the view). */
let correcting = false;

function showPage(docId: string, index: number): void {
  correcting = true;
  try {
    useApp.getState().updateTab(docId, { page: index });
  } finally {
    correcting = false;
  }
}

/** Marks a page command in progress: it sets the selection itself when it is done. */
export async function duringPageCommand<T>(run: () => Promise<T>): Promise<T> {
  commands++;
  try {
    return await run();
  } finally {
    commands--;
  }
}

function pagesChanged(tab: Tab, before: Tab): void {
  const docId = tab.info.docId;
  const pages = tab.info.pages;
  const old = before.info.pages;
  const known = new Set(old.map((p) => p.id));
  const appeared = pages.filter((p) => !known.has(p.id));
  if (appeared.length && old.length && !commands) {
    useOrganize.getState().select(docId, { ids: appeared.map((p) => p.id), anchor: appeared[0].id, focus: appeared[0].id });
    if (appeared[0].index !== tab.page) showPage(docId, appeared[0].index);
    return;
  }
  const viewed = old[before.page]?.id;
  if (viewed === undefined || pages[tab.page]?.id === viewed) return;
  const index = pages.findIndex((p) => p.id === viewed);
  if (index >= 0 && index !== tab.page) showPage(docId, index);
}

function viewMoved(state: AppState, tab: Tab, before: Tab): void {
  if (correcting || state.mode === 'Organize') return;
  const from = before.info.pages[before.page]?.id;
  const to = tab.info.pages[tab.page]?.id;
  if (from === undefined || to === undefined || from === to) return;
  const selection = selectionOf(tab.info.docId);
  if (selection.ids.length === 1 && selection.ids[0] === from) useOrganize.getState().select(tab.info.docId, { ids: [to], anchor: to, focus: to });
}

/** Starts the rules; returns a function that stops them. */
export function followPages(): () => void {
  return useApp.subscribe((state, previous) => {
    if (state.tabs === previous.tabs) return;
    for (const tab of state.tabs) {
      const before = previous.tabs.find((t) => t.info.docId === tab.info.docId);
      if (!before || before === tab) continue;
      if (tab.info.pages !== before.info.pages) pagesChanged(tab, before);
      else if (tab.page !== before.page) viewMoved(state, tab, before);
    }
  });
}
