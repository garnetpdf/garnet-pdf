/**
 * The small bar that appears on words selected on the page: change them, highlight them, underline
 * them, black them out or copy them. Each is a way into a tool the application already has, started
 * from the words themselves, so nobody has to know which job holds it.
 */
import { useEffect, useRef, useState } from 'react';
import { Copy, Highlighter, RectangleHorizontal, TextCursorInput, Underline } from 'lucide-react';
import type { Quad } from '../../shared/engine-api';
import { rangeQuad } from '../../engine/tools/annots/selection';
import { viewPointToPage } from '../plugin-host/geometry';
import { host, toast } from '../runtime';
import { activeTab, useApp } from '../store';
import { readSelection } from '../plugins/protect/marking';
import { createAnnotation } from '../plugins/comment/shared/store';
import { useTools } from '../plugins/comment/toolstate';
import { shownPageAt, shownPages } from '../viewer/shown-pages';

interface Place {
  left: number;
  top: number;
  /** Where the selection starts, in the window: the words to open for editing. */
  at: [number, number];
}

/** The selection as it stands, when it is words of a page. */
function selectedWords(): Range | null {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return null;
  const range = selection.getRangeAt(0);
  const node = range.commonAncestorContainer;
  const element = node instanceof Element ? node : node.parentElement;
  if (!element?.closest('.viewer')) return null;
  const start = range.startContainer;
  const first = start instanceof Element ? start : start.parentElement;
  if (!first?.closest('.text-layer') && !element.querySelector('.text-layer')) return null;
  return selection.toString().trim() ? range : null;
}

/** Marks the selected words with a highlight or a line under them. */
async function markWords(kind: 'highlight' | 'underline'): Promise<void> {
  const tab = activeTab();
  const pages = readSelection();
  if (!tab || !pages) return;
  const style = useTools.getState().styles[kind];
  let made = 0;
  for (const [pageIndex, ranges] of pages) {
    const shown = [...shownPages.values()].find(
      (p) => p.page.docId === tab.info.docId && p.index === pageIndex,
    );
    if (!shown) continue;
    const quads = ranges
      .map((r) => (shown.lines[r.line] ? rangeQuad(shown.lines[r.line], r.start, r.end) : null))
      .filter((q): q is Quad => !!q);
    if (!quads.length) continue;
    const ref = await createAnnotation(
      shown.page.pageId,
      {
        type: kind === 'highlight' ? 'Highlight' : 'Underline',
        quads,
        color: style.color,
        opacity: style.opacity,
      },
      { select: false },
    );
    if (ref) made++;
  }
  if (made) document.getSelection()?.removeAllRanges();
}

/** Opens the paragraph under a point of the window for editing, as a click on it in Edit does. */
export async function editTextAt(x: number, y: number): Promise<void> {
  const shown = shownPageAt(x, y);
  useApp.getState().set({ mode: 'Edit' });
  host.ctx.tools.activate(null);
  if (!shown) return;
  const r = shown.element.getBoundingClientRect();
  const point = viewPointToPage(shown.page, [
    (x - r.left) / shown.scale,
    (y - r.top) / shown.scale,
  ]);
  for (const provider of host.providers.values()) {
    if (!provider.kinds.includes('text')) continue;
    const hit = await provider.hitTest(shown.page, point);
    if (!hit) continue;
    host.ctx.selection.set([hit]);
    await provider.onActivate?.([hit], shown.page);
    return;
  }
  toast('Click the text you want to change.');
}

export function SelectionBar({ run }: { run: (id: string) => void }) {
  const mode = useApp((s) => s.mode);
  const [place, setPlace] = useState<Place | null>(null);
  const bar = useRef<HTMLDivElement>(null);
  const pressed = useRef(false);
  // After one of its buttons is used the bar stays away until the next selection is made. The words can
  // still be selected then (after Copy they are), and the bar used to come back for them: when the window
  // was resized, when the page moved, and now and then right after the press.
  const used = useRef(false);
  useEffect(() => {
    const update = () => {
      const range = pressed.current || used.current ? null : selectedWords();
      const container = document.querySelector<HTMLElement>('.viewer-container');
      if (!range || !container) {
        setPlace(null);
        return;
      }
      const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
      if (!rects.length) {
        setPlace(null);
        return;
      }
      const box = container.getBoundingClientRect();
      const first = rects[0],
        last = rects[rects.length - 1];
      const width = bar.current?.offsetWidth || 420,
        height = bar.current?.offsetHeight || 38;
      // above the first line; under the last one when there is no room above
      let top = first.top - box.top - height - 8;
      if (top < 6) top = last.bottom - box.top + 8;
      top = Math.min(top, box.height - height - 6);
      if (top < 6 || first.bottom < box.top || last.top > box.bottom) {
        setPlace(null);
        return;
      }
      const left = Math.max(6, Math.min(first.left - box.left, box.width - width - 22));
      setPlace({ left, top, at: [first.left + 2, first.top + first.height / 2] });
    };
    const down = (e: MouseEvent) => {
      if (bar.current?.contains(e.target as Node)) return;
      pressed.current = true;
      used.current = false;
      setPlace(null);
    };
    const up = (e: MouseEvent) => {
      // a press on the bar is the bar's own business
      if (bar.current?.contains(e.target as Node)) return;
      pressed.current = false;
      // the selection is final a moment after the button is let go
      setTimeout(update, 0);
    };
    const key = (e: KeyboardEvent) => {
      if (
        e.shiftKey ||
        e.key === 'Shift' ||
        (e.key.toLowerCase() === 'a' && (e.ctrlKey || e.metaKey))
      ) {
        used.current = false;
        setTimeout(update, 0);
      }
    };
    const changed = () => {
      if (!pressed.current && !selectedWords()) setPlace(null);
    };
    const scrolled = () => {
      if (!pressed.current) update();
    };
    document.addEventListener('mousedown', down, true);
    document.addEventListener('mouseup', up, true);
    document.addEventListener('keyup', key, true);
    document.addEventListener('selectionchange', changed);
    document.addEventListener('scroll', scrolled, true);
    window.addEventListener('resize', scrolled);
    return () => {
      document.removeEventListener('mousedown', down, true);
      document.removeEventListener('mouseup', up, true);
      document.removeEventListener('keyup', key, true);
      document.removeEventListener('selectionchange', changed);
      document.removeEventListener('scroll', scrolled, true);
      window.removeEventListener('resize', scrolled);
    };
  }, []);
  // The jobs that put their own layer over the page have their own bar (Comment), or none.
  if (
    !place ||
    mode === 'Edit' ||
    mode === 'Comment' ||
    mode === 'Fill & Sign' ||
    mode === 'Organize'
  )
    return null;
  const done = () => {
    used.current = true;
    setPlace(null);
  };
  const button = (label: string, icon: React.ReactNode, act: () => void | Promise<void>) => (
    <button
      type="button"
      className="tool"
      aria-label={label}
      title={label}
      // the words stay selected while the button is pressed
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => {
        void Promise.resolve(act())
          .catch((e) => toast(String((e as Error)?.message ?? e)))
          .finally(done);
      }}
    >
      {icon}
      <span>{label}</span>
    </button>
  );
  return (
    <div
      ref={bar}
      className="selection-bar"
      role="toolbar"
      aria-label="Selected words"
      data-testid="selection-bar"
      style={{ left: place.left, top: place.top }}
    >
      {button('Edit text', <TextCursorInput size={15} />, () => editTextAt(...place.at))}
      {button('Highlight', <Highlighter size={15} />, () => markWords('highlight'))}
      {button('Underline', <Underline size={15} />, () => markWords('underline'))}
      {button('Black out', <RectangleHorizontal size={15} />, () => run('protect.markSelection'))}
      {button('Copy', <Copy size={15} />, () => {
        document.execCommand('copy');
      })}
    </div>
  );
}
