import {
  concat,
  encodeText,
  getFontProgram,
  invert,
  measureCodes,
  transformRect,
  type PageModel,
  type TextRun,
} from '@garnet/pdf-content';
import type { PDFDocument } from 'mupdf';
import { shape, isOpenType } from './shaping';
import { subsetShapingProgram } from './subset-cmap';
import type { Paragraph, ParagraphLine } from './paragraphs';
import type { TextCommitArgs, TextStyle } from './types';
import { growthAnchor, type GrowthFrame } from './growth';
import { normaliseFontName } from './font-names';
import { hasSimulatedItalic } from './style';
export interface RunReplacement {
  id: string;
  text: string;
}
/**
 * The lines of an edit, when the edit box sent the lines of the paragraph one under the other and at most one
 * of them was changed: the text of each line as typed, and which one differs. Undefined when the text has no
 * line breaks, or line breaks of the user's own.
 */
function typedLines(
  p: Paragraph | undefined,
  args: TextCommitArgs,
): { lines: string[]; changed: number | undefined } | undefined {
  const text = args.spans.map((s) => s.text).join('');
  if (!p || !/[\n\r]/.test(text)) return undefined;
  const lines = text.split(/\r\n?|\n/);
  if (lines.length !== p.lines.length) return undefined;
  const changed = lines.flatMap((line, i) =>
    line.trimEnd() !== p.lines[i].text.trimEnd() ? [i] : [],
  );
  if (changed.length > 1) return undefined;
  return { lines, changed: changed[0] };
}
/**
 * The text of an edit as one string. The edit box shows the lines of a paragraph one under the other and
 * sends them with a line break between them. When they are still the paragraph's own lines, with a change in
 * at most one of them, that is a plain change inside that line: the breaks are put back as the spaces they
 * stood for. (Read as line breaks typed by the user, every small correction in a paragraph of several lines
 * had the whole paragraph typeset again, often in another font.)
 */
export function typedText(p: Paragraph | undefined, args: TextCommitArgs): string {
  const typed = typedLines(p, args);
  if (!typed) return args.spans.map((s) => s.text).join('');
  return typed.lines.reduce((joined, line, i) =>
    i === 0 ? line : joined + (/\s$/u.test(joined) || /^\s/u.test(line) ? '' : ' ') + line,
  );
}
/**
 * True when the style sent with a piece of text is the style that text has on the page: the edit box sends
 * the font, size and colour of every piece it shows, changed or not.
 */
function ownStyle(model: PageModel, p: Paragraph, style: Partial<TextStyle> | undefined): boolean {
  if (!style || !Object.keys(style).length) return true;
  const font = style.fontKey ? model.fonts[style.fontKey] : undefined;
  if (!font) return false;
  const run = p.lines
    .flatMap((line) => line.runs.map((r) => ({ r, rise: line.rises?.[r.id] ?? 0 })))
    .find(({ r, rise }) => {
      if (r.fontKey !== style.fontKey) return false;
      if (style.size !== undefined && Math.abs(r.userSize - style.size) > 0.01) return false;
      // a mark beside a word is its own style: raised text typed on the line is not
      if (style.rise !== undefined && Math.abs(style.rise - rise) > 0.01) return false;
      if (
        style.charSpacing !== undefined &&
        Math.abs(r.charSpacing * r.userScale[0] - style.charSpacing) > 0.001
      )
        return false;
      const fill = r.fill ?? [0, 0, 0];
      return !style.color || style.color.every((c, i) => Math.abs(c - fill[i]) <= 1 / 254);
    })?.r;
  if (!run) return false;
  if (style.bold !== undefined && style.bold !== Boolean(font.bold)) return false;
  if (
    style.italic !== undefined &&
    style.italic !== (Boolean(font.italic) || hasSimulatedItalic(run))
  )
    return false;
  return (
    style.family === undefined ||
    normaliseFontName(style.family).family === normaliseFontName(font.baseName).family
  );
}
/**
 * Tier 1: the change is written into the run it was made in, in the font the page already has.
 *
 * Rewriting a run in place moves nothing else: the letters before the change and the letters after it stay
 * exactly where they are (see replaceTextRun). So it is only right where nothing has to move:
 *
 * - the changed part is as wide as it was (two letters swapped, one digit for another), or
 * - nothing stands after the change on its line, and the line is held at its start, so only its end moves.
 *
 * Everything else is typeset again. A word typed in the middle of a line used to be printed over the rest of
 * the line, and a word taken out left a hole, because the rest of the line stayed where it was.
 *
 * `growth` is given for a paragraph that grows along its line: its room is how far the end may move.
 */
export async function planTier1(
  doc: PDFDocument,
  model: PageModel,
  p: Paragraph,
  args: TextCommitArgs,
  growth?: GrowthFrame,
): Promise<RunReplacement[] | null> {
  if (
    args.width !== undefined ||
    args.style ||
    args.alignment ||
    args.leading ||
    args.box ||
    args.spans.some((s) => !ownStyle(model, p, s.style))
  )
    return null;
  const text = typedText(p, args);
  if (text === p.text) return [];
  if (/[\n\r]/.test(text)) return null;
  // The line that was changed, when the edit box sent the lines apart: a word typed at the start of a line
  // belongs to that line, not to the end of the line before it.
  const only = typedLines(p, args)?.changed;
  let prefix = 0,
    suffix = 0;
  while (prefix < text.length && prefix < p.text.length && text[prefix] === p.text[prefix])
    prefix++;
  while (
    suffix < text.length - prefix &&
    suffix < p.text.length - prefix &&
    text.at(-suffix - 1) === p.text.at(-suffix - 1)
  )
    suffix++;
  let from = 0;
  for (const [index, line] of p.lines.entries())
    for (const run of line.runs) {
      const at = p.text.indexOf(run.text, from);
      if (at < 0) continue;
      from = at + run.text.length;
      if (only !== undefined && index !== only) continue;
      if (prefix < at || p.text.length - suffix > from) continue;
      const tail = run.text.slice(p.text.length - suffix - at);
      const value =
        run.text.slice(0, prefix - at) + text.slice(prefix, text.length - suffix) + tail;
      if (
        !run.editability.replace ||
        run.actualText !== undefined ||
        /[\p{Mark}\u0590-\u109f\u1780-\u17ff\ufb1d-\ufeff]/u.test(run.text + value)
      )
        return null;
      const font = model.fonts[run.fontKey],
        encoded = encodeText(doc, font, value);
      if (encoded.missing.length) return null;
      let program = getFontProgram(doc, font);
      if (program && font.subset)
        program =
          subsetShapingProgram(doc, font, program, run.text + value, model.pageIndex) ?? program;
      if (program && isOpenType(program)) {
        // Even a Latin change can introduce fi/ff ligatures or a combining cluster.
        // Validate both sides with the actual program before writing original codes.
        for (const candidate of [run.text, value]) {
          const result = await shape(program, candidate, run.size, 'ltr');
          if (
            result.glyphs.some((g) => g.g === 0) ||
            result.glyphs.length !== [...candidate].length ||
            new Set(result.glyphs.map((g) => g.cl)).size !== result.glyphs.length
          )
            return null;
        }
      } else if (!font.standard14 && font.subtype !== 'Type1') return null;
      const advance = (t: string) =>
        measureCodes(
          doc,
          font,
          encodeText(doc, font, t).codes,
          run.size,
          run.charSpacing,
          run.wordSpacing,
          run.hScale,
        );
      // widths are measured in text space; on the page they are `userScale` times that
      const longer = (advance(value) - advance(run.text)) * run.userScale[0];
      // As wide as it was: nothing has to move.
      if (Math.abs(longer) <= run.userSize * 0.02) return [{ id: run.id, text: value }];
      // Otherwise the end of the line moves, and only the end may: nothing after the change on its line,
      // and a line that is held at its start.
      if (tail.trim() || !endsItsLine(line, run)) return null;
      const heldAtStart = growth
        ? growthAnchor(p.alignment, p.direction) === 'left'
        : p.direction === 'ltr' && (p.alignment === 'left' || p.alignment === 'justified');
      if (!heldAtStart) return null;
      if (longer > 0) {
        if (growth) {
          // Stay clear of other text on the line: two texts closer than two letter heights read as one line.
          const reach = Math.min(
            growth.right,
            growth.textRight === undefined ? Infinity : growth.textRight - run.userSize * 2.2,
          );
          if (growth.to + longer > Math.max(reach, growth.to + 0.01)) return null;
        } else {
          // A line of a paragraph of several lines may fill the width of its paragraph, no more.
          const toLayout = concat(model.userToPage, invert(p.layoutToPage));
          let end = -Infinity;
          for (const r of line.runs)
            for (const glyph of r.glyphs) {
              if (!glyph.unicode.trim()) continue;
              const box = transformRect(glyph.bbox, toLayout);
              if (Number.isFinite(box[2])) end = Math.max(end, box[2]);
            }
          if (!(end + longer <= p.layoutBBox[2] + 0.01)) return null;
        }
      }
      return [{ id: run.id, text: value }];
    }
  return null;
}
/**
 * True when no letter of the line stands after this run: the other runs of the line all start before it,
 * or show nothing (LibreOffice and others paint a space after the last word of a line).
 */
function endsItsLine(line: ParagraphLine, run: TextRun): boolean {
  const start = run.glyphs[0]?.origin;
  if (!start) return false;
  const drawn = concat(run.textMatrix, run.ctm);
  const length = Math.hypot(drawn[0], drawn[1]);
  if (!(length > 0)) return false;
  // how far along the direction of writing a point is
  const along = (point: readonly number[]) => (point[0] * drawn[0] + point[1] * drawn[1]) / length;
  const from = along(start);
  for (const other of line.runs) {
    if (other === run) continue;
    for (const glyph of other.glyphs)
      if (glyph.unicode.trim() && along(glyph.origin) > from + 0.01) return false;
  }
  return true;
}
