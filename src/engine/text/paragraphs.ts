import {
  concat,
  flattenObjects,
  invert,
  point,
  transformRect,
  type Matrix,
  type PageModel,
  type PageObject,
  type PathObj,
  type Point,
  type RGB,
  type Rect,
  type TextRun,
} from '@garnet/pdf-content';
import { hasSimulatedItalic } from './style';
import { layoutBasis } from './basis';

export type TextDirection = 'ltr' | 'rtl';
export type TextAlignment = 'left' | 'right' | 'centre' | 'justified';
export interface ParagraphLine {
  /** Page-space y of baselinePoint. Use layoutBaseline for typesetting. */
  baseline: number;
  baselinePoint: Point;
  /** Baseline and box in unrotated, top-left-origin layout space. */
  layoutBaseline: number;
  layoutBBox: Rect;
  bbox: Rect;
  runs: TextRun[];
  text: string;
  direction: TextDirection;
  /**
   * The small raised or lowered marks of the line (a citation "[19]" or a footnote number after a word), by
   * the id of their run: how far, in layout units, each stands above the line's baseline (below when
   * negative). They belong to the word before them and go where it goes when the text is set again.
   */
  rises?: Record<string, number>;
}
export interface ParagraphStyle {
  fontKey: string;
  family?: string;
  size: number;
  color: RGB;
  bold: boolean;
  italic: boolean;
  charSpacing: number;
}
export interface Paragraph {
  id: string;
  /** Rotated, top-left-origin page space. */
  bbox: Rect;
  /** Unrotated top-left geometry for paragraph reflow. */
  layoutBBox: Rect;
  layoutToPage: Matrix;
  lines: ParagraphLine[];
  direction: TextDirection;
  alignment: TextAlignment;
  leading: number;
  dominantStyle: ParagraphStyle;
  text: string;
  readOnly: boolean;
  reason?: string;
  /** Some of its lines run at an angle or from top to bottom (see `tilted` below): they do not read level. */
  turned?: boolean;
  invisible: boolean;
  boxTag?: string;
  autoWidth?: boolean;
  /** Continuation-line inset, measured from an existing list's first line. */
  hangingIndent?: number;
  /**
   * Where the text after the number of a heading or list item begins ("2." at the margin, "Method" at a
   * tab), measured in layout units from the paragraph's left edge. The distance after the number is wider
   * than a space, and the text keeps its start when it is set again.
   */
  numberStop?: number;
}

/** A number of a heading or list item ("2.", "(a)", "iv)"), not a bullet sign. */
export const isNumberMarker = (token: string): boolean =>
  listMarker.test(token) && !bulletMarker.test(token);

/**
 * The run whose style most of the line is written in. Runs are counted together by font, size and
 * colour: after a rewrite every glyph is its own run, and the longest single run would be the first
 * glyph, often a bullet or a large capital in another font.
 */
function dominantRun(runs: TextRun[]): TextRun {
  const groups = new Map<string, { run: TextRun; glyphs: number }>();
  for (const run of runs) {
    const colour = (run.fill ?? [0, 0, 0]).map((c) => Math.round(c * 255)).join(',');
    const key = `${run.fontKey}|${Math.round(drawnSize(run) * 100)}|${colour}`;
    const group = groups.get(key);
    if (group) group.glyphs += run.glyphs.length;
    else groups.set(key, { run, glyphs: run.glyphs.length });
  }
  let best: { run: TextRun; glyphs: number } | undefined;
  for (const group of groups.values()) if (!best || group.glyphs > best.glyphs) best = group;
  return best ? best.run : runs[0];
}

const arabic = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufeff]/u;
const latin = /[\p{L}\p{N}]/u;
const alef = /^[اأإآ]$/u;
const union = (a: Rect, b: Rect): Rect => [
  Math.min(a[0], b[0]),
  Math.min(a[1], b[1]),
  Math.max(a[2], b[2]),
  Math.max(a[3], b[3]),
];
const width = (b: Rect) => b[2] - b[0];
const overlap = (a: Rect, b: Rect) => Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
function firstStrong(text: string): TextDirection {
  for (const c of text) {
    if (arabic.test(c)) return 'rtl';
    if (latin.test(c)) return 'ltr';
  }
  return 'ltr';
}
interface Cluster {
  text: string;
  x: number;
  span?: string;
  run: TextRun;
}
/** A piece of a line in reading order, with the run it is drawn in: the Word export reads each piece's look. */
export interface LinePiece {
  text: string;
  run: TextRun;
}
/** PDF glyphs are often painted in visual order; reconstruct RTL clusters and LTR islands. */
function logicalRTLPieces(runs: TextRun[]): LinePiece[] {
  const glyphs = runs.flatMap((run) => run.glyphs.map((g) => ({ glyph: g, run })));
  const clusters: Cluster[] = [];
  const seenSpans = new Set<string>();
  for (let i = 0; i < glyphs.length; i++) {
    const { glyph, run } = glyphs[i];
    if (run.actualTextSpan) {
      if (!seenSpans.has(run.actualTextSpan)) {
        clusters.push({
          text: run.actualText ?? run.text,
          x: glyph.origin[0],
          span: run.actualTextSpan,
          run,
        });
        seenSpans.add(run.actualTextSpan);
      }
      continue;
    }
    const next = glyphs[i + 1];
    // LibreOffice emits lam-alef as a zero-advance alef followed by the lam
    // at the same origin. Treat them as one glyph cluster before reordering.
    if (
      alef.test(glyph.unicode) &&
      Math.abs(glyph.advance) < 0.01 &&
      next?.glyph.unicode === 'ل' &&
      Math.abs(next.glyph.origin[0] - glyph.origin[0]) < 0.11
    ) {
      clusters.push({ text: `ل${glyph.unicode}`, x: glyph.origin[0], run });
      i++;
      continue;
    }
    if (
      clusters.length &&
      Math.abs(glyph.advance) < 0.01 &&
      Math.abs(clusters[clusters.length - 1].x - glyph.origin[0]) < 0.11
    ) {
      clusters[clusters.length - 1].text += glyph.unicode;
    } else clusters.push({ text: glyph.unicode, x: glyph.origin[0], run });
  }
  // Descending position is RTL reading order. Equal positions keep source order.
  clusters.sort((a, b) => b.x - a.x);
  const kind = clusters.map((c) => (arabic.test(c.text) ? 'R' : latin.test(c.text) ? 'L' : null));
  // Numbers set apart by spaces read from right to left, each number from left to right: "الهاتف 0100 000 0000"
  // shows as "0000 000 0100 الهاتف". A space between two numbers splits the island, unless a Latin word stands
  // in the same stretch between Arabic letters (then the numbers belong to it, as in "Ltd 2026").
  const strong = [...kind];
  const numbersOnly = (from: number, to: number) => {
    let a = from;
    while (a > 0 && strong[a - 1] !== 'R') a--;
    let b = to;
    while (b < strong.length && strong[b] !== 'R') b++;
    return clusters.slice(a, b).every((c) => !/\p{L}/u.test(c.text));
  };
  // Neutrals within an LTR island, including the hyphens and slashes in dates,
  // should retain the island's LTR order.
  for (let i = 0; i < kind.length;) {
    if (kind[i]) {
      i++;
      continue;
    }
    let end = i;
    while (end < kind.length && !kind[end]) end++;
    const between = i > 0 && end < kind.length && kind[i - 1] === 'L' && kind[end] === 'L';
    const spaced = clusters.slice(i, end).some((c) => /\s/u.test(c.text));
    const assigned = between && !(spaced && numbersOnly(i, end)) ? 'L' : 'R';
    kind.fill(assigned, i, end);
    i = end;
  }
  for (let i = 0; i < kind.length;) {
    let end = i + 1;
    while (end < kind.length && kind[end] === kind[i]) end++;
    if (kind[i] === 'L') clusters.splice(i, end - i, ...clusters.slice(i, end).reverse());
    i = end;
  }
  return clusters.map((c) => ({ text: c.text, run: c.run }));
}
function logicalRTL(runs: TextRun[]): string {
  return logicalRTLPieces(runs)
    .map((piece) => piece.text)
    .join('');
}

/**
 * The text of a line in reading order, piece by piece. Joined, the pieces are the line's text (see
 * `logicalLine`); each keeps the run it comes from, so its font, size and colour can be read.
 */
export function linePieces(runs: TextRun[], dir: TextDirection, spaceAfter?: TextRun): LinePiece[] {
  // Our own spans are written in logical order with per-span ActualText.
  // Geometry reordering would reverse whole script/style spans a second time.
  if (
    runs.every(
      (r) => r.actualTextSpan && r.markedContent?.some((t) => t.startsWith('GarnetTextBox_')),
    )
  ) {
    const seen = new Set<string>();
    const pieces: LinePiece[] = [];
    for (const r of [...runs].sort((a, b) => a.z - b.z)) {
      if (seen.has(r.actualTextSpan!)) continue;
      seen.add(r.actualTextSpan!);
      const text = r.actualText ?? r.text;
      if (text) pieces.push({ text, run: r });
    }
    return pieces;
  }
  if (dir === 'rtl') return logicalRTLPieces(runs);
  const seen = new Set<string>();
  const pieces: LinePiece[] = [];
  let text = '';
  // `spaceAfter`: the number of a heading or list item, put at a distance from its text without a space
  // letter. The distance is read as the space it stands for: "1. Introduction", not "1.Introduction".
  let space: TextRun | undefined;
  for (const run of runs) {
    let piece = run.actualText ?? run.text;
    if (run.actualTextSpan) {
      if (seen.has(run.actualTextSpan)) piece = '';
      else seen.add(run.actualTextSpan);
    }
    if (space && piece && !/\s$/u.test(text) && !/^\s/u.test(piece)) {
      pieces.push({ text: ' ', run: space });
      text += ' ';
    }
    if (piece) {
      space = undefined;
      pieces.push({ text: piece, run });
    }
    text += piece;
    if (run === spaceAfter) space = run;
  }
  return pieces;
}

function logicalLine(runs: TextRun[], dir: TextDirection, spaceAfter?: TextRun): string {
  return linePieces(runs, dir, spaceAfter)
    .map((piece) => piece.text)
    .join('');
}

function lineDirection(runs: TextRun[]): TextDirection {
  // The rightmost run gives the first strong character in a mixed RTL line.
  const rightmost = [...runs].sort((a, b) => b.pageBBox[2] - a.pageBBox[2]);
  for (const run of rightmost) {
    for (const c of run.actualText ?? run.text) {
      if (arabic.test(c)) return 'rtl';
      if (latin.test(c)) return 'ltr';
    }
  }
  return 'ltr';
}

/**
 * Sizes on the page, not the numbers in the operators. A run's `size` and `leading` are in text space; many
 * files write `Tf 1` with a 12x text matrix or draw the page under a 0.75 scale, so those numbers can be 1
 * or 16 for 12-point text. Everything here compares against distances on the page.
 */
const drawnSize = (run: TextRun): number => run.userSize;
const drawnLeading = (run: TextRun): number =>
  run.leading > 0 ? run.leading * run.userScale[1] : 0;

/** First index whose value is not below `value` in an ascending list. */
function lowerBound(values: number[], value: number): number {
  let low = 0,
    high = values.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (values[mid] < value) low = mid + 1;
    else high = mid;
  }
  return low;
}

/**
 * Stroked paths by the x position of their left and right edges, so "is there a ruling line between these two
 * runs" looks only at paths near that x. Scanning every path for every gap froze text editing on drawings
 * with tens of thousands of paths.
 */
function rulingIndex(paths: PathObj[]): (a: TextRun, b: TextRun) => boolean {
  const edges: { x: number; path: PathObj }[] = [];
  for (const path of paths) {
    if (!path.paint.stroke) continue;
    if (Number.isFinite(path.pageBBox[0])) edges.push({ x: path.pageBBox[0], path });
    if (Number.isFinite(path.pageBBox[2])) edges.push({ x: path.pageBBox[2], path });
  }
  edges.sort((p, q) => p.x - q.x);
  const xs = edges.map((e) => e.x);
  return (a, b) => {
    const x = (a.pageBBox[2] + b.pageBBox[0]) / 2;
    const y = (Math.max(a.pageBBox[1], b.pageBBox[1]) + Math.min(a.pageBBox[3], b.pageBBox[3])) / 2;
    if (!Number.isFinite(x)) return false;
    for (let i = lowerBound(xs, x - 1.5); i < edges.length && edges[i].x < x + 1.5; i++) {
      const p = edges[i].path.pageBBox;
      if (
        (Math.abs(p[0] - x) < 1.5 || Math.abs(p[2] - x) < 1.5) &&
        p[1] <= y &&
        p[3] >= y &&
        p[3] - p[1] > Math.min(drawnSize(a), drawnSize(b)) * 0.8
      )
        return true;
    }
    return false;
  };
}

function classifyAlignment(lines: ParagraphLine[], direction: TextDirection): TextAlignment {
  if (lines.length === 1) return direction === 'rtl' ? 'right' : 'left';
  const left = lines.map((l) => l.bbox[0]);
  const right = lines.map((l) => l.bbox[2]);
  const centre = lines.map((l) => (l.bbox[0] + l.bbox[2]) / 2);
  const spread = (values: number[]) => Math.max(...values) - Math.min(...values);
  const tolerance = Math.max(2, drawnSize(lines[0].runs[0]) * 0.3);
  if (spread(left) <= tolerance && spread(right) <= tolerance) return 'justified';
  // Lines that start at exactly the same place are not centred, however alike their lengths: two lines of
  // nearly one length were read as centred, and the first one moved when the paragraph was edited.
  const start = direction === 'rtl' ? right : left;
  if (spread(start) <= 0.5) return direction === 'rtl' ? 'right' : 'left';
  if (spread(centre) <= tolerance) return 'centre';
  if (spread(right) <= tolerance && direction === 'rtl') return 'right';
  if (spread(left) <= tolerance) return 'left';
  return direction === 'rtl' ? 'right' : 'left';
}

/** The first run of a line that is a word, not a mark beside one (see attachMarks). */
const wordRun = (line: ParagraphLine): TextRun =>
  line.runs.find((run) => line.rises?.[run.id] === undefined) ?? line.runs[0];

/**
 * The line spacing a line below is looked for at: the leading the file set, up to two and a half times the
 * size of the letters. A form set 190 points of leading under 12-point letters and placed every line by
 * itself: a line 250 points further down was taken into the paragraph above, and when that paragraph was
 * set again its lines were spread evenly over the whole distance, onto the text between them.
 */
const joinLeading = (run: TextRun): number =>
  Math.min(drawnLeading(run) || drawnSize(run) * 1.2, drawnSize(run) * 2.5);

function canJoin(prev: ParagraphLine, next: ParagraphLine): boolean {
  const size = drawnSize(wordRun(prev));
  if (Math.abs(drawnSize(wordRun(next)) - size) > size * 0.15) return false;
  if (prev.direction !== next.direction) return false;
  const delta = next.baseline - prev.baseline;
  const lead = joinLeading(wordRun(prev));
  if (delta <= size * 0.3 || delta > lead * 1.6) return false;
  if (overlap(prev.bbox, next.bbox) < Math.min(width(prev.bbox), width(next.bbox)) * 0.25)
    return false;
  const primary =
    prev.direction === 'rtl'
      ? Math.abs(prev.bbox[2] - next.bbox[2])
      : Math.abs(prev.bbox[0] - next.bbox[0]);
  // A list bullet can protrude by about one em without splitting the body.
  const listStart = /^(?:[•◦▪‣*-]|\d+[.)])\s/u.test(prev.text);
  if (primary > size * (listStart ? 2 : 1.2)) return false;
  return true;
}

/** The private tag of a text box written by this application, when the run belongs to one. */
const boxTagOf = (run: TextRun): string | undefined =>
  run.markedContent?.find((tag) => tag.startsWith('GarnetTextBox'));

/**
 * Runs that share a baseline, in the order their baselines are met. Expects runs sorted by baseline. The
 * small marks next to the words of a row join that row (see attachMarks).
 */
function baselineRowsOf(runs: TextRun[], userToPage: Matrix): TextRun[][] {
  const baselineRows: TextRun[][] = [];
  // Baseline of each row's first run. Runs arrive sorted by baseline, so this list ascends and only its tail
  // (rows within 0.3 of the run's size) can match; the first match wins, as a scan from the start would find.
  const rowBaselines: number[] = [];
  let ascending = true;
  for (const run of runs) {
    const baseline = run.glyphs[0] ? point(run.glyphs[0].origin, userToPage)[1] : run.pageBBox[3];
    const from = ascending ? lowerBound(rowBaselines, baseline - drawnSize(run) * 0.3) : 0;
    let row: TextRun[] | undefined;
    for (let k = from; k < baselineRows.length; k++) {
      if (
        Math.abs(baseline - rowBaselines[k]) <=
        Math.min(drawnSize(run), drawnSize(baselineRows[k][0])) * 0.3
      ) {
        row = baselineRows[k];
        break;
      }
    }
    if (row) row.push(run);
    else {
      if (rowBaselines.length && !(baseline >= rowBaselines[rowBaselines.length - 1]))
        ascending = false;
      baselineRows.push([run]);
      rowBaselines.push(baseline);
    }
  }
  return attachMarks(baselineRows, (run) =>
    run.glyphs[0] ? point(run.glyphs[0].origin, userToPage)[1] : run.pageBBox[3],
  );
}

/** What a mark next to a word can say: a number, a letter or three, a sign ("[19]", "1,2", "*", "th", "TM"). */
const markText = /^[[(]?[\p{N}\p{L}*\u2020\u2021\u00a7\u00b6#,.\-\u2013\u2212+=]{0,6}[\])]?$/u;
const isMarkText = (text: string): boolean =>
  text.length > 0 && markText.test(text) && (text.match(/\p{L}/gu)?.length ?? 0) <= 3;

/**
 * Small marks raised or lowered next to a word (a citation "[19]", a footnote number, an exponent) have a
 * baseline of their own, too far from the word's to share its row. Read as a row of their own they were a
 * paragraph of their own: when the text they belong to was set again they stayed where they were, and stood
 * on other words. A mark joins the row of the word it follows when it is smaller than the text of that row,
 * stands at most 0.7 of the text's size above its baseline (or 0.4 below it), touches the word and lies on
 * no letter of the row. A mark at the start of a line (the number of a footnote) is left where it is.
 */
function attachMarks(rows: TextRun[][], baselineOf: (run: TextRun) => number): TextRun[][] {
  if (rows.length < 2) return rows;
  // what a mark is measured against: the size and the baseline of most of the letters of a row
  const info = rows.map((row) => {
    const main = dominantRun(row);
    return { row, size: drawnSize(main), baseline: baselineOf(main) };
  });
  const order = info
    .filter((r) => r.size > 0 && Number.isFinite(r.baseline))
    .sort((a, b) => a.baseline - b.baseline);
  const baselines = order.map((r) => r.baseline);
  const attached = new Set<TextRun>();
  let changed = false;
  const tryAttach = (from: (typeof info)[number], run: TextRun) => {
    const text = (run.actualText ?? run.text).trim(),
      size = drawnSize(run),
      base = baselineOf(run);
    if (!(size > 0) || !Number.isFinite(base) || !isMarkText(text)) return;
    const box = run.pageBBox;
    // rows whose text is at least 1/0.85 of the mark's size, within 0.4 (below) to 0.7 (above) of that size
    let best: { target: (typeof info)[number]; score: number } | undefined;
    for (let k = lowerBound(baselines, base - size * 4 * 0.4); k < order.length; k++) {
      const target = order[k];
      if (target.baseline > base + size * 4 * 0.7) break;
      if (target === from || size > target.size * 0.85) continue;
      const above = target.baseline - base;
      if (!(above > 0 ? above <= target.size * 0.7 : -above <= target.size * 0.4) || above === 0)
        continue;
      const S = target.size;
      const rtl = lineDirection(target.row) === 'rtl';
      // the word it follows: before it in reading order, touching it
      const follows = target.row.some((word) => {
        if (word === run) return false;
        const gap = rtl ? word.pageBBox[0] - box[2] : box[0] - word.pageBBox[2];
        const beyond = rtl ? box[0] < word.pageBBox[0] : box[2] > word.pageBBox[2];
        return beyond && gap >= -S * 0.3 && gap <= S * 0.5;
      });
      if (!follows) continue;
      // a mark stands beside the letters of its row, not on them
      const onLetters = target.row.some(
        (word) =>
          word !== run &&
          Math.min(box[2], word.pageBBox[2]) - Math.max(box[0], word.pageBBox[0]) > S * 0.3,
      );
      if (onLetters) continue;
      // raised marks first (they are the usual kind), then the nearest
      const score = Math.abs(above) / S + (above > 0 ? 0 : 1);
      if (!best || score < best.score) best = { target, score };
    }
    if (!best) return;
    from.row.splice(from.row.indexOf(run), 1);
    best.target.row.push(run);
    attached.add(run);
    changed = true;
  };
  // A chain of marks ("[", "19", "]") joins one after the other: from the left for text that reads from the
  // left, and from the right for text that reads from the right.
  for (const pass of [1, -1])
    for (const from of info) {
      const candidates = from.row
        .filter((run) => !attached.has(run))
        .sort((a, b) => (a.pageBBox[0] - b.pageBBox[0]) * pass);
      for (const run of candidates) tryAttach(from, run);
    }
  return changed ? rows.filter((row) => row.length) : rows;
}

/**
 * Where the text of each box of ours stood before it was first edited, in layout space, by the tag of the
 * box: the page records it with the box (see the text operations).
 */
export type StoodPlaces = ReadonlyMap<string, Rect>;
/**
 * The rows of the text on a page (see detectLayoutParagraphs), with the lines of our boxes that stand where
 * the text they were made from stood: such a line makes and joins rows as that text did, and takes its
 * place between the texts on its two sides. A line the longer text wrapped onto stands where nothing of the
 * box stood, and is read by itself: its baseline took text of the page into a row of its own and cut a line
 * in two ("Gender" and ":"), and the text it ran onto was cut up at its words. So is a line that lies on text
 * of its row, and a box that was added to the page (it stood nowhere before).
 */
function rowsWithOwnLines(
  runs: TextRun[],
  userToPage: Matrix,
  stood: StoodPlaces | undefined,
): TextRun[][] {
  const baselineOf = (run: TextRun) =>
    run.glyphs[0] ? point(run.glyphs[0].origin, userToPage)[1] : run.pageBBox[3];
  const rows = baselineRowsOf(
    runs.filter((run) => {
      const tag = boxTagOf(run);
      if (!tag) return true;
      const place = stood?.get(tag);
      if (!place) return false;
      // on the lines where its text stood: from the top of that text to its bottom
      const baseline = baselineOf(run);
      return (
        baseline >= place[1] - drawnSize(run) * 0.3 && baseline <= place[3] + drawnSize(run) * 0.3
      );
    }),
    userToPage,
  );
  if (!stood?.size) return rows;
  return rows.map((row) => {
    const page = row.filter((run) => !boxTagOf(run));
    if (page.length === row.length) return row;
    const boxes = new Map<string, TextRun[]>();
    for (const run of row) {
      const tag = boxTagOf(run);
      if (tag) boxes.set(tag, [...(boxes.get(tag) ?? []), run]);
    }
    const kept = [...page];
    for (const own of boxes.values()) {
      const left = Math.min(...own.map((run) => run.pageBBox[0])),
        right = Math.max(...own.map((run) => run.pageBBox[2]));
      if (!page.some((run) => left < run.pageBBox[2] - 0.5 && right > run.pageBBox[0] + 0.5))
        kept.push(...own);
    }
    return kept;
  });
}

// Bullets as documents draw them: the dot and its relatives, and the private signs that Word and
// LibreOffice take from their symbol fonts.
const bulletSigns = '•◦▪‣●○■□▸►▶◆◇✓✔➢➤\u2043\u2219\uf0b7\uf0a7\uf0d8\uf076\uf0fc';
/** A list marker standing by itself: a bullet, a dash, or a number or letter with a dot or bracket. */
const listMarker = new RegExp(
  `^(?:[${bulletSigns}*\\-–—]|\\(?(?:\\d{1,3}|[a-zA-Z]|[ivxlcIVXLC]{2,5})[.)])$`,
  'u',
);
/** A marker that is a sign, not a number: it says nothing by itself and stays out of the text. */
const bulletMarker = new RegExp(`^[${bulletSigns}*\\-–—]$`, 'u');
/** A line that opens with a bullet sign, with or without a space after it. */
const opensWithBullet = new RegExp(`^\\s*[${bulletSigns}]`, 'u');
/**
 * The runs at the reading start of a row that are a list marker standing apart from its text: a bullet or a
 * number at the margin with the text at a tab stop. Returns how many runs the marker takes (0 when there is
 * none). `row` is in reading order.
 */
function detachedMarker(row: TextRun[], rtl: boolean): number {
  let reach = rtl ? row[0].pageBBox[0] : row[0].pageBBox[2];
  let text = '';
  for (let i = 0; i < row.length - 1; i++) {
    text += row[i].actualText ?? row[i].text;
    if (text.trim().length > 6) return 0;
    reach = rtl ? Math.min(reach, row[i].pageBBox[0]) : Math.max(reach, row[i].pageBBox[2]);
    const next = row[i + 1];
    const gap = rtl ? reach - next.pageBBox[2] : next.pageBBox[0] - reach;
    if (gap < Math.min(drawnSize(row[i]), drawnSize(next)) * 0.4) continue;
    const marker = text.trim();
    if (!listMarker.test(marker)) return 0;
    // a minus sign in front of a number is not a list
    const body = (next.actualText ?? next.text).trim();
    if (/^[-–—*]$/u.test(marker) && /^[\d.,(]/u.test(body)) return 0;
    return i + 1;
  }
  return 0;
}
/**
 * True when the marker at the reading start of a row is a bullet: a sign that says nothing by itself. A
 * bullet becomes a line of its own, so it stays out of the text that is edited. A number does not: "1."
 * belongs to "1. Introduction" and is edited with it. Its line only starts a paragraph of its own.
 */
const isBullet = (row: TextRun[], runs: number): boolean =>
  bulletMarker.test(
    row
      .slice(0, runs)
      .map((run) => run.actualText ?? run.text)
      .join('')
      .trim(),
  );

/** How most of a line is written: what separates a heading from the text under it. */
interface LineLook {
  bold: boolean;
  size: number;
  color: RGB;
}
const heavyName = /bold|black|heavy|demi/i;
const colourGap = (a: RGB, b: RGB) =>
  Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
const sizeGap = (a: number, b: number) => Math.abs(a - b) / Math.max(a, b, 0.01);
const sameLook = (a: LineLook | undefined, b: LineLook | undefined) =>
  !a ||
  !b ||
  (a.bold === b.bold && sizeGap(a.size, b.size) <= 0.06 && colourGap(a.color, b.color) <= 0.25);
/** The look most letters of the line have; nothing for a line of spaces, which has no look of its own. */
function lookOfLine(model: PageModel, line: ParagraphLine): LineLook | undefined {
  const looks: { look: LineLook; letters: number }[] = [];
  for (const run of line.runs) {
    // Spaces are often drawn in whatever font came before them; only letters show the style.
    let letters = 0;
    for (const glyph of run.glyphs) if (glyph.unicode.trim()) letters++;
    if (!letters) continue;
    const font = model.fonts[run.fontKey];
    const look: LineLook = {
      bold: Boolean(font?.bold) || heavyName.test(font?.baseName ?? ''),
      size: drawnSize(run),
      color: run.fill ?? [0, 0, 0],
    };
    const known = looks.find((entry) => sameLook(entry.look, look));
    if (known) known.letters += letters;
    else looks.push({ look, letters });
  }
  let best = looks[0];
  for (const entry of looks) if (entry.letters > best.letters) best = entry;
  return best?.look;
}

/** How many of size, weight and colour change between two lines. */
function lookChanges(a: LineLook | undefined, b: LineLook | undefined): number {
  if (!a || !b) return 0;
  return (
    Number(a.bold !== b.bold) +
    Number(colourGap(a.color, b.color) > 0.25) +
    Number(sizeGap(a.size, b.size) > 0.06)
  );
}
/** True when a distance between two baselines is not the line spacing it is compared with. */
const unevenStep = (step: number, leading: number) => Math.abs(step - leading) > leading * 0.12;

/**
 * A heading and the text under it are two paragraphs, also when they sit as close as two lines of one
 * paragraph (tight leading, a heading only a little larger than the text, boxes that overlap). The look of a
 * line is that of most of its letters. One sign alone does not make a heading: a label in bold above an
 * address, or a phrase in colour that fills a line, belongs to its paragraph. Two signs together do: size,
 * weight, colour, and a distance to the next line that is not the paragraph's own line spacing.
 */
function startsNewBlock(
  paragraph: Paragraph,
  prev: ParagraphLine,
  next: ParagraphLine,
  lookOf: (line: ParagraphLine) => LineLook | undefined,
): boolean {
  // A line much further down than the lines of the paragraph are from each other starts a block of its own,
  // whatever it looks like: lines 12 points apart do not go on 40 points lower.
  if (paragraph.lines.length > 1 && next.baseline - prev.baseline > paragraph.leading * 1.6)
    return true;
  const changes = lookChanges(lookOf(prev), lookOf(next));
  if (!changes) return false;
  if (changes > 1) return true;
  // With one line so far the line spacing is not known yet: headingCut looks again at the end.
  return paragraph.lines.length > 1 && unevenStep(next.baseline - prev.baseline, paragraph.leading);
}

/**
 * Where a finished paragraph has to be cut: the look changes in one way between two lines, and the distance
 * between them is not the line spacing of the lines that follow in the new look. Returns the index of the
 * first line of the second part, or 0.
 */
function headingCut(
  lines: ParagraphLine[],
  lookOf: (line: ParagraphLine) => LineLook | undefined,
): number {
  for (let i = 1; i < lines.length - 1; i++) {
    const look = lookOf(lines[i]);
    if (lookChanges(lookOf(lines[i - 1]), look) !== 1) continue;
    let last = i;
    while (last + 1 < lines.length && sameLook(lookOf(lines[last + 1]), look)) last++;
    if (last === i) continue;
    const leading = (lines[last].baseline - lines[i].baseline) / (last - i);
    if (leading > 0 && unevenStep(lines[i].baseline - lines[i - 1].baseline, leading)) return i;
  }
  return 0;
}

/**
 * One line cannot show how it is aligned, but the other lines of the page can. A line that starts where no
 * other line starts and ends where others end is right-aligned; one that shares neither edge and sits around
 * the middle of the page, or around the middle of other lines, is centred. One other line counts only when
 * it is a neighbour (within a line or two): far apart, two edges meet by chance. The answer decides which way
 * the line grows when words are added to it.
 */
function alignSingleLines(paragraphs: Paragraph[], pageWidth: number): void {
  const lines = paragraphs.flatMap((p) => p.lines);
  const tolerance = 1;
  const indexed = (pick: (line: ParagraphLine) => number) => {
    const entries = lines
      .map((line) => ({ value: pick(line), line }))
      .filter((entry) => Number.isFinite(entry.value))
      .sort((p, q) => p.value - q.value);
    const values = entries.map((entry) => entry.value);
    /** Other lines with this value: how many, and whether one of them is a neighbour. */
    return (line: ParagraphLine, value: number, within = tolerance) => {
      const height = line.bbox[3] - line.bbox[1];
      let count = 0,
        near = false;
      for (
        let i = lowerBound(values, value - within);
        i < entries.length && entries[i].value <= value + within;
        i++
      ) {
        const other = entries[i].line;
        if (other === line) continue;
        count++;
        const apart = Math.max(other.bbox[1] - line.bbox[3], line.bbox[1] - other.bbox[3], 0);
        if (apart <= height * 1.5) near = true;
        // enough to be sure; thousands of lines can share one margin
        if (count > 1 || near) break;
      }
      return { any: count > 0, sure: count > 1 || near };
    };
  };
  const leftEdges = indexed((l) => l.bbox[0]),
    rightEdges = indexed((l) => l.bbox[2]),
    centres = indexed((l) => (l.bbox[0] + l.bbox[2]) / 2);
  // The two edges of the page's text: where its lines start at the earliest and end at the latest.
  let textLeft = Infinity,
    textRight = -Infinity;
  for (const line of lines) {
    if (Number.isFinite(line.bbox[0])) textLeft = Math.min(textLeft, line.bbox[0]);
    if (Number.isFinite(line.bbox[2])) textRight = Math.max(textRight, line.bbox[2]);
  }
  const near = (a: number, b: number) => Math.abs(a - b) <= tolerance;
  for (const paragraph of paragraphs) {
    if (paragraph.lines.length !== 1) continue;
    const line = paragraph.lines[0];
    const [x0, , x1] = line.bbox;
    if (!Number.isFinite(x0) || !Number.isFinite(x1)) continue;
    const centre = (x0 + x1) / 2;
    const rtl = paragraph.direction === 'rtl';
    const start = rtl ? 'right' : 'left',
      end = rtl ? 'left' : 'right';
    // The start is looked for with twice the slack: on a scanned page that is a little askew, lines that
    // start under each other drift by a point a line, and their ends can meet by chance.
    const atStart = rtl ? rightEdges(line, x1, tolerance * 2) : leftEdges(line, x0, tolerance * 2),
      atEnd = rtl ? leftEdges(line, x0) : rightEdges(line, x1);
    // Any other line that starts at the same place settles it: text starts at its margin by default.
    if (atStart.any) paragraph.alignment = start;
    // Ends where others end: surely so with a neighbour or several lines, or at the very edge of the text.
    else if (atEnd.sure || (atEnd.any && (rtl ? near(x0, textLeft) : near(x1, textRight))))
      paragraph.alignment = end;
    else if (
      centres(line, centre).sure ||
      near(centre, pageWidth / 2) ||
      (lines.length > 1 && near(centre, (textLeft + textRight) / 2))
    )
      paragraph.alignment = 'centre';
    else paragraph.alignment = start;
  }
}

function detectLayoutParagraphs(model: PageModel, stood?: StoodPlaces): Paragraph[] {
  const all = flattenObjects(model.objects);
  const paths = all.filter((o): o is PathObj => o.kind === 'path');
  const textRuns = all.filter(
    (o): o is TextRun =>
      o.kind === 'text' && o.glyphs.length > 0 && (o.text.length > 0 || o.actualText !== undefined),
  );
  // Geometry order, not content-stream order: Chrome paints characters and columns interleaved.
  textRuns.sort((a, b) => {
    const ay = a.glyphs[0] ? point(a.glyphs[0].origin, model.userToPage)[1] : a.pageBBox[3];
    const by = b.glyphs[0] ? point(b.glyphs[0].origin, model.userToPage)[1] : b.pageBBox[3];
    return ay - by || a.pageBBox[0] - b.pageBBox[0];
  });
  // Text written by this application carries the private tag of its text box. A box is read by itself: its
  // lines never join other text or another box, wherever they sit. Without this, two boxes on one baseline
  // became one line, and a heading that had grown onto the text below it swallowed that text.
  const ownRuns = new Map<string, TextRun[]>();
  for (const run of textRuns) {
    const tag = boxTagOf(run);
    if (!tag) continue;
    if (ownRuns.has(tag)) ownRuns.get(tag)!.push(run);
    else ownRuns.set(tag, [run]);
  }
  // Rows of the page's own text, each with the lines of our boxes on its baseline that stand where their
  // text stood (see rowsWithOwnLines). Such a line still marks the start of a column, and it still stands
  // between the text on its two sides. Left out of the rows, an edited table cell no longer kept the cells
  // next to it apart, and text elsewhere on the page was grouped anew after every edit.
  const baselineRows = rowsWithOwnLines(textRuns, model.userToPage, stood);
  // A line of ours counts from where its text began to where it ended before it was edited: the columns are
  // where they were, however close the longer text has come to its neighbour, and a column start is made
  // where the page had none (a heading close to the text beside it split that text from a heading under it).
  const extentOf = (run: TextRun): [number, number] => {
    const tag = boxTagOf(run);
    const place = tag ? stood?.get(tag) : undefined;
    return place ? [place[0], place[2]] : [run.pageBBox[0], run.pageBBox[2]];
  };
  // Narrower gaps between two long stretches of text on a row, where columns of justified text are set closer than
  // two letter heights (see below).
  const narrow: { x: number; left: number; y: number; size: number }[] = [];
  const columnStarts = baselineRows.flatMap((row) => {
    const ordered = row
      .map((run) => ({ run, extent: extentOf(run) }))
      .sort((a, b) => a.extent[0] - b.extent[0]);
    let reach = ordered[0]?.extent[1] ?? 0;
    let from = ordered[0]?.extent[0] ?? 0;
    let waiting: typeof narrow = [];
    const settle = () => {
      for (const gap of waiting) if (reach - gap.x >= gap.size * 6) narrow.push(gap);
      waiting = [];
    };
    const starts = ordered.slice(1).flatMap(({ run, extent }) => {
      const separate = extent[0] - reach > drawnSize(run) * 2;
      if (separate) {
        settle();
        from = extent[0];
      } else if (extent[0] - reach > drawnSize(run) * 0.6 && reach - from >= drawnSize(run) * 6)
        waiting.push({ x: extent[0], left: reach, y: run.pageBBox[1], size: drawnSize(run) });
      reach = Math.max(reach, extent[1]);
      return separate ? [{ x: extent[0], y: run.pageBBox[1], size: drawnSize(run) }] : [];
    });
    settle();
    return starts;
  });
  // Two columns of justified text with a narrow gutter: the lines on both sides of the gap end and start at the same
  // two places, row after row. Such a gap is a column start when two rows near it have the same one. (The gaps between
  // the words of a line never line up so from one line to the next, and a number or a label is no long stretch of
  // text.) Without this the lines of the two columns were read as one line each, the columns interleaved.
  narrow.sort((p, q) => p.x - q.x);
  narrow.forEach((gap, i) => {
    let alike = 0;
    for (let k = i - 1; k >= 0 && gap.x - narrow[k].x <= gap.size * 0.25; k--)
      if (narrow[k].y !== gap.y && Math.abs(narrow[k].left - gap.left) <= gap.size * 0.25)
        alike += Math.abs(narrow[k].y - gap.y) <= gap.size * 4 ? 1 : 0;
    for (let k = i + 1; k < narrow.length && narrow[k].x - gap.x <= gap.size * 0.25; k++)
      if (narrow[k].y !== gap.y && Math.abs(narrow[k].left - gap.left) <= gap.size * 0.25)
        alike += Math.abs(narrow[k].y - gap.y) <= gap.size * 4 ? 1 : 0;
    if (alike >= 2) columnStarts.push({ x: gap.x, y: gap.y, size: gap.size });
  });
  // Column starts by x, so a run is compared only with the starts near its own left edge.
  const columnsByX = columnStarts.every((c) => Number.isFinite(c.x))
    ? [...columnStarts].sort((p, q) => p.x - q.x)
    : undefined;
  const columnXs = columnsByX?.map((c) => c.x) ?? [];
  const startsRepeatedColumn = (run: TextRun): boolean => {
    const matches = (c: { x: number; y: number; size: number }) =>
      Math.abs(c.x - run.pageBBox[0]) < Math.min(drawnSize(run), c.size) * 0.3 &&
      Math.abs(c.y - run.pageBBox[1]) < drawnSize(run) * 4 &&
      c.y !== run.pageBBox[1];
    if (!columnsByX || !Number.isFinite(run.pageBBox[0])) return columnStarts.some(matches);
    const reach = drawnSize(run) * 0.3;
    for (
      let i = lowerBound(columnXs, run.pageBBox[0] - reach);
      i < columnsByX.length && columnsByX[i].x <= run.pageBBox[0] + reach;
      i++
    )
      if (matches(columnsByX[i])) return true;
    return false;
  };
  const ruling = rulingIndex(paths);
  const lines: ParagraphLine[] = [];
  // List items: a marker that stands apart from its text is a line of its own and joins nothing; the text
  // after it, and a line that opens with a bullet, start a paragraph. Without this, the items of a list
  // were one paragraph, and editing one of them flowed the next one into its line.
  const markers = new Set<ParagraphLine>();
  const itemStarts = new Set<ParagraphLine>();
  // the start of the text after the number of a line that opens with one, by that line
  const numberStops = new Map<ParagraphLine, number>();
  const addLine = (group: TextRun[]) => {
    const bbox = group.map((r) => r.pageBBox).reduce(union);
    const baselineOf = (r: TextRun) =>
      r.glyphs[0] ? point(r.glyphs[0].origin, model.userToPage)[1] : r.pageBBox[3];
    // The baseline of a line is that of its words. Its marks (see attachMarks) stand above or below it:
    // smaller than most of its letters, and further off their baseline than a row takes in.
    const main = dominantRun(group),
      mainBaseline = baselineOf(main),
      mainSize = drawnSize(main);
    const marks = new Set(
      group.filter(
        (r) =>
          r !== main &&
          drawnSize(r) <= mainSize * 0.85 &&
          Math.abs(baselineOf(r) - mainBaseline) > Math.min(drawnSize(r), mainSize) * 0.3 &&
          isMarkText((r.actualText ?? r.text).trim()),
      ),
    );
    const words = group.filter((r) => !marks.has(r));
    const counted = words.length ? words : group;
    const baseline = counted.reduce((sum, r) => sum + baselineOf(r), 0) / counted.length;
    let rises: Record<string, number> | undefined;
    if (words.length)
      for (const r of group) if (marks.has(r)) (rises ??= {})[r.id] = baseline - baselineOf(r);
    const direction = lineDirection(group);
    lines.push({
      baseline,
      baselinePoint: [bbox[0], baseline],
      layoutBaseline: baseline,
      layoutBBox: [...bbox],
      bbox,
      runs: group,
      text: logicalLine(group, direction, numberEnd),
      direction,
      ...(rises ? { rises } : {}),
    });
    return lines[lines.length - 1];
  };
  // the last run of a number that stays in the line it numbers (see detachedMarker), while its row is read
  let numberEnd: TextRun | undefined;
  for (const all of baselineRows) {
    all.sort((a, b) => a.pageBBox[0] - b.pageBBox[0]);
    // the text of the page itself; the boxes of ours on this baseline are read by themselves further down
    const row = all.filter((run) => !boxTagOf(run));
    if (!row.length) continue;
    // The runs of a list marker that stands apart from its text, at the end the row is read from.
    const rtl = row.length > 1 && lineDirection(row) === 'rtl';
    const reading = rtl ? [...row].reverse() : row;
    const marked = row.length > 1 ? detachedMarker(reading, rtl) : 0;
    const marker = { runs: marked, bullet: marked > 0 && isBullet(reading, marked) };
    // only a bullet is cut off from its text; a number stays in the line it numbers
    const markerRuns = marker.bullet ? marker.runs : 0;
    numberEnd = marker.runs && !marker.bullet && !rtl ? row[marker.runs - 1] : undefined;
    const isMarker = (index: number) =>
      markerRuns > 0 && (rtl ? index >= row.length - markerRuns : index < markerRuns);
    const made: { line: ParagraphLine; marker: boolean }[] = [];
    let group: TextRun[] = [];
    let groupReach = -Infinity;
    let groupIsMarker = false;
    // the right edge of a box of ours that stands after the group so far, clear of it
    let boxBetween: number | undefined;
    const flush = () => {
      if (!group.length) return;
      made.push({ line: addLine(group), marker: groupIsMarker });
      group = [];
      groupReach = -Infinity;
    };
    let index = -1;
    for (const run of all) {
      if (boxTagOf(run)) {
        if (group.length && run.pageBBox[0] >= groupReach - 0.5)
          boxBetween = Math.max(boxBetween ?? -Infinity, run.pageBBox[2]);
        continue;
      }
      index++;
      if (group.length) {
        const prev = group[group.length - 1];
        const gap = run.pageBBox[0] - groupReach;
        if (
          gap > Math.min(drawnSize(prev), drawnSize(run)) * 2 ||
          (gap > 0 && ruling(prev, run)) ||
          (gap > 0 && startsRepeatedColumn(run)) ||
          (boxBetween !== undefined && run.pageBBox[0] >= boxBetween - 0.5) ||
          isMarker(index) !== groupIsMarker
        )
          flush();
      }
      boxBetween = undefined;
      if (!group.length) groupIsMarker = isMarker(index);
      group.push(run);
      // Same value as the largest right edge in the group (a NaN edge makes it NaN, as Math.max would).
      groupReach = Math.max(groupReach, run.pageBBox[2]);
    }
    flush();
    made.forEach((entry, at) => {
      if (!entry.marker) return;
      markers.add(entry.line);
      const item = made[rtl ? at - 1 : at + 1];
      if (item && !item.marker) itemStarts.add(item.line);
    });
    // a line that opens with a number of its own starts a paragraph, number and all
    if (marker.runs && !marker.bullet && made.length)
      itemStarts.add(made[rtl ? made.length - 1 : 0].line);
    // where its text begins after the number, at a distance wider than a space (see Paragraph.numberStop)
    const title = row[marker.runs];
    if (marker.runs && !marker.bullet && !rtl && made.length && made[0].line.runs.includes(title))
      numberStops.set(made[0].line, title.pageBBox[0]);
    numberEnd = undefined;
  }
  // A line that opens with a bullet starts an item; so does a line that is nothing but a number ("2." of an
  // item that has no text yet), which is not the second line of the item before it.
  for (const line of lines)
    if (
      !markers.has(line) &&
      (opensWithBullet.test(line.text) ||
        (listMarker.test(line.text.trim()) && !bulletMarker.test(line.text.trim())))
    )
      itemStarts.add(line);
  // Inside one of our own boxes a baseline is one line: the box was typeset as a whole, so a wide space or a
  // table rule under it does not cut its line in two.
  for (const boxRuns of ownRuns.values())
    for (const row of baselineRowsOf(boxRuns, model.userToPage))
      addLine(row.sort((a, b) => a.pageBBox[0] - b.pageBBox[0]));
  lines.sort((a, b) => a.baseline - b.baseline || a.bbox[0] - b.bbox[0]);
  const styleOfRun = (run: TextRun): ParagraphStyle => {
    const font = model.fonts[run.fontKey];
    return {
      fontKey: run.fontKey,
      size: drawnSize(run),
      color: run.fill ?? [0, 0, 0],
      bold: Boolean(font?.bold),
      italic: Boolean(font?.italic) || hasSimulatedItalic(run),
      charSpacing: run.charSpacing * run.userScale[0],
    };
  };
  const vertical = (line: ParagraphLine) =>
    line.runs.some((r) => model.fonts[r.fontKey]?.wmode === 1);
  const clipping = (line: ParagraphLine) =>
    line.runs.some((r) => r.renderMode >= 4 && r.renderMode <= 7);
  // Text drawn at an angle on the page (a label up the side of a chart, a stamp across the sheet). The
  // edit box and the typesetter only write level lines; retyping such text laid it flat. Level is what runs
  // the way most of the page's text runs (see basis.ts): on a landscape page stored on its side that is up
  // the sheet, and such a page reads level on screen. A skew of a few degrees still counts as level, and so
  // does the hidden text under a scan, which follows every wobble of the scanned line and shows nothing.
  // An odd sign does not make a line run at an angle: one arrow or triangle drawn turned in a line of level
  // text locked its whole paragraph. A line is level while no more than two of its letters, or a tenth of
  // them, are turned.
  const tilted = (line: ParagraphLine) => {
    let level = 0,
      turned = 0;
    for (const r of line.runs) {
      if (r.renderMode === 3) continue;
      // `model` here is the page in layout space: its userToPage is the way into that space
      const drawn = concat(concat(r.textMatrix, r.ctm), model.userToPage);
      let letters = 0;
      for (const glyph of r.glyphs) if (glyph.unicode.trim()) letters++;
      if (Math.abs(drawn[1]) > Math.abs(drawn[0]) * 0.05 || drawn[0] < 0) turned += letters;
      else level += letters;
    }
    // A line of nothing but turned letters runs at an angle, however short: a number of two figures along a
    // slanted line of a drawing, or "3)" up the side of a form, was laid flat when it was retyped.
    if (turned > 0 && level === 0) return true;
    return turned > Math.max(2, (turned + level) * 0.1);
  };
  const tiltedReason =
    'Text that runs at an angle cannot be changed yet. It can be moved or deleted.';
  const verticalReason = 'Text written from top to bottom cannot be changed yet.';
  const clippingReason =
    'This text is used to cut out what is drawn under it, so it cannot be changed.';
  const startParagraph = (line: ParagraphLine, boxTag: string | undefined): Paragraph => {
    const dominant = dominantRun(line.runs);
    return {
      id: boxTag ?? `paragraph:${model.pageIndex}:${line.runs[0].id}`,
      bbox: [...line.bbox],
      layoutBBox: [...line.bbox],
      layoutToPage: [1, 0, 0, 1, 0, 0],
      lines: [line],
      direction: firstStrong(line.text),
      alignment: line.direction === 'rtl' ? 'right' : 'left',
      leading: drawnLeading(dominant) || drawnSize(dominant) * 1.2,
      dominantStyle: styleOfRun(dominant),
      text: line.text,
      readOnly: vertical(line) || clipping(line) || tilted(line),
      reason: vertical(line)
        ? verticalReason
        : clipping(line)
          ? clippingReason
          : tilted(line)
            ? tiltedReason
            : undefined,
      invisible: line.runs.every((r) => r.renderMode === 3),
      boxTag,
      ...(vertical(line) || tilted(line) ? { turned: true } : {}),
    };
  };
  const addToParagraph = (candidate: Paragraph, line: ParagraphLine) => {
    // A line containing only Latin characters can still inherit the RTL
    // paragraph's punctuation order. The period is painted to the left of
    // TEST but belongs after it in logical text.
    if (candidate.boxTag && candidate.direction === 'rtl' && line.direction === 'ltr')
      line.text = logicalRTL(line.runs);
    candidate.lines.push(line);
    candidate.bbox = union(candidate.bbox, line.bbox);
    candidate.text +=
      /\s$/u.test(candidate.text) || /^\s/u.test(line.text) ? line.text : ` ${line.text}`;
    candidate.direction = firstStrong(candidate.text);
    candidate.alignment = classifyAlignment(candidate.lines, candidate.direction);
    candidate.leading =
      (line.baseline - candidate.lines[0].baseline) / (candidate.lines.length - 1);
    if (candidate.lines.length === 2 && /^(?:[•◦▪‣*-]|\d+[.)])\s/u.test(candidate.lines[0].text)) {
      const first = candidate.lines[0];
      const inset =
        candidate.direction === 'rtl' ? first.bbox[2] - line.bbox[2] : line.bbox[0] - first.bbox[0];
      if (inset > 0.5 && inset <= drawnSize(first.runs[0]) * 2) candidate.hangingIndent = inset;
    }
    candidate.invisible = candidate.invisible && line.runs.every((r) => r.renderMode === 3);
    if (vertical(line) || tilted(line)) candidate.turned = true;
    if (vertical(line)) {
      candidate.readOnly = true;
      candidate.reason = verticalReason;
    } else if (clipping(line)) {
      candidate.readOnly = true;
      candidate.reason = clippingReason;
    } else if (tilted(line) && !candidate.readOnly) {
      candidate.readOnly = true;
      candidate.reason = tiltedReason;
    }
  };
  const assembled: Paragraph[] = [];
  // The newest paragraph a line can join, found without rescanning every paragraph for every line: tagged text
  // boxes by their tag; untagged paragraphs from a list that drops a paragraph once its last line is too far
  // above for any later line to join it (lines arrive by ascending baseline, and canJoin refuses a line more
  // than 1.6 leadings below).
  const byTag = new Map<string, Paragraph>();
  let open: Paragraph[] = [];
  const looks = new Map<ParagraphLine, LineLook | undefined>();
  const lookOf = (line: ParagraphLine): LineLook | undefined => {
    if (!looks.has(line)) looks.set(line, lookOfLine(model, line));
    return looks.get(line);
  };
  const stillOpen = (p: Paragraph, baseline: number) => {
    const last = p.lines[p.lines.length - 1];
    return !(baseline - last.baseline > joinLeading(wordRun(last)) * 1.6);
  };
  for (const line of lines) {
    const lineTag = boxTagOf(line.runs[0]);
    let candidate: Paragraph | undefined;
    if (lineTag) candidate = byTag.get(lineTag);
    else {
      if (open.length > 64) open = open.filter((p) => stillOpen(p, line.baseline));
      // a list marker joins nothing, and the text of a list item starts a paragraph
      const joins = !markers.has(line) && !itemStarts.has(line);
      for (let k = open.length - 1; joins && k >= 0 && !candidate; k--) {
        const last = open[k].lines[open[k].lines.length - 1];
        if (markers.has(last)) continue;
        if (canJoin(last, line) && !startsNewBlock(open[k], last, line, lookOf))
          candidate = open[k];
      }
    }
    if (candidate) {
      addToParagraph(candidate, line);
      continue;
    }
    const created = startParagraph(line, lineTag);
    assembled.push(created);
    if (lineTag) byTag.set(lineTag, created);
    else open.push(created);
  }
  // A heading over its text, joined above because only one thing about it differs: cut it off where the
  // distance to the text is not the text's own line spacing, which was not known when the lines were joined.
  const paragraphs: Paragraph[] = [];
  for (const whole of assembled) {
    let rest = whole;
    for (let cut = rest.boxTag ? 0 : headingCut(rest.lines, lookOf); cut;) {
      const parts = [rest.lines.slice(0, cut), rest.lines.slice(cut)].map((part) => {
        const paragraph = startParagraph(part[0], undefined);
        for (const line of part.slice(1)) addToParagraph(paragraph, line);
        return paragraph;
      });
      paragraphs.push(parts[0]);
      rest = parts[1];
      cut = headingCut(rest.lines, lookOf);
    }
    paragraphs.push(rest);
  }
  // The style of a paragraph is the one most of its letters have, over all its lines: the first line
  // can be a large bullet or capital standing alone.
  for (const paragraph of paragraphs)
    if (paragraph.lines.length > 1)
      paragraph.dominantStyle = styleOfRun(dominantRun(paragraph.lines.flatMap((l) => l.runs)));
  alignSingleLines(paragraphs, model.cropBox[2] - model.cropBox[0]);
  for (const paragraph of paragraphs) {
    const stop = numberStops.get(paragraph.lines[0]);
    if (stop !== undefined && stop > paragraph.bbox[0])
      paragraph.numberStop = stop - paragraph.bbox[0];
  }
  return paragraphs;
}

/** Detect in unrotated layout coordinates, then return visible page geometry. */
export function detectParagraphs(model: PageModel, stood?: StoodPlaces): Paragraph[] {
  const basis = layoutBasis(model);
  const userToLayout = basis.userToLayout;
  const layoutToPage = concat(invert(userToLayout), model.userToPage);
  const original = new Map(flattenObjects(model.objects).map((o) => [o.id, o]));
  const cloneObject = (o: PageObject): PageObject =>
    o.kind === 'form'
      ? {
          ...o,
          pageBBox: transformRect(o.bbox, userToLayout),
          children: o.children.map(cloneObject),
        }
      : { ...o, pageBBox: transformRect(o.bbox, userToLayout) };
  const layoutModel: PageModel = {
    ...model,
    userToPage: userToLayout,
    // the page as it lies in layout space: its width is what single lines are centred on
    cropBox: [0, 0, basis.width, basis.height],
    objects: model.objects.map(cloneObject),
  };
  return detectLayoutParagraphs(layoutModel, stood).map((paragraph) => {
    const layoutBBox = [...paragraph.bbox] as Rect;
    const lines = paragraph.lines.map((line) => {
      const layoutBaseline = line.baseline;
      const layoutLineBBox = [...line.bbox] as Rect;
      const runs = line.runs.map((run) => original.get(run.id) as TextRun);
      // the first letter of its words: a mark beside them stands above or below the line
      const firstGlyph =
        runs.filter((run) => line.rises?.[run.id] === undefined).flatMap((run) => run.glyphs)[0] ??
        runs.flatMap((run) => run.glyphs)[0];
      const baselinePoint = firstGlyph
        ? point(firstGlyph.origin, model.userToPage)
        : point([layoutLineBBox[0], layoutBaseline], layoutToPage);
      return {
        ...line,
        bbox: transformRect(layoutLineBBox, layoutToPage),
        baseline: baselinePoint[1],
        baselinePoint,
        layoutBaseline,
        layoutBBox: layoutLineBBox,
        runs,
      };
    });
    return {
      ...paragraph,
      bbox: transformRect(layoutBBox, layoutToPage),
      layoutBBox,
      layoutToPage,
      lines,
      leading: likelyLeading(paragraph),
    };
  });
}
/**
 * The spacing of the lines a paragraph of one line gets when it wraps. One line shows nothing of it: there is
 * only the leading set in the file, and files that put every line in its place by itself often carry one
 * they never use. A form had 2.3 points under letters of 8: a word typed into its one-line footer made it
 * wrap, and its two lines were printed on top of each other. A leading below the size of the letters, or of
 * more than two and a half times it, is not taken; the usual spacing is. The paragraphs themselves are found
 * as before: this is only what is given for lines to come.
 */
function likelyLeading(p: Paragraph): number {
  const size = p.dominantStyle.size;
  if (p.lines.length > 1 || !(size > 0)) return p.leading;
  return p.leading < size || p.leading > size * 2.5 ? size * 1.2 : p.leading;
}
