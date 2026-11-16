import * as mupdf from 'mupdf';
import {
  getTextReflowState,
  deleteObjects,
  flattenObjects,
  insertText,
  interpretPage,
  invalidateFontCache,
  invert,
  measureCodes,
  concat,
  point,
  transformRect,
  transformObjects,
  replaceTextRun,
  ContentEditError,
  UnsupportedEditError,
  type InsertTextSpec,
  type Matrix,
  type PageModel,
  type Rect,
  type TextRun,
} from '@garnet/pdf-content';
import type { EngineContext } from '../context';
import { detectParagraphs, type Paragraph, type StoodPlaces } from '../text/paragraphs';
import { registerSystemFonts, previewFont, normaliseFontName } from '../text/fonts';
import { defaultStyle, layoutParagraph, type ParagraphLayout } from '../text/layout';
import { planTier1, type RunReplacement } from '../text/tier1';
import type {
  TextCommitArgs,
  TextCommitResult,
  TextFontPlan,
  TextPreviewResult,
  ParagraphsResult,
  SystemFontInput,
} from '../text/types';
import type { PageId, OpResult } from '../../shared/engine-api';
import { simulatedItalicShear } from '../text/style';
import { logicalChunks } from '../text/clusters';
import { letterHeights } from '../text/shaping';
import { layoutBasis } from '../text/basis';
import { trueTextColours } from '../text/colours';
import {
  boxGrowthFrame,
  growsAlongLine,
  growthAnchor,
  growthBox,
  growthFrame,
  type GrowthFrame,
} from '../text/growth';
import { randomHex } from '../chance';

type PageArgs = { docId: string; pageId: PageId };
const runs = (model: PageModel) =>
  flattenObjects(model.objects).filter((r): r is TextRun => r.kind === 'text');
function pageModel(ctx: EngineContext, args: PageArgs) {
  const doc = ctx.get(args.docId),
    index = ctx.pageIndex(args.docId, args.pageId);
  invalidateFontCache(doc.pdf);
  const model = interpretPage(doc.pdf, index);
  // text in a spot colour or a palette: the colour it is drawn in, not a guess (see colours.ts)
  trueTextColours(doc.pdf, index, model);
  return { doc, index, model };
}
/**
 * Where the text of each box of ours on a page stood before it was first edited (see rowsWithOwnLines in
 * paragraphs.ts), as the page records it, for the way the page is read now (`turn`).
 */
function stoodPlaces(pdf: mupdf.PDFDocument, index: number, turn: number): Map<string, Rect> {
  const places = new Map<string, Rect>();
  const boxes = pdf.findPage(index).get('GarnetTextBoxes');
  if (!boxes.isDictionary()) return places;
  boxes.forEach((stored, tag) => {
    if (!stored.isString() || stored.asString().length >= 1000000) return;
    try {
      const meta = JSON.parse(stored.asString());
      const place = meta.stood;
      if (
        (meta.turn ?? 0) === turn &&
        Array.isArray(place) &&
        place.length === 4 &&
        place.every(Number.isFinite) &&
        place[2] >= place[0] &&
        place[3] > place[1]
      )
        places.set(String(tag), place as Rect);
    } catch {
      // not ours to read: the box then stood nowhere
    }
  });
  return places;
}
function paragraphs(pdf: mupdf.PDFDocument, index: number, model: PageModel): Paragraph[] {
  const boxes = pdf.findPage(index).get('GarnetTextBoxes');
  const turn = layoutBasis(model).turn;
  const stood: StoodPlaces = stoodPlaces(pdf, index, turn);
  return detectParagraphs(model, stood).map((p) => {
    p.dominantStyle.family = normaliseFontName(
      model.fonts[p.dominantStyle.fontKey]?.baseName ?? 'Carlito',
    ).family;
    if (p.boxTag && !boxes.isNull()) {
      const stored = boxes.get(p.boxTag);
      if (stored.isString() && stored.asString().length < 1000000) {
        try {
          const meta = JSON.parse(stored.asString());
          if (
            typeof meta.text === 'string' &&
            meta.text.replace(/\s/g, '') === p.text.replace(/\s/g, '') &&
            // the frame was stored in the space the page was read in then; another turn, another space
            (meta.turn ?? 0) === turn &&
            Array.isArray(meta.bbox) &&
            meta.bbox.length === 4 &&
            meta.bbox.every(Number.isFinite) &&
            meta.bbox[2] > meta.bbox[0] &&
            meta.bbox[3] > meta.bbox[1] &&
            meta.bbox[2] - meta.bbox[0] <= 100000
          ) {
            const frame = transformRect(meta.bbox, p.layoutToPage!);
            p.layoutBBox = meta.bbox;
            p.bbox = [
              Math.min(frame[0], p.bbox[0]),
              Math.min(frame[1], p.bbox[1]),
              Math.max(frame[2], p.bbox[2]),
              Math.max(frame[3], p.bbox[3]),
            ];
            p.text = meta.text;
            p.autoWidth = meta.autoWidth === true;
            if (Number.isFinite(meta.leading) && meta.leading > 0) p.leading = meta.leading;
            if (
              Number.isFinite(meta.hangingIndent) &&
              meta.hangingIndent >= 0 &&
              meta.hangingIndent < meta.bbox[2] - meta.bbox[0]
            )
              p.hangingIndent = meta.hangingIndent;
            if (
              Number.isFinite(meta.numberStop) &&
              meta.numberStop > 0 &&
              meta.numberStop < meta.bbox[2] - meta.bbox[0]
            )
              p.numberStop = meta.numberStop;
            if (['left', 'right', 'centre', 'justified'].includes(meta.alignment))
              p.alignment = meta.alignment;
          }
        } catch {
          /* Untrusted or obsolete box metadata is ignored; painting stays authoritative. */
        }
      }
    }
    // Text that cannot be taken off the page cannot be set again, and the edit box could not open on it:
    // it says why when it is clicked. Type3 text and the text of our own boxes are taken off by other means.
    if (!p.readOnly) {
      const refused = paragraphRuns(p).find(
        (r) =>
          !r.editability.delete &&
          model.fonts[r.fontKey]?.subtype !== 'Type3' &&
          !(p.boxTag && r.actualTextSpan),
      );
      if (refused) {
        p.readOnly = true;
        p.reason = plainReason(refused.editability.reason);
      }
    }
    return p;
  });
}
/** Why text the page will not let go of cannot be changed, in the words of a reader of the page. */
function plainReason(reason: string | undefined): string {
  if (reason === 'Unsupported font, Type3 glyph procedure or unmapped code')
    return 'Some letters of this text cannot be read from the file, so it cannot be changed.';
  if (
    reason === 'Malformed content cannot be safely edited' ||
    reason === 'Unterminated text object'
  )
    return 'This part of the file is damaged, so its text cannot be changed safely.';
  if (reason?.startsWith('Unknown operator'))
    return 'This part of the file uses drawing instructions this app does not know, so its text cannot be changed safely.';
  if (reason === 'Text clipping takes effect at ET; edit the complete clipping block')
    return 'This text is part of a cut-out shape on the page, so it cannot be changed safely.';
  return 'This text is stored in a way that cannot be changed safely.';
}
/** The same things in plain words when they stop a change that was asked for. */
const plainMessages: Record<string, string> = {
  'This paragraph uses stroked or clipping text. Its rendering is preserved; reflow is unavailable.':
    'This text is drawn as an outline or used as a cut-out, so it can only take small corrections in its own font.',
  'Stroked and clipping text cannot be reflowed':
    'This text is drawn as an outline or used as a cut-out, so it can only take small corrections in its own font.',
  'Reflow of transparent text is unavailable. Its original appearance has been preserved.':
    'This text is see-through or blended with what is under it, so it can only take small corrections in its own font.',
  'Transparent or masked text cannot be reflowed':
    'This text is see-through or blended with what is under it, so it can only take small corrections in its own font.',
  'Text inside a transparency group cannot be reflowed':
    'This text is see-through or blended with what is under it, so it can only take small corrections in its own font.',
  'Text with a blending mode cannot be reflowed':
    'This text is see-through or blended with what is under it, so it can only take small corrections in its own font.',
  'Text spans have different clipping or rendering states':
    'Parts of this text are drawn in different ways, so it can only take small corrections in its own font.',
  'Edit the complete logical text span':
    'This text is stored as one piece with other text on the page, so it cannot be changed by itself.',
  'This text shares a replacement span with another block. Edit the complete span.':
    'This text is stored as one piece with other text on the page, so it cannot be changed by itself.',
  'Invalid paragraph formatting.':
    'The size, colour or spacing chosen for this text cannot be used.',
  'Invalid paragraph dimensions.': 'The box chosen for this text is too small or too large.',
  'Scratch-page object mapping failed.': 'Something went wrong inside the program.',
};
const refusals = new Set([
  'Unsupported font, Type3 glyph procedure or unmapped code',
  'Malformed content cannot be safely edited',
  'Unterminated text object',
  'Text clipping takes effect at ET; edit the complete clipping block',
]);
/**
 * An error of a text operation as the user is told it: plain words, never the name of a part of the program
 * or the terms of the file format. Errors already written for the user pass unchanged.
 */
function plainError(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const message = error.message;
  const plain =
    plainMessages[message] ??
    (refusals.has(message) || message.startsWith('Unknown operator')
      ? plainReason(message)
      : error instanceof ContentEditError || error instanceof UnsupportedEditError
        ? 'This text is stored in a way that cannot be changed safely.'
        : undefined);
  return plain ? new Error(plain) : error;
}
function plainly<A extends unknown[], R>(op: (...args: A) => Promise<R> | R) {
  return async (...args: A): Promise<R> => {
    try {
      return await op(...args);
    } catch (error) {
      throw plainError(error);
    }
  };
}
function pick(all: Paragraph[], id: string): Paragraph {
  const paragraph = all.find((p) => p.id === id);
  if (!paragraph) throw new Error('This paragraph changed. Select it again before editing.');
  return paragraph;
}
function idsFor(p: Paragraph) {
  return paragraphRuns(p).map((r) => r.id);
}
function paragraphRuns(p: Paragraph) {
  return p.lines.flatMap((l) => l.runs);
}
function fullScope(model: PageModel, p: Paragraph) {
  const ids = new Set(paragraphRuns(p).map((r) => r.id)),
    spans = new Set(
      paragraphRuns(p)
        .map((r) => r.actualTextSpan)
        .filter(Boolean),
    );
  if (runs(model).some((r) => r.actualTextSpan && spans.has(r.actualTextSpan) && !ids.has(r.id)))
    throw new Error(
      'This text shares a replacement span with another block. Edit the complete span.',
    );
}
function scratchPage(pdf: mupdf.PDFDocument, index: number) {
  const scratch = new mupdf.PDFDocument();
  scratch.graftPage(0, pdf, index);
  return scratch;
}
function mapRuns(source: PageModel, target: PageModel, ids: string[]) {
  const before = runs(source),
    after = runs(target);
  return ids.map((id) => {
    const i = before.findIndex((r) => r.id === id);
    if (i < 0 || !after[i] || before[i].text !== after[i].text)
      throw new Error('Scratch-page object mapping failed.');
    return after[i].id;
  });
}
/** Rewrites runs in place; returns the ids the rewritten runs have afterwards. */
function replaceAll(
  pdf: mupdf.PDFDocument,
  index: number,
  replacements: RunReplacement[],
): string[] {
  const pending = replacements.map((r) => ({ ...r }));
  const written: string[] = [];
  for (let i = 0; i < pending.length; i++) {
    const result = replaceTextRun(pdf, index, pending[i].id, pending[i].text, {
      allowInvisible: true,
    });
    if (!result.ok)
      throw new ContentEditError(`Original-font replacement requires reflow: ${result.reason}`);
    for (let j = 0; j < written.length; j++)
      written[j] = result.newIds[written[j]]?.[0] ?? written[j];
    written.push(result.newIds[pending[i].id]?.[0] ?? pending[i].id);
    for (let j = i + 1; j < pending.length; j++)
      pending[j].id = result.newIds[pending[j].id]?.[0] ?? pending[j].id;
  }
  return written;
}
function userFromLayout(model: PageModel): Matrix {
  // Layout coordinates (the page turned the way its text runs, origin top left) -> default PDF user space.
  return layoutBasis(model).layoutToUser;
}
/** The coordinates the host works in (the page as stored, origin top left) -> default PDF user space. */
function userFromHost(model: PageModel): Matrix {
  return [1, 0, 0, -1, model.cropBox[0], model.cropBox[3]];
}
function paragraphBounds(p: Paragraph): Rect {
  return p.layoutBBox ?? p.bbox;
}
function adjustedParagraph(p: Paragraph): Paragraph {
  return {
    ...p,
    bbox: paragraphBounds(p),
    lines: p.lines.map((l) => ({ ...l, baseline: l.layoutBaseline ?? l.baseline })),
  };
}
function appendLayout(
  pdf: mupdf.PDFDocument,
  index: number,
  model: PageModel,
  layout: ParagraphLayout,
  tag: string,
  mode: number,
  clip: string,
) {
  const toUser = userFromLayout(model);
  // New text runs the way the text of the page runs: level on most pages, up the sheet on a landscape page
  // that is stored on its side.
  const { turn, textToUser } = layoutBasis(model);
  const textMatrix = (slanted: boolean): Matrix | undefined => {
    const shear: Matrix | undefined = slanted ? [1, 0, simulatedItalicShear, 1, 0, 0] : undefined;
    if (turn === 0) return shear;
    return shear ? concat(shear, textToUser) : textToUser;
  };
  const specs: InsertTextSpec[] = [];
  for (const line of layout.lines)
    for (const run of line.runs)
      for (const chunk of logicalChunks(run)) {
        if (!run.text) continue;
        // a mark beside a word keeps its height above or below the line (see ParagraphLine.rises)
        const origin = point([run.x + chunk.offset, line.baseline - (run.style.rise ?? 0)], toUser);
        specs.push({
          font: {
            program: run.font.program,
            name:
              run.font.family +
              (run.style.bold ? '-Bold' : '') +
              (run.style.italic ? '-Italic' : ''),
          },
          size: run.style.size,
          color: run.style.color,
          origin,
          matrix: textMatrix(run.style.italic && !run.font.italic),
          text: chunk.text,
          glyphs: chunk.glyphs,
          actualText: chunk.text,
          direction: run.direction,
          markTag: tag,
          renderMode: mode === 3 ? 3 : 0,
          clip,
        });
      }
  if (specs.length) insertText(pdf, index, specs);
}
type LetterHeights = Map<Uint8Array, { ascent: number; descent: number }>;
/** How much of the smaller of two boxes they share: 0 when they do not meet. */
function sharedPart(a: Rect, b: Rect): number {
  const w = Math.min(a[2], b[2]) - Math.max(a[0], b[0]),
    h = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  if (w <= 0 || h <= 0) return 0;
  const smaller = Math.min((a[2] - a[0]) * (a[3] - a[1]), (b[2] - b[0]) * (b[3] - b[1]));
  return smaller > 0 ? (w * h) / smaller : 0;
}
/**
 * Whether the letters of a paragraph as it is set now lie on more letters of the other text of the page than
 * its letters did before. A letter lies on another when the two share over a third of the smaller of their boxes
 * (the height of a letter is that of its font, as a reader of the page measures it). Only the text below the
 * paragraph was looked at before, and only when its last line moved down: a wrapped line that came down on
 * the line under it, a short line that took in words, and citation marks left behind on the words of the
 * line all went onto the page without a warning.
 */
function lettersOnText(
  model: PageModel,
  p: Paragraph,
  layout: ParagraphLayout,
  heights: LetterHeights,
): boolean {
  const own = new Set(paragraphRuns(p).map((r) => r.id));
  const toLayout = invert(userFromLayout(model));
  const others: Rect[] = [],
    before: Rect[] = [],
    after: Rect[] = [];
  for (const run of runs(model)) {
    // text that cannot be seen is not printed over
    if (run.renderMode === 3 || run.renderMode === 7) continue;
    const list = own.has(run.id) ? before : others;
    for (const glyph of run.glyphs)
      if (glyph.unicode.trim()) list.push(transformRect(glyph.bbox, toLayout));
  }
  if (!others.length) return false;
  for (const line of layout.lines)
    for (const run of line.runs) {
      const { ascent, descent } = heights.get(run.font.program) ?? { ascent: 0.8, descent: 0.2 };
      const size = run.style.size,
        baseline = line.baseline - (run.style.rise ?? 0);
      let x = run.x;
      for (const glyph of run.glyphs) {
        if (run.text[glyph.cluster]?.trim())
          after.push([
            x + glyph.dx,
            baseline - ascent * size,
            x + glyph.dx + glyph.advance,
            baseline + descent * size,
          ]);
        x += glyph.advance;
      }
    }
  // the other letters by the squares of a grid they touch, so each letter is held against its neighbours only
  const cell = 24,
    grid = new Map<string, number[]>(),
    large: number[] = [];
  others.forEach((box, i) => {
    const [x0, y0, x1, y1] = [box[0], box[1], box[2], box[3]].map((v) => Math.floor(v / cell));
    if (![x0, y0, x1, y1].every(Number.isFinite) || (x1 - x0 + 1) * (y1 - y0 + 1) > 64) {
      large.push(i);
      return;
    }
    for (let gx = x0; gx <= x1; gx++)
      for (let gy = y0; gy <= y1; gy++) {
        const key = `${gx}:${gy}`;
        const list = grid.get(key);
        if (list) list.push(i);
        else grid.set(key, [i]);
      }
  });
  const lying = (letters: Rect[]) => {
    let count = 0;
    for (const box of letters) {
      const near = new Set(large);
      const [x0, y0, x1, y1] = [box[0], box[1], box[2], box[3]].map((v) => Math.floor(v / cell));
      if ([x0, y0, x1, y1].every(Number.isFinite) && (x1 - x0 + 1) * (y1 - y0 + 1) <= 64)
        for (let gx = x0; gx <= x1; gx++)
          for (let gy = y0; gy <= y1; gy++)
            for (const i of grid.get(`${gx}:${gy}`) ?? []) near.add(i);
      for (const i of near)
        if (sharedPart(box, others[i]) >= 0.35) {
          count++;
          break;
        }
    }
    return count;
  };
  return lying(after) > lying(before);
}
function overlapWarning(
  model: PageModel,
  p: Paragraph | undefined,
  layout: ParagraphLayout,
  args: TextCommitArgs,
  grows: boolean,
  heights: LetterHeights,
): boolean {
  if (layout.overflow) return true;
  // Letters on letters, wherever they are: not only below the paragraph, and with any number of lines.
  if (p && !p.invisible && lettersOnText(model, p, layout, heights)) return true;
  // Text that still ends on the baseline it ended on takes no room below that it did not have before. The
  // line right under a heading is not content the heading has run into just because the two sit close.
  const lastBefore = p?.lines.at(-1)?.layoutBaseline,
    lastAfter = layout.lines.at(-1)?.baseline;
  if (lastBefore !== undefined && lastAfter !== undefined && lastAfter <= lastBefore + 0.5)
    return false;
  const originalIds = new Set(p ? paragraphRuns(p).map((r) => r.id) : []);
  const box = p ? paragraphBounds(p) : args.box!.bbox;
  const bottom =
    (layout.lines.at(-1)?.baseline ?? box[1]) +
    (args.style?.size ?? p?.dominantStyle.size ?? 12) * 0.25;
  // A paragraph that grew along its line takes the room of its text, not of the frame it could have filled.
  const rect: Rect =
    grows && layout.lines.length
      ? [layout.ink[0], box[1], layout.ink[1], bottom]
      : [box[0], box[1], box[0] + layout.width, bottom];
  const toLayout = invert(userFromLayout(model));
  return flattenObjects(model.objects).some((o) => {
    if (originalIds.has(o.id) || o.kind === 'form') return false;
    // Treat only following objects as overlap risks; an existing background scan is intentional.
    const corners = [
      point([o.bbox[0], o.bbox[1]], toLayout),
      point([o.bbox[2], o.bbox[3]], toLayout),
    ];
    const b = [
      Math.min(corners[0][0], corners[1][0]),
      Math.min(corners[0][1], corners[1][1]),
      Math.max(corners[0][0], corners[1][0]),
      Math.max(corners[0][1], corners[1][1]),
    ];
    return (
      b[1] >= box[3] - 0.1 && rect[2] > b[0] && rect[0] < b[2] && rect[3] > b[1] && rect[1] < b[3]
    );
  });
}
function validateTier2(model: PageModel, p: Paragraph) {
  fullScope(model, p);
  for (const r of paragraphRuns(p)) {
    if (
      !r.editability.delete &&
      model.fonts[r.fontKey]?.subtype !== 'Type3' &&
      !(p.boxTag && r.actualTextSpan)
    )
      throw new Error(r.editability.reason ?? 'This paragraph cannot safely be replaced.');
    if (r.renderMode !== 0 && r.renderMode !== 3)
      throw new Error(
        'This paragraph uses stroked or clipping text. Its rendering is preserved; reflow is unavailable.',
      );
    if ((r.opacity?.fill ?? 1) !== 1 || (r.opacity?.stroke ?? 1) !== 1)
      throw new Error(
        'Reflow of transparent text is unavailable. Its original appearance has been preserved.',
      );
  }
}
function removeParagraph(pdf: mupdf.PDFDocument, index: number, ids: string[]) {
  deleteObjects(pdf, index, ids, { allowType3Text: true, allowShapedText: true });
}
/** Room for the paragraph or new box of a commit, when it grows along its line. `args.box` is in layout space. */
function growthFor(
  model: PageModel,
  all: Paragraph[],
  p: Paragraph | undefined,
  args: TextCommitArgs,
): GrowthFrame | undefined {
  if (!growsAlongLine(p, args)) return undefined;
  if (p) return growthFrame(model, all, p);
  const size = args.style?.size ?? defaultStyle.size;
  return boxGrowthFrame(
    model,
    all,
    args.box!.bbox[0],
    args.box!.baseline?.[1] ?? args.box!.bbox[1] + size,
    size,
  );
}
/** The new box of a commit, given in displayed page coordinates, in the layout space the typesetter uses. */
function inLayoutSpace(model: PageModel, args: TextCommitArgs): TextCommitArgs {
  if (!args.box) return args;
  const pageToLayout = invert(concat(userFromLayout(model), model.userToPage));
  const bbox = transformRect(args.box.bbox, pageToLayout);
  return {
    ...args,
    width: args.box.autoWidth ? undefined : bbox[2] - bbox[0],
    box: {
      ...args.box,
      bbox,
      baseline: args.box.baseline ? point(args.box.baseline, pageToLayout) : undefined,
    },
  };
}
/**
 * The changes that write the edit in the fonts the paragraph has (tier 1), tried out on a copy of the page
 * first; null when the paragraph has to be typeset again. A trial that fails for whatever reason means
 * "typeset again", never an error for the user: the content engine refuses a rewrite that would move any
 * letter outside the change, and typesetting the paragraph again is always possible.
 */
async function sameFontPlan(
  pdf: mupdf.PDFDocument,
  index: number,
  model: PageModel,
  p: Paragraph,
  args: TextCommitArgs,
  growth: GrowthFrame | undefined,
): Promise<RunReplacement[] | null> {
  let tier1: RunReplacement[] | null;
  try {
    tier1 = await planTier1(pdf, model, p, args, growth);
  } catch {
    return null;
  }
  if (!tier1 || !tier1.length) return tier1;
  const scratch = scratchPage(pdf, index);
  try {
    const mapped = mapRuns(
      model,
      interpretPage(scratch, 0),
      tier1.map((r) => r.id),
    );
    replaceAll(
      scratch,
      0,
      tier1.map((r, i) => ({ ...r, id: mapped[i] })),
    );
    return tier1;
  } catch {
    return null;
  } finally {
    scratch.destroy();
  }
}
/**
 * A page as the text operations need it: read, and its paragraphs found. Kept from one operation to the next
 * while the document does not change. Opening a paragraph, asking which fonts it will get after every pause
 * in typing, and applying it each read the whole page anew: on a real page with sixteen thousand runs that
 * was several seconds every time, and over twenty for a font question that also tried the change out.
 */
interface PageMemo {
  revision: number;
  index: number;
  model: PageModel;
  all: Paragraph[];
  /** Whether a run can be rewritten in place with a given set of letters: by run and letters. */
  trials: Map<string, boolean>;
}
const pageMemos = new WeakMap<mupdf.PDFDocument, PageMemo>();
function pageState(ctx: EngineContext, args: PageArgs) {
  const doc = ctx.get(args.docId),
    index = ctx.pageIndex(args.docId, args.pageId);
  let memo = pageMemos.get(doc.pdf);
  // Not inside an open transaction: the document changes there without a new revision number. And not when
  // the fonts of the page are no longer at hand: reading another page in between lets go of them.
  if (
    !memo ||
    memo.revision !== doc.revision ||
    memo.index !== index ||
    doc.transaction ||
    !fontsAtHand(doc.pdf, memo.model)
  ) {
    const { model } = pageModel(ctx, args);
    memo = {
      revision: doc.revision,
      index,
      model,
      all: paragraphs(doc.pdf, index, model),
      trials: new Map<string, boolean>(),
    };
    if (doc.transaction) pageMemos.delete(doc.pdf);
    else pageMemos.set(doc.pdf, memo);
  }
  return { doc, index, model: memo.model, all: memo.all, trials: memo.trials };
}
/** True while the content engine still knows every font of a page that was read earlier. */
function fontsAtHand(pdf: mupdf.PDFDocument, model: PageModel): boolean {
  try {
    for (const font of Object.values(model.fonts)) measureCodes(pdf, font, [], 1);
    return true;
  } catch {
    return false;
  }
}
/**
 * Which fonts an edit would be written in, without changing the document: the edit box asks while the user
 * types, so it can show the paragraph in the font it will get. `kept` means the fonts of the page stay.
 */
async function fontPlan(ctx: EngineContext, args: TextCommitArgs): Promise<TextFontPlan> {
  const { doc, index, model, all, trials } = pageState(ctx, args);
  const p = args.paragraphId ? pick(all, args.paragraphId) : undefined;
  args = inLayoutSpace(model, args);
  const growth = growthFor(model, all, p, args);
  if (p) {
    // The trial on a copy of the page is made once for a run and its letters, not after every key.
    let plan: RunReplacement[] | null;
    try {
      plan = await planTier1(doc.pdf, model, p, args, growth);
    } catch {
      plan = null;
    }
    if (plan && plan.length) {
      const key = plan
        .map((r) => `${r.id}\u0000${r.text ? [...new Set(r.text)].sort().join('') : '\u0001'}`)
        .join('\u0002');
      let passes = trials.get(key);
      if (passes === undefined) {
        passes = Boolean(await sameFontPlan(doc.pdf, index, model, p, args, growth));
        trials.set(key, passes);
      }
      if (!passes) plan = null;
    }
    if (plan) return { kept: true, fonts: [], notices: [] };
  }
  const anchor = growthAnchor(args.alignment ?? p?.alignment, p?.direction ?? 'ltr');
  const frame = growth && growthBox(growth, anchor);
  const layout = await layoutParagraph(
    doc.pdf,
    model,
    p ? adjustedParagraph(p) : undefined,
    args,
    frame && { left: frame.left, width: frame.width, alignment: anchor },
  );
  const fonts: TextFontPlan['fonts'] = [];
  for (const run of layout.lines.flatMap((line) => line.runs)) {
    const entry = {
      fontKey: run.style.fontKey ?? '',
      family: run.font.family,
      source: run.font.source,
    };
    if (!fonts.some((f) => f.fontKey === entry.fontKey && f.family === entry.family))
      fonts.push(entry);
  }
  return { kept: false, fonts, notices: layout.notices };
}
async function commit(ctx: EngineContext, args: TextCommitArgs): Promise<TextCommitResult> {
  const start = performance.now(),
    { doc, index, model, all } = pageState(ctx, args);
  if (doc.revision !== args.expectedRevision)
    throw new Error(
      'The document changed while this paragraph was open. Cancel and reopen the editor.',
    );
  if (!args.paragraphId && !args.box) throw new Error('A paragraph or new text box is required.');
  const p = args.paragraphId ? pick(all, args.paragraphId) : undefined;
  args = inLayoutSpace(model, args);
  if (p?.readOnly) throw new Error(p.reason ?? 'This text is read-only.');
  const plain = args.spans.map((s) => s.text).join('');
  const notices: string[] = [];
  if (p?.invisible)
    notices.push('Only the searchable text layer changed. The visible scan is unchanged.');
  // A one-line paragraph, and a text box as wide as its text, get longer along their line. They wrap only
  // where the text of the page ends on that side or where something else stands on the line.
  const growth = growthFor(model, all, p, args);
  const tier1 = p ? await sameFontPlan(doc.pdf, index, model, p, args, growth) : null;
  if (tier1) {
    const done = (op: OpResult, paragraphId: string | undefined): TextCommitResult => ({
      ...op,
      tier: 1,
      notices,
      overlap: false,
      paragraphId,
      lineCount: p!.lines.length,
      elapsedMs: performance.now() - start,
    });
    if (!tier1.length) return done(ctx.result(args.docId, []), p?.id);
    let rewritten: string[] = [];
    let op: OpResult | undefined;
    try {
      op = ctx.mutate(args.docId, 'Edit paragraph', [args.pageId], (pdf) => {
        rewritten = replaceAll(pdf, index, tier1);
      });
    } catch {
      // The trial on a copy passed and the page itself refused: the journal has put the page back, and the
      // paragraph is typeset again below.
    }
    if (op) {
      // The paragraph that now holds the rewritten run (its id changes with the run it starts with).
      const now = paragraphs(doc.pdf, index, interpretPage(doc.pdf, index));
      const holder = now.find((q) =>
        q.lines.some((line) => line.runs.some((r) => rewritten.includes(r.id))),
      );
      return done(op, holder?.id);
    }
  }
  if (p) validateTier2(model, p);
  const reflowState = p
    ? getTextReflowState(model, idsFor(p))
    : { clip: '', renderMode: 0 as const };
  const alignment = args.alignment ?? p?.alignment;
  const anchor = growthAnchor(alignment, p?.direction ?? 'ltr');
  const frame = growth && growthBox(growth, anchor);
  const layout = await layoutParagraph(
    doc.pdf,
    model,
    p ? adjustedParagraph(p) : undefined,
    args,
    frame && { left: frame.left, width: frame.width, alignment: anchor },
  );
  notices.push(...layout.notices);
  // Still along its line: the stored box hugs the text and goes on growing. Once a line had to be broken
  // at the frame, the paragraph keeps that width like any paragraph of several lines.
  const grown = Boolean(growth) && !layout.wrapped;
  // the height of the letters of each font the text is now set in (see lettersOnText)
  const heights: LetterHeights = new Map();
  for (const line of layout.lines)
    for (const run of line.runs)
      if (!heights.has(run.font.program))
        heights.set(run.font.program, await letterHeights(run.font.program));
  const overlap = overlapWarning(model, p, layout, args, grown, heights);
  if (overlap)
    notices.push(
      'The text now reaches into what is below it, or past its box. Make the box wider or the text smaller.',
    );
  const tag = p?.boxTag ?? `GarnetTextBox_${randomHex(32)}`;
  const ids = p ? paragraphRuns(p).map((r) => r.id) : [];
  const scratch = scratchPage(doc.pdf, index);
  try {
    if (ids.length) removeParagraph(scratch, 0, mapRuns(model, interpretPage(scratch, 0), ids));
  } finally {
    scratch.destroy();
  }
  // Coverage, shaping, clip compatibility and deletion have all been validated.
  // Embed the prepared glyphs once. The operation journal rolls back any write failure.
  const result = ctx.mutate(
    args.docId,
    p ? 'Edit paragraph' : 'Add text box',
    [args.pageId],
    (pdf) => {
      if (ids.length) removeParagraph(pdf, index, ids);
      appendLayout(pdf, index, model, layout, tag, reflowState.renderMode, reflowState.clip);
      // The private tag identifies owned boxes even after save/reopen. Store dimensions separately
      // from ink bounds so a short line never silently shrinks a fixed-width frame.
      const page = pdf.findPage(index),
        meta = page.get('GarnetTextBoxes');
      const boxes = meta.isNull() ? pdf.newDictionary() : meta;
      const b = p ? paragraphBounds(p) : args.box!.bbox;
      // Where the text stood before it was first edited: its lines there keep their place among the text
      // around them when the page is read again (see rowsWithOwnLines in paragraphs.ts). Kept from the first
      // edit on; a box that is added to the page stood nowhere.
      const stood = p
        ? ((p.boxTag
            ? stoodPlaces(pdf, index, layoutBasis(model).turn).get(p.boxTag)
            : undefined) ?? paragraphBounds(p))
        : undefined;
      const [left, right] = !growth
        ? [b[0], b[0] + layout.width]
        : grown && layout.lines.length
          ? layout.ink
          : [layout.left, layout.left + layout.width];
      boxes.put(
        tag,
        pdf.newString(
          JSON.stringify({
            turn: layoutBasis(model).turn || undefined,
            bbox: [
              left,
              b[1],
              right,
              Math.max(
                b[3],
                (layout.lines.at(-1)?.baseline ?? b[3]) +
                  (args.style?.size ?? p?.dominantStyle.size ?? 12) * 0.3,
              ),
            ],
            stood,
            leading: layout.leading,
            hangingIndent: p?.hangingIndent,
            numberStop: layout.numberStop,
            alignment: growth ? anchor : (alignment ?? 'left'),
            text: plain,
            autoWidth: growth
              ? grown
              : (args.box?.autoWidth ?? (args.width === undefined && p?.autoWidth) ?? false),
          }),
        ),
      );
      page.put('GarnetTextBoxes', boxes);
    },
  );
  return {
    ...result,
    tier: 2,
    notices: [...new Set(notices)],
    overlap,
    paragraphId: tag,
    lineCount: layout.lines.length,
    elapsedMs: performance.now() - start,
  };
}
async function preview(
  ctx: EngineContext,
  args: PageArgs & { paragraphId: string; scale?: number },
): Promise<TextPreviewResult> {
  const start = performance.now(),
    { doc, index, model, all } = pageState(ctx, args),
    p = pick(all, args.paragraphId);
  if (p.readOnly) throw new Error(p.reason);
  fullScope(model, p);
  const scratch = scratchPage(doc.pdf, index);
  let png: ArrayBuffer, width: number, height: number;
  try {
    removeParagraph(
      scratch,
      0,
      mapRuns(
        model,
        interpretPage(scratch, 0),
        paragraphRuns(p).map((r) => r.id),
      ),
    );
    const page = scratch.loadPage(0),
      scale = Math.max(0.25, Math.min(4, args.scale ?? 1));
    try {
      const pix = page.toPixmap(
        mupdf.Matrix.scale(scale, scale),
        mupdf.ColorSpace.DeviceRGB,
        false,
        true,
      );
      try {
        png = Uint8Array.from(pix.asPNG()).buffer;
        width = pix.getWidth();
        height = pix.getHeight();
      } finally {
        pix.destroy();
      }
    } finally {
      page.destroy();
    }
  } finally {
    scratch.destroy();
  }
  const faces: TextPreviewResult['faces'] = [],
    notices: string[] = [];
  for (const key of new Set(paragraphRuns(p).map((r) => r.fontKey))) {
    const info = model.fonts[key],
      rs = paragraphRuns(p).filter((r) => r.fontKey === key);
    const value = rs.map((r) => r.actualText ?? r.text).join('');
    let font: Awaited<ReturnType<typeof previewFont>>;
    try {
      font = await previewFont(
        doc.pdf,
        info,
        value,
        { ...defaultStyle, ...p.dominantStyle, fontKey: key, bold: info.bold, italic: info.italic },
        index,
      );
    } catch {
      // Nothing to show this font with: the edit box falls back to a font of the computer. The text can
      // still be edited; applying it chooses a font for each script and says which.
      continue;
    }
    faces.push({
      fontKey: key,
      family: font.family,
      bytes: Uint8Array.from(font.program).buffer,
      bold: font.bold,
      italic: font.italic,
    });
    if (font.notice) notices.push(font.notice);
  }
  return {
    png: png!,
    width: width!,
    height: height!,
    faces,
    notices: [...new Set(notices)],
    elapsedMs: performance.now() - start,
    grow: growsAlongLine(p, {}) ? growthFrame(model, all, p) : undefined,
  };
}
export const namespace = 'text';
export const ops = {
  'text.paragraphs': (ctx: EngineContext, args: PageArgs): ParagraphsResult => {
    const { doc, model, all } = pageState(ctx, args);
    return {
      revision: doc.revision,
      paragraphs: [...all],
      fonts: Object.values(model.fonts),
      userToPage: model.userToPage,
      rotate: model.rotate,
      layoutToPage: concat(layoutBasis(model).layoutToUser, model.userToPage),
    };
  },
  'text.registerFonts': (_ctx: EngineContext, args: { fonts: SystemFontInput[] }) => ({
    registered: registerSystemFonts(args.fonts),
  }),
  'text.preview': plainly(preview),
  'text.commit': plainly(commit),
  'text.fonts': fontPlan,
  'text.room': (
    ctx: EngineContext,
    args: PageArgs & { bbox: Rect; size?: number },
  ): GrowthFrame => {
    const { model, all } = pageState(ctx, args);
    const bbox = transformRect(args.bbox, invert(concat(userFromLayout(model), model.userToPage)));
    const size = args.size ?? defaultStyle.size;
    return boxGrowthFrame(model, all, bbox[0], bbox[1] + size, size);
  },
  'text.transform': plainly(
    async (
      ctx: EngineContext,
      args: PageArgs & { paragraphIds: string[]; matrix: Matrix },
    ): Promise<OpResult> => {
      const { model, index, all } = pageState(ctx, args),
        ps = args.paragraphIds.map((id) => pick(all, id));
      // Host transforms use unrotated top-left coordinates. In the space the text is laid out in (the same
      // on most pages) the transform is `inLayout`: a change of width is a scale along the lines there.
      const hostToUser = userFromHost(model),
        hostToLayout = concat(hostToUser, invert(userFromLayout(model))),
        inLayout = concat(concat(invert(hostToLayout), args.matrix), hostToLayout);
      const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;
      if (
        near(inLayout[1], 0) &&
        near(inLayout[2], 0) &&
        (!near(inLayout[0], 1) || !near(inLayout[3], 1))
      ) {
        if (ps.length !== 1) throw new Error('Resize one paragraph at a time.');
        const p = ps[0];
        return commit(ctx, {
          ...args,
          paragraphId: p.id,
          expectedRevision: ctx.get(args.docId).revision,
          spans: [{ text: p.text }],
          width: (paragraphBounds(p)[2] - paragraphBounds(p)[0]) * Math.abs(inLayout[0]),
        });
      }
      const matrix = concat(concat(invert(hostToUser), args.matrix), hostToUser);
      return ctx.mutate(args.docId, 'Move paragraph', [args.pageId], (pdf) => {
        transformObjects(
          pdf,
          index,
          ps.flatMap((p) => paragraphRuns(p).map((r) => r.id)),
          matrix,
          { allowShapedText: true },
        );
        const boxes = pdf.findPage(index).get('GarnetTextBoxes');
        for (const p of ps) {
          if (!p.boxTag || boxes.isNull()) continue;
          const stored = boxes.get(p.boxTag);
          if (!stored.isString()) continue;
          const meta = JSON.parse(stored.asString());
          meta.bbox = transformRect(paragraphBounds(p), inLayout);
          boxes.put(p.boxTag, pdf.newString(JSON.stringify(meta)));
        }
      });
    },
  ),
  'text.delete': plainly(
    (ctx: EngineContext, args: PageArgs & { paragraphIds: string[] }): OpResult => {
      const { model, index, all } = pageState(ctx, args),
        ps = args.paragraphIds.map((id) => pick(all, id));
      ps.forEach((p) => fullScope(model, p));
      return ctx.mutate(args.docId, 'Delete paragraph', [args.pageId], (pdf) =>
        removeParagraph(
          pdf,
          index,
          ps.flatMap((p) => paragraphRuns(p).map((r) => r.id)),
        ),
      );
    },
  ),
};
