/**
 * The page thumbnails in the left sidebar: the first place people look for their pages. Pages are
 * selected, dragged to a new place, rotated, deleted, inserted and extracted here with the same
 * commands as the Organize grid, and files from the computer can be dropped between two pages.
 *
 * It stays quick on long documents: thumbnails are kept by what the page looks like (so a page that
 * only changed place is not drawn again), only the thumbnails near the visible part are asked
 * about and drawn, and a drag moves one line on screen instead of redrawing the list.
 */
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import { ArrowDown, ArrowUp, FileOutput, FilePlus2, RotateCcw, RotateCw, Trash2 } from 'lucide-react';
import type { PageId, PageInfo } from '../../../shared/engine-api';
import { ContextMenu } from '../../ui';
import { useApp, type Tab } from '../../store';
import { deletePages, movePages, nudgePages, rotatePages } from './commands';
import { PAGE_MIME, acceptsDrop, beginPageDrag, draggedPages, droppedPages, edgeScroller, endPageDrag, onDragPointer, usePageDrag } from './drag';
import { wantFingerprints } from './fingerprints';
import { MenuKeys } from './menu';
import { copyPagesTo, insertFiles, notify, plural, readDroppedFiles } from './pageActions';
import { requestTool, useToolRequest } from './requests';
import { clickSelection, gapAt, keySelection, nudgeGap } from './selection';
import { shownSelection, useOrganize, type DocSelection } from './state';
import { bucketFor, cachedThumb, renderThumb, thumbKey } from './thumbs';
import { NotShownMark } from '../../viewer/PageNotShown';
import { usePageBlocked } from '../../viewer/not-shown-store';

const EMPTY: DocSelection = { ids: [] };
/** Space between two thumbnails, where the drop line sits. */
const GAP = 6;
/** Thumbnails this far outside the visible part are still drawn; further away they give their memory back. */
const NEAR = '700px 0px';

type Watch = (element: Element, near: (value: boolean) => void) => () => void;

/** One shared observer tells each thumbnail whether it is near the visible part of the list. */
function useNearView(root: HTMLElement | null): Watch {
  const targets = useRef(new Map<Element, (value: boolean) => void>());
  const observer = useMemo(
    () =>
      root
        ? new IntersectionObserver((entries) => entries.forEach((entry) => targets.current.get(entry.target)?.(entry.isIntersecting)), {
            root,
            rootMargin: NEAR,
          })
        : null,
    [root],
  );
  useEffect(() => () => observer?.disconnect(), [observer]);
  return useCallback(
    (element, near) => {
      if (!observer) return () => {};
      targets.current.set(element, near);
      observer.observe(element);
      return () => {
        targets.current.delete(element);
        observer.unobserve(element);
      };
    },
    [observer],
  );
}

let closing = false;
window.addEventListener('beforeunload', () => {
  closing = true;
});
/** The first page's thumbnail is kept for the list of recent files on the start screen. */
const recentSaved = new Map<string, string>();
function keepForRecentFiles(handle: string, key: string, canvas: HTMLCanvasElement): void {
  if (recentSaved.get(handle) === key || !canvas.width) return;
  recentSaved.set(handle, key);
  void new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
    .then(async (blob) => {
      if (!blob || closing) return;
      const bytes = await blob.arrayBuffer();
      if (!closing) await window.garnet.recent.setThumbnail(handle, bytes);
    })
    .catch(() => {
      recentSaved.delete(handle);
    });
}

interface TileProps {
  docId: string;
  page: PageInfo;
  fingerprint: string | undefined;
  bucket: number;
  selected: boolean;
  current: boolean;
  focused: boolean;
  dragged: boolean;
  /** The open file, given to the first page only. */
  fileHandle: string | undefined;
  watch: Watch;
  onNear: (id: PageId, near: boolean) => void;
}

function Tile({ docId, page, fingerprint, bucket, selected, current, focused, dragged, fileHandle, watch, onNear }: TileProps) {
  const ref = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [near, setNear] = useState(false);
  /** Cache key of the picture the canvas shows now; empty when it shows none. */
  const [painted, setPainted] = useState('');
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const stop = watch(element, (value) => {
      setNear(value);
      onNear(page.id, value);
    });
    return () => {
      stop();
      onNear(page.id, false);
    };
  }, [watch, onNear, page.id]);
  const key = fingerprint ? thumbKey(docId, fingerprint, bucket) : '';
  // A page the engine gave up on shows the calm placeholder instead of a picture, until Try again.
  const blocked = usePageBlocked(docId, page.id);
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    if (blocked) return;
    if (!near) {
      if (painted) {
        c.width = 0;
        c.height = 0;
        setPainted('');
      }
      return;
    }
    if (!fingerprint || painted === key) return;
    const draw = (bitmap: ImageBitmap) => {
      c.width = bitmap.width;
      c.height = bitmap.height;
      c.getContext('2d')?.drawImage(bitmap, 0, 0);
      c.dataset.paints = String(Number(c.dataset.paints ?? 0) + 1);
      setPainted(key);
    };
    const hit = cachedThumb(key);
    if (hit) {
      draw(hit);
      return;
    }
    const abort = new AbortController();
    void renderThumb(docId, page.id, { width: page.width, height: page.height }, bucket, fingerprint, abort.signal, 'strip')
      .then((bitmap) => {
        if (bitmap && !abort.signal.aborted) draw(bitmap);
      })
      .catch(() => {});
    return () => abort.abort();
  }, [near, key, fingerprint, painted, docId, page.id, page.width, page.height, bucket, blocked]);
  useEffect(() => {
    if (fileHandle && painted && canvas.current) keepForRecentFiles(fileHandle, painted, canvas.current);
  }, [fileHandle, painted]);
  const number = page.index + 1;
  const labelled = Boolean(page.label) && page.label !== String(number);
  return (
    <div
      ref={ref}
      className={`page-strip-tile${selected ? ' selected' : ''}${current ? ' current' : ''}${dragged ? ' dragged' : ''}`}
      role="option"
      aria-selected={selected}
      aria-current={current ? 'page' : undefined}
      aria-label={`Page ${number}${labelled ? `, labelled ${page.label}` : ''}`}
      data-page-id={page.id}
      data-index={page.index}
      data-rotation={page.rotation}
      tabIndex={focused ? 0 : -1}
      draggable
    >
      <div className="page-strip-paper" style={{ '--ratio': page.width / page.height } as CSSProperties}>
        <canvas ref={canvas} data-painted={painted ? 'true' : undefined} />
        <NotShownMark docId={docId} pageId={page.id} />
      </div>
      <div className="page-strip-caption">
        <span>{number}</span>
        {labelled && <span className="organize-label">{page.label}</span>}
      </div>
    </div>
  );
}

/** A thumbnail is drawn again by React only when something it shows changed, not on every change of the document. */
const MemoTile = memo(
  Tile,
  (a, b) =>
    a.docId === b.docId &&
    a.fingerprint === b.fingerprint &&
    a.bucket === b.bucket &&
    a.selected === b.selected &&
    a.current === b.current &&
    a.focused === b.focused &&
    a.dragged === b.dragged &&
    a.fileHandle === b.fileHandle &&
    a.watch === b.watch &&
    a.onNear === b.onNear &&
    a.page.id === b.page.id &&
    a.page.index === b.page.index &&
    a.page.width === b.page.width &&
    a.page.height === b.page.height &&
    a.page.rotation === b.page.rotation &&
    a.page.label === b.page.label,
);

/** Numbers for tests and diagnostics, kept apart so that counting never redraws the list. */
function StripStats() {
  const renders = useOrganize((s) => s.stripRenders);
  const rerenders = useOrganize((s) => s.rerenders);
  const lastOpMs = useOrganize((s) => s.lastOpMs);
  return (
    <span hidden data-testid="page-strip-stats" data-renders={renders} data-rerenders={rerenders} data-last-op-ms={lastOpMs === null ? '' : lastOpMs.toFixed(1)} />
  );
}

function isTyping(target: EventTarget | null): boolean {
  return target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement;
}

function PageStrip({ tab }: { tab: Tab }) {
  const docId = tab.info.docId;
  const pages = tab.info.pages;
  const revision = tab.info.revision;
  const selection = useOrganize((s) => s.selection[docId]) ?? EMPTY;
  const fingerprints = useOrganize((s) => s.fingerprints[docId]);
  const toolOpen = useToolRequest((s) => Boolean(s.request));
  const drag = usePageDrag();
  const [list, setList] = useState<HTMLDivElement | null>(null);
  const scroller = list?.parentElement ?? null;
  const [paperWidth, setPaperWidth] = useState(148);
  const [menu, setMenu] = useState<{ x: number; y: number; pageId: PageId } | null>(null);
  const mark = useRef<HTMLDivElement>(null);
  const markGap = useRef<number | null>(null);
  const pointerY = useRef(0);
  /** True while a drag is over the list itself (not just beside it). */
  const overList = useRef(false);
  const hadFocus = useRef(false);
  const dragStats = useRef({ events: 0, worst: 0, total: 0 });
  const watch = useNearView(scroller);

  const current = Math.max(0, Math.min(tab.page, pages.length - 1));
  const currentId = pages[current]?.id;
  const indexById = useMemo(() => new Map(pages.map((p) => [p.id, p.index])), [pages]);
  const shown = useMemo(() => shownSelection(selection, pages, current), [selection, pages, current]);
  const shownSet = useMemo(() => new Set(shown), [shown]);
  const focusId = selection.focus !== undefined && indexById.has(selection.focus) ? selection.focus : currentId;
  const draggedSet = useMemo(() => new Set(drag?.docId === docId ? drag.ids : []), [drag, docId]);
  const bucket = bucketFor(paperWidth, window.devicePixelRatio || 1);

  const select = (patch: DocSelection) => useOrganize.getState().select(docId, patch);
  const goTo = (index: number) => useApp.getState().updateTab(docId, { page: Math.max(0, Math.min(pages.length - 1, index)) });
  const tileElement = useCallback((id: PageId | undefined) => (id === undefined ? null : (list?.querySelector<HTMLElement>(`[data-page-id="${id}"]`) ?? null)), [list]);
  const focusTile = useCallback(
    (id: PageId | undefined) => {
      const element = tileElement(id);
      element?.focus({ preventScroll: true });
      element?.scrollIntoView({ block: 'nearest' });
    },
    [tileElement],
  );
  const tileOf = (target: EventTarget | null) => (target instanceof Element ? target.closest<HTMLElement>('[data-page-id]') : null);
  const pageOf = (element: HTMLElement | null) => (element ? pages[indexById.get(Number(element.dataset.pageId)) ?? -1] : undefined);

  // Thumbnail pictures are drawn for the width the list really has.
  useEffect(() => {
    if (!list) return;
    const measure = () => setPaperWidth(Math.max(60, list.clientWidth - 18));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    return () => observer.disconnect();
  }, [list]);

  // Fingerprints: only for thumbnails near the visible part, once for each state of the document.
  const nearIds = useRef(new Set<PageId>());
  const liveRevision = useRef(revision);
  liveRevision.current = revision;
  const batch = useRef<{ ids: Set<PageId>; timer: ReturnType<typeof setTimeout> | null }>({ ids: new Set(), timer: null });
  const onNear = useCallback(
    (id: PageId, near: boolean) => {
      if (!near) {
        nearIds.current.delete(id);
        return;
      }
      nearIds.current.add(id);
      const waiting = batch.current;
      waiting.ids.add(id);
      waiting.timer ??= setTimeout(() => {
        waiting.timer = null;
        const ids = [...waiting.ids];
        waiting.ids.clear();
        wantFingerprints(docId, liveRevision.current, ids);
      }, 0);
    },
    [docId],
  );
  useEffect(() => {
    wantFingerprints(docId, revision, [...nearIds.current]);
  }, [docId, revision]);
  useEffect(() => {
    const waiting = batch.current;
    return () => {
      if (waiting.timer) clearTimeout(waiting.timer);
    };
  }, []);

  // The time a move takes, from the drop to the list showing the new order.
  useLayoutEffect(() => {
    if (useOrganize.getState().pendingSince !== null) requestAnimationFrame(() => useOrganize.getState().finishTiming());
  }, [pages]);

  // The thumbnail of the page being viewed is kept in sight as the document is read.
  const mounted = useRef(false);
  useEffect(() => {
    if (!list || draggedPages()) return;
    tileElement(currentId)?.scrollIntoView({ block: mounted.current ? 'nearest' : 'center' });
    mounted.current = true;
  }, [list, currentId, tileElement]);

  // After a command, a menu or a dialog, the keyboard stays with the thumbnails if it was there.
  useEffect(() => {
    if (!hadFocus.current || menu || toolOpen) return;
    const timer = setTimeout(() => {
      const active = document.activeElement;
      if (document.querySelector('[role=dialog], .context-menu')) return;
      if (active instanceof HTMLElement && list?.contains(active)) {
        // The keyboard is on another thumbnail than the one the selection now points at (after Undo, say).
        if (active.dataset.pageId !== String(focusId)) focusTile(focusId);
        return;
      }
      if (active && active !== document.body && active.isConnected) return;
      focusTile(focusId);
    }, 0);
    return () => clearTimeout(timer);
  }, [pages, focusId, menu, toolOpen, focusTile, list]);

  useEffect(() => {
    // A press anywhere else (not in this list's own menu or a dialog) means the keyboard is wanted there.
    const elsewhere = (e: PointerEvent) => {
      const target = e.target;
      if (target instanceof Element && !list?.contains(target) && !target.closest('.context-menu, .dialog-backdrop')) hadFocus.current = false;
    };
    document.addEventListener('pointerdown', elsewhere, true);
    return () => document.removeEventListener('pointerdown', elsewhere, true);
  }, [list]);
  const onFocus = () => {
    hadFocus.current = true;
  };
  const onBlur = (e: FocusEvent) => {
    const next = e.relatedTarget;
    // Focus that goes nowhere (a deleted thumbnail) or into this list's own menu or a dialog comes back.
    if (next instanceof Element && !list?.contains(next) && !next.closest('.context-menu, [role=dialog]')) hadFocus.current = false;
  };

  const onClick = (e: MouseEvent) => {
    const element = tileOf(e.target);
    const page = pageOf(element);
    if (!page || !element) return;
    select(clickSelection(pages, selection, shown, page.id, { shift: e.shiftKey, ctrl: e.ctrlKey || e.metaKey }));
    goTo(page.index);
    element.focus({ preventScroll: true });
  };

  const onContextMenu = (e: MouseEvent) => {
    const element = tileOf(e.target);
    const page = pageOf(element);
    if (!page || !element) return;
    e.preventDefault();
    e.stopPropagation();
    // A right-click on a page outside the selection selects that page, as in a file manager.
    if (!shownSet.has(page.id) || !selection.ids.length) select({ ids: shownSet.has(page.id) ? shown : [page.id], anchor: page.id, focus: page.id });
    else select({ ...selection, focus: page.id });
    goTo(page.index);
    element.focus({ preventScroll: true });
    const box = element.getBoundingClientRect();
    const inside = e.clientX >= box.left && e.clientX <= box.right && e.clientY >= box.top && e.clientY <= box.bottom;
    // The menu key opens the menu beside the thumbnail that has the keyboard.
    setMenu({ x: inside ? e.clientX : box.right - 24, y: inside ? e.clientY : box.top + Math.min(48, box.height / 2), pageId: page.id });
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (isTyping(e.target) || !pages.length) return;
    const ctrl = e.ctrlKey || e.metaKey;
    const key = e.key;
    const from = indexById.get(focusId ?? -1) ?? current;
    const handled = () => {
      e.preventDefault();
      e.stopPropagation();
    };
    const step: Record<string, number> = { ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1 };
    if (key in step || key === 'Home' || key === 'End' || key === 'PageUp' || key === 'PageDown') {
      if (ctrl && !(key in step)) return;
      handled();
      if (e.altKey) {
        if (!(key in step)) return;
        const ids = shown;
        void nudgePages(docId, ids, step[key]).then((moved) => {
          if (moved) focusTile(ids[0]);
        });
        return;
      }
      const tile = tileElement(focusId);
      const perScreen = Math.max(1, Math.floor((scroller?.clientHeight ?? 600) / ((tile?.offsetHeight ?? 200) + GAP)) - 1);
      const target =
        key === 'Home'
          ? 0
          : key === 'End'
            ? pages.length - 1
            : Math.max(0, Math.min(pages.length - 1, from + (key in step ? step[key] : key === 'PageUp' ? -perScreen : perScreen)));
      const page = pages[target];
      select(keySelection(pages, selection, from, target, { shift: e.shiftKey }));
      goTo(target);
      focusTile(page.id);
      return;
    }
    if ((key === 'Delete' || key === 'Backspace') && !ctrl && !e.altKey) {
      handled();
      void deletePages(shown);
      return;
    }
    if (ctrl && !e.altKey && !e.shiftKey && key.toLowerCase() === 'a') {
      handled();
      select({ ids: pages.map((p) => p.id), anchor: pages[0].id, focus: focusId });
      return;
    }
    if (key === 'Escape' && selection.ids.length > 1) {
      handled();
      select({ ids: [], anchor: currentId, focus: currentId });
    }
  };

  /** The gap under the pointer and where its line goes, in the list's own space. */
  const gapUnder = (clientY: number) => {
    const count = pages.length;
    if (!list || !count) return { gap: 0, y: 0 };
    const child = (i: number) => list.children[i] as HTMLElement;
    const gap = gapAt(
      (i) => child(i).offsetTop,
      (i) => child(i).offsetHeight,
      count,
      clientY - list.getBoundingClientRect().top,
    );
    const y = gap < count ? child(gap).offsetTop - GAP / 2 : child(count - 1).offsetTop + child(count - 1).offsetHeight + GAP / 2;
    return { gap, y };
  };
  const placeMark = useCallback(() => {
    const line = mark.current;
    if (!line) return;
    const { gap, y } = gapUnder(pointerY.current);
    if (markGap.current === gap && !line.hidden) return;
    markGap.current = gap;
    line.style.transform = `translateY(${Math.round(y) - 2}px)`;
    line.hidden = false;
    list?.setAttribute('data-drop-gap', String(gap));
    // gapUnder reads the list as it is now.
  }, [list, pages]);
  const hideMark = useCallback(() => {
    markGap.current = null;
    if (mark.current) mark.current.hidden = true;
    list?.removeAttribute('data-drop-gap');
  }, [list]);
  const latestPlace = useRef(placeMark);
  latestPlace.current = placeMark;
  const edge = useMemo(
    () =>
      scroller
        ? edgeScroller(scroller, () => {
            if (overList.current) latestPlace.current();
          })
        : null,
    [scroller],
  );
  useEffect(() => () => edge?.stop(), [edge]);
  useEffect(() => {
    // The drag ended (dropped elsewhere, or cancelled with Esc): the line goes away.
    if (!drag) {
      edge?.stop();
      hideMark();
    }
  }, [drag, edge, hideMark]);
  useEffect(
    () =>
      // The list keeps scrolling while the pointer is held above or below it, in its own column.
      onDragPointer((e) => {
        if (!scroller || !edge) return;
        if (!e || !acceptsDrop(e.dataTransfer)) {
          edge.stop();
          return;
        }
        const box = scroller.getBoundingClientRect();
        if (e.clientX >= box.left && e.clientX <= box.right) {
          pointerY.current = e.clientY;
          edge.at(e.clientY);
        } else edge.stop();
      }),
    [scroller, edge],
  );

  const publishDragStats = () => {
    const stats = dragStats.current;
    if (!list || !stats.events) return;
    list.dataset.dragEvents = String(stats.events);
    list.dataset.dragWorstMs = stats.worst.toFixed(2);
    list.dataset.dragMeanMs = (stats.total / stats.events).toFixed(3);
  };

  const onDragStart = (e: DragEvent) => {
    const page = pageOf(tileOf(e.target));
    if (!page) return;
    let ids = shown;
    if (!shownSet.has(page.id)) {
      ids = [page.id];
      select({ ids, anchor: page.id, focus: page.id });
    }
    dragStats.current = { events: 0, worst: 0, total: 0 };
    beginPageDrag(e, { docId, ids });
  };
  const onDragOver = (e: DragEvent) => {
    if (!acceptsDrop(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    const started = performance.now();
    e.dataTransfer.dropEffect = e.dataTransfer.types.includes(PAGE_MIME) && draggedPages()?.docId === docId ? 'move' : 'copy';
    pointerY.current = e.clientY;
    overList.current = true;
    placeMark();
    const took = performance.now() - started;
    const stats = dragStats.current;
    stats.events++;
    stats.total += took;
    if (took > stats.worst) stats.worst = took;
  };
  const onDragLeave = (e: DragEvent) => {
    if (e.relatedTarget instanceof Node && list?.contains(e.relatedTarget)) return;
    overList.current = false;
    hideMark();
  };
  const onDrop = (e: DragEvent) => {
    if (!acceptsDrop(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    const at = markGap.current ?? gapUnder(e.clientY).gap;
    overList.current = false;
    edge?.stop();
    hideMark();
    publishDragStats();
    const payload = droppedPages(e.dataTransfer);
    const files = Array.from(e.dataTransfer.files);
    endPageDrag();
    hadFocus.current = true;
    if (payload) {
      if (payload.docId === docId) void movePages(docId, payload.ids, at).then(() => focusTile(payload.ids[0]));
      else void copyPagesTo(payload.docId, payload.ids, docId, at).then((n) => n && notify(`Copied ${plural(n, 'page')}.`));
      return;
    }
    if (files.length) void readDroppedFiles(files).then((picked) => insertFiles(docId, at, picked));
  };

  // One function for the whole life of the list: the menu puts the keyboard on its first item whenever
  // it is given a new one, and the list is drawn again while the menu is open (thumbnails arriving).
  const closeMenu = useCallback(() => {
    setMenu(null);
    hadFocus.current = true;
  }, []);
  const menuIds = shown;
  const menuIndex = menu ? (indexById.get(menu.pageId) ?? current) : current;
  return (
    <>
      <div
        ref={setList}
        className="page-strip"
        data-testid="page-strip"
        role="listbox"
        aria-multiselectable="true"
        aria-orientation="vertical"
        aria-label="Page thumbnails"
        style={{ '--paper': `${paperWidth}px` } as CSSProperties}
        onClick={onClick}
        onContextMenu={onContextMenu}
        onKeyDown={onKeyDown}
        onFocus={onFocus}
        onBlur={onBlur}
        onDragStart={onDragStart}
        onDragEnter={onDragOver}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        {pages.map((page) => (
          <MemoTile
            key={page.id}
            docId={docId}
            page={page}
            fingerprint={fingerprints?.[page.id]}
            bucket={bucket}
            selected={shownSet.has(page.id)}
            current={page.id === currentId}
            focused={page.id === focusId}
            dragged={draggedSet.has(page.id)}
            fileHandle={page.index === 0 ? tab.file.handle || undefined : undefined}
            watch={watch}
            onNear={onNear}
          />
        ))}
        <div ref={mark} className="page-strip-drop" hidden aria-hidden />
      </div>
      <StripStats />
      {menu && (
        <ContextMenu x={menu.x} y={menu.y} onClose={closeMenu}>
          <MenuKeys>
            {(
              [
                ['Rotate left', RotateCcw, '', () => rotatePages(-90, menuIds), true],
                ['Rotate right', RotateCw, '', () => rotatePages(90, menuIds), true],
                ['Delete', Trash2, 'Delete', () => deletePages(menuIds), menuIds.length < pages.length],
                ['Insert pages…', FilePlus2, '', () => requestTool('insert', { at: menuIndex + 1 }), true],
                ['Extract…', FileOutput, '', () => requestTool('extract', { scope: 'selected' }), true],
                ['Move up', ArrowUp, 'Alt+Up', () => nudgePages(docId, menuIds, -1), nudgeGap(pages, menuIds, -1) !== null],
                ['Move down', ArrowDown, 'Alt+Down', () => nudgePages(docId, menuIds, 1), nudgeGap(pages, menuIds, 1) !== null],
              ] as const
            ).map(([label, Icon, shortcut, run, enabled]) => (
              <button
                key={label}
                role="menuitem"
                disabled={!enabled}
                onClick={() => {
                  // The keyboard goes back to the thumbnail at once, while the menu is still there: a key
                  // pressed right after the command (the menu key again, say) then reaches the thumbnail and
                  // not the empty window between the menu going away and the list taking the keyboard back.
                  focusTile(menu.pageId);
                  closeMenu();
                  void run();
                }}
              >
                <Icon size={15} />
                <span>{label}</span>
                {shortcut && <span className="shortcut">{shortcut}</span>}
              </button>
            ))}
          </MenuKeys>
        </ContextMenu>
      )}
    </>
  );
}

export function ThumbnailSidebar({ tab }: { tab: Tab }) {
  // A fresh list for each document: its own scroll place, menu and drawn thumbnails.
  return <PageStrip key={tab.info.docId} tab={tab} />;
}
