import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from 'react';
import { createPortal } from 'react-dom';
import {
  AlignCenter,
  AlignJustify,
  AlignLeft,
  AlignRight,
  Bold,
  Check,
  GripHorizontal,
  Italic,
  Plus,
  TextCursorInput,
  X,
} from 'lucide-react';
import { Button, ColorPicker, NumberInput } from '../../ui';
import {
  definePlugin,
  type EditPage,
  type FormatUnit,
  type Matrix,
  type Point,
  type Rect,
  type SelectionItem,
} from '../../plugin-host/types';
import { contains, inverse, transformPoint, transformRect } from '../../plugin-host/geometry';
import type { ParagraphsResult, StyledText, TextStyle } from '../../../engine/text/types';
import type { Paragraph } from '../../../engine/text/paragraphs';
import { hasSimulatedItalic } from '../../../engine/text/style';
import { growthAnchor, growthBox, type GrowthFrame } from '../../../engine/text/growth-frame';
import { fallbackFamily, familyKey } from '../../../engine/text/font-names';
import type { FontEntry } from '../../../shared/ipc';
import {
  barStillFits,
  placeBar,
  toScreen,
  uprightPosition,
  viewTurn,
  type BarPlace,
  type BarScene,
  type Box,
  type Size,
  type ViewTurn,
} from './bar-placement';
import { plainMessage } from './messages';
import { useApp } from '../../store';
import './text.css';

const PROVIDER = 'edit-text.paragraphs';
type Session = {
  docId: string;
  pageId: number;
  paragraph?: Paragraph;
  box?: { bbox: Rect; autoWidth: boolean };
  /**
   * For a new box: from the space the text of its page is laid out in to the page as shown. On most pages
   * that is the page itself; a landscape page stored on its side is laid out turned (engine/text/basis.ts).
   */
  toPage?: Matrix;
  /** Room for a paragraph that grows along its line instead of wrapping (see engine/text/growth.ts). */
  grow?: GrowthFrame;
  /**
   * The fonts the typed text will be written in, where they are not the fonts of the page: by the font a
   * piece has now, the fonts the edit box shows it in instead. Asked from the engine while typing, so the
   * box shows what Apply will write.
   */
  swap?: Record<string, string>;
  /** Notices already shown for this box, so Apply does not repeat them. */
  told?: Set<string>;
  width?: number;
  offset?: Point;
  revision: number;
  point?: Point;
  preview?: string;
  faces: Record<string, string>;
  text: string;
  style: TextStyle;
  alignment: 'left' | 'right' | 'centre' | 'justified';
  leading: number;
  dirty: boolean;
  editing: boolean;
  notice?: string;
};
const key = (page: EditPage) => `${page.docId}:${page.pageId}`;
/** A number as people read it: at most two places after the point, no trailing noise. */
const tidy = (value: number) => Math.round(value * 100) / 100;
const rgbToHex = (c: readonly number[]) =>
  `#${c
    .map((x) =>
      Math.round(Math.min(1, Math.max(0, x)) * 255)
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`;
const hexToRgb = (s: string): [number, number, number] =>
  [1, 3, 5].map((i) => parseInt(s.slice(i, i + 2), 16) / 255) as [number, number, number];
const boxInHost = (page: EditPage, p: Paragraph): Rect =>
  transformRect(inverse(page.pageToView), p.bbox);
const colorOf = (style: TextStyle) => rgbToHex(style.color);
const familyOf = (name: string) => {
  const bare = name
    .replace(/^[A-Z]{6}\+/, '')
    .replace(/,/g, '-')
    .replace(
      /[- ]?(?:bolditalic|boldoblique|semibold|demibold|bold|regular|roman|italic|oblique|black|medium)(?:MT)?$/i,
      '',
    )
    .replace(/(?:PS)?MT$/i, '')
    .replace(/PS$/i, '');
  return bare.replace(/^TimesNewRoman$/i, 'Times New Roman').replace(/^Arial$/i, 'Arial');
};

/**
 * Keeps each original line on one line in the editor. The browser never draws text exactly as wide as the
 * page did (no kerning from a subset font, a substitute font, different rounding), and a line only a pixel too
 * wide would drop its last word, add a line and push the paragraph over the text below. A line that is a
 * little too wide is tightened between its words (or letters, when it has no spaces); a line that is far too
 * wide is left to wrap. Applies only to the page's own lines: typed text wraps as usual.
 */
function fitOriginalLines(editor: HTMLElement, room?: number) {
  // A line that grows along its line is as wide as its text: what counts for it is the room it may fill.
  const available = room ?? editor.clientWidth;
  if (!available) return;
  for (const line of Array.from(editor.children) as HTMLElement[]) {
    line.style.wordSpacing = '';
    line.style.letterSpacing = '';
    const text = line.textContent || '';
    if (!text.trim()) continue;
    const wrapping = line.style.whiteSpace;
    line.style.whiteSpace = 'nowrap';
    const range = document.createRange();
    range.selectNodeContents(line);
    const natural = range.getBoundingClientRect().width;
    line.style.whiteSpace = wrapping;
    const excess = natural - available + 1;
    if (excess <= 0 || excess > available * 0.08) continue;
    const spaces = (text.match(/ /g) || []).length;
    if (spaces) line.style.wordSpacing = `${-excess / spaces}px`;
    else if (!/[\u0590-\u08ff\ufb1d-\ufefc]/.test(text))
      line.style.letterSpacing = `${-excess / Math.max(1, [...text].length - 1)}px`;
  }
}
/** The families of the fonts on this computer, by their one spelling (see familyKey). */
const systemFamilies = new Map<string, string>();
/**
 * The fonts the edit box tries for a piece of text, in order: the font taken from the document, the same
 * family on this computer, then the fonts that come with the application (the one the engine would
 * substitute, and the Arabic one). The browser takes the first that has the letter, as the engine does when
 * the text is applied.
 */
function fontStack(face: string | undefined, family: string | undefined): string {
  const names = [
    face,
    // the name the computer has for this family ("Noto Sans" for the document's "NotoSans")
    (family && systemFamilies.get(familyKey(family))) || family,
    `Garnet ${fallbackFamily(family ?? '', '')}`,
    'Garnet Noto Naskh Arabic',
  ].filter((name): name is string => Boolean(name));
  return (
    [...new Set(names)].map((name) => `"${name.replace(/["\\]/g, '')}"`).join(', ') + ', sans-serif'
  );
}
/**
 * Waits until the window has the fonts an edit box is going to show its text in.
 *
 * The fonts that come with the application are fetched the first time a text needs them. Until one has
 * arrived the window lays the text out in another font, with other widths. On a computer that does not have
 * the fonts of the document (few have Carlito) the first edit box was therefore drawn twice: once with its
 * lines wrapped and the box much taller, and a moment later as on the page. The caret was put where the
 * paragraph had been clicked in the first drawing (the end of the first line, not the word that was clicked),
 * and Apply and Cancel got their place from the taller box and kept it. So the box opens once its fonts are
 * there. A font that has not come after three seconds is not waited for any longer.
 */
async function fontsAtHand(
  wanted: { stack: string; bold?: boolean; italic?: boolean }[],
  text: string,
): Promise<void> {
  const fonts = [
    ...new Set(
      wanted.map(
        ({ stack, bold, italic }) => `${italic ? 'italic ' : ''}${bold ? 700 : 400} 16px ${stack}`,
      ),
    ),
  ];
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    // a font that cannot be read is not an obstacle: the window shows the next one of the list
    Promise.all(fonts.map((font) => document.fonts.load(font, text || 'a').catch(() => undefined))),
    new Promise<void>((done) => {
      timer = setTimeout(done, 3000);
    }),
  ]);
  clearTimeout(timer);
}
/** True while the edit box of a session grows along its line: it has room to, and no width was set by hand. */
const growsAlongLine = (s: Session) =>
  Boolean(s.grow) && s.width === undefined && !(s.box && !s.box.autoWidth);
/**
 * Where the edit box sits, in unrotated layout space (points). A box that grows along its line hangs on the
 * point of the text that must not move: its start, its end, or its middle. `maxWidth` is the room it may
 * fill before it wraps; a box with a fixed width has `width` instead.
 */
function frameGeometry(s: Session, page: EditPage) {
  const m = s.paragraph?.layoutToPage ?? s.toPage ?? page.pageToView;
  const b = s.paragraph ? s.paragraph.layoutBBox : transformRect(inverse(m), s.box!.bbox);
  if (growsAlongLine(s)) {
    const anchor = growthAnchor(s.alignment, s.paragraph?.direction ?? 'ltr');
    const box = growthBox(s.grow!, anchor);
    return { b, m, anchor, at: [box.at, b[1]] as Point, maxWidth: box.width, width: undefined };
  }
  return {
    b,
    m,
    anchor: 'left' as const,
    at: [b[0], b[1]] as Point,
    maxWidth: undefined,
    width: s.width ?? b[2] - b[0],
  };
}
/**
 * Boxes measured in the window, in the directions of the screen from the top left corner of the page overlay
 * as it is seen: the space the bar is placed in (see bar-placement.ts). When the view is turned (View >
 * Rotate view) the overlay turns with the page, and these are not its own coordinates.
 */
function screenBoxes(layer: HTMLElement) {
  const r = layer.getBoundingClientRect();
  return (rect: { left: number; top: number; right: number; bottom: number }): Box => ({
    left: rect.left - r.left,
    top: rect.top - r.top,
    right: rect.right - r.left,
    bottom: rect.bottom - r.top,
  });
}
/**
 * The strip above the page that holds the tools of the mode and the zoom. Apply and Cancel are docked in
 * its middle when the text of the page fills the window and no place on the sheet is free of text.
 */
const dockHost = () => {
  const strip = document.querySelector<HTMLElement>('.context-toolbar');
  return strip && strip.offsetParent !== null ? strip : null;
};
/** How the edit box showed a growing line when it was applied: on one line, or wrapped at its room. */
function shownLines(id: string): 'one-line' | 'wrapped' | undefined {
  const editor = [...document.querySelectorAll<HTMLDivElement>('[data-text-session]')]
    .find((el) => el.dataset.textSession === id)
    ?.querySelector<HTMLDivElement>('[data-testid="text-editor"]');
  // several blocks: the text has line breaks of its own, and the engine keeps those
  if (!editor || editor.children.length > 1) return undefined;
  const line = parseFloat(getComputedStyle(editor).lineHeight);
  if (!(line > 0)) return undefined;
  return editor.offsetHeight <= line * 1.5 ? 'one-line' : 'wrapped';
}
export default definePlugin({
  id: 'edit-text',
  name: 'Edit text',
  version: '1.0.0',
  activate(ctx) {
    const cache = new Map<string, ParagraphsResult>();
    const cacheGeneration = new Map<string, number>();
    const registeredHandles = new Map<string, Set<string>>();
    const sessions = new Map<string, Session>();
    const listeners = new Set<() => void>();
    let version = 0;
    let savedRange: Range | null = null;
    let lastHit: { key: string; point: Point } | undefined;
    // Which paragraphs are open: when that changes, the font and size appear in the row of tools or leave it.
    let openNow = '';
    const notify = () => {
      version++;
      listeners.forEach((fn) => fn());
      const open = [...sessions]
        .filter(([, session]) => session.editing)
        .map(([id]) => id)
        .join('|');
      if (open !== openNow) {
        openNow = open;
        ctx.formatBar.refresh();
      }
    };
    const subscribe = (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    };
    const snapshot = () => version;
    const getParagraphs = async (page: EditPage, fresh = false) => {
      const id = key(page);
      const found = cache.get(id);
      if (found && !fresh) return found;
      const generation = cacheGeneration.get(page.docId) || 0;
      const got = await ctx.engine.call('text.paragraphs', {
        docId: page.docId,
        pageId: page.pageId,
      });
      if (generation !== (cacheGeneration.get(page.docId) || 0))
        return ctx.engine.call('text.paragraphs', { docId: page.docId, pageId: page.pageId });
      cache.set(id, got);
      return got;
    };
    const warm = (docId: string, pageId: number) => {
      const generation = cacheGeneration.get(docId) || 0;
      void ctx.engine
        .call('text.paragraphs', { docId, pageId })
        .then((got) => {
          if (generation === (cacheGeneration.get(docId) || 0)) {
            cache.set(`${docId}:${pageId}`, got);
            notify();
          }
        })
        .catch(() => {});
    };
    const clearCache = (docId: string) => {
      cacheGeneration.set(docId, (cacheGeneration.get(docId) || 0) + 1);
      for (const k of cache.keys()) if (k.startsWith(`${docId}:`)) cache.delete(k);
      const active = ctx.documents.active();
      if (active?.docId === docId) warm(docId, active.pageId);
      notify();
    };
    const close = (id: string) => {
      const s = sessions.get(id);
      if (s?.preview) URL.revokeObjectURL(s.preview);
      sessions.delete(id);
      savedRange = null;
      notify();
    };
    let fontList: Promise<FontEntry[]> | undefined;
    const fontEntries = () =>
      (fontList ??= window.garnet.fonts
        .list()
        .then((entries) => {
          for (const entry of entries) systemFamilies.set(familyKey(entry.family), entry.family);
          return entries;
        })
        .catch((error) => {
          fontList = undefined;
          throw error;
        }));
    const registerNeeded = async (docId: string, text: string, styles: TextStyle[]) => {
      const entries = await fontEntries();
      const requests = styles.map((style) => ({
        family: familyOf(style.family || 'Liberation Sans'),
        bold: style.bold,
        italic: style.italic,
      }));
      const unique = (names: string[]) => [...new Set(names)];
      const families = unique(requests.map((r) => r.family));
      if (/[\u0600-\u06ff]/u.test(text))
        families.push(...unique(['Noto Naskh Arabic', 'Noto Sans Arabic']));
      const cjk = entries.filter((e) =>
        /Noto (?:Sans|Serif) CJK|Yu Gothic|Meiryo|YaHei|SimSun|(?:MS|Kozuka|Hiragino) (?:P?Gothic|P?Mincho)|Malgun Gothic|WenQuanYi|Droid Sans Fallback/i.test(
          e.family,
        ),
      );
      const cjkMatches = (pattern: RegExp) =>
        unique(cjk.filter((e) => pattern.test(e.family)).map((e) => e.family)).slice(0, 2);
      if (/[\u3040-\u30ff]/u.test(text))
        families.push(
          ...cjkMatches(/CJK JP|Yu Gothic|Meiryo|(?:MS|Kozuka|Hiragino) (?:P?Gothic|P?Mincho)/i),
        );
      if (/[\uac00-\ud7af]/u.test(text)) families.push(...cjkMatches(/CJK KR|Malgun Gothic/i));
      if (/[\u3400-\u9fff]/u.test(text))
        families.push(...cjkMatches(/CJK (?:SC|TC)|YaHei|SimSun|WenQuanYi|Droid Sans Fallback/i));
      families.push('Carlito', 'Caladea', 'Liberation Sans', 'Liberation Serif', 'Liberation Mono');
      const variants = [
        ...new Set(requests.map((r) => `${Number(r.bold)}:${Number(r.italic)}`)),
      ].map((k) => ({ bold: k[0] === '1', italic: k[2] === '1' }));
      const selected: FontEntry[] = [];
      for (const family of unique(families)) {
        // "NotoSans" in the document is "Noto Sans" on the computer: compare without spaces and hyphens
        const same = entries.filter((e) => familyKey(e.family) === familyKey(family));
        for (const variant of variants) {
          const exact = same.find(
            (e) =>
              Boolean(/bold|black|semibold|demi/i.test(e.style)) === variant.bold &&
              Boolean(/italic|oblique/i.test(e.style)) === variant.italic,
          );
          const chosen = exact || same.find((e) => /regular|normal|book/i.test(e.style)) || same[0];
          if (chosen && !selected.some((e) => e.handle === chosen.handle)) selected.push(chosen);
        }
      }
      const known = registeredHandles.get(docId) || new Set<string>();
      const pending = selected.filter((e) => !known.has(e.handle)).slice(0, 24);
      if (!pending.length) return;
      const fonts = await Promise.all(
        pending.map(async (e) => ({
          family: e.family,
          style: e.style,
          bytes: await window.garnet.fonts.read(e.handle),
        })),
      );
      await ctx.engine.call('text.registerFonts', { docId, fonts });
      pending.forEach((e) => known.add(e.handle));
      registeredHandles.set(docId, known);
    };
    const registerMatch = async (p: Paragraph, page: EditPage) => {
      const info = (await getParagraphs(page)).fonts.find((f) => f.key === p.dominantStyle.fontKey);
      const family = p.dominantStyle.family || familyOf(info?.baseName || 'Carlito');
      await registerNeeded(page.docId, p.text, [{ ...p.dominantStyle, family }]);
    };
    const open = async (page: EditPage, p: Paragraph, pt?: Point) => {
      if (p.readOnly) {
        ctx.ui.toast(p.reason || 'This text is read-only.');
        return;
      }
      const id = key(page);
      if (sessions.get(id)?.paragraph?.id === p.id) return;
      await commit(id);
      try {
        await registerMatch(p, page);
        const preview = await ctx.engine.call('text.preview', {
          docId: page.docId,
          pageId: page.pageId,
          paragraphId: p.id,
          scale: 1,
        });
        const image = URL.createObjectURL(new Blob([preview.png], { type: 'image/png' }));
        const faces: Record<string, string> = {};
        for (const face of preview.faces) {
          const family = `Garnet-PDF-${face.fontKey.replace(/[^a-zA-Z0-9]/g, '-')}`;
          try {
            const ff = new FontFace(family, face.bytes, {
              weight: face.bold ? '700' : '400',
              style: face.italic ? 'italic' : 'normal',
            });
            await ff.load();
            document.fonts.add(ff);
            faces[face.fontKey] = family;
          } catch {
            // This font of the document cannot be shown in the window (many are cut down to the letters
            // the page uses). The edit box takes the same family from this computer or from the fonts that
            // come with the application: see fontStack.
          }
        }
        const base = p.dominantStyle;
        const style: TextStyle = {
          fontKey: base.fontKey,
          family: base.family,
          size: base.size,
          color: base.color,
          bold: base.bold,
          italic: base.italic,
          charSpacing: base.charSpacing,
        };
        // The fonts the box shows this paragraph in (the same lists as EditorOverlay gives its lines and
        // the pieces of a line): the box is not opened before the window has them. See fontsAtHand.
        const known = (await getParagraphs(page)).fonts;
        await fontsAtHand(
          [
            { stack: fontStack(faces[style.fontKey || ''], style.family), ...style },
            ...p.lines
              .flatMap((line) => line.runs || [])
              .map((run) => {
                const info = known.find((f) => f.key === run.fontKey);
                return {
                  stack: fontStack(
                    faces[run.fontKey],
                    familyOf(info?.baseName || style.family || 'Liberation Sans'),
                  ),
                  bold: info?.bold,
                  italic: info?.italic || hasSimulatedItalic(run),
                };
              }),
          ],
          p.text,
        );
        sessions.set(id, {
          docId: page.docId,
          pageId: page.pageId,
          paragraph: p,
          revision: (await getParagraphs(page)).revision,
          grow: preview.grow,
          point: pt,
          preview: image,
          faces,
          text: p.text,
          style,
          alignment: p.alignment,
          leading: p.leading,
          dirty: false,
          editing: true,
          notice: p.invisible
            ? 'This changes searchable text only. The scan stays unchanged.'
            : undefined,
        });
        notify();
        // Which font new text gets is told when the text is applied, if it is another one at all.
        if (p.invisible)
          ctx.ui.toast('This changes searchable text only. The scan stays unchanged.');
      } catch (e) {
        ctx.ui.toast(`Cannot open text editor: ${plainMessage(e)}`);
      }
    };
    const create = (page: EditPage, box: { bbox: Rect; autoWidth: boolean }) => {
      const id = key(page);
      void commit(id).then(async () => {
        const data = await getParagraphs(page);
        const style: TextStyle = {
          size: 12,
          color: [0, 0, 0],
          bold: false,
          italic: false,
          charSpacing: 0,
          family: 'Liberation Sans',
        };
        // A box made with a click grows along its line, as far as the page has room for it.
        let grow: GrowthFrame | undefined;
        if (box.autoWidth)
          grow = await ctx.engine
            .call('text.room', {
              docId: page.docId,
              pageId: page.pageId,
              bbox: box.bbox,
              size: style.size,
            })
            .catch(() => undefined);
        await fontsAtHand([{ stack: fontStack(undefined, style.family) }], '');
        sessions.set(id, {
          docId: page.docId,
          pageId: page.pageId,
          box,
          toPage: data.layoutToPage,
          grow,
          revision: data.revision,
          faces: {},
          text: '',
          style,
          alignment: 'left',
          leading: 14.4,
          dirty: true,
          editing: true,
        });
        notify();
      });
    };
    /** What the edit box sends to the engine for a box: to apply it, or to ask which fonts it will get. */
    const requestFor = async (id: string, session: Session) => {
      const original = session.paragraph;
      const styleChanged =
        !original ||
        session.style.fontKey !== original.dominantStyle.fontKey ||
        session.style.family !== original.dominantStyle.family ||
        session.style.size !== original.dominantStyle.size ||
        session.style.bold !== original.dominantStyle.bold ||
        session.style.italic !== original.dominantStyle.italic ||
        session.style.charSpacing !== original.dominantStyle.charSpacing ||
        session.style.color.some((c, i) => Math.abs(c - original.dominantStyle.color[i]) > 1e-5);
      const request = {
        docId: session.docId,
        pageId: session.pageId,
        paragraphId: session.paragraph?.id,
        expectedRevision: session.revision,
        spans: collectSpans(id, session.text),
        style: styleChanged ? session.style : undefined,
        width:
          session.width ??
          (session.box && !session.box.autoWidth
            ? session.box.bbox[2] - session.box.bbox[0]
            : undefined),
        alignment:
          !original || session.alignment !== original.alignment ? session.alignment : undefined,
        leading: !original || session.leading !== original.leading ? session.leading : undefined,
        box: session.box,
        shown: growsAlongLine(session) ? shownLines(id) : undefined,
      };
      await registerNeeded(session.docId, session.text, [
        session.style,
        ...request.spans.map((span) => ({ ...session.style, ...span.style })),
      ]);
      return request;
    };
    /**
     * A moment after the last key: ask the engine which fonts the text will be written in, and show the
     * paragraph in them. The fonts of the page stay while a change can be written in them. When it cannot
     * (a letter the document's part of the font does not hold), the whole paragraph is set in the font from
     * the computer or from the application, and the edit box now shows that before Apply, not after.
     */
    let planTimer: ReturnType<typeof setTimeout> | undefined;
    let planCount = 0;
    const planFonts = (id: string) => {
      clearTimeout(planTimer);
      planTimer = setTimeout(async () => {
        const session = sessions.get(id);
        if (!session || !session.editing || !session.dirty || !session.text.trim()) return;
        const turn = ++planCount;
        try {
          const plan = await ctx.engine.call('text.fonts', await requestFor(id, session));
          if (turn !== planCount || sessions.get(id) !== session || !session.editing) return;
          const stacks: Record<string, string[]> = {};
          for (const font of plan.fonts)
            if (font.source !== 'original')
              (stacks[font.fontKey] ??= []).push(
                font.source === 'bundled' ? `Garnet ${font.family}` : font.family,
              );
          const swap = plan.kept
            ? undefined
            : Object.fromEntries(
                Object.entries(stacks).map(([fontKey, names]) => [
                  fontKey,
                  [...new Set([...names, 'Garnet Noto Naskh Arabic'])]
                    .map((name) => `"${name.replace(/["\\]/g, '')}"`)
                    .join(', ') + ', sans-serif',
                ]),
              );
          const news = plan.notices.filter((notice) => !session.told?.has(notice));
          if (news.length) {
            session.told = new Set([...(session.told ?? []), ...news]);
            ctx.ui.toast(news.join(' '));
          }
          if (JSON.stringify(swap) === JSON.stringify(session.swap)) return;
          if (swap) {
            // The box changes to these fonts once the window has them, not before: in between it would
            // show the text in yet another font, with other widths (see fontsAtHand).
            const known = cache.get(id)?.fonts ?? [];
            await fontsAtHand(
              Object.entries(swap).map(([fontKey, stack]) => {
                const info = known.find((f) => f.key === fontKey);
                return {
                  stack,
                  bold: info?.bold ?? session.style.bold,
                  italic: info?.italic ?? session.style.italic,
                };
              }),
              session.text,
            );
            if (turn !== planCount || sessions.get(id) !== session || !session.editing) return;
          }
          setSession(id, { swap });
        } catch {
          // the box goes on showing the fonts of the page; Apply says what went wrong, if anything
        }
      }, 250);
    };
    const commit = async (id: string) => {
      const session = sessions.get(id);
      if (!session) return;
      // Nothing was typed and nothing was restyled: Apply, Ctrl+Enter and a click outside all just close
      // the box. Applying an untouched paragraph used to write it again, sometimes in another font.
      if (!session.dirty && !session.box) {
        close(id);
        return;
      }
      if (!session.text.trim()) {
        if (session.paragraph && session.dirty) {
          try {
            await ctx.engine.call('text.delete', {
              docId: session.docId,
              pageId: session.pageId,
              paragraphIds: [session.paragraph.id],
            });
            close(id);
            clearCache(session.docId);
          } catch (e) {
            ctx.ui.toast(`Text was not changed: ${plainMessage(e)}`);
          }
        } else close(id);
        return;
      }
      session.editing = false;
      notify();
      try {
        const request = await requestFor(id, session);
        const result = await ctx.engine.call('text.commit', request);
        close(id);
        clearCache(session.docId);
        // One message: the engine's notices already say when the text reaches into what is below it. What
        // was said while typing (a font that is not on the computer) is not said again.
        const news = result.notices.filter((notice) => !session.told?.has(notice));
        if (news.length) ctx.ui.toast(news.join(' '));
        if (result.paragraphId) ctx.selection.set([]);
      } catch (e) {
        session.editing = true;
        notify();
        ctx.ui.toast(`Text was not changed: ${plainMessage(e)}`);
      }
    };
    const setSession = (id: string, patch: Partial<Session>) => {
      const s = sessions.get(id);
      if (s) {
        Object.assign(s, patch);
        notify();
      }
    };
    const candidates = async (page: EditPage, fresh = false): Promise<SelectionItem[]> =>
      (await getParagraphs(page, fresh)).paragraphs.map((p) => ({
        id: p.id,
        providerId: PROVIDER,
        kind: 'text',
        pageId: page.pageId,
        bounds: boxInHost(page, p),
        data: p,
      }));
    function EditorOverlay({ page }: { page: EditPage }) {
      useSyncExternalStore(subscribe, snapshot);
      const id = key(page),
        s = sessions.get(id),
        root = useRef<HTMLDivElement>(null),
        frame = useRef<HTMLDivElement>(null),
        bar = useRef<HTMLDivElement>(null),
        editor = useRef<HTMLDivElement>(null);
      const [scale, setScale] = useState(1);
      // Where the Apply bar is, and what it was placed for: it stays put until the box grows into it, it
      // leaves the view, or the box itself is somewhere else (see bar-placement.ts). `left` and `top` are its
      // place in the overlay, turned back by `turn` when the view is turned, so that it stands upright.
      const [barAt, setBarAt] = useState<
        (BarPlace & { left: number; top: number; turn: ViewTurn }) | null
      >(null);
      const placed = useRef<{ place: BarPlace; key: string; offset: Point } | null>(null);
      // where the bar is docked while no place on the sheet is free: an element of ours in the toolbar
      const [dock, setDock] = useState<HTMLElement | null>(null);
      // (only while a paragraph is open: the place of the last bar is kept after its box has closed)
      const docked = Boolean(s) && barAt?.slot === 'docked';
      useLayoutEffect(() => {
        const strip = docked ? dockHost() : null;
        if (!strip) return;
        const holder = document.createElement('div');
        holder.className = 'text-edit-dock';
        holder.dataset.testid = 'text-edit-dock';
        // between the tools of the mode and the view controls: the strip spreads its children apart
        strip.insertBefore(holder, strip.children.length > 1 ? strip.lastElementChild : null);
        setDock(holder);
        return () => {
          setDock(null);
          holder.remove();
        };
      }, [docked]);
      // the session whose caret still has to be put where the paragraph was clicked
      const caretFor = useRef<string | null>(null);
      // Size of the bar in its two shapes: buttons side by side, or an upright strip for a narrow margin.
      // Each is measured when the bar is shown that way; until then a close guess.
      const barSizes = useRef<{ row: Size; column: Size }>({
        row: { width: 172, height: 36 },
        column: { width: 36, height: 100 },
      });
      const display = transformRect(page.pageToView, [0, 0, page.width, page.height]);
      const displayWidth = display[2] - display[0],
        displayHeight = display[3] - display[1];
      const geometry = s && frameGeometry(s, page);
      // room of a growing line in screen pixels: what its lines are fitted to
      const room = geometry?.maxWidth === undefined ? undefined : geometry.maxWidth * scale;
      useLayoutEffect(() => {
        const parent = root.current?.parentElement;
        if (!parent) return;
        const update = () => setScale(parent.clientWidth / displayWidth);
        update();
        const ro = new ResizeObserver(update);
        ro.observe(parent);
        return () => ro.disconnect();
      }, [displayWidth, s?.editing]);
      useEffect(() => {
        if (!s?.editing || !editor.current) return;
        const sessionKey = `${s.paragraph?.id || 'new'}:${s.revision}`;
        // The caret goes where the paragraph was clicked. Not before the box is drawn at the size it has on
        // screen: the first box after Edit mode starts is drawn once at another scale, and the caret then
        // went to the start of the paragraph.
        const placeCaret = () => {
          const layer = root.current;
          if (!layer || !s.point || caretFor.current !== sessionKey) return;
          if (Math.abs(layer.offsetWidth / displayWidth - scale) > scale * 0.001) return;
          caretFor.current = null;
          const point = s.point;
          requestAnimationFrame(() => {
            const v = transformPoint(page.pageToView, point);
            const r = layer.getBoundingClientRect();
            const range = document.caretRangeFromPoint(r.left + v[0] * scale, r.top + v[1] * scale);
            if (range && editor.current?.contains(range.startContainer)) {
              const sel = window.getSelection();
              sel?.removeAllRanges();
              sel?.addRange(range);
            }
          });
        };
        if (editor.current.dataset.session === sessionKey) {
          editor.current.querySelectorAll<HTMLElement>('span[data-size]').forEach((span) => {
            span.style.fontSize = `${Number(span.dataset.size) * scale}px`;
          });
          editor.current.querySelectorAll<HTMLElement>('span[data-rise]').forEach((span) => {
            span.style.verticalAlign = `${Number(span.dataset.rise) * scale}px`;
          });
          // the fonts the text will be written in, when they are not the fonts of the page
          editor.current.querySelectorAll<HTMLElement>('span[data-font-key]').forEach((span) => {
            const fontKey = span.dataset.fontKey || '';
            span.style.fontFamily =
              s.swap?.[fontKey] ?? fontStack(s.faces[fontKey], span.dataset.family);
          });
          fitOriginalLines(editor.current, room);
          placeCaret();
          return;
        }
        editor.current.dataset.session = sessionKey;
        caretFor.current = s.point ? sessionKey : null;
        editor.current.replaceChildren();
        for (const line of s.paragraph?.lines || [{ text: '', runs: [] }]) {
          const div = document.createElement('div');
          const text = line.text || '';
          const runs = line.runs || [];
          // the marks beside words (a citation, a footnote number): how far they stand above the line
          const rises = 'rises' in line ? line.rises : undefined;
          const seen = new Set<string>();
          const parts = runs.map((run) => {
            if (run.actualTextSpan) {
              if (seen.has(run.actualTextSpan)) return '';
              seen.add(run.actualTextSpan);
            }
            return run.actualText ?? run.text;
          });
          // Where each run's text stands in the text of the line. What the line has between two runs (the
          // space a distance was read as) goes with the run before it.
          const pieces: (string | undefined)[] = [];
          let cursor = 0,
            last = -1;
          for (const [i, part] of parts.entries()) {
            if (!part) continue;
            const at = text.indexOf(part, cursor);
            if (at < 0 || (last < 0 && at > 0)) {
              last = -2;
              break;
            }
            if (last >= 0) pieces[last] += text.slice(cursor, at);
            pieces[i] = part;
            cursor = at + part.length;
            last = i;
          }
          if (last >= 0) pieces[last] += text.slice(cursor);
          if (runs.length > 1 && last >= 0) {
            runs.forEach((run, i) => {
              if (!pieces[i]) return;
              const span = document.createElement('span');
              span.textContent = pieces[i]!;
              span.dataset.fontKey = run.fontKey;
              // sizes as drawn on the page (TextRun.userSize), not the raw operator numbers
              span.dataset.size = String(run.userSize);
              span.dataset.color = rgbToHex(run.fill || s.style.color);
              span.dataset.charSpacing = String(run.charSpacing * run.userScale[0]);
              const rise = rises?.[run.id];
              if (rise) {
                span.dataset.rise = String(rise);
                span.style.verticalAlign = `${rise * scale}px`;
              }
              const info = cache.get(id)?.fonts.find((f) => f.key === run.fontKey);
              span.dataset.family = familyOf(info?.baseName || s.style.family || 'Liberation Sans');
              span.style.fontFamily = fontStack(s.faces[run.fontKey], span.dataset.family);
              span.style.fontSize = `${run.userSize * scale}px`;
              span.style.color = span.dataset.color;
              span.style.fontWeight = info?.bold ? '700' : '400';
              span.style.fontStyle = info?.italic || hasSimulatedItalic(run) ? 'italic' : 'normal';
              div.append(span);
            });
          } else div.textContent = text || '\u200b';
          editor.current.append(div);
        }
        fitOriginalLines(editor.current, room);
        // an embedded font may finish loading a moment later and change the widths
        const fitted = editor.current;
        void document.fonts.ready.then(() => fitOriginalLines(fitted, room));
        // the paragraph was clicked, so it is in view: no scrolling
        editor.current.focus({ preventScroll: true });
        placeCaret();
      }, [s?.paragraph?.id, s?.revision, s?.editing, page, s, scale, room, displayWidth, s?.swap]);
      useEffect(() => {
        if (!s?.editing) return;
        const saveSelection = () => {
          const selection = window.getSelection();
          if (
            selection &&
            !selection.isCollapsed &&
            selection.rangeCount &&
            editor.current?.contains(selection.getRangeAt(0).commonAncestorContainer)
          )
            savedRange = selection.getRangeAt(0).cloneRange();
        };
        document.addEventListener('selectionchange', saveSelection);
        const outside = (event: PointerEvent) => {
          const target = event.target as Node;
          // the bar counts as part of the box wherever it is: on the page or docked in the toolbar
          if (root.current?.contains(target) || bar.current?.contains(target)) return;
          if (
            target instanceof Element &&
            // the font and size of the row of tools, and a list opened from that row
            target.closest('.text-format, .more-menu .more-field, .tool-row > button.has-menu')
          )
            return;
          if (composing) {
            pendingCommit = id;
            return;
          }
          void commit(id);
        };
        document.addEventListener('pointerdown', outside, true);
        return () => {
          document.removeEventListener('pointerdown', outside, true);
          document.removeEventListener('selectionchange', saveSelection);
        };
      }, [id, s?.editing]);
      const anchorKey = geometry
        ? `${geometry.at[0]}:${geometry.at[1]}:${geometry.width ?? 'grows'}`
        : '';
      const placeBarNow = useCallback(() => {
        const session = sessions.get(id);
        const layer = root.current,
          box = frame.current,
          el = bar.current,
          text = editor.current;
        if (!session || !layer || !box || !el || !text || moving?.id === id) return;
        // not before the edit box holds its text: an empty box is in another place than a filled one
        if (text.dataset.session !== `${session.paragraph?.id || 'new'}:${session.revision}`)
          return;
        // Everything is measured in the directions of the screen (see screenBoxes): when the view is turned,
        // the bar is placed as it will be seen, and stands upright.
        const screen = screenBoxes(layer);
        const turn = viewTurn(page.viewRotation || 0);
        const overlay: Size = { width: layer.offsetWidth, height: layer.offsetHeight };
        const ratio = layer.offsetWidth / displayWidth;
        let visible: Box = toScreen(
          { left: 0, top: 0, right: overlay.width, bottom: overlay.height },
          turn,
          overlay,
        );
        const blocked: Box[] = [];
        const viewer = layer.closest<HTMLElement>('[data-testid="viewer"]');
        if (viewer) {
          const r = viewer.getBoundingClientRect();
          const inner = screen({
            left: r.left + viewer.clientLeft,
            top: r.top + viewer.clientTop,
            right: r.left + viewer.clientLeft + viewer.clientWidth,
            bottom: r.top + viewer.clientTop + viewer.clientHeight,
          });
          visible = {
            left: inner.left + 4,
            top: inner.top + 4,
            right: inner.right - 4,
            bottom: inner.bottom - 4,
          };
          // the other pages on screen: the bar never lies on a neighbouring page
          const own = layer.closest('.page-placeholder');
          viewer.querySelectorAll('.page-placeholder').forEach((other) => {
            if (other !== own) blocked.push(screen(other.getBoundingClientRect()));
          });
        }
        // every other paragraph of this page, with a little air around it
        for (const p of cache.get(id)?.paragraphs || []) {
          if (p.id === session.paragraph?.id) continue;
          blocked.push(
            toScreen(
              {
                left: p.bbox[0] * ratio - 2,
                top: p.bbox[1] * ratio - 2,
                right: p.bbox[2] * ratio + 2,
                bottom: p.bbox[3] * ratio + 2,
              },
              turn,
              overlay,
            ),
          );
        }
        const range = document.createRange();
        range.selectNodeContents(text);
        // (a docked bar has the size of the toolbar, not the size it would have on the page)
        const measured = { width: el.offsetWidth, height: el.offsetHeight };
        if (el.dataset.slot !== 'docked') {
          if (el.dataset.layout === 'column') barSizes.current.column = measured;
          else barSizes.current.row = measured;
        }
        const scene: BarScene = {
          frame: screen(box.getBoundingClientRect()),
          row: barSizes.current.row,
          // a notice under the buttons needs the wide shape
          column: session.notice ? undefined : barSizes.current.column,
          visible,
          blocked,
          ownText: Array.from(range.getClientRects(), screen).filter(
            (line) => line.right - line.left > 0.5,
          ),
          rtl: session.paragraph?.direction === 'rtl',
          dock: Boolean(dockHost()),
        };
        const placedFor = `${session.paragraph?.id || 'new'}:${session.revision}:${ratio}:${turn}:${anchorKey}`;
        const before = placed.current;
        if (before && before.key === placedFor && barStillFits(scene, before.place)) return;
        const place = placeBar(scene);
        placed.current = { place, key: placedFor, offset: session.offset || [0, 0] };
        // its place in the overlay, before it is turned back upright
        const size = place.column ? barSizes.current.column : barSizes.current.row;
        const { left, top } = uprightPosition(place, size, turn, overlay);
        setBarAt((old) =>
          old &&
          old.left === left &&
          old.top === top &&
          old.turn === turn &&
          old.slot === place.slot &&
          old.column === place.column
            ? old
            : { ...place, left, top, turn },
        );
      }, [id, page.viewRotation, displayWidth, anchorKey]);
      // After every drawing of the box, and whenever the box, the bar or the view changes size or scrolls.
      useLayoutEffect(() => {
        placeBarNow();
      });
      useLayoutEffect(() => {
        if (!s?.editing || !frame.current || !bar.current) return;
        const observer = new ResizeObserver(placeBarNow);
        observer.observe(frame.current);
        observer.observe(bar.current);
        const viewer = root.current?.closest('[data-testid="viewer"]');
        viewer?.addEventListener('scroll', placeBarNow, { passive: true });
        window.addEventListener('resize', placeBarNow);
        return () => {
          observer.disconnect();
          viewer?.removeEventListener('scroll', placeBarNow);
          window.removeEventListener('resize', placeBarNow);
        };
      }, [s?.editing, s?.paragraph?.id, s?.revision, placeBarNow]);
      if (!s || !geometry) return null;
      const { b, m } = geometry;
      const direction = s.paragraph?.direction || 'ltr';
      const origin = transformPoint(m, geometry.at);
      // The anchor: a point that turns with the page. The box hangs on it by its start, end or middle.
      const anchorStyle: CSSProperties = {
        left: (origin[0] + (s.offset?.[0] || 0)) * scale,
        top: (origin[1] + (s.offset?.[1] || 0)) * scale,
        transform: `matrix(${m[0]},${m[1]},${m[2]},${m[3]},0,0)`,
        transformOrigin: '0 0',
        justifyContent:
          geometry.anchor === 'right'
            ? 'flex-end'
            : geometry.anchor === 'centre'
              ? 'center'
              : 'flex-start',
      };
      const baseStyle: CSSProperties = {
        width: geometry.width === undefined ? undefined : Math.max(25, geometry.width * scale),
        maxWidth: room === undefined ? undefined : Math.max(25, room),
        minHeight: Math.max(18, (b[3] - b[1]) * scale),
        fontFamily:
          s.swap?.[s.style.fontKey || ''] ??
          fontStack(s.faces[s.style.fontKey || ''], s.style.family),
        fontSize: s.style.size * scale,
        color: colorOf(s.style),
        fontWeight: s.style.bold ? 700 : 400,
        fontStyle: s.style.italic ? 'italic' : 'normal',
        lineHeight: `${s.leading * scale}px`,
        letterSpacing: s.style.charSpacing * scale,
        textAlign:
          s.alignment === 'centre'
            ? 'center'
            : s.alignment === 'justified'
              ? 'justify'
              : s.alignment,
        direction,
      };
      // While the paragraph is dragged by its grip, the bar goes with it; it is placed again afterwards.
      const dragged = placed.current?.offset || [0, 0];
      const barStyle: CSSProperties = {
        left: (barAt?.left ?? 0) + ((s.offset?.[0] || 0) - dragged[0]) * scale,
        top: (barAt?.top ?? 0) + ((s.offset?.[1] || 0) - dragged[1]) * scale,
        // upright on a turned view: the overlay turns with the page, the bar turns back (docked in the
        // toolbar it is out of the page and level anyway)
        transform: barAt?.turn && barAt.slot !== 'docked' ? `rotate(${-barAt.turn}deg)` : undefined,
        visibility: barAt ? 'visible' : 'hidden',
      };
      const editorStyle: CSSProperties = s.paragraph?.hangingIndent
        ? {
            paddingInlineStart: s.paragraph.hangingIndent * scale,
            textIndent: -s.paragraph.hangingIndent * scale,
            boxSizing: 'border-box',
          }
        : {};
      // Apply and Cancel: in the layer, upright and clear of every paragraph (see placeBarNow), or docked in
      // the toolbar above the page when the text fills the window.
      const barNode = (
        <div
          ref={bar}
          className="text-edit-bar"
          data-testid="text-edit-bar"
          data-slot={barAt?.slot}
          data-layout={barAt?.column ? 'column' : 'row'}
          dir={direction}
          style={docked ? (dock ? undefined : { visibility: 'hidden' }) : barStyle}
        >
          <div className="text-edit-actions">
            <div
              className="text-move-grip"
              role="button"
              aria-label="Move paragraph"
              title="Drag to move text"
              onPointerDown={(e) => {
                e.stopPropagation();
                if (s.dirty && s.paragraph) {
                  ctx.ui.toast('Press Done before moving this paragraph.');
                  return;
                }
                moving = { id, startX: e.clientX, startY: e.clientY, scale };
                e.currentTarget.setPointerCapture(e.pointerId);
              }}
              onPointerMove={(e) => {
                if (moving?.id === id) {
                  e.stopPropagation();
                  setSession(id, {
                    offset: [
                      (e.clientX - moving.startX) / moving.scale,
                      (e.clientY - moving.startY) / moving.scale,
                    ],
                  });
                }
              }}
              onPointerUp={(e) => {
                e.stopPropagation();
                if (moving?.id !== id) return;
                const offset = s.offset || [0, 0];
                moving = undefined;
                if (Math.hypot(...offset) < 2) {
                  setSession(id, { offset: undefined });
                  return;
                }
                if (s.box) {
                  const old = s.box.bbox;
                  setSession(id, {
                    box: {
                      ...s.box,
                      bbox: [
                        old[0] + offset[0],
                        old[1] + offset[1],
                        old[2] + offset[0],
                        old[3] + offset[1],
                      ],
                    },
                    offset: undefined,
                    dirty: true,
                  });
                  return;
                }
                const start = transformPoint(page.viewToPage, [0, 0]),
                  end = transformPoint(page.viewToPage, offset);
                void ctx.engine
                  .call('text.transform', {
                    docId: s.docId,
                    pageId: s.pageId,
                    paragraphIds: [s.paragraph!.id],
                    matrix: [1, 0, 0, 1, end[0] - start[0], end[1] - start[1]],
                  })
                  .then(() => {
                    close(id);
                    clearCache(s.docId);
                  })
                  .catch((error) => {
                    setSession(id, { offset: undefined });
                    ctx.ui.toast(`Text was not moved: ${plainMessage(error)}`);
                  });
              }}
            >
              <GripHorizontal size={14} />
            </div>
            <Button
              aria-label="Done"
              title="Done (Ctrl+Enter)"
              className="primary"
              onClick={() => void commit(id)}
            >
              <Check size={14} />
              <span className="text-edit-label">Done</span>
            </Button>
            <Button aria-label="Cancel" title="Cancel (Esc)" onClick={() => close(id)}>
              <span className="text-edit-label text-edit-cancel">Cancel</span>
              <X size={14} className="text-edit-cancel-icon" />
            </Button>
          </div>
          {s.notice && (
            <div className="text-edit-notice" role="status">
              {s.notice}
            </div>
          )}
        </div>
      );
      return (
        <div
          ref={root}
          className="text-edit-layer"
          data-testid="text-edit-layer"
          data-text-session={id}
          onPointerDown={(e) => e.stopPropagation()}
        >
          {s.preview && s.paragraph && (
            <img
              alt=""
              data-testid="text-scratch-page"
              className="text-scratch-page"
              src={s.preview}
              style={{
                clipPath: `inset(${Math.max(0, s.paragraph.bbox[1] * scale - 2)}px ${Math.max(0, (displayWidth - s.paragraph.bbox[2]) * scale - 2)}px ${Math.max(0, (displayHeight - s.paragraph.bbox[3]) * scale - 2)}px ${Math.max(0, s.paragraph.bbox[0] * scale - 2)}px)`,
              }}
            />
          )}
          <div className="text-edit-anchor" style={anchorStyle}>
            <div
              ref={frame}
              className="text-edit-frame"
              data-testid="text-edit-frame"
              data-grows={geometry.maxWidth !== undefined}
              data-anchor={geometry.anchor}
              style={baseStyle}
            >
              <div
                ref={editor}
                className="text-editor"
                data-text-scale={scale}
                style={editorStyle}
                data-testid="text-editor"
                role="textbox"
                aria-label="Edit paragraph text"
                aria-multiline="true"
                contentEditable
                suppressContentEditableWarning
                spellCheck
                dir={s.paragraph?.direction || 'ltr'}
                onPointerDown={(e) => e.stopPropagation()}
                onInput={(e) => {
                  s.text = (e.currentTarget as HTMLDivElement).innerText.replace(/\u200b/g, '');
                  s.dirty = true;
                  // the text may have grown into the bar without the box changing size
                  requestAnimationFrame(placeBarNow);
                  planFonts(id);
                }}
                onCompositionStart={() => {
                  composing = true;
                }}
                onCompositionEnd={(e) => {
                  composing = false;
                  s.text = (e.currentTarget as HTMLDivElement).innerText.replace(/\u200b/g, '');
                  s.dirty = true;
                  planFonts(id);
                  if (pendingCommit === id) {
                    pendingCommit = undefined;
                    queueMicrotask(() => void commit(id));
                  }
                }}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === 'Escape' && !composing) {
                    e.preventDefault();
                    close(id);
                  } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !composing) {
                    e.preventDefault();
                    s.text = e.currentTarget.innerText.replace(/\u200b/g, '');
                    void commit(id);
                  }
                }}
              />
              <div
                className="text-width-grip"
                role="button"
                aria-label="Resize text width"
                onPointerDown={(e) => {
                  e.stopPropagation();
                  // a box that grows along its line starts from the width it has on screen now
                  const shown = geometry.width ?? (frame.current?.clientWidth ?? 0) / scale;
                  resizing = { id, start: e.clientX, width: s.width ?? shown, scale };
                  e.currentTarget.setPointerCapture(e.pointerId);
                }}
                onPointerMove={(e) => {
                  if (resizing?.id === id) {
                    const width = Math.max(
                      20,
                      resizing.width + (e.clientX - resizing.start) / resizing.scale,
                    );
                    setSession(id, {
                      width,
                      dirty: true,
                      ...(s.box ? { box: { ...s.box, autoWidth: false } } : {}),
                    });
                  }
                }}
                onPointerUp={(e) => {
                  resizing = undefined;
                  e.stopPropagation();
                }}
              />
            </div>
          </div>
          {docked && dock ? createPortal(barNode, dock) : barNode}
        </div>
      );
    }
    let composing = false;
    let pendingCommit: string | undefined;
    let resizing: { id: string; start: number; width: number; scale: number } | undefined;
    let moving: { id: string; startX: number; startY: number; scale: number } | undefined;
    let drawing: { page: EditPage; start: Point; current: Point } | undefined;
    const startBox = (page: EditPage, pt: Point) => {
      drawing = { page, start: pt, current: pt };
    };
    const moveBox = (page: EditPage, pt: Point) => {
      if (drawing && key(drawing.page) === key(page)) drawing.current = pt;
    };
    const endBox = (page: EditPage, pt: Point) => {
      if (!drawing || key(drawing.page) !== key(page)) return;
      // The box is made in the space the text of this page is laid out in, so its lines run the way the
      // text of the page runs (on a landscape page stored on its side that is not along the sheet).
      const toPage = cache.get(key(page))?.layoutToPage ?? page.pageToView;
      const toLayout = (point: Point) =>
        transformPoint(inverse(toPage), transformPoint(page.pageToView, point));
      const a = toLayout(drawing.start),
        b = toLayout(pt);
      drawing = undefined;
      const auto = Math.abs(a[0] - b[0]) < 5;
      const left = auto ? a[0] : Math.min(a[0], b[0]),
        top = auto ? a[1] : Math.min(a[1], b[1]);
      const rect: Rect = [
        left,
        top,
        auto ? left + 180 : Math.max(left + 20, Math.max(a[0], b[0])),
        Math.max(top + 20, Math.max(a[1], b[1])),
      ];
      const pageRect = transformRect(toPage, rect);
      create(page, { bbox: pageRect, autoWidth: auto });
      ctx.tools.activate(null);
    };
    /**
     * What the controls of the text being changed read and set. The controls sit in the row of tools
     * above the page and show by themselves while a paragraph is open (they used to be in a side panel
     * behind a button with no word).
     */
    function useTextFormat(selection: SelectionItem[]) {
      useSyncExternalStore(subscribe, snapshot);
      const item = selection[0];
      const p = item?.data as Paragraph | undefined;
      const id =
        ctx.documents.active() && item ? `${ctx.documents.active()!.docId}:${item.pageId}` : '';
      const s = sessions.get(id);
      const st: TextStyle | undefined = s?.style || p?.dominantStyle;
      const selectionFlag = (field: 'bold' | 'italic', fallback: boolean) => {
        const current = window.getSelection();
        const range =
          current?.rangeCount && !current.isCollapsed ? current.getRangeAt(0) : savedRange;
        const node = range?.startContainer;
        const element = node instanceof Element ? node : node?.parentElement;
        if (!element?.closest('[data-testid="text-editor"]')) return fallback;
        const computed = getComputedStyle(element);
        return field === 'bold'
          ? Number(computed.fontWeight) >= 600
          : computed.fontStyle === 'italic' || computed.fontStyle === 'oblique';
      };
      const setStyle = (patch: Partial<TextStyle>) => {
        if (s) {
          const selected = applySelectionStyle(patch, savedRange);
          if (selected) {
            setSession(id, { dirty: true });
            return;
          }
          const editor = document.querySelector<HTMLElement>('[data-testid="text-editor"]');
          const factor = editor ? parseFloat(getComputedStyle(editor).fontSize) / s.style.size : 1;
          editor?.querySelectorAll<HTMLElement>('span').forEach((span) => {
            if (patch.size !== undefined) {
              span.dataset.size = String(patch.size);
              span.style.fontSize = `${patch.size * factor}px`;
            }
            if (patch.color) {
              span.dataset.color = rgbToHex(patch.color);
              span.style.color = rgbToHex(patch.color);
            }
            if (patch.family) {
              span.dataset.family = patch.family;
              span.style.fontFamily = fontStack(undefined, patch.family);
            }
            if (patch.bold !== undefined) span.style.fontWeight = patch.bold ? '700' : '400';
            if (patch.italic !== undefined)
              span.style.fontStyle = patch.italic ? 'italic' : 'normal';
          });
          setSession(id, { style: { ...s.style, ...patch }, dirty: true });
        }
      };
      return { p, id, s, st, selectionFlag, setStyle };
    }
    type FormatProps = { selection: SelectionItem[]; inMenu?: boolean };
    /** A press on a button of the row leaves the words selected in the edit box as they are. */
    const keepSelection = {
      onPointerDownCapture: (e: { target: EventTarget; preventDefault(): void }) => {
        if ((e.target as Element).closest('button')) e.preventDefault();
      },
    };
    function FontUnit({ selection }: FormatProps) {
      const { p, id, s, st, setStyle } = useTextFormat(selection);
      const [system, setSystem] = useState<{ family: string; style: string; handle: string }[]>([]);
      useEffect(() => {
        void fontEntries().then(setSystem);
      }, []);
      if (!p || !st) return null;
      const fonts = [
        ...new Set([
          ...(cache.get(id)?.fonts.map((f) => f.baseName) || []),
          ...system.map((f) => f.family),
          'Carlito',
          'Caladea',
          'Liberation Sans',
          'Liberation Serif',
          'Liberation Mono',
          'Noto Naskh Arabic',
        ]),
      ];
      const currentFamily =
        st.family || cache.get(id)?.fonts.find((f) => f.key === st.fontKey)?.baseName || fonts[0];
      const chooseFamily = async (family: string) => {
        if (!s) return;
        try {
          await registerNeeded(s.docId, s.text, [{ ...s.style, family }]);
        } catch (e) {
          ctx.ui.toast(`Cannot load ${family}: ${plainMessage(e)}`);
          return;
        }
        setStyle({ family });
      };
      return (
        <select
          className="text-format format-font"
          aria-label="Font family"
          title="Font"
          value={currentFamily}
          onChange={(e) => void chooseFamily(e.target.value)}
        >
          {fonts.map((f) => (
            <option key={f} value={f}>
              {f}
            </option>
          ))}
        </select>
      );
    }
    function SizeUnit({ selection }: FormatProps) {
      const { p, st, setStyle } = useTextFormat(selection);
      if (!p || !st) return null;
      return (
        <span className="text-format format-number" title="Size of the letters">
          <NumberInput
            aria-label="Font size"
            min={1}
            max={500}
            value={tidy(st.size)}
            onChange={(e) => setStyle({ size: Number(e.target.value) })}
          />
        </span>
      );
    }
    function StyleUnit({ selection }: FormatProps) {
      const { p, st, selectionFlag, setStyle } = useTextFormat(selection);
      if (!p || !st) return null;
      return (
        <span
          className="text-format format-seg"
          role="group"
          aria-label="Text style"
          {...keepSelection}
        >
          <Button
            aria-label="Bold"
            title="Bold"
            aria-pressed={st.bold}
            onClick={() => setStyle({ bold: !selectionFlag('bold', st.bold) })}
          >
            <Bold size={15} />
          </Button>
          <Button
            aria-label="Italic"
            title="Italic"
            aria-pressed={st.italic}
            onClick={() => setStyle({ italic: !selectionFlag('italic', st.italic) })}
          >
            <Italic size={15} />
          </Button>
        </span>
      );
    }
    function ColourUnit({ selection }: FormatProps) {
      const { p, st, setStyle } = useTextFormat(selection);
      if (!p || !st) return null;
      return (
        <span className="text-format format-colour" title="Colour of the letters">
          <ColorPicker
            aria-label="Text colour"
            value={rgbToHex(st.color)}
            onChange={(e) => setStyle({ color: hexToRgb(e.target.value) })}
          />
        </span>
      );
    }
    const ALIGN = [
      ['left', 'Align left', AlignLeft],
      ['centre', 'Centre', AlignCenter],
      ['right', 'Align right', AlignRight],
      ['justified', 'Justify', AlignJustify],
    ] as const;
    function AlignUnit({ selection }: FormatProps) {
      const { p, id, s } = useTextFormat(selection);
      if (!p) return null;
      const now = s?.alignment || p.alignment;
      return (
        <span
          className="text-format format-seg"
          role="group"
          aria-label="Text alignment"
          {...keepSelection}
        >
          {ALIGN.map(([value, label, Icon]) => (
            <Button
              key={value}
              aria-label={label}
              title={label}
              aria-pressed={now === value}
              onClick={() => setSession(id, { alignment: value, dirty: true })}
            >
              <Icon size={15} />
            </Button>
          ))}
        </span>
      );
    }
    function SpacingUnit({ selection, inMenu }: FormatProps) {
      const { p, id, s } = useTextFormat(selection);
      if (!p) return null;
      return (
        <label
          className="text-format format-number format-labelled"
          title="Space between the lines"
        >
          {!inMenu && <span>Spacing</span>}
          <NumberInput
            aria-label="Line spacing"
            min={1}
            step="0.5"
            // the engine measures it to many places; nobody needs "14.649999999999977"
            value={tidy(s?.leading || p.leading)}
            onChange={(e) => setSession(id, { leading: Number(e.target.value), dirty: true })}
          />
        </label>
      );
    }
    function LettersUnit({ selection, inMenu }: FormatProps) {
      const { p, st, setStyle } = useTextFormat(selection);
      if (!p || !st) return null;
      return (
        <label
          className="text-format format-number format-labelled"
          title="Space between the letters"
        >
          {!inMenu && <span>Letters</span>}
          <NumberInput
            aria-label="Character spacing"
            step="0.1"
            value={tidy(st.charSpacing)}
            onChange={(e) => setStyle({ charSpacing: Number(e.target.value) })}
          />
        </label>
      );
    }
    const FORMAT_UNITS: FormatUnit[] = [
      { id: 'font', label: 'Font', render: FontUnit },
      { id: 'size', label: 'Size', render: SizeUnit },
      { id: 'style', label: 'Bold and italic', render: StyleUnit },
      { id: 'colour', label: 'Colour', render: ColourUnit },
      { id: 'align', label: 'Alignment', fold: 1, render: AlignUnit },
      { id: 'spacing', label: 'Line spacing', menuOnly: true, render: SpacingUnit },
      { id: 'letters', label: 'Letter spacing', menuOnly: true, render: LettersUnit },
    ];
    const provider = ctx.edit.registerProvider({
      id: PROVIDER,
      kinds: ['text'],
      hoverCandidates: candidates,
      hitTest: (page, pt) => {
        if (ctx.tools.active() === 'edit-text.add') return null;
        const pick = (items: SelectionItem[]) => {
          const exact = items.filter((x) => contains(x.bounds, pt)).at(-1);
          const hit =
            exact ||
            items
              .filter((x) => {
                const p = x.data as Paragraph;
                if (!p.boxTag) return false;
                const [x1, y1, x2, y2] = x.bounds;
                return contains([x1 - 2, y1 - 2, x2 + 2, y2 + 4], pt);
              })
              .at(-1) ||
            null;
          if (hit) lastHit = { key: key(page), point: pt };
          return hit;
        };
        const ready = cache.get(key(page));
        return ready
          ? pick(
              ready.paragraphs.map((p) => ({
                id: p.id,
                providerId: PROVIDER,
                kind: 'text',
                pageId: page.pageId,
                bounds: boxInHost(page, p),
                data: p,
              })),
            )
          : candidates(page).then(pick);
      },
      onActivate: (items, page) => {
        const p = items.at(-1)?.data as Paragraph | undefined;
        if (p) void open(page, p, lastHit?.key === key(page) ? lastHit.point : undefined);
      },
      onTransform: async (items, matrix, page) => {
        const pids = items.map((x) => x.id);
        await ctx.engine.call('text.transform', {
          docId: page.docId,
          pageId: page.pageId,
          paragraphIds: pids,
          matrix,
        });
        clearCache(page.docId);
      },
      onDelete: async (items, page) => {
        await ctx.engine.call('text.delete', {
          docId: page.docId,
          pageId: page.pageId,
          paragraphIds: items.map((x) => x.id),
        });
        clearCache(page.docId);
      },
      overlay: EditorOverlay,
    });
    // while a paragraph is open for editing: there is nothing to set the font of before that
    ctx.formatBar.register('text', FORMAT_UNITS, (selection) => {
      const item = selection[0];
      const doc = ctx.documents.active();
      return !!item && !!doc && !!sessions.get(`${doc.docId}:${item.pageId}`)?.editing;
    });
    ctx.tools.register({
      id: 'edit-text.add',
      cursor: 'text',
      onPointerDown: startBox,
      onPointerMove: moveBox,
      onPointerUp: endBox,
    });
    // "Edit text" is how changing a word starts: the job Edit with no other tool in hand, where a
    // click on any text opens it. It had no button; nothing on screen said that this is how it works.
    ctx.commands.register({
      id: 'edit.text',
      title: 'Edit text',
      icon: TextCursorInput,
      enabled: () => !!ctx.documents.active(),
      active: () => useApp.getState().mode === 'Edit' && !ctx.tools.active(),
      run: () => {
        if (useApp.getState().mode !== 'Edit') useApp.getState().set({ mode: 'Edit' });
        if (ctx.tools.active()) ctx.tools.activate(null);
        if (useApp.getState().settings.showTips === false)
          ctx.ui.toast('Click any text on the page to change it.');
      },
    });
    ctx.commands.register({
      id: 'edit-text.add',
      title: 'Add text box',
      icon: Plus,
      enabled: () => !!ctx.documents.active(),
      active: () => ctx.tools.active() === 'edit-text.add',
      run: () => {
        if (ctx.tools.active() === 'edit-text.add') {
          ctx.tools.activate(null);
          return;
        }
        if (useApp.getState().mode !== 'Edit') useApp.getState().set({ mode: 'Edit' });
        ctx.tools.activate('edit-text.add');
        ctx.ui.toast('Click where the new text goes, or drag to set its width.');
      },
    });
    ctx.toolbar.addItem('Edit', {
      id: 'edit-text.add',
      command: 'edit-text.add',
      label: 'Add text',
    });
    const unsubOpened = ctx.documents.subscribe('opened', (d) => warm(d.docId, d.pageId));
    const unsubChanged = ctx.documents.subscribe('changed', (d) => clearCache(d.docId));
    const unsubClosed = ctx.documents.subscribe('closed', (d) => {
      clearCache(d.docId);
      registeredHandles.delete(d.docId);
      for (const k of [...sessions.keys()]) if (k.startsWith(`${d.docId}:`)) close(k);
    });
    return () => {
      provider();
      unsubOpened();
      unsubChanged();
      unsubClosed();
      for (const k of [...sessions.keys()]) close(k);
    };
  },
});

function collectSpans(id: string, fallback: string): StyledText[] {
  const node = [...document.querySelectorAll<HTMLDivElement>('[data-text-session]')]
    .find((el) => el.dataset.textSession === id)
    ?.querySelector<HTMLDivElement>('[data-testid="text-editor"]');
  if (!node) return [{ text: fallback }];
  const out: StyledText[] = [];
  const visit = (n: Node, style: Partial<TextStyle>) => {
    if (n.nodeType === Node.TEXT_NODE) {
      const text = n.textContent?.replace(/\u200b/g, '') || '';
      if (text) out.push({ text, style });
      return;
    }
    if (!(n instanceof HTMLElement)) return;
    if (n.tagName === 'BR') {
      out.push({ text: '\n' });
      return;
    }
    const next = { ...style };
    if (n.style.fontWeight)
      next.bold = n.style.fontWeight === 'bold' || Number(n.style.fontWeight) >= 600;
    else if (n.tagName === 'B' || n.tagName === 'STRONG') next.bold = true;
    if (n.style.fontStyle) next.italic = /italic|oblique/i.test(n.style.fontStyle);
    else if (n.tagName === 'I' || n.tagName === 'EM') next.italic = true;
    if (n.dataset.color) next.color = hexToRgb(n.dataset.color);
    else if (n.style.color && n.style.color.startsWith('#')) next.color = hexToRgb(n.style.color);
    if (n.dataset.size) next.size = Number(n.dataset.size);
    else if (n.style.fontSize) next.size = parseFloat(n.style.fontSize);
    if (n.dataset.fontKey) next.fontKey = n.dataset.fontKey;
    if (n.dataset.charSpacing) next.charSpacing = Number(n.dataset.charSpacing);
    if (n.dataset.family) next.family = n.dataset.family;
    if (n.dataset.rise) next.rise = Number(n.dataset.rise);
    n.childNodes.forEach((c) => visit(c, next));
    if (n !== node && (n.tagName === 'DIV' || n.tagName === 'P') && n.nextSibling)
      out.push({ text: '\n' });
  };
  node.childNodes.forEach((c) => visit(c, {}));
  if (!out.length) return [{ text: fallback }];
  if (out.every((x) => !x.style || Object.keys(x.style).length === 0))
    return [{ text: out.map((x) => x.text).join('') }];
  return out;
}
function applySelectionStyle(patch: Partial<TextStyle>, fallbackRange: Range | null): boolean {
  const selection = window.getSelection();
  if (!selection) return false;
  const current = selection.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
  const range = current || fallbackRange;
  const editor = document.querySelector('[data-testid="text-editor"]');
  if (!range || !editor?.contains(range.commonAncestorContainer)) return false;
  const span = document.createElement('span');
  if (patch.bold !== undefined) span.style.fontWeight = patch.bold ? '700' : '400';
  if (patch.italic !== undefined) span.style.fontStyle = patch.italic ? 'italic' : 'normal';
  if (patch.color) {
    span.dataset.color = rgbToHex(patch.color);
    span.style.color = span.dataset.color;
  }
  if (patch.size !== undefined) {
    span.dataset.size = String(patch.size);
    span.style.fontSize = `${patch.size * (Number((editor as HTMLElement).dataset.textScale) || 1)}px`;
  }
  if (patch.family) {
    span.dataset.family = patch.family;
    span.style.fontFamily = fontStack(undefined, patch.family);
  }
  try {
    range.surroundContents(span);
  } catch {
    span.append(range.extractContents());
    range.insertNode(span);
  }
  selection.removeAllRanges();
  const next = document.createRange();
  next.selectNodeContents(span);
  selection.addRange(next);
  return true;
}
