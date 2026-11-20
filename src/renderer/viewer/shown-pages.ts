/**
 * The pages that are on screen now: where each one is, at what size, and the lines of text it shows.
 * The bar that appears on selected words reads it to turn a selection into a highlight, or to open
 * the words for editing, without asking the engine again.
 */
import type { TextLine } from '../../shared/engine-api';
import type { EditPage } from '../plugin-host/types';

export interface ShownPage {
  page: EditPage;
  /** Number of the page in the document, from 0. */
  index: number;
  /** The element the page is drawn in. */
  element: HTMLElement;
  /** Screen pixels per page unit. */
  scale: number;
  lines: TextLine[];
}

export const shownPages = new Map<string, ShownPage>();
export const shownKey = (docId: string, pageId: number) => `${docId}:${pageId}`;

/** The shown page under a point of the window. */
export function shownPageAt(x: number, y: number): ShownPage | undefined {
  for (const shown of shownPages.values()) {
    const r = shown.element.getBoundingClientRect();
    if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return shown;
  }
  return undefined;
}
