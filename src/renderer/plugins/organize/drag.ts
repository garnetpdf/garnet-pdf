/**
 * Dragging pages: one set of rules for the Organize grid, the thumbnail sidebar and the document
 * tabs. Pages are dragged with the browser's own drag and drop, so Esc cancels a drag and files
 * from the computer can be dropped in the same places.
 */
import { useEffect, useSyncExternalStore } from 'react';
import type { PageId } from '../../../shared/engine-api';
import { useApp } from '../../store';
import { copyPagesTo, notify, pageContext, plural, tabByDocId } from './pageActions';

export const PAGE_MIME = 'application/x-garnet-pages';
/** How long pages are held over a tab before that document opens. */
export const TAB_HOLD_MS = 500;
/** How long the pointer rests near the edge of a list before the list starts to scroll. */
export const EDGE_SCROLL_DELAY_MS = 180;

export interface PageDrag {
  docId: string;
  ids: PageId[];
}

/** The pages being dragged (the contents of a drag cannot be read while it is over a target). */
let dragging: PageDrag | null = null;
const listeners = new Set<() => void>();
let stopWatching: (() => void) | null = null;

export function draggedPages(): PageDrag | null {
  return dragging;
}

function changed(): void {
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The pages being dragged, for components that show them dimmed while they travel. */
export function usePageDrag(): PageDrag | null {
  return useSyncExternalStore(subscribe, draggedPages);
}

export function endPageDrag(): void {
  stopWatching?.();
  stopWatching = null;
  if (!dragging) return;
  dragging = null;
  changed();
}

interface DragStart {
  target: EventTarget | null;
  dataTransfer: DataTransfer | null;
}

/** Call from a dragstart handler: records the pages and fills the drag with them. */
export function beginPageDrag(event: DragStart, drag: PageDrag): void {
  endPageDrag();
  dragging = drag;
  const transfer = event.dataTransfer;
  if (transfer) {
    transfer.effectAllowed = 'copyMove';
    transfer.setData(PAGE_MIME, JSON.stringify(drag));
    if (drag.ids.length > 1) {
      const ghost = document.createElement('div');
      ghost.className = 'organize-drag-ghost';
      ghost.textContent = plural(drag.ids.length, 'page');
      document.body.appendChild(ghost);
      transfer.setDragImage(ghost, 16, 16);
      setTimeout(() => ghost.remove(), 0);
    }
  }
  // The end of a drag is told to the thumbnail it started from. When another document was opened
  // on the way, that thumbnail is no longer on screen and the news may never arrive, so the drag
  // is also over at the first plain mouse move: none reaches the page while a drag is under way.
  const source = event.target instanceof Element ? event.target : null;
  const finish = () => endPageDrag();
  const moved = (e: MouseEvent) => {
    if (e.buttons === 0) finish();
  };
  source?.addEventListener('dragend', finish);
  const arm = setTimeout(() => window.addEventListener('mousemove', moved, true), 250);
  stopWatching = () => {
    clearTimeout(arm);
    source?.removeEventListener('dragend', finish);
    window.removeEventListener('mousemove', moved, true);
  };
  // Listeners hear about it after the browser has taken its picture of the dragged thumbnail.
  setTimeout(changed, 0);
}

/** The pages carried by a drop: the recorded drag, or what the drop itself carries. */
export function droppedPages(transfer: DataTransfer | null): PageDrag | null {
  if (!transfer?.types.includes(PAGE_MIME)) return null;
  if (dragging) return dragging;
  try {
    const value = JSON.parse(transfer.getData(PAGE_MIME)) as PageDrag;
    if (typeof value?.docId === 'string' && Array.isArray(value.ids) && value.ids.every((id) => Number.isInteger(id))) return value;
  } catch {
    /* Not a page drag made by this application. */
  }
  return null;
}

type PointerListener = (event: DragEvent | null) => void;
const pointerListeners = new Set<PointerListener>();
function tellPointer(event: DragEvent | null): void {
  pointerListeners.forEach((listener) => listener(event));
}

/**
 * Hears every move of a drag anywhere in the window, and null when the drag ends or leaves the
 * window. A list uses it to keep scrolling while the pointer is held just outside its edge.
 */
export function onDragPointer(listener: PointerListener): () => void {
  pointerListeners.add(listener);
  return () => pointerListeners.delete(listener);
}

/** True when a drag carries pages or files from the computer. */
export function acceptsDrop(transfer: DataTransfer | null): boolean {
  return Boolean(transfer && (transfer.types.includes(PAGE_MIME) || transfer.types.includes('Files')));
}

/**
 * Scrolls a list by itself while something is dragged near its top or bottom edge. The drag events
 * only say where the pointer is; the scrolling runs on its own clock so it carries on while the
 * pointer rests in the edge zone.
 */
export function edgeScroller(scroller: HTMLElement, onScroll: () => void, zone = 56) {
  let frame = 0;
  let pointerY = 0;
  /** When the pointer came into an edge zone. A thumbnail picked up near an edge and carried away at once does not scroll the list. */
  let since = 0;
  const speed = () => {
    const box = scroller.getBoundingClientRect();
    const top = box.top + zone - pointerY;
    const bottom = pointerY - (box.bottom - zone);
    if (top > 0) return -Math.round(4 + 20 * Math.min(1, top / zone));
    if (bottom > 0) return Math.round(4 + 20 * Math.min(1, bottom / zone));
    return 0;
  };
  const step = () => {
    frame = 0;
    const by = speed();
    if (!by) return;
    if (performance.now() - since >= EDGE_SCROLL_DELAY_MS) {
      const before = scroller.scrollTop;
      scroller.scrollTop = before + by;
      if (scroller.scrollTop !== before) onScroll();
    }
    frame = requestAnimationFrame(step);
  };
  return {
    /** Tell the scroller where the pointer is (viewport y). */
    at(clientY: number): void {
      pointerY = clientY;
      if (!frame && speed()) {
        since = performance.now();
        frame = requestAnimationFrame(step);
      }
    },
    stop(): void {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
    },
  };
}

function openDocument(docId: string): void {
  // The same as a click on the tab.
  useApp.getState().set({ activeId: docId, hits: [], query: '' });
  try {
    pageContext().selection.set([]);
  } catch {
    /* The plugin is shutting down. */
  }
}

/**
 * Document tabs as drop targets for pages. A drop on another document's tab adds the pages at its
 * end; holding the pages over a tab for about half a second opens that document, so they can be
 * dropped at a chosen place in its page list.
 */
export function usePageTabDrops(): void {
  useEffect(() => {
    const tabAt = (target: EventTarget | null) => (target instanceof Element ? target.closest<HTMLElement>('.document-tab') : null);
    const docFor = (el: HTMLElement) => {
      const index = Array.from(document.querySelectorAll('.document-tab')).indexOf(el);
      return useApp.getState().tabs[index]?.info.docId;
    };
    const unmark = () => document.querySelectorAll('.organize-tab-target').forEach((el) => el.classList.remove('organize-tab-target'));
    let held: { el: HTMLElement; timer: ReturnType<typeof setTimeout> } | null = null;
    const release = () => {
      if (held) clearTimeout(held.timer);
      held = null;
    };
    const over = (e: DragEvent) => {
      tellPointer(e);
      const el = tabAt(e.target);
      if (!el || !dragging || !e.dataTransfer?.types.includes(PAGE_MIME)) {
        release();
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      const target = docFor(el);
      const other = Boolean(target && target !== dragging.docId);
      e.dataTransfer.dropEffect = other ? 'copy' : 'none';
      if (other) el.classList.add('organize-tab-target');
      if (!target || target === useApp.getState().activeId) {
        release();
        return;
      }
      if (held?.el === el) return;
      release();
      held = {
        el,
        timer: setTimeout(() => {
          held = null;
          if (dragging && tabByDocId(target)) openDocument(target);
        }, TAB_HOLD_MS),
      };
    };
    const leave = (e: DragEvent) => {
      // The drag left the window.
      if (!e.relatedTarget) tellPointer(null);
      const el = tabAt(e.target);
      if (!el || (e.relatedTarget instanceof Node && el.contains(e.relatedTarget))) return;
      el.classList.remove('organize-tab-target');
      if (held?.el === el) release();
    };
    const drop = (e: DragEvent) => {
      release();
      const el = tabAt(e.target);
      const payload = el ? droppedPages(e.dataTransfer) : null;
      if (!el || !payload) {
        // A drop anywhere ends the drag; the list that receives it reads the pages first.
        setTimeout(() => {
          unmark();
          endPageDrag();
          tellPointer(null);
        }, 0);
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      unmark();
      endPageDrag();
      tellPointer(null);
      const target = docFor(el);
      const targetTab = target ? tabByDocId(target) : undefined;
      if (!targetTab || target === payload.docId) return;
      void copyPagesTo(payload.docId, payload.ids, targetTab.info.docId, targetTab.info.pageCount).then(
        (n) => n && notify(`Copied ${plural(n, 'page')} to the end of ${targetTab.file.name}.`),
      );
    };
    const end = () => {
      release();
      unmark();
      endPageDrag();
      tellPointer(null);
    };
    document.addEventListener('dragenter', over, true);
    document.addEventListener('dragover', over, true);
    document.addEventListener('dragleave', leave, true);
    document.addEventListener('drop', drop, true);
    document.addEventListener('dragend', end, true);
    return () => {
      release();
      document.removeEventListener('dragenter', over, true);
      document.removeEventListener('dragover', over, true);
      document.removeEventListener('dragleave', leave, true);
      document.removeEventListener('drop', drop, true);
      document.removeEventListener('dragend', end, true);
    };
  }, []);
}
