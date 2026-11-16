/** Organize view state: page selection per document, thumbnail size, page fingerprints. */
import { create } from 'zustand';
import type { PageId, PageInfo } from '../../../shared/engine-api';

export interface DocSelection {
  ids: PageId[];
  anchor?: PageId;
  focus?: PageId;
}

const SIZE_KEY = 'garnet.organize.thumbWidth';
export const MIN_THUMB = 96;
export const MAX_THUMB = 320;

function storedWidth(): number {
  try {
    const value = Number(localStorage.getItem(SIZE_KEY));
    if (value >= MIN_THUMB && value <= MAX_THUMB) return value;
  } catch {
    /* Storage unavailable: use the default. */
  }
  return 150;
}

export interface OrganizeState {
  selection: Record<string, DocSelection>;
  thumbWidth: number;
  /** Content fingerprints by document and page id; a changed value means the thumbnail changed. */
  fingerprints: Record<string, Record<number, string>>;
  /** Thumbnail renders requested from the engine by the Organize grid (cache misses), for diagnostics and tests. */
  renders: number;
  /** The same count for the thumbnail sidebar. */
  stripRenders: number;
  /** Renders of a page that had been drawn before at the same size: its look changed, or the cache let it go. */
  rerenders: number;
  /** Start time of the last drag-and-drop or keyboard reorder, for the timing readout. */
  pendingSince: number | null;
  lastOpMs: number | null;
  select(docId: string, patch: DocSelection): void;
  setThumbWidth(width: number): void;
  setFingerprints(docId: string, values: Record<number, string>): void;
  /** Adds or updates some pages' fingerprints; the stored object stays the same when nothing changed. */
  mergeFingerprints(docId: string, values: Record<number, string>): void;
  countRender(surface: 'grid' | 'strip', again: boolean): void;
  startTiming(): void;
  finishTiming(): void;
}

export const useOrganize = create<OrganizeState>((set, get) => ({
  selection: {},
  thumbWidth: storedWidth(),
  fingerprints: {},
  renders: 0,
  stripRenders: 0,
  rerenders: 0,
  pendingSince: null,
  lastOpMs: null,
  select: (docId, patch) => set((s) => ({ selection: { ...s.selection, [docId]: patch } })),
  setThumbWidth: (width) => {
    const value = Math.round(Math.max(MIN_THUMB, Math.min(MAX_THUMB, width)));
    try {
      localStorage.setItem(SIZE_KEY, String(value));
    } catch {
      /* Not persisted. */
    }
    set({ thumbWidth: value });
  },
  setFingerprints: (docId, values) =>
    set((s) => ({ fingerprints: { ...s.fingerprints, [docId]: values } })),
  mergeFingerprints: (docId, values) =>
    set((s) => {
      const current = s.fingerprints[docId];
      const changed = Object.entries(values).some(([id, value]) => current?.[Number(id)] !== value);
      return changed ? { fingerprints: { ...s.fingerprints, [docId]: { ...current, ...values } } } : s;
    }),
  countRender: (surface, again) =>
    set((s) => ({
      renders: s.renders + (surface === 'grid' ? 1 : 0),
      stripRenders: s.stripRenders + (surface === 'strip' ? 1 : 0),
      rerenders: s.rerenders + (again ? 1 : 0),
    })),
  startTiming: () => set({ pendingSince: performance.now() }),
  finishTiming: () => {
    const since = get().pendingSince;
    if (since !== null) set({ pendingSince: null, lastOpMs: performance.now() - since });
  },
}));

const EMPTY: DocSelection = { ids: [] };

export function selectionOf(docId: string): DocSelection {
  return useOrganize.getState().selection[docId] ?? EMPTY;
}

/** Selected pages that still exist, in document order. */
export function selectedInOrder(docId: string, pages: readonly PageInfo[]): PageId[] {
  const chosen = new Set(selectionOf(docId).ids);
  if (!chosen.size) return [];
  return pages.filter((p) => chosen.has(p.id)).map((p) => p.id);
}

export function clearSelection(docId: string): void {
  useOrganize.getState().select(docId, { ids: [] });
}

/**
 * The pages a command acts on and the page lists show as selected: the selected pages, or the page
 * being viewed when none is selected. In document order.
 */
export function shownSelection(selection: DocSelection, pages: readonly PageInfo[], current: number): PageId[] {
  const chosen = new Set(selection.ids);
  const ids = chosen.size ? pages.filter((p) => chosen.has(p.id)).map((p) => p.id) : [];
  if (ids.length) return ids;
  const page = pages[current];
  return page ? [page.id] : [];
}
