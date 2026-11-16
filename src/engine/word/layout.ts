/**
 * How a page reads, for the Word export. From what the page draws (paragraphs, lines, boxes, shapes,
 * pictures) this finds what a Word user expects to edit: tables (ruled ones from their lines, unruled ones
 * from text in aligned columns), drawings (a chart drawn with lines and shapes becomes a picture of its area),
 * the lines drawn under words, links, bullets and numbers, and the order a person reads the page in: a page
 * in two or three columns becomes a band of that many columns, a picture beside text floats next to it.
 *
 * Everything here is plain geometry on plain data, so it can be tested without the engine.
 */
import type {
  Border,
  ListMarker,
  Rect,
  RGB,
  WordBand,
  WordBlock,
  WordCell,
  WordLine,
  WordPage,
  WordParagraph,
  WordPicture,
  WordRun,
  WordTable,
} from './model';
import type { Fill, Primitives, Rule, Shape } from './scan';

const white = (c: RGB) => c[0] > 0.97 && c[1] > 0.97 && c[2] > 0.97;
const sameColour = (a: RGB, b: RGB) => a.every((v, i) => Math.abs(v - b[i]) < 0.02);

export interface LayoutTools {
  /** A picture of an area of the page, with nothing behind what it draws. */
  render(rect: Rect): WordPicture;
  /** A picture of only the text in an area that does not read level. */
  renderTurned(rect: Rect): WordPicture;
  /** A picture of the whole page (a scan). */
  renderPage(): WordPicture;
  nextId(): number;
}

// ---- geometry -----------------------------------------------------------------------------------------

const width = (r: Rect) => r[2] - r[0];
const height = (r: Rect) => r[3] - r[1];
const area = (r: Rect) => Math.max(0, width(r)) * Math.max(0, height(r));
const union = (a: Rect, b: Rect): Rect => [
  Math.min(a[0], b[0]),
  Math.min(a[1], b[1]),
  Math.max(a[2], b[2]),
  Math.max(a[3], b[3]),
];
const intersect = (a: Rect, b: Rect): Rect => [
  Math.max(a[0], b[0]),
  Math.max(a[1], b[1]),
  Math.min(a[2], b[2]),
  Math.min(a[3], b[3]),
];
const pad = (r: Rect, d: number): Rect => [r[0] - d, r[1] - d, r[2] + d, r[3] + d];
const overlap = (a0: number, a1: number, b0: number, b1: number) =>
  Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
const inside = (r: Rect, x: number, y: number, tol = 0) =>
  x >= r[0] - tol && x <= r[2] + tol && y >= r[1] - tol && y <= r[3] + tol;
const centre = (r: Rect): [number, number] => [(r[0] + r[2]) / 2, (r[1] + r[3]) / 2];
const unionAll = (rects: Rect[]): Rect => rects.reduce(union);

// ---- text ---------------------------------------------------------------------------------------------

export const lineText = (line: WordLine) => line.runs.map((r) => r.text).join('');
export const paragraphText = (p: WordParagraph) => p.lines.map(lineText).join(' ');
export const wordCount = (text: string) =>
  text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

/** A paragraph made of some of the lines of another (a table cell takes the lines that stand in it). */
function remake(p: WordParagraph, lines: WordLine[], id: number): WordParagraph {
  const bbox = unionAll(lines.map((l) => l.bbox));
  const out: WordParagraph = { ...p, id, lines, bbox };
  // the stop after a list item's number stays where it is on the page
  if (out.numberStop !== undefined) out.numberStop += p.bbox[0] - bbox[0];
  if (lines.length === 1 && p.lines.length > 1) out.align = p.rtl ? 'right' : 'left';
  if (lines[0] !== p.lines[0]) {
    delete out.numberStop;
    delete out.marker;
  }
  return out;
}

/** The alignment of a part of a paragraph: a line by itself is no justified paragraph, it starts where it stood. */
const partAlign = (p: WordParagraph, lines: WordLine[]): WordParagraph['align'] =>
  lines.length > 1 || p.align !== 'justified' ? p.align : p.rtl ? 'right' : 'left';

/** The size most of the text on the page is in (by number of letters). */
function bodySize(paragraphs: WordParagraph[]): number {
  const counts = new Map<number, number>();
  for (const p of paragraphs)
    for (const line of p.lines)
      for (const run of line.runs) {
        const size = Math.round(run.size * 2) / 2;
        counts.set(size, (counts.get(size) ?? 0) + run.text.length);
      }
  let best = 11;
  let most = 0;
  for (const [size, count] of counts)
    if (count > most) {
      best = size;
      most = count;
    }
  return best;
}

/**
 * Splits the run under `x` in two at the letter nearest `x`: a line drawn under one word of a run, a link
 * over part of a line. Letters are placed by their own positions when they are known; otherwise by an even
 * share of the run, moved to the nearest edge of a word.
 */
function cutAt(line: WordLine, x: number): void {
  if (line.rtl) return;
  const i = line.runs.findIndex((r) => x > r.x0 + 0.5 && x < r.x1 - 0.5);
  if (i < 0) return;
  const run = line.runs[i];
  const letters = [...run.text];
  let k: number;
  if (run.xs && run.xs.length === letters.length) {
    k = run.xs.findIndex((v) => v >= x - 0.5);
    if (k < 0) k = letters.length;
  } else {
    k = Math.round(((x - run.x0) / Math.max(run.x1 - run.x0, 0.01)) * letters.length);
    let best = -1;
    for (let d = 0; d <= 3 && best < 0; d++)
      for (const j of [k - d, k + d])
        if (j > 0 && j < letters.length && (letters[j - 1] === ' ' || letters[j] === ' ')) {
          best = j;
          break;
        }
    if (best > 0) k = best;
  }
  if (k <= 0 || k >= letters.length) return;
  const at = run.xs && run.xs.length === letters.length ? run.xs[k] : x;
  const left: WordRun = { ...run, text: letters.slice(0, k).join(''), x1: at };
  const right: WordRun = { ...run, text: letters.slice(k).join(''), x0: at };
  if (run.xs && run.xs.length === letters.length) {
    left.xs = run.xs.slice(0, k);
    right.xs = run.xs.slice(k);
  }
  line.runs.splice(i, 1, left, right);
}

/** The runs of a line between two positions, cut there first. */
function runsWithin(line: WordLine, x0: number, x1: number): WordRun[] {
  cutAt(line, x0);
  cutAt(line, x1);
  return line.runs.filter((r) => overlap(r.x0, r.x1, x0, x1) >= (r.x1 - r.x0) * 0.5);
}

/**
 * A paragraph that is really several: in justified text a line that stops well short of the right edge ends a
 * paragraph (the next one starts on the next line without an indent or a gap); in text set from the left, a short
 * line ending a sentence before a line starting with a capital does the same.
 */
export function splitAtShortLines(p: WordParagraph, nextId: () => number): WordParagraph[] {
  if (p.lines.length < 3 || p.turned || p.field || p.rule) return [p];
  const justified = p.align === 'justified';
  if (!justified && p.align !== (p.rtl ? 'right' : 'left')) return [p];
  const edge = p.rtl
    ? Math.min(...p.lines.map((l) => l.bbox[0]))
    : Math.max(...p.lines.map((l) => l.bbox[2]));
  const span = width(p.bbox);
  const parts: WordLine[][] = [[]];
  p.lines.forEach((line, i) => {
    parts[parts.length - 1].push(line);
    if (i === p.lines.length - 1) return;
    const short = p.rtl ? line.bbox[0] - edge : edge - line.bbox[2];
    const text = lineText(line).trim();
    const next = lineText(p.lines[i + 1]).trim();
    const starts = /^[\p{Lu}\p{Lo}\p{N}"'(«“‘]/u.test(next);
    const ends = /[.!?:؟。"'”’)»]$/u.test(text);
    if (
      justified
        ? short > Math.max(p.size * 3, span * 0.1) && starts
        : short > span * 0.4 && ends && starts
    )
      parts.push([]);
  });
  if (parts.length === 1) return [p];
  return parts.map((lines) => ({ ...remake(p, lines, nextId()), align: partAlign(p, lines) }));
}

/** How wide the first word of a line is (letters placed one by one are measured; otherwise a share of its run). */
function firstWordWidth(line: WordLine): number | undefined {
  const run = line.runs.find((r) => /\S/u.test(r.text));
  if (!run) return undefined;
  const letters = [...run.text];
  const start = letters.findIndex((c) => /\S/u.test(c));
  let end = letters.findIndex((c, k) => k > start && /\s/u.test(c));
  if (end < 0) end = letters.length;
  if (run.xs && run.xs.length === letters.length && !line.rtl)
    return (end < letters.length ? run.xs[end] : run.x1) - run.xs[start];
  return ((run.x1 - run.x0) * (end - start)) / Math.max(1, letters.length);
}

/**
 * A line ended on purpose (the lines of an address, of a signature, a short last line before a new paragraph):
 * the next line's first word would have fitted on it with room to spare. The paragraph is split there, so Word
 * keeps the line as it was. `edge` is where the area the paragraph stands in ends (its right side; its left side for
 * right-to-left text).
 */
export function splitAtHardBreaks(
  p: WordParagraph,
  edge: number,
  nextId: () => number,
  start?: number,
): WordParagraph[] {
  if (p.lines.length < 2 || p.rule || p.field || p.turned) return [p];
  p = { ...p, align: lineAlign(p) };
  if (p.align === 'centre') return [p];
  if (p.align === (p.rtl ? 'left' : 'right')) {
    // lines set against the far side grow towards the near one: ended on purpose when the next line's first word
    // would have fitted on that side
    if (start === undefined) return [p];
    const parts: WordLine[][] = [[]];
    p.lines.forEach((line, i) => {
      parts[parts.length - 1].push(line);
      if (i === p.lines.length - 1) return;
      const word = firstWordWidth(p.lines[i + 1]);
      if (word === undefined) return;
      const size = Math.max(...line.runs.map((r) => r.size));
      const room = p.rtl ? start - line.bbox[2] : line.bbox[0] - start;
      if (room - (size * 0.28 + word) > size * 2) parts.push([]);
    });
    if (parts.length === 1) return [p];
    return parts.map((lines) => ({ ...remake(p, lines, nextId()), align: partAlign(p, lines) }));
  }
  const ends = p.lines.map((l) => (p.rtl ? l.bbox[0] : l.bbox[2]));
  const own = p.rtl ? Math.min(...ends) : Math.max(...ends);
  const span = Math.max(1, width(p.bbox));
  // a paragraph whose lines keep reaching one place wraps there, whatever is beside it
  const steady =
    p.lines.length >= 3 &&
    ends.slice(0, -1).filter((e) => Math.abs(e - own) <= span * 0.15).length >= 2;
  const boundary = steady ? own : p.rtl ? Math.min(own, edge) : Math.max(own, edge);
  const parts: WordLine[][] = [[]];
  p.lines.forEach((line, i) => {
    parts[parts.length - 1].push(line);
    if (i === p.lines.length - 1) return;
    if (/[-\u2010\u00ad]$/u.test(lineText(line))) return;
    const word = firstWordWidth(p.lines[i + 1]);
    if (word === undefined) return;
    const size = Math.max(...line.runs.map((r) => r.size));
    const room = p.rtl ? line.bbox[0] - boundary : boundary - line.bbox[2];
    if (room - (size * 0.28 + word) > size * 2) parts.push([]);
  });
  if (parts.length === 1) return [p];
  return parts.map((lines) => ({ ...remake(p, lines, nextId()), align: partAlign(p, lines) }));
}

/**
 * Justified text, as its lines show it. The paragraph reading calls a paragraph justified only when its last line
 * reaches the far edge too, and the last line of a justified paragraph is short: such paragraphs came out set from
 * the left. A paragraph of three lines or more is justified when its lines but the last end at one place (a line that
 * stops short there ends a sentence before a line that starts one: the end of a paragraph inside it) and the lines
 * after full ones start at one place (a first line may be set in).
 */
export function justifiedLines(p: WordParagraph): boolean {
  if (p.align === 'justified') return true;
  if (p.lines.length < 3 || p.turned || p.field || p.rule || p.side) return false;
  const startOf = (l: WordLine) => (p.rtl ? -l.bbox[2] : l.bbox[0]);
  const endOf = (l: WordLine) => (p.rtl ? -l.bbox[0] : l.bbox[2]);
  const tolerance = Math.max(1, p.size * 0.1);
  const edge = Math.max(...p.lines.map(endOf));
  const full = (l: WordLine) => edge - endOf(l) <= tolerance;
  let reaching = 0;
  for (let i = 0; i < p.lines.length - 1; i++) {
    if (full(p.lines[i])) {
      reaching++;
      continue;
    }
    const text = lineText(p.lines[i]).trim();
    const next = lineText(p.lines[i + 1]).trim();
    if (!/[.!?:؟]["'”’)»]?$/u.test(text) || !/^[\p{Lu}\p{Lo}\p{N}"'(«“‘]/u.test(next)) return false;
  }
  if (reaching < 2) return false;
  const starts = p.lines
    .slice(1)
    .filter((_, k) => full(p.lines[k]))
    .map(startOf);
  return Math.max(...starts) - Math.min(...starts) <= tolerance;
}

/**
 * How the lines of a paragraph stand, from their edges: lines that end in one place and start in different ones
 * are set against the right side (the left side, in right-to-left text), lines with one middle are centred.
 * Anything else keeps the alignment the paragraph reading gave it.
 */
function lineAlign(p: WordParagraph): WordParagraph['align'] {
  if (p.lines.length < 2) return p.align;
  const spread = (v: number[]) => Math.max(...v) - Math.min(...v);
  const lefts = spread(p.lines.map((l) => l.bbox[0]));
  const rights = spread(p.lines.map((l) => l.bbox[2]));
  const middles = spread(p.lines.map((l) => (l.bbox[0] + l.bbox[2]) / 2));
  if (!p.rtl && rights <= 1 && lefts > 3) return 'right';
  if (p.rtl && lefts <= 1 && rights > 3) return 'left';
  if (middles <= 1 && lefts > 3 && rights > 3) return 'centre';
  return p.align;
}

/** A line of a contents page: its title, a row of dots, and the page number (figures or roman) at the far end. */
const LEADER =
  /^(.*?\S)\s*(?:[.·…_]\s?){4,}\s*([\divxlcdmIVXLCDM][\divxlcdmIVXLCDM.\-–]{0,7})\s*$/u;

/** The runs of a line between two places of its text. */
function runsBetween(line: WordLine, from: number, to: number): WordRun[] {
  const out: WordRun[] = [];
  let at = 0;
  for (const run of line.runs) {
    const start = Math.max(from, at);
    const end = Math.min(to, at + run.text.length);
    if (end > start) {
      const piece: WordRun = { ...run, text: run.text.slice(start - at, end - at) };
      if (run.xs && run.xs.length === run.text.length) {
        piece.xs = run.xs.slice(start - at, end - at);
        piece.x0 = piece.xs[0];
      } else delete piece.xs;
      out.push(piece);
    }
    at += run.text.length;
  }
  return out;
}

/**
 * The entries of a contents page: each line with a row of dots before a page number is an entry of its own (the
 * paragraph reading joined them, all being as wide as the column). The dots become a tab with dot leaders to the place
 * the page number ends at, so the numbers stay lined up when a title is edited.
 */
export function splitLeaders(p: WordParagraph, nextId: () => number): WordParagraph[] {
  if (p.rtl || p.rule || p.field || p.turned || !p.lines.some((l) => LEADER.test(lineText(l))))
    return [p];
  const parts: WordLine[][] = [[]];
  p.lines.forEach((line, i) => {
    parts[parts.length - 1].push(line);
    if (LEADER.test(lineText(line)) && i < p.lines.length - 1) parts.push([]);
  });
  return parts.map((lines) => {
    const part = remake(p, lines, nextId());
    const last = lines[lines.length - 1];
    const text = lineText(last);
    const m = LEADER.exec(text);
    if (!m) return { ...part, align: p.align === 'justified' ? 'left' : part.align };
    const trimmed = text.trimEnd();
    const title = runsBetween(last, 0, m[1].length);
    const number = runsBetween(last, trimmed.length - m[2].length, trimmed.length);
    if (!title.length || !number.length) return part;
    const tab: WordRun = { ...number[0], text: '\t', underline: false, link: undefined };
    delete tab.xs;
    const entry: WordLine = { ...last, runs: [...title, tab, ...number] };
    return {
      ...part,
      lines: [...lines.slice(0, -1), entry],
      align: 'left',
      tabs: [{ x: last.bbox[2], align: 'right', leader: 'dot' }],
    };
  });
}

/**
 * Lines set against the far side, or centred, that the paragraph reading kept apart (it joins lines that start at one
 * place): one paragraph again when they follow each other at one spacing and in one look, along one edge (or around
 * one middle), and the line before was not ended on purpose: the next line's first word would not have fitted in
 * front of it in the area it stands in. Word then sets them where they were, and they reflow as one paragraph.
 */
function joinSetLines(
  band: WordBand,
  areaOf: (column: number) => [number, number],
  nextId: () => number,
): void {
  const look = (l: WordLine) => {
    const r = l.runs.find((x) => /\S/u.test(x.text));
    return r ? `${r.font}|${Math.round(r.size * 2)}|${r.bold}|${r.italic}` : '';
  };
  const farEnd = (p: WordParagraph, l: WordLine) => (p.rtl ? l.bbox[0] : l.bbox[2]);
  const kind = (p: WordParagraph): 'centre' | 'far' | undefined => {
    if (p.rule || p.field || p.turned || p.side || p.marker || p.tabs || !p.lines.length)
      return undefined;
    const align = p.lines.length > 1 ? lineAlign(p) : p.align;
    if (align === 'centre') return 'centre';
    if (align === (p.rtl ? 'left' : 'right')) return 'far';
    // lines that all reach the far edge (the paragraph reading calls them justified) may go on as lines set there
    const ends = p.lines.map((l) => farEnd(p, l));
    return p.lines.length > 1 && align === 'justified' && Math.max(...ends) - Math.min(...ends) <= 1
      ? 'far'
      : undefined;
  };
  for (let k = 0; k + 1 < band.blocks.length;) {
    const a = band.blocks[k];
    const b = band.blocks[k + 1];
    const ka = a.type === 'paragraph' ? kind(a) : undefined;
    if (
      a.type !== 'paragraph' ||
      b.type !== 'paragraph' ||
      !ka ||
      kind(b) !== ka ||
      band.column[k] !== band.column[k + 1] ||
      a.rtl !== b.rtl
    ) {
      k++;
      continue;
    }
    const last = a.lines[a.lines.length - 1];
    const first = b.lines[0];
    const size = Math.max(...last.runs.map((r) => r.size));
    const step = first.baseline - last.baseline;
    const spacing =
      step >= size * 0.9 &&
      step <= size * 1.6 &&
      (a.lines.length < 2 || Math.abs(step - a.leading) <= a.leading * 0.15);
    const along =
      ka === 'centre'
        ? Math.abs((last.bbox[0] + last.bbox[2]) / 2 - (first.bbox[0] + first.bbox[2]) / 2) <= 1.5
        : Math.abs(farEnd(a, last) - farEnd(b, first)) <= 1;
    const [x0, x1] = areaOf(band.column[k]);
    const word = firstWordWidth(first);
    const room =
      ka === 'centre' ? x1 - x0 - width(last.bbox) : a.rtl ? x1 - last.bbox[2] : last.bbox[0] - x0;
    const onPurpose = word === undefined || room - (size * 0.28 + word) > size * 2;
    if (!spacing || !along || look(last) !== look(first) || onPurpose) {
      k++;
      continue;
    }
    const lines = [...a.lines, ...b.lines];
    const joined = remake(a, lines, nextId());
    joined.align = ka === 'centre' ? 'centre' : a.rtl ? 'left' : 'right';
    const steps = lines.slice(1).map((l, i) => l.baseline - lines[i].baseline);
    joined.leading = steps.reduce((x, y) => x + y, 0) / steps.length;
    band.blocks.splice(k, 2, joined);
    band.column.splice(k + 1, 1);
  }
}

/**
 * A drop cap: the first letter of a paragraph set two or more lines high at its start, with the first lines of the
 * paragraph set in beside it. The paragraph reading takes the letter into the line whose baseline it shares (the
 * third, for a letter three lines high), which then read "O the yearly plan" and became a heading for its size. The
 * letter goes back to the start of the paragraph's first line, and the lines beside it count from where it starts,
 * so they join into one paragraph again.
 */
function dropCaps(paragraphs: WordParagraph[], nextId: () => number): WordParagraph[] {
  let list = paragraphs;
  for (const { line } of paragraphs.flatMap((p) => p.lines.map((l) => ({ line: l })))) {
    const drop = line.runs[0];
    if (!drop || line.rtl || !/^\p{Lu}\s*$/u.test(drop.text)) continue;
    const lines = list.flatMap((p) => p.lines.map((l) => ({ p, line: l })));
    const others = lines.filter(
      (o) =>
        o.line !== line &&
        o.line.bbox[1] >= line.baseline - drop.size * 0.9 &&
        o.line.baseline <= line.baseline + 1 &&
        o.line.bbox[0] >= drop.x1 - 1,
    );
    const rest = line.runs.slice(1);
    const small = Math.max(
      ...rest.map((r) => r.size),
      ...others.map((o) => Math.max(...o.line.runs.map((r) => r.size))),
      0,
    );
    if (!small || drop.size < small * 2.2) continue;
    // the lines set in beside the letter, from the top one
    const beside = [
      ...others.filter((o) => o.line.bbox[0] - drop.x1 <= small * 3).map((o) => o.line),
      ...(rest.length ? [line] : []),
    ].sort((a, b) => a.baseline - b.baseline);
    if (beside.length < 2 || beside[0] === line) continue;
    line.runs = rest;
    // without the letter the line is as high as its own words
    if (rest.length)
      line.bbox = [
        rest[0].x0,
        line.baseline - small * 0.9,
        line.bbox[2],
        line.baseline + small * 0.25,
      ];
    const first = beside[0];
    const run = first.runs[0];
    const letter = drop.text.trim();
    first.runs[0] = {
      ...run,
      text: letter + run.text,
      x0: drop.x0,
      ...(run.xs && run.xs.length === run.text.length ? { xs: [drop.x0, ...run.xs] } : {}),
    };
    if (run.xs && run.xs.length !== run.text.length) delete first.runs[0].xs;
    for (const l of beside) l.bbox = [drop.x0, l.bbox[1], l.bbox[2], l.bbox[3]];
    // one paragraph again: the lines beside the letter, and the lines under them at their spacing
    const holders = new Set(
      list.filter((p) => p.lines.some((l) => beside.includes(l) && l.runs.length)),
    );
    const merged = [...holders]
      .flatMap((p) => p.lines)
      .filter((l) => l.runs.length)
      .sort((a, b) => a.baseline - b.baseline);
    const step = (beside[beside.length - 1].baseline - beside[0].baseline) / (beside.length - 1);
    for (let more = true; more;) {
      more = false;
      const last = merged[merged.length - 1];
      const next = list.find(
        (p) =>
          !holders.has(p) &&
          !p.rule &&
          !p.field &&
          p.lines.length > 0 &&
          Math.abs(p.lines[0].baseline - last.baseline - step) <= 1 &&
          Math.abs(p.lines[0].bbox[0] - drop.x0) <= 2 &&
          p.size === holders.values().next().value!.size,
      );
      if (next) {
        holders.add(next);
        merged.push(...next.lines);
        more = true;
      }
    }
    const base = [...holders][0];
    const joined: WordParagraph = {
      ...base,
      id: nextId(),
      lines: merged,
      bbox: unionAll(merged.map((l) => l.bbox)),
      leading: step,
      align: base.align === 'justified' ? 'justified' : base.rtl ? 'right' : 'left',
    };
    delete joined.numberStop;
    const at = list.findIndex((p) => holders.has(p));
    list = list.filter((p) => !holders.has(p));
    list.splice(at, 0, joined);
  }
  return list.flatMap((p) => {
    const kept = p.lines.filter((l) => l.runs.length);
    if (!kept.length) return [];
    return [{ ...p, lines: kept, bbox: unionAll(kept.map((l) => l.bbox)) }];
  });
}

/**
 * Pieces of one line that the paragraph reading kept apart because they do not sit on one baseline (the words
 * of a scan, each a little off the line): one line again. Pieces on one baseline stay apart, since they were
 * set apart on purpose (the cells of a table without lines).
 */
function joinPieces(paragraphs: WordParagraph[], nextId: () => number): WordParagraph[] {
  const out = [...paragraphs];
  const single = (p: WordParagraph) => p.lines.length === 1 && !p.field && !p.rule;
  for (let changed = true; changed;) {
    changed = false;
    for (const p of out) {
      if (!single(p)) continue;
      const line = p.lines[0];
      const next = out.find((q) => {
        if (q === p || !single(q) || q.rtl !== p.rtl) return false;
        const other = q.lines[0];
        const gap = p.rtl ? line.bbox[0] - other.bbox[2] : other.bbox[0] - line.bbox[2];
        const size = Math.max(p.size, q.size);
        return (
          gap >= -0.5 &&
          gap <= size * 0.5 &&
          Math.abs(other.baseline - line.baseline) > 1 &&
          Math.abs(q.size - p.size) <= p.size * 0.25 &&
          overlap(line.bbox[1], line.bbox[3], other.bbox[1], other.bbox[3]) >=
            Math.min(height(line.bbox), height(other.bbox)) * 0.6
        );
      });
      if (!next) continue;
      const other = next.lines[0];
      const gap = p.rtl ? line.bbox[0] - other.bbox[2] : other.bbox[0] - line.bbox[2];
      const runs = [...line.runs.map((r) => ({ ...r })), ...other.runs];
      const last = runs[line.runs.length - 1];
      if (
        gap > p.size * 0.1 &&
        !/\s$/u.test(last.text) &&
        !/^\s/u.test(other.runs[0]?.text ?? '')
      ) {
        last.text += ' ';
        if (last.xs) last.xs.push(last.x1);
      }
      const letters = (l: WordLine) => lineText(l).replace(/\s/g, '').length;
      const bbox = union(line.bbox, other.bbox);
      const joined: WordParagraph = {
        ...p,
        id: nextId(),
        bbox: union(p.bbox, next.bbox),
        lines: [
          {
            ...line,
            bbox,
            runs,
            baseline: letters(other) > letters(line) ? other.baseline : line.baseline,
          },
        ],
      };
      out.splice(out.indexOf(p), 1, joined);
      out.splice(out.indexOf(next), 1);
      changed = true;
      break;
    }
  }
  return out;
}

/**
 * Lines that the paragraph reading kept apart because they stand further apart than it looks for (fonts with tall
 * lines, many Arabic ones among them, set their lines nearly twice their size apart): one paragraph again, when the
 * next line starts where the paragraph's lines start, the line before it was not ended on purpose (the next line's
 * first word would not have fitted on it), and the two stand as close as lines of that size stand anywhere on the
 * page. Lines with other text beside them (a row of a table) and lines with a rule between them stay apart.
 */
function joinLines(
  paragraphs: WordParagraph[],
  rules: Rule[],
  nextId: () => number,
): WordParagraph[] {
  const usable = (p: WordParagraph) =>
    p.lines.length > 0 && !p.field && !p.rule && !p.turned && !p.side && p.align !== 'centre';
  const all = paragraphs.flatMap((p) => p.lines.map((l) => ({ l, p })));
  const sizeOf = (l: WordLine) => Math.max(...l.runs.map((r) => r.size));
  const startOf = (l: WordLine, rtl: boolean) => (rtl ? l.bbox[2] : l.bbox[0]);
  const endOf = (l: WordLine, rtl: boolean) => (rtl ? l.bbox[0] : l.bbox[2]);
  // the end of the column a line stands in: where the longest line that starts with it ends
  const columnEnd = (l: WordLine, rtl: boolean) => {
    const ends = all
      .filter((o) => o.p.rtl === rtl && Math.abs(startOf(o.l, rtl) - startOf(l, rtl)) <= 2)
      .map((o) => endOf(o.l, rtl));
    return rtl ? Math.min(...ends) : Math.max(...ends);
  };
  // the closest two lines of one size stand, one under the other
  const pitch = new Map<number, number>();
  const sorted = [...all].sort((a, b) => a.l.baseline - b.l.baseline);
  sorted.forEach((a, i) => {
    const size = Math.round(sizeOf(a.l) * 2) / 2;
    for (const b of sorted.slice(i + 1)) {
      const d = b.l.baseline - a.l.baseline;
      if (d > size * 3) break;
      if (d < size * 0.8 || Math.abs(sizeOf(b.l) - size) > 0.3) continue;
      if (
        overlap(a.l.bbox[0], a.l.bbox[2], b.l.bbox[0], b.l.bbox[2]) <
        Math.min(width(a.l.bbox), width(b.l.bbox)) * 0.5
      )
        continue;
      pitch.set(size, Math.min(pitch.get(size) ?? Infinity, d));
      break;
    }
  });
  const besideOthers = (l: WordLine, own: WordParagraph) =>
    all.some(
      (o) =>
        o.p !== own &&
        Math.abs(o.l.baseline - l.baseline) < 2 &&
        overlap(o.l.bbox[0], o.l.bbox[2], l.bbox[0], l.bbox[2]) <= 0,
    );
  const look = (l: WordLine, first: boolean) => {
    const runs = l.runs.filter((r) => /\S/u.test(r.text));
    const r = first ? runs[0] : runs[runs.length - 1];
    return r ? `${r.font}|${Math.round(r.size * 2)}|${r.bold}|${r.italic}` : '';
  };
  const out = [...paragraphs];
  for (let changed = true; changed;) {
    changed = false;
    for (const a of out) {
      if (!usable(a)) continue;
      const last = a.lines[a.lines.length - 1];
      const size = sizeOf(last);
      const step = pitch.get(Math.round(size * 2) / 2);
      if (!step || step > size * 2.4) continue;
      const reference = a.lines.length > 1 ? a.lines[1] : a.lines[0];
      const columnWidth = Math.abs(columnEnd(last, a.rtl) - startOf(reference, a.rtl));
      if (columnWidth < size * 12 || besideOthers(last, a)) continue;
      const b = out.find((q) => {
        if (q === a || !usable(q) || q.rtl !== a.rtl) return false;
        const first = q.lines[0];
        const d = first.baseline - last.baseline;
        if (d <= size * 0.8 || d > step * 1.08 + 0.5) return false;
        if (Math.abs(sizeOf(first) - size) > 0.3 || look(first, true) !== look(last, false))
          return false;
        const shift = a.rtl
          ? startOf(reference, true) - startOf(first, true)
          : startOf(first, false) - startOf(reference, false);
        // the same start, or (after a first line set in) a start a little further out
        const indented = a.lines.length === 1 && shift < 0 && shift >= -size * 4;
        if (Math.abs(shift) > 2 && !indented) return false;
        if (
          besideOthers(first, q) ||
          readNumber(lineText(first).trim()) ||
          /^[•◦▪■●○\-–*·]\s/u.test(lineText(first).trim())
        )
          return false;
        // ended on purpose: the next line's first word would have fitted
        const word = firstWordWidth(first);
        const room = Math.abs(columnEnd(last, a.rtl) - endOf(last, a.rtl));
        if (word !== undefined && room - (size * 0.28 + word) > size * 0.5) return false;
        const y0 = last.baseline;
        const y1 = first.baseline;
        const x0 = Math.max(last.bbox[0], first.bbox[0]);
        const x1 = Math.min(last.bbox[2], first.bbox[2]);
        if (
          rules.some(
            (r) =>
              !r.vertical && r.y0 > y0 && r.y0 < y1 - size * 0.6 && overlap(r.x0, r.x1, x0, x1) > 0,
          )
        )
          return false;
        return !all.some(
          (o) =>
            o.p !== a &&
            o.p !== q &&
            o.l.baseline > y0 + 1 &&
            o.l.baseline < y1 - 1 &&
            overlap(o.l.bbox[0], o.l.bbox[2], x0, x1) > 0,
        );
      });
      if (!b) continue;
      const lines = [...a.lines, ...b.lines];
      const joined = remake(a, lines, nextId());
      const steps = lines.slice(1).map((l, k) => l.baseline - lines[k].baseline);
      joined.leading = steps.reduce((x, y) => x + y, 0) / steps.length;
      const ends = lines.slice(0, -1).map((l) => endOf(l, a.rtl));
      const starts = lines.slice(1).map((l) => startOf(l, a.rtl));
      joined.align =
        Math.max(...ends) - Math.min(...ends) <= 1.5 &&
        Math.max(...starts) - Math.min(...starts) <= 1.5
          ? 'justified'
          : a.lines.length > 1
            ? a.align
            : a.rtl
              ? 'right'
              : 'left';
      if (b.turned) joined.turned = true;
      out.splice(out.indexOf(a), 1, joined);
      out.splice(out.indexOf(b), 1);
      changed = true;
      break;
    }
  }
  return out;
}

// ---- lines under text, links --------------------------------------------------------------------------

function markLines(paragraphs: WordParagraph[], rules: Rule[], used: Set<Rule>) {
  for (const rule of rules) {
    if (rule.vertical || rule.x1 - rule.x0 < 2) continue;
    for (const p of paragraphs)
      for (const line of p.lines) {
        const size = Math.max(...line.runs.map((r) => r.size));
        if (rule.width > Math.max(2.5, size * 0.2)) continue;
        const dy = rule.y0 - line.baseline;
        const kind: 'underline' | 'strike' | undefined =
          dy >= -size * 0.05 && dy <= size * 0.35
            ? 'underline'
            : dy <= -size * 0.15 && dy >= -size * 0.5
              ? 'strike'
              : undefined;
        if (!kind) continue;
        if (overlap(rule.x0, rule.x1, line.bbox[0], line.bbox[2]) < (rule.x1 - rule.x0) * 0.6)
          continue;
        let marked = false;
        for (const run of runsWithin(line, rule.x0, rule.x1))
          if (/\S/u.test(run.text)) {
            run[kind] = true;
            marked = true;
          }
        if (marked) used.add(rule);
      }
  }
}

function markLinks(paragraphs: WordParagraph[], links: { rect: Rect; uri: string }[]) {
  for (const link of links)
    for (const p of paragraphs)
      for (const line of p.lines) {
        const mid = (line.bbox[1] + line.bbox[3]) / 2;
        if (mid < link.rect[1] - 2 || mid > link.rect[3] + 2) continue;
        if (overlap(line.bbox[0], line.bbox[2], link.rect[0], link.rect[2]) < 1) continue;
        for (const run of runsWithin(line, link.rect[0], link.rect[2])) run.link = link.uri;
      }
}

// ---- ruled tables -------------------------------------------------------------------------------------

/** Collinear rules joined: one line along (y for a line across the page, x for one down it) from a to b. */
interface Segment {
  pos: number;
  a: number;
  b: number;
  width: number;
  color: RGB;
  rules: Rule[];
}

function segments(rules: Rule[], vertical: boolean): Segment[] {
  const list = rules
    .filter((r) => r.vertical === vertical)
    .map((r) => ({
      pos: vertical ? r.x0 : r.y0,
      a: vertical ? r.y0 : r.x0,
      b: vertical ? r.y1 : r.x1,
      width: r.width,
      color: r.color,
      rules: [r],
    }))
    .filter((s) => s.b - s.a >= 3)
    .sort((p, q) => p.pos - q.pos || p.a - q.a);
  const out: Segment[] = [];
  for (const s of list) {
    const same = out.find(
      (o) => Math.abs(o.pos - s.pos) <= 1 && s.a <= o.b + 1.5 && s.b >= o.a - 1.5,
    );
    if (same) {
      if (s.b - s.a > same.b - same.a) same.color = s.color;
      same.a = Math.min(same.a, s.a);
      same.b = Math.max(same.b, s.b);
      same.width = Math.max(same.width, s.width);
      same.rules.push(...s.rules);
    } else out.push({ ...s, rules: [...s.rules] });
  }
  return out;
}

/** Positions closer than `tol` taken as one (their mean). */
function cluster(values: number[], tol: number): number[] {
  const sorted = [...values].sort((a, b) => a - b);
  const groups: number[][] = [];
  for (const v of sorted) {
    const last = groups[groups.length - 1];
    if (last && v - last[last.length - 1] <= tol) last.push(v);
    else groups.push([v]);
  }
  return groups.map((g) => g.reduce((s, v) => s + v, 0) / g.length);
}

function find(parent: number[], i: number): number {
  while (parent[i] !== i) i = parent[i] = parent[parent[i]];
  return i;
}
function join(parent: number[], a: number, b: number) {
  const ra = find(parent, a);
  const rb = find(parent, b);
  if (ra !== rb) parent[ra] = rb;
}

interface Placed {
  paragraph: WordParagraph;
  line: WordLine;
}

/** Cells of a grid from the lines of a table: merged where the line between two cells is missing. */
function gridCells(
  xs: number[],
  ys: number[],
  hEdge: (y: number, x0: number, x1: number) => Segment | undefined,
  vEdge: (x: number, y0: number, y1: number) => Segment | undefined,
) {
  const rows = ys.length - 1;
  const cols = xs.length - 1;
  const parent = Array.from({ length: rows * cols }, (_, i) => i);
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      if (c + 1 < cols && !vEdge(xs[c + 1], ys[r], ys[r + 1]))
        join(parent, r * cols + c, r * cols + c + 1);
      if (r + 1 < rows && !hEdge(ys[r + 1], xs[c], xs[c + 1]))
        join(parent, r * cols + c, (r + 1) * cols + c);
    }
  const groups = new Map<number, number[]>();
  for (let i = 0; i < rows * cols; i++) {
    const root = find(parent, i);
    const group = groups.get(root);
    if (group) group.push(i);
    else groups.set(root, [i]);
  }
  const cells: { row: number; col: number; rowSpan: number; colSpan: number }[] = [];
  for (const members of groups.values()) {
    const rs = members.map((i) => Math.floor(i / cols));
    const cs = members.map((i) => i % cols);
    const r0 = Math.min(...rs);
    const r1 = Math.max(...rs);
    const c0 = Math.min(...cs);
    const c1 = Math.max(...cs);
    if (members.length === (r1 - r0 + 1) * (c1 - c0 + 1))
      cells.push({ row: r0, col: c0, rowSpan: r1 - r0 + 1, colSpan: c1 - c0 + 1 });
    // a merge that is not a rectangle: each cell by itself
    else
      for (const i of members)
        cells.push({ row: Math.floor(i / cols), col: i % cols, rowSpan: 1, colSpan: 1 });
  }
  return cells.sort((a, b) => a.row - b.row || a.col - b.col);
}

/** Lines of the page's text that stand in a rectangle, and what stays outside. */
function linesIn(paragraphs: WordParagraph[], rect: Rect): Placed[] {
  const out: Placed[] = [];
  for (const paragraph of paragraphs)
    for (const line of paragraph.lines) {
      const [x, y] = centre(line.bbox);
      if (inside(rect, x, y, 1)) out.push({ paragraph, line });
    }
  return out;
}

/** The alignment of a line inside a cell, from where it stands in it. */
function alignIn(line: WordLine, x0: number, x1: number, rtl: boolean): WordParagraph['align'] {
  const left = line.bbox[0] - x0;
  const right = x1 - line.bbox[2];
  if (Math.abs(left - right) < 2.5 && left > 3) return 'centre';
  if (right < left - 4) return 'right';
  if (left < right - 4) return 'left';
  return rtl ? 'right' : 'left';
}

interface Taken {
  tables: WordTable[];
  lines: Set<WordLine>;
  pictures: Set<WordPicture>;
}

/** Fills the cells of a table with the lines and pictures that stand in them. */
function fillCells(
  table: WordTable,
  paragraphs: WordParagraph[],
  pictures: WordPicture[],
  taken: Taken,
  nextId: () => number,
) {
  const placed = linesIn(paragraphs, table.bbox).filter((p) => !taken.lines.has(p.line));
  for (const cell of table.cells) {
    const mine = placed.filter((p) => {
      const [x, y] = centre(p.line.bbox);
      return inside(cell.bbox, x, y, 0.5);
    });
    mine.sort((a, b) => a.line.baseline - b.line.baseline || a.line.bbox[0] - b.line.bbox[0]);
    let current: { from: WordParagraph; lines: WordLine[] } | undefined;
    const groups: { from: WordParagraph; lines: WordLine[] }[] = [];
    for (const p of mine) {
      if (current && current.from === p.paragraph) current.lines.push(p.line);
      else groups.push((current = { from: p.paragraph, lines: [p.line] }));
      taken.lines.add(p.line);
    }
    const blocks: (WordParagraph | WordPicture)[] = groups.map((g) => {
      const made = remake(g.from, g.lines, nextId());
      if (g.lines.length === 1)
        made.align = alignIn(g.lines[0], cell.bbox[0], cell.bbox[2], made.rtl);
      return made;
    });
    for (const picture of pictures) {
      if (taken.pictures.has(picture)) continue;
      const [x, y] = centre(picture.bbox);
      if (!inside(cell.bbox, x, y)) continue;
      taken.pictures.add(picture);
      blocks.push(picture);
    }
    blocks.sort((a, b) => a.bbox[1] - b.bbox[1]);
    cell.blocks = blocks;
  }
  const words = table.cells
    .flatMap((c) => c.blocks)
    .filter((b) => b.type === 'paragraph') as WordParagraph[];
  const rtl = words.filter((p) => p.rtl).length;
  table.rtl = rtl > 0 && rtl >= words.length / 2;
}

function ruledTables(
  prims: Primitives,
  paragraphs: WordParagraph[],
  pictures: WordPicture[],
  used: Set<Rule>,
  usedFills: Set<Fill>,
  taken: Taken,
  nextId: () => number,
): { rect: Rect; border: Border }[] {
  const frames: { rect: Rect; border: Border }[] = [];
  const free = prims.rules.filter((r) => !used.has(r));
  const hs = segments(free, false);
  const vs = segments(free, true);
  const all = [...hs, ...vs];
  const parent = all.map((_, i) => i);
  const tol = 2.5;
  for (let i = 0; i < hs.length; i++)
    for (let j = 0; j < vs.length; j++) {
      const h = hs[i];
      const v = vs[j];
      if (v.pos >= h.a - tol && v.pos <= h.b + tol && h.pos >= v.a - tol && h.pos <= v.b + tol)
        join(parent, i, hs.length + j);
    }
  const groups = new Map<number, number[]>();
  all.forEach((_, i) => {
    const root = find(parent, i);
    const group = groups.get(root);
    if (group) group.push(i);
    else groups.set(root, [i]);
  });
  const pageArea = prims.width * prims.height;
  for (const members of groups.values()) {
    const H = members.filter((i) => i < hs.length).map((i) => hs[i]);
    const V = members.filter((i) => i >= hs.length).map((i) => vs[i - hs.length]);
    if (H.length < 2 || V.length < 2) continue;
    const bbox: Rect = [
      Math.min(...H.map((h) => h.a), ...V.map((v) => v.pos)),
      Math.min(...V.map((v) => v.a), ...H.map((h) => h.pos)),
      Math.max(...H.map((h) => h.b), ...V.map((v) => v.pos)),
      Math.max(...V.map((v) => v.b), ...H.map((h) => h.pos)),
    ];
    if (width(bbox) < 8 || height(bbox) < 6) continue;
    const xs = cluster([...V.map((v) => v.pos), ...H.flatMap((h) => [h.a, h.b])], tol).filter(
      (x) => x >= bbox[0] - 1 && x <= bbox[2] + 1,
    );
    const ys = cluster([...H.map((h) => h.pos), ...V.flatMap((v) => [v.a, v.b])], tol).filter(
      (y) => y >= bbox[1] - 1 && y <= bbox[3] + 1,
    );
    if (xs.length < 2 || ys.length < 2 || (xs.length - 1) * (ys.length - 1) > 2500) continue;
    const coverage = (list: Segment[], pos: number, a: number, b: number) => {
      let best: Segment | undefined;
      let covered = 0;
      for (const s of list) {
        if (Math.abs(s.pos - pos) > tol) continue;
        const o = overlap(s.a, s.b, a, b);
        if (o > 0) {
          covered += o;
          if (!best || s.width > best.width) best = s;
        }
      }
      return covered >= (b - a) * 0.6 ? best : undefined;
    };
    const hEdge = (y: number, x0: number, x1: number) => coverage(H, y, x0, x1);
    const vEdge = (x: number, y0: number, y1: number) => coverage(V, x, y0, y1);
    const placed = linesIn(paragraphs, bbox).filter((p) => !taken.lines.has(p.line));
    const grid = gridCells(xs, ys, hEdge, vEdge);
    // a frame around most of the page is the page's border, not a table
    if (grid.length === 1 && area(bbox) > pageArea * 0.5) {
      const thickest = [...H, ...V].sort((a, b) => b.width - a.width)[0];
      frames.push({ rect: bbox, border: { width: thickest.width, color: thickest.color } });
      for (const seg of [...H, ...V]) for (const r of seg.rules) used.add(r);
      continue;
    }
    // lines with no text in them (the grid of a chart) are a drawing
    if (!placed.length) continue;
    // a grid of lines with shapes in it and text in few of its cells is a chart
    const shapesIn = prims.shapes.filter((s) => inside(bbox, ...centre(s.bbox))).length;
    const cellRect = (c: { row: number; col: number; rowSpan: number; colSpan: number }): Rect => [
      xs[c.col],
      ys[c.row],
      xs[c.col + c.colSpan],
      ys[c.row + c.rowSpan],
    ];
    const withText = grid.filter((c) =>
      placed.some((p) => inside(cellRect(c), ...centre(p.line.bbox))),
    ).length;
    if (grid.length >= 4 && shapesIn > 0 && withText < grid.length * 0.3) continue;
    const border = (s: Segment | undefined): Border | undefined =>
      s ? { width: s.width, color: s.color } : undefined;
    const cells: WordCell[] = grid.map((c) => {
      const rect = cellRect(c);
      return {
        ...c,
        bbox: rect,
        borders: {
          top: border(hEdge(rect[1], rect[0], rect[2])),
          bottom: border(hEdge(rect[3], rect[0], rect[2])),
          left: border(vEdge(rect[0], rect[1], rect[3])),
          right: border(vEdge(rect[2], rect[1], rect[3])),
        },
        blocks: [],
      };
    });
    for (const cell of cells) {
      const fill = prims.fills.find(
        (f) =>
          !usedFills.has(f) &&
          area(intersect(f.rect, cell.bbox)) >= area(cell.bbox) * 0.7 &&
          area(intersect(f.rect, pad(bbox, 2))) >= area(f.rect) * 0.8,
      );
      if (fill) cell.fill = fill.color;
    }
    for (const f of prims.fills)
      if (area(intersect(f.rect, pad(bbox, 2))) >= area(f.rect) * 0.8) usedFills.add(f);
    const table: WordTable = {
      type: 'table',
      id: nextId(),
      bbox,
      xs,
      ys,
      cells,
      ruled: true,
      rtl: false,
    };
    fillCells(table, paragraphs, pictures, taken, nextId);
    // a table of right-to-left text reads from its right side (cells of numbers alone do not count)
    const worded = table.cells
      .flatMap((c) => c.blocks)
      .filter((b): b is WordParagraph => b.type === 'paragraph' && /\p{L}/u.test(paragraphText(b)));
    table.rtl = worded.length > 0 && worded.filter((b) => b.rtl).length > worded.length / 2;
    for (const s of [...H, ...V]) for (const r of s.rules) used.add(r);
    taken.tables.push(table);
  }
  return frames;
}

// ---- drawings -----------------------------------------------------------------------------------------

/** Rectangles that overlap (within `d`) joined into one, as long as `may` allows the joined one. */
function mergeOverlapping(rects: Rect[], d: number, may: (r: Rect) => boolean): Rect[] {
  const out = [...rects];
  for (let changed = true; changed;) {
    changed = false;
    for (let a = 0; a < out.length && !changed; a++)
      for (let b = a + 1; b < out.length && !changed; b++) {
        if (area(intersect(pad(out[a], d), out[b])) <= 0) continue;
        const joined = union(out[a], out[b]);
        if (!may(joined)) continue;
        out[a] = joined;
        out.splice(b, 1);
        changed = true;
      }
  }
  return out;
}

function drawings(
  prims: Primitives,
  paragraphs: WordParagraph[],
  pictures: WordPicture[],
  used: Set<Rule>,
  usedFills: Set<Fill>,
  taken: Taken,
  body: number,
  tools: LayoutTools,
): { pictures: WordPicture[]; bullets: Map<WordLine, Rect> } {
  const out: WordPicture[] = [];
  const bullets = new Map<WordLine, Rect>();
  const free = paragraphs.flatMap((p) =>
    p.lines.filter((l) => !taken.lines.has(l)).map((line) => ({ p, line })),
  );
  const holdsText = (r: Rect) => free.some(({ line }) => inside(r, ...centre(line.bbox)));
  const inTable = (r: Rect) => taken.tables.some((t) => inside(t.bbox, ...centre(r)));
  // The bars of a chart: boxes of one colour on one base (or from one side), of different lengths. The values
  // written on them are labels of the drawing, not text of the page.
  const bar = (f: Fill) => {
    const [x0, y0, x1, y1] = f.rect;
    return prims.fills.some(
      (g) =>
        g !== f &&
        sameColour(g.color, f.color) &&
        ((Math.abs(g.rect[3] - y1) <= 1 &&
          Math.abs(height(g.rect) - (y1 - y0)) > 1 &&
          overlap(g.rect[0], g.rect[2], x0, x1) <= 0) ||
          (Math.abs(g.rect[0] - x0) <= 1 &&
            Math.abs(width(g.rect) - (x1 - x0)) > 1 &&
            overlap(g.rect[1], g.rect[3], y0, y1) <= 0)),
    );
  };
  const labelsOnly = (r: Rect) =>
    free
      .filter(({ line }) => inside(r, ...centre(line.bbox)))
      .every(({ line }) => wordCount(lineText(line)) <= 3);
  const seeds: Rect[] = [
    ...prims.shapes.map((s: Shape) => s.bbox),
    ...prims.fills
      .filter((f) => !usedFills.has(f) && (!holdsText(f.rect) || (bar(f) && labelsOnly(f.rect))))
      .map((f) => f.rect),
  ].filter((r) => area(r) > 0.5 && !inTable(r));
  if (!seeds.length) return { pictures: out, bullets };
  const rules = prims.rules.filter((r) => !used.has(r));
  const ruleRect = (r: Rule): Rect => [
    r.x0 - r.width / 2,
    r.y0 - r.width / 2,
    r.x1 + r.width / 2,
    r.y1 + r.width / 2,
  ];
  const items: Rect[] = [...seeds, ...rules.map(ruleRect)];
  const parent = items.map((_, i) => i);
  const order = items.map((_, i) => i).sort((a, b) => items[a][0] - items[b][0]);
  for (let i = 0; i < order.length; i++) {
    const a = pad(items[order[i]], 3);
    for (let j = i + 1; j < order.length; j++) {
      const b = items[order[j]];
      if (b[0] > a[2]) break;
      if (overlap(a[1], a[3], b[1], b[3]) > 0) join(parent, order[i], order[j]);
    }
  }
  const groups = new Map<number, number[]>();
  items.forEach((_, i) => {
    const root = find(parent, i);
    const group = groups.get(root);
    if (group) group.push(i);
    else groups.set(root, [i]);
  });
  const pageArea = prims.width * prims.height;
  const free2 = (p: WordParagraph) => p.lines.every((l) => !taken.lines.has(l));
  // long text inside a box or a frame stays text
  const holdsLongText = (r: Rect) =>
    paragraphs.some(
      (p) =>
        free2(p) &&
        inside(r, ...centre(p.bbox)) &&
        (p.lines.length >= 3 || wordCount(paragraphText(p)) > 25),
    );
  // parts of one drawing that do not touch (a legend beside its chart, the bars of a chart) are one drawing
  let regions = [...groups.values()]
    .filter((members) => members.some((i) => i < seeds.length)) // rules alone are separators, not drawings
    .map((members) => unionAll(members.map((i) => items[i])))
    .filter((r) => width(r) >= 3 || height(r) >= 3);
  const may = (r: Rect) => !holdsLongText(r);
  regions = mergeOverlapping(regions, 2, may);
  // a picture under or over a drawing is part of it: drawn together, nothing comes out twice
  for (let changed = true; changed;) {
    changed = false;
    for (const pic of pictures) {
      if (taken.pictures.has(pic)) continue;
      const k = regions.findIndex(
        (r) => area(intersect(r, pic.bbox)) > 1 && may(union(r, pic.bbox)),
      );
      if (k < 0) continue;
      regions[k] = union(regions[k], pic.bbox);
      taken.pictures.add(pic);
      changed = true;
    }
    if (changed) regions = mergeOverlapping(regions, 2, may);
  }
  // shapes in a row (a box, a circle and an arrow beside each other) are one drawing
  for (let changed = true; changed;) {
    changed = false;
    for (let a = 0; a < regions.length && !changed; a++)
      for (let b = 0; b < regions.length && !changed; b++) {
        if (a === b) continue;
        const [p, q] = [regions[a], regions[b]];
        const gap = q[0] - p[2];
        if (gap < 0 || gap > body * 4) continue;
        if (overlap(p[1], p[3], q[1], q[3]) < Math.min(height(p), height(q)) * 0.5) continue;
        const joined = union(p, q);
        if (!may(joined)) continue;
        regions[a] = joined;
        regions.splice(b, 1);
        changed = true;
      }
  }
  const kept: { bbox: Rect; texts: Set<WordParagraph> }[] = [];
  for (const bbox of regions) {
    // a small mark at the start of a line is that line's bullet (the line may have been read into the paragraph of
    // the item above it, when the bullets are drawn and not written)
    if (width(bbox) <= body * 1.4 && height(bbox) <= body * 1.4) {
      const [, cy] = centre(bbox);
      let owner: WordLine | undefined;
      for (const p of paragraphs)
        for (const line of p.lines)
          if (
            !taken.lines.has(line) &&
            !bullets.has(line) &&
            cy >= line.bbox[1] - 1 &&
            cy <= line.bbox[3] + 1 &&
            line.bbox[0] >= bbox[2] - 0.5 &&
            line.bbox[0] - bbox[2] <= Math.max(p.size, body) * 2.5 &&
            (!owner || line.bbox[0] < owner.bbox[0])
          )
            owner = line;
      if (owner) {
        bullets.set(owner, bbox);
        continue;
      }
    }
    if (holdsLongText(bbox)) continue;
    const near = pad(bbox, Math.max(6, body * 0.6));
    const labels = paragraphs.filter(
      (p) =>
        free2(p) &&
        area(intersect(p.bbox, near)) > 0 &&
        p.lines.length <= 2 &&
        wordCount(paragraphText(p)) <= 12,
    );
    const within = paragraphs.filter((p) => free2(p) && inside(bbox, ...centre(p.bbox)));
    const outside = paragraphs.filter(
      (p) => free2(p) && !within.includes(p) && !labels.includes(p),
    );
    if (area(bbox) > pageArea * 0.7 && outside.length > 2) continue;
    const grown = labels.reduce((r, p) => union(r, p.bbox), bbox);
    kept.push({ bbox: grown, texts: new Set([...labels, ...within]) });
  }
  // drawings that came to overlap once their labels were taken in are one drawing
  for (let changed = true; changed;) {
    changed = false;
    for (let a = 0; a < kept.length && !changed; a++)
      for (let b = a + 1; b < kept.length && !changed; b++) {
        if (area(intersect(pad(kept[a].bbox, 1), kept[b].bbox)) <= 0) continue;
        const joined = union(kept[a].bbox, kept[b].bbox);
        if (holdsLongText(joined)) continue;
        kept[a] = { bbox: joined, texts: new Set([...kept[a].texts, ...kept[b].texts]) };
        kept.splice(b, 1);
        changed = true;
      }
  }
  for (const { bbox: grown, texts } of kept) {
    const bbox = intersect(pad(grown, 1.5), [0, 0, prims.width, prims.height]);
    const picture = tools.render(bbox);
    picture.drawing = true;
    out.push(picture);
    for (const p of paragraphs)
      if (texts.has(p) || (free2(p) && inside(bbox, ...centre(p.bbox))))
        for (const l of p.lines) taken.lines.add(l);
    for (const pic of pictures) if (inside(bbox, ...centre(pic.bbox))) taken.pictures.add(pic);
  }
  return { pictures: out, bullets };
}

// ---- boxes and grounds -------------------------------------------------------------------------------

/** How light a colour is to the eye, from 0 (black) to 1 (white). */
function luminance(c: RGB): number {
  const linear = (v: number) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * linear(c[0]) + 0.7152 * linear(c[1]) + 0.0722 * linear(c[2]);
}
/** Words in this colour cannot be read on a white page (less than half the contrast of grey text). */
const unreadableOnWhite = (c: RGB) => 1.05 / (luminance(c) + 0.05) < 2;

/**
 * A box filled with a colour with text in it (a banner, a note on a coloured ground, white words on a dark box): a
 * table of one cell with that colour behind its text, so the words stay as they were and as readable. A box that
 * covers half the page or more is the page's ground, and a box the text runs out of is a mark behind part of it
 * (a highlight): both are left as they are.
 */
function filledBoxes(
  prims: Primitives,
  paragraphs: WordParagraph[],
  pictures: WordPicture[],
  usedFills: Set<Fill>,
  taken: Taken,
  nextId: () => number,
) {
  const pageArea = prims.width * prims.height;
  const fills = prims.fills
    .filter(
      (f) =>
        !usedFills.has(f) &&
        !white(f.color) &&
        area(f.rect) < pageArea * 0.5 &&
        width(f.rect) > 8 &&
        height(f.rect) > 6,
    )
    .sort((a, b) => area(a.rect) - area(b.rect));
  for (const fill of fills) {
    if (taken.tables.some((t) => area(intersect(t.bbox, fill.rect)) > 0)) continue;
    // boxes of one colour in a stack (the stripes of a table) or in a row on one base (the bars of a chart) are no
    // boxes of text: their table or drawing is found by itself
    const [x0, y0, x1, y1] = fill.rect;
    const kin = prims.fills.filter(
      (f) =>
        f !== fill &&
        sameColour(f.color, fill.color) &&
        ((Math.abs(f.rect[0] - x0) <= 1 &&
          Math.abs(f.rect[2] - x1) <= 1 &&
          Math.min(Math.abs(f.rect[1] - y1), Math.abs(y0 - f.rect[3])) <= (y1 - y0) * 2) ||
          (Math.abs(f.rect[3] - y1) <= 1 &&
            Math.min(Math.abs(f.rect[0] - x1), Math.abs(x0 - f.rect[2])) <= (x1 - x0) * 2)),
    );
    if (kin.length) continue;
    const box = pad(fill.rect, 1);
    const within = (l: WordLine) =>
      inside(box, l.bbox[0], l.bbox[1]) && inside(box, l.bbox[2], l.bbox[3]);
    const free = paragraphs.filter((p) => p.lines.some((l) => !taken.lines.has(l)));
    const mine = free.filter((p) => inside(box, ...centre(p.bbox)));
    if (!mine.length || !mine.every((p) => p.lines.every(within))) continue;
    // texts side by side in it are the cells of a row, not the text of a box
    if (
      mine.some((p) =>
        mine.some((q) => q !== p && overlap(p.bbox[1], p.bbox[3], q.bbox[1], q.bbox[3]) > 1),
      )
    )
      continue;
    // no other text runs into it
    if (
      free.some(
        (p) =>
          !mine.includes(p) &&
          p.lines.some((l) => !taken.lines.has(l) && area(intersect(l.bbox, fill.rect)) > 1),
      )
    )
      continue;
    const table: WordTable = {
      type: 'table',
      id: nextId(),
      bbox: [...fill.rect],
      xs: [fill.rect[0], fill.rect[2]],
      ys: [fill.rect[1], fill.rect[3]],
      cells: [
        {
          row: 0,
          col: 0,
          rowSpan: 1,
          colSpan: 1,
          bbox: [...fill.rect],
          fill: fill.color,
          borders: {},
          blocks: [],
        },
      ],
      ruled: true,
      rtl: false,
      box: true,
    };
    fillCells(table, paragraphs, pictures, taken, nextId);
    usedFills.add(fill);
    taken.tables.push(table);
  }
}

// ---- unruled tables -----------------------------------------------------------------------------------

/** Gaps across a set of boxes that no box crosses, at least `min` wide: [start, end] of each. */
function gutters(boxes: Rect[], min: number): [number, number][] {
  const spans = boxes.map((b) => [b[0], b[2]] as [number, number]).sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  let end = -Infinity;
  for (const [a, b] of spans) {
    if (end > -Infinity && a - end >= min) out.push([end, a]);
    end = Math.max(end, b);
  }
  return out;
}

/**
 * Short lines that could be cells of a table: a few words each, and no running text (in running text a line goes on
 * into the next one, which then starts with a small letter or follows a hyphen).
 */
function cellLines(p: WordParagraph): boolean {
  if (p.rule || p.field || p.turned || p.side || p.tabs || !p.lines.length) return false;
  const texts = p.lines.map((l) => lineText(l).trim());
  if (texts.some((t) => wordCount(t) > 6) || texts.join(' ').split(/\s+/).length > texts.length * 4)
    return false;
  const goesOn = texts
    .slice(1)
    .filter((t, k) => /^\p{Ll}/u.test(t) || /[-\u2010\u00ad]$/u.test(texts[k])).length;
  return goesOn <= (texts.length - 1) * 0.3;
}

/**
 * The cells of a table without lines, read as one paragraph for each column: the paragraph reading joins the lines of
 * a column, since they follow each other at the line spacing. Where paragraphs of short lines stand side by side with
 * their lines on the same baselines, each line is a cell again (a paragraph of its own), so the rows can be found.
 */
function splitColumnsOfCells(paragraphs: WordParagraph[], nextId: () => number): WordParagraph[] {
  const cells = paragraphs.filter(cellLines);
  const lines = cells.flatMap((p) => p.lines.map((line) => ({ p, line })));
  const beside = (p: WordParagraph, line: WordLine) =>
    lines.some(
      (o) =>
        o.p !== p &&
        Math.abs(o.line.baseline - line.baseline) <= Math.max(1.5, p.size * 0.15) &&
        (o.line.bbox[0] >= line.bbox[2] + 1 || o.line.bbox[2] <= line.bbox[0] - 1),
    );
  return paragraphs.flatMap((p) => {
    if (p.lines.length < 2 || !cells.includes(p)) return [p];
    const shared = p.lines.filter((line) => beside(p, line)).length;
    if (shared < 2 || shared < p.lines.length * 0.8) return [p];
    return p.lines.map((line) => remake(p, [line], nextId()));
  });
}

function unruledTables(
  paragraphs: WordParagraph[],
  rules: Rule[],
  used: Set<Rule>,
  fills: Fill[],
  usedFills: Set<Fill>,
  taken: Taken,
  body: number,
  nextId: () => number,
) {
  const free = paragraphs.filter((p) => p.lines.every((l) => !taken.lines.has(l)) && !p.side);
  const rows: WordParagraph[][] = [];
  for (const p of [...free].sort((a, b) => a.lines[0].baseline - b.lines[0].baseline)) {
    const row = rows[rows.length - 1];
    if (
      row &&
      Math.abs(row[0].lines[0].baseline - p.lines[0].baseline) <= Math.max(2.5, p.size * 0.2)
    )
      row.push(p);
    else rows.push([p]);
  }
  for (const row of rows) row.sort((a, b) => a.bbox[0] - b.bbox[0]);
  const cellLike = (p: WordParagraph) => p.lines.length <= 6 && wordCount(paragraphText(p)) <= 60;
  const multi = (row: WordParagraph[]) =>
    row.length >= 2 &&
    row.every(cellLike) &&
    row.every((p, i) => i === 0 || p.bbox[0] - row[i - 1].bbox[2] >= 1);
  let i = 0;
  while (i < rows.length) {
    if (!multi(rows[i])) {
      i++;
      continue;
    }
    // grow downwards while the rows keep the columns
    const group: WordParagraph[][] = [rows[i]];
    let j = i + 1;
    const pitch = () => {
      if (group.length < 2) return Infinity;
      const b = group.map((r) => r[0].lines[0].baseline);
      return Math.max(...b.slice(1).map((v, k) => v - b[k]));
    };
    while (j < rows.length) {
      const next = rows[j];
      const lastBottom = Math.max(...group[group.length - 1].map((p) => p.bbox[3]));
      const gap = next[0].bbox[1] - lastBottom;
      if (gap > Math.max(body * 3, Math.min(pitch(), body * 6))) break;
      const boxes = [...group.flat(), ...next].map((p) => p.bbox);
      const g = gutters(boxes, 1);
      if (!g.length) break;
      // once rows show the table's spacing and columns: a row much further off, or one that brings columns of its
      // own, is the start of something else (another table under this one)
      if (group.length >= 2) {
        const gaps = group
          .slice(1)
          .map(
            (r, k) =>
              Math.min(...r.map((p) => p.bbox[1])) - Math.max(...group[k].map((p) => p.bbox[3])),
          );
        if (gap > Math.max(...gaps) * 1.8 + 2) break;
        if (
          g.length >
          gutters(
            group.flat().map((p) => p.bbox),
            1,
          ).length
        )
          break;
      }
      const fits =
        multi(next) ||
        (next.length === 1 && cellLike(next[0]) && j + 1 < rows.length && multi(rows[j + 1]));
      if (!fits) break;
      group.push(next);
      j++;
    }
    const all = group.flat();
    // columns: what stands under one another, however close the next column comes (a cell filled to its edge)
    const cuts = gutters(
      all.map((p) => p.bbox),
      1,
    ).map(([a, b]) => (a + b) / 2);
    const cols = cuts.length + 1;
    const slot = (p: WordParagraph) => {
      const c = (p.bbox[0] + p.bbox[2]) / 2;
      let k = 0;
      while (k < cuts.length && c > cuts[k]) k++;
      return k;
    };
    const spread = (values: number[]) => Math.max(...values) - Math.min(...values);
    const columns = Array.from({ length: cols }, (_, k) => {
      const mine = all.filter((p) => slot(p) === k);
      const lefts = mine.map((p) => p.bbox[0]);
      const rights = mine.map((p) => p.bbox[2]);
      const rtl = mine.filter((p) => p.rtl).length > mine.length / 2;
      const byLeft = spread(lefts) <= 1.5;
      const byRight = spread(rights) <= 1.5;
      const figures = mine.every((p) => /^[\d\s.,:%£$€+\-()]+$/u.test(paragraphText(p).trim()));
      const align: WordParagraph['align'] =
        byLeft && !(rtl && byRight) && !(byRight && figures)
          ? 'left'
          : byRight
            ? 'right'
            : spread(mine.map((p) => (p.bbox[0] + p.bbox[2]) / 2)) <= 1.5
              ? 'centre'
              : rtl
                ? 'right'
                : 'left';
      return {
        mine,
        align,
        lined: byLeft || byRight,
        left: Math.min(...lefts),
        right: Math.max(...rights),
        rows: group.filter((r) => r.some((p) => slot(p) === k)).length,
      };
    });
    const filled = group.filter((r) => r.length >= 2).length;
    const words = all.map((p) => wordCount(paragraphText(p))).sort((a, b) => a - b);
    const median = words[Math.floor(words.length / 2)];
    const full = group.every((r) => r.length === cols);
    const ok =
      cols >= 2 &&
      cols <= 12 &&
      // two rows of two: a table only when every cell is there and the columns line up
      (group.length >= 3 ||
        (group.length === 2 && (cols >= 3 || (full && columns.every((c) => c.lined))))) &&
      filled >= Math.min(group.length, 2) &&
      // most cells filled, and every column used by at least two rows: not words scattered over the page
      columns.every((c) => c.rows >= 2) &&
      columns.reduce((n, c) => n + c.rows, 0) >= group.length * cols * 0.6 &&
      median <= 15;
    if (!ok) {
      i++;
      continue;
    }
    // Column edges where the text stands: a column of text set from the left starts where its text starts
    // (the table is written without room inside its cells, so the text stays where it was).
    const xs = [columns[0].left];
    for (let k = 1; k < cols; k++) {
      const before = columns[k - 1];
      const here = columns[k];
      xs.push(
        here.align === 'left'
          ? here.left
          : before.align === 'right'
            ? before.right
            : (before.right + here.left) / 2,
      );
    }
    // the last column ends where its longest text ends, and a little after: a reader's font may set it wider
    xs.push(columns[cols - 1].right + Math.max(6, body * 0.6));
    const tops = group.map((r) => Math.min(...r.map((p) => p.bbox[1])));
    const bottoms = group.map((r) => Math.max(...r.map((p) => p.bbox[3])));
    // each row starts just above its text, so the text stands as far below the row before as on the page
    const ys = tops.map((t, k) => (k === 0 ? t - 2 : Math.max(bottoms[k - 1], t - 2)));
    ys.push(bottoms[bottoms.length - 1] + 2);
    const bbox: Rect = [xs[0], ys[0], xs[cols], ys[ys.length - 1]];
    // the lines drawn across it are its borders (a table with lines between its rows only)
    const across = rules.filter(
      (r) =>
        !used.has(r) &&
        !r.vertical &&
        overlap(r.x0, r.x1, bbox[0], bbox[2]) >= width(bbox) * 0.8 &&
        r.y0 >= bbox[1] - 6 &&
        r.y0 <= bbox[3] + 6,
    );
    const lineAt = (y: number) =>
      across.find((r) => Math.abs(r.y0 - y) <= Math.max(6, (ys[1] - ys[0]) / 2));
    const cells: WordCell[] = [];
    group.forEach((row, r) => {
      for (let c = 0; c < cols; c++) {
        const rect: Rect = [xs[c], ys[r], xs[c + 1], ys[r + 1]];
        const above = lineAt(ys[r]);
        const below = lineAt(ys[r + 1]);
        const cell: WordCell = {
          row: r,
          col: c,
          rowSpan: 1,
          colSpan: 1,
          bbox: rect,
          borders: {
            ...(above ? { top: { width: above.width, color: above.color } } : {}),
            ...(below ? { bottom: { width: below.width, color: below.color } } : {}),
          },
          blocks: row
            .filter((p) => slot(p) === c)
            .map((p) => ({
              ...p,
              id: nextId(),
              align: p.lines.length === 1 ? columns[c].align : p.align,
            })),
        };
        const fill = fills.find(
          (f) => !usedFills.has(f) && area(intersect(f.rect, rect)) >= area(rect) * 0.6,
        );
        if (fill) cell.fill = fill.color;
        cells.push(cell);
      }
    });
    for (const r of across) if (lineAt(r.y0) === r) used.add(r);
    for (const p of all) for (const l of p.lines) taken.lines.add(l);
    const rtl = all.filter((p) => p.rtl).length >= all.length / 2;
    taken.tables.push({ type: 'table', id: nextId(), bbox, xs, ys, cells, ruled: false, rtl });
    i = j;
  }
}

// ---- bullets and numbers ------------------------------------------------------------------------------

/** Signs that are bullets wherever they stand, with the private signs Word and LibreOffice take from symbol fonts. */
const BULLET_SIGNS = '•◦▪▫■□●○◆◇►▸▹➢➤✓✔✗✘‣⁃∙·';
/** Signs that are also written in text (a dash, a star, the letter o): bullets only where a list shows they are. */
const WEAK_SIGNS = '\\-–—*o';
const BULLET = new RegExp(`^[${BULLET_SIGNS}\\-–—*]$`, 'u');
const BULLET_START = new RegExp(`^([${BULLET_SIGNS}])\\s*`, 'u');
const WEAK_START = new RegExp(`^([${WEAK_SIGNS}])\\s+(?=\\S)`, 'u');
/** The private signs of symbol fonts, as the sign a reader of the Word file sees. */
const PRIVATE_BULLETS: Record<string, string> = {
  '': '•',
  '': '▪',
  '': '➢',
  '': '❖',
  '': '✓',
};
export const bulletSign = (sign: string) => PRIVATE_BULLETS[sign] ?? sign;

const ROMAN = /^(?=[ivxlc])(c{0,3})(xc|xl|l?x{0,3})(ix|iv|v?i{0,3})$/;
function romanValue(text: string): number {
  const values: Record<string, number> = { i: 1, v: 5, x: 10, l: 50, c: 100 };
  let total = 0;
  for (let k = 0; k < text.length; k++) {
    const v = values[text[k]];
    const next = values[text[k + 1]] ?? 0;
    total += v < next ? -v : v;
  }
  return total;
}
const digits = (text: string) =>
  Number(
    text
      .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x660))
      .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x6f0)),
  );
type NumberFormat = NonNullable<ListMarker['format']>;
type Reading = Pick<ListMarker, 'value' | 'format' | 'pattern' | 'alt'>;

/**
 * A single letter that is also a roman number ("i", "v", "x", "l", "c"): the reading with the smaller value comes
 * first ("i." is one, "c)" the third letter) and the other is kept for the list to decide.
 */
function letterOrRoman(letter: string, pattern: string): Reading {
  const lower = letter.toLowerCase();
  const upper = letter !== lower;
  const asLetter = {
    value: lower.charCodeAt(0) - 96,
    format: (upper ? 'upperLetter' : 'lowerLetter') as NumberFormat,
  };
  if (!ROMAN.test(lower)) return { ...asLetter, pattern };
  const asRoman = {
    value: romanValue(lower),
    format: (upper ? 'upperRoman' : 'lowerRoman') as NumberFormat,
  };
  const [first, other] = asRoman.value < asLetter.value ? [asRoman, asLetter] : [asLetter, asRoman];
  return {
    ...first,
    pattern,
    alt: other as {
      value: number;
      format: 'lowerLetter' | 'upperLetter' | 'lowerRoman' | 'upperRoman';
    },
  };
}
const roman = (text: string, pattern: string, upper = false): Reading | undefined =>
  ROMAN.test(text.toLowerCase())
    ? {
        value: romanValue(text.toLowerCase()),
        format: upper ? 'upperRoman' : 'lowerRoman',
        pattern,
      }
    : undefined;

/**
 * A number in front of a list item, read off the start of its text. A number of figures, or a roman number of two
 * letters or more, may stand right against a capital ("10.Disputes", "vii.Seventh"): a word processor leaves no room
 * when the number is wider than the place kept for it.
 */
export function readNumber(
  text: string,
): (Omit<ListMarker, 'x' | 'textX' | 'kind'> & { length: number }) | undefined {
  const forms: [RegExp, (m: RegExpExecArray) => Reading | undefined][] = [
    [
      /^([\d٠-٩۰-۹]{1,3})([.)])(\s+|$)/u,
      (m) => ({ value: digits(m[1]), format: 'decimal', pattern: `%1${m[2]}` }),
    ],
    [
      /^(\d{1,3})([.)])(?=\p{Lu})/u,
      (m) => ({ value: digits(m[1]), format: 'decimal', pattern: `%1${m[2]}` }),
    ],
    [
      /^\(([\d٠-٩۰-۹]{1,3})\)(\s+|$)/u,
      (m) => ({ value: digits(m[1]), format: 'decimal', pattern: '(%1)' }),
    ],
    [/^\(([ivxlc]{2,6})\)(\s+|$)/, (m) => roman(m[1], '(%1)')],
    [/^\(([a-z])\)(\s+|$)/, (m) => letterOrRoman(m[1], '(%1)')],
    [/^([ivxlc]{2,6})([.)])(\s+|$)/, (m) => roman(m[1], `%1${m[2]}`)],
    [/^([ivxlc]{2,6})([.)])(?=\p{Lu})/u, (m) => roman(m[1], `%1${m[2]}`)],
    [/^([a-z])([.)])(\s+|$)/, (m) => letterOrRoman(m[1], `%1${m[2]}`)],
    [/^\(([IVXLC]{2,6})\)(\s+|$)/, (m) => roman(m[1], '(%1)', true)],
    [/^\(([A-Z])\)(\s+|$)/, (m) => letterOrRoman(m[1], '(%1)')],
    [/^([IVXLC]{2,6})([.)])(\s+|$)/, (m) => roman(m[1], `%1${m[2]}`, true)],
    [/^([A-Z])([.)])(\s+|$)/, (m) => letterOrRoman(m[1], `%1${m[2]}`)],
  ];
  for (const [form, read] of forms) {
    const m = form.exec(text);
    if (!m) continue;
    const found = read(m);
    if (found) return { ...found, text: m[0].trim(), length: m[0].length };
  }
  return undefined;
}

/** Where the letter at `index` of a paragraph's first line starts, when its run knows where each letter is. */
function letterX(p: WordParagraph, index: number): number | undefined {
  let k = index;
  for (const run of p.lines[0].runs) {
    if (k < run.text.length) {
      while (k < run.text.length && /\s/u.test(run.text[k])) k++;
      if (k >= run.text.length) return undefined;
      return run.xs && run.xs.length === run.text.length ? run.xs[k] : undefined;
    }
    k -= run.text.length;
  }
  return undefined;
}

/** A paragraph that is nothing but a bullet or a number: the sign of the item whose text stands beside it. */
function loneSign(
  p: WordParagraph,
): { kind: 'bullet' | 'number'; text: string; reading?: Reading } | undefined {
  if (p.lines.length !== 1 || p.rule || p.field || p.turned) return undefined;
  const text = paragraphText(p).trim();
  if (BULLET.test(text)) return { kind: 'bullet', text };
  const number = readNumber(text);
  if (number && number.text === text) return { kind: 'number', text, reading: number };
  return undefined;
}

/** How a line starts a list item of its own: the sign or number at its start, and how many letters they take. */
function signAt(
  line: WordLine,
):
  | { kind: 'bullet' | 'number'; weak: boolean; text: string; length: number; reading?: Reading }
  | undefined {
  const all = lineText(line);
  const lead = all.match(/^\s*/u)![0].length;
  const rest = all.slice(lead);
  const bullet = BULLET_START.exec(rest);
  if (bullet && rest.length > bullet[0].length)
    return { kind: 'bullet', weak: false, text: bullet[1], length: lead + bullet[0].length };
  const weak = WEAK_START.exec(rest);
  if (weak) return { kind: 'bullet', weak: true, text: weak[1], length: lead + weak[0].length };
  // (a number alone is an item with no text yet)
  const number = readNumber(rest);
  if (number)
    return {
      kind: 'number',
      weak: false,
      text: number.text,
      length: lead + number.length,
      reading: number,
    };
  return undefined;
}

/**
 * Lines that start list items of their own, joined to the line above by the paragraph reading (a number set close to
 * its text, "10.Disputes", a "·" bullet): a paragraph of their own again. A bullet sign always starts an item; a
 * number, a dash or a star does when the paragraph's first line starts with one where this line starts, when the line
 * stands out to the left of the line above, or when two or more lines of the paragraph start with numbers in a row.
 */
export function splitItems(p: WordParagraph, nextId: () => number): WordParagraph[] {
  if (p.lines.length < 2 || p.rule || p.field || p.turned) return [p];
  const startOf = (l: WordLine) => (p.rtl ? -l.bbox[2] : l.bbox[0]);
  const signs = p.lines.map(signAt);
  const first = signs[0];
  const cuts = new Set<number>();
  for (let i = 1; i < p.lines.length; i++) {
    const sign = signs[i];
    if (!sign) continue;
    const line = p.lines[i];
    if (sign.kind === 'bullet' && !sign.weak) {
      cuts.add(i);
      continue;
    }
    const alike =
      first &&
      first.kind === sign.kind &&
      (sign.kind === 'bullet'
        ? first.text === sign.text
        : first.reading?.pattern === sign.reading?.pattern) &&
      Math.abs(startOf(line) - startOf(p.lines[0])) <= 2;
    const outdented = startOf(line) < startOf(p.lines[i - 1]) - 2;
    // numbers of one kind at one place, one after the other
    const sequence =
      sign.kind === 'number' &&
      signs.some(
        (other, k) =>
          k !== i &&
          other?.kind === 'number' &&
          other.reading?.pattern === sign.reading?.pattern &&
          Math.abs(startOf(p.lines[k]) - startOf(line)) <= 2 &&
          Math.abs((other.reading?.value ?? 0) - (sign.reading?.value ?? 0)) === Math.abs(k - i),
      );
    if (alike || (outdented && sign.kind === 'number') || sequence) cuts.add(i);
  }
  if (!cuts.size) return [p];
  const parts: WordLine[][] = [[]];
  p.lines.forEach((line, i) => {
    if (cuts.has(i)) parts.push([]);
    parts[parts.length - 1].push(line);
  });
  return parts.map((lines) => ({ ...remake(p, lines, nextId()), align: partAlign(p, lines) }));
}

/** Cuts a paragraph of a list before its line `k`: the part from that line on is returned (the item it starts). */
function cutBefore(
  list: WordParagraph[],
  q: WordParagraph,
  k: number,
  nextId: () => number,
): WordParagraph {
  if (k <= 0) return q;
  const before = remake(q, q.lines.slice(0, k), nextId());
  const after = remake(q, q.lines.slice(k), nextId());
  if (k > 1) before.align = q.align;
  if (q.lines.length - k > 1) after.align = q.align;
  list.splice(list.indexOf(q), 1, before, after);
  return after;
}

/**
 * A bullet or number standing by itself, with the text of its item further along its line (a number at the margin and
 * the text at a tab, the way word processors set lists): the sign goes to the item, and the paragraph the item's text
 * was read into is cut where the item starts. Nothing of the sign is lost and nothing is left as a note beside the text.
 */
function attachLoneSigns(paragraphs: WordParagraph[], nextId: () => number): WordParagraph[] {
  let list = [...paragraphs];
  const lone = list
    .map((p) => ({ p, sign: loneSign(p) }))
    .filter(
      (x): x is { p: WordParagraph; sign: NonNullable<ReturnType<typeof loneSign>> } => !!x.sign,
    )
    .sort((a, b) => a.p.lines[0].baseline - b.p.lines[0].baseline);
  const signs = new Set(lone.map((x) => x.p));
  for (const { p, sign } of lone) {
    const line = p.lines[0];
    const reach =
      sign.kind === 'number' ? Math.min(144, Math.max(p.size * 7, 72)) : Math.max(p.size * 4, 36);
    let best: { q: WordParagraph; k: number; gap: number } | undefined;
    for (const q of list) {
      if (q === p || signs.has(q) || q.rule || q.field || q.turned || q.side) continue;
      q.lines.forEach((l, k) => {
        if (Math.abs(l.baseline - line.baseline) > Math.max(2, p.size * 0.2)) return;
        const gap = q.rtl ? p.bbox[0] - l.bbox[2] : l.bbox[0] - p.bbox[2];
        if (gap < -0.5 || gap > reach || (k === 0 && q.marker)) return;
        if (!best || gap < best.gap) best = { q, k, gap };
      });
    }
    if (!best) continue;
    const owner = cutBefore(list, best.q, best.k, nextId);
    const at = owner.lines[0];
    owner.marker = {
      kind: sign.kind,
      text: sign.kind === 'bullet' ? bulletSign(sign.text) : sign.text,
      ...(sign.reading
        ? {
            value: sign.reading.value,
            format: sign.reading.format,
            pattern: sign.reading.pattern,
            ...(sign.reading.alt ? { alt: sign.reading.alt } : {}),
          }
        : {}),
      x: owner.rtl ? p.bbox[2] : p.bbox[0],
      textX: owner.rtl ? at.bbox[2] : at.bbox[0],
    };
    delete owner.numberStop;
    list = list.filter((x) => x !== p);
  }
  return list;
}

/** Where the text after the sign of a paragraph's first line starts: from its letters, or from the run after the sign. */
function textAfterSign(p: WordParagraph, length: number): number | undefined {
  const known = letterX(p, length);
  if (known !== undefined) return known;
  let k = length;
  for (const [i, run] of p.lines[0].runs.entries()) {
    if (k <= run.text.length) {
      // the sign is a run of its own: the text starts where the next run does
      if (!run.text.slice(k).trim()) return p.lines[0].runs[i + 1]?.x0;
      return undefined;
    }
    k -= run.text.length;
  }
  return undefined;
}

function markers(
  paragraphs: WordParagraph[],
  drawnBullets: Map<WordLine, Rect>,
  nextId: () => number,
): WordParagraph[] {
  const list = attachLoneSigns(paragraphs, nextId);
  // small marks drawn in front of a line: the bullet of the item that line starts
  for (const [line, rect] of [...drawnBullets].sort((a, b) => a[0].baseline - b[0].baseline)) {
    const q = list.find((x) => x.lines.includes(line));
    if (!q) continue;
    const owner = cutBefore(list, q, q.lines.indexOf(line), nextId);
    if (!owner.marker)
      owner.marker = { kind: 'bullet', text: '•', x: rect[0], textX: line.bbox[0] };
  }
  const items = list.flatMap((p) => splitItems(p, nextId));
  const weak: WordParagraph[] = [];
  for (const p of items) {
    if (p.marker || !p.lines.length) continue;
    const sign = signAt(p.lines[0]);
    if (!sign) continue;
    const stop =
      p.numberStop !== undefined
        ? p.bbox[0] + p.numberStop
        : p.lines[1]
          ? p.lines[1].bbox[0]
          : undefined;
    const after = p.rtl ? undefined : textAfterSign(p, sign.length);
    if (sign.kind === 'bullet') {
      if (sign.weak && after === undefined) continue;
      p.marker = {
        kind: 'bullet',
        text: bulletSign(sign.text),
        x: p.rtl ? p.bbox[2] : p.bbox[0],
        textX: after ?? stop ?? p.bbox[0] + p.size * 1.2,
        strip: sign.length,
      };
      if (sign.weak) weak.push(p);
      continue;
    }
    const number = sign.reading!;
    p.marker = {
      kind: 'number',
      text: sign.text,
      value: number.value,
      format: number.format,
      pattern: number.pattern,
      ...(number.alt ? { alt: number.alt } : {}),
      x: p.rtl ? p.bbox[2] : p.bbox[0],
      textX: after ?? stop ?? p.bbox[0] + p.size * 1.6,
      strip: sign.length,
    };
  }
  // A dash, a star or the letter o in front of a line is a bullet only in a list: another item with the same sign
  // stands at the same place, or the item just above it is one. The letter o needs room after it, as a bullet has.
  for (const p of weak) {
    const at = p.marker!.x;
    const same = weak.some(
      (q) => q !== p && q.marker?.text === p.marker!.text && Math.abs(q.marker!.x - at) <= 2,
    );
    const above = items
      .filter(
        (q) =>
          q !== p &&
          q.bbox[3] <= p.bbox[1] + 1 &&
          p.bbox[1] - q.bbox[3] <= p.size * 2 &&
          overlap(q.bbox[0], q.bbox[2], p.bbox[0], p.bbox[2]) > 0,
      )
      .sort((a, b) => b.bbox[3] - a.bbox[3])[0];
    const room = p.marker!.text !== 'o' || p.marker!.textX - at >= p.size * 0.95;
    if (!room || !(same || (above?.marker && !weak.includes(above)))) delete p.marker;
  }
  return items;
}

// ---- reading order ------------------------------------------------------------------------------------

const top = (b: WordBlock) => b.bbox[1];

/** A paragraph made of single lines that stand apart on one baseline: tab stops keep each where it was. */
function tabbed(
  parts: WordParagraph[],
  columns: [number, number],
  nextId: () => number,
): WordParagraph {
  const sorted = [...parts].sort((a, b) => a.bbox[0] - b.bbox[0]);
  const first = sorted[0];
  const runs: WordRun[] = [];
  const tabs: WordParagraph['tabs'] = [];
  sorted.forEach((p, k) => {
    if (k > 0) {
      const mid = (p.bbox[0] + p.bbox[2]) / 2;
      const atRight = Math.abs(p.bbox[2] - columns[1]) < 4 || p.align === 'right';
      const centred = !atRight && Math.abs(mid - (columns[0] + columns[1]) / 2) < 6;
      tabs.push(
        atRight
          ? { x: p.bbox[2], align: 'right' }
          : centred
            ? { x: mid, align: 'centre' }
            : { x: p.bbox[0], align: 'left' },
      );
      const look = p.lines[0].runs[0];
      runs.push({
        ...look,
        text: '\t',
        underline: false,
        link: undefined,
        x0: p.bbox[0],
        x1: p.bbox[0],
      });
    }
    runs.push(...p.lines[0].runs);
  });
  const bbox = unionAll(sorted.map((p) => p.bbox));
  return {
    ...first,
    id: nextId(),
    bbox,
    lines: [{ ...first.lines[0], bbox, runs }],
    align: 'left',
    tabs,
  };
}

/** Blocks side by side as one row of a table without lines, one cell for each column. */
function rowTable(
  columns: [number, number][],
  byColumn: WordBlock[][],
  nextId: () => number,
): WordBlock[] {
  const all = byColumn.flat();
  const rowTop = Math.min(...all.map((b) => b.bbox[1]));
  const rowBottom = Math.max(...all.map((b) => b.bbox[3]));
  const cells: WordCell[] = columns.map((c, k) => ({
    row: 0,
    col: k,
    rowSpan: 1,
    colSpan: 1,
    bbox: [c[0], rowTop, c[1], rowBottom],
    borders: {},
    blocks: byColumn[k]
      .filter((b): b is WordParagraph | WordPicture => b.type !== 'table')
      .sort((p, q) => top(p) - top(q)),
  }));
  const nested = all.filter((b) => b.type === 'table');
  const xs = [columns[0][0] - 2];
  for (let k = 1; k < columns.length; k++) xs.push((columns[k - 1][1] + columns[k][0]) / 2);
  xs.push(columns[columns.length - 1][1] + 2);
  const paragraphs = all.filter((b): b is WordParagraph => b.type === 'paragraph');
  const table: WordTable = {
    type: 'table',
    id: nextId(),
    bbox: [xs[0], rowTop - 1, xs[xs.length - 1], rowBottom + 1],
    xs,
    ys: [rowTop - 1, rowBottom + 1],
    cells,
    ruled: false,
    rtl: paragraphs.filter((p) => p.rtl).length > paragraphs.length / 2,
  };
  return [table, ...nested];
}

/**
 * Paragraphs that stand side by side with a gap too narrow for columns ("Translation" and its amount): one line
 * with tab stops when each is a single line on one baseline, otherwise one row of a table without lines.
 */
function joinSideBySide(
  list: WordBlock[],
  span: [number, number],
  nextId: () => number,
): WordBlock[] {
  const sorted = [...list].sort((a, b) => top(a) - top(b) || a.bbox[0] - b.bbox[0]);
  const out: WordBlock[] = [];
  let slab: WordBlock[] = [];
  let bottom = -Infinity;
  const flush = () => {
    const byX = [...slab].sort((a, b) => a.bbox[0] - b.bbox[0]);
    const apart = byX.every((b, k) => k === 0 || b.bbox[0] >= byX[k - 1].bbox[2] - 0.5);
    const parts = byX.every(
      (b) => (b.type === 'paragraph' && !b.rule && b.lines.length > 0) || b.type === 'picture',
    );
    if (slab.length < 2 || !apart || !parts) out.push(...slab);
    else {
      const ps = byX.filter((b): b is WordParagraph => b.type === 'paragraph');
      const oneLine =
        ps.length === byX.length &&
        ps.every(
          (p) =>
            p.lines.length === 1 &&
            !p.rtl &&
            Math.abs(p.lines[0].baseline - ps[0].lines[0].baseline) <= Math.max(2, p.size * 0.15),
        );
      if (oneLine) out.push(tabbed(ps, span, nextId));
      else
        out.push(
          ...rowTable(
            byX.map((b) => [b.bbox[0], b.bbox[2]] as [number, number]),
            byX.map((b) => [b]),
            nextId,
          ),
        );
    }
    slab = [];
  };
  for (const b of sorted) {
    if (slab.length && b.bbox[1] < bottom - 1) {
      slab.push(b);
      bottom = Math.max(bottom, b.bbox[3]);
    } else {
      flush();
      slab = [b];
      bottom = b.bbox[3];
    }
  }
  flush();
  return out;
}

/** Columns of a stretch of blocks: the gaps no block crosses, as column edges. */
function columnsOf(blocks: WordBlock[], min: number): [number, number][] {
  const boxes = blocks.map((b) => b.bbox);
  const g = gutters(boxes, min);
  const x0 = Math.min(...boxes.map((b) => b[0]));
  const x1 = Math.max(...boxes.map((b) => b[2]));
  const edges = [x0, ...g.flat(), x1];
  const out: [number, number][] = [];
  for (let k = 0; k + 1 < edges.length; k += 2) out.push([edges[k], edges[k + 1]]);
  return out;
}

function bandsOf(
  blocks: WordBlock[],
  floats: { picture: WordPicture; anchor: WordParagraph }[],
  body: number,
  pageWidth: number,
  nextId: () => number,
): WordBand[] {
  const minGutter = Math.max(6, body * 0.8);
  const sorted = [...blocks].sort((a, b) => top(a) - top(b) || a.bbox[0] - b.bbox[0]);
  // stretches of blocks that stand beside each other
  const slabs: WordBlock[][] = [];
  let bottom = -Infinity;
  for (const b of sorted) {
    if (slabs.length && b.bbox[1] < bottom - 1) slabs[slabs.length - 1].push(b);
    else slabs.push([b]);
    bottom = slabs[slabs.length - 1].length === 1 ? b.bbox[3] : Math.max(bottom, b.bbox[3]);
  }
  // slabs that keep the same gaps between them read as one stretch of columns
  const runs: { blocks: WordBlock[]; gaps: [number, number][] }[] = [];
  const crosses = (b: WordBlock, gap: [number, number]) =>
    b.bbox[0] < gap[1] - 0.5 && b.bbox[2] > gap[0] + 0.5;
  for (const slab of slabs) {
    const gaps = gutters(
      slab.map((b) => b.bbox),
      minGutter,
    );
    const run = runs[runs.length - 1];
    if (run && run.gaps.length && slab.every((b) => run.gaps.every((g) => !crosses(b, g)))) {
      run.blocks.push(...slab);
      continue;
    }
    if (run && !run.gaps.length && !gaps.length) {
      run.blocks.push(...slab);
      continue;
    }
    runs.push({ blocks: [...slab], gaps });
  }
  const bands: WordBand[] = [];
  const single = (list: WordBlock[]): WordBand => {
    const ordered = [...list].sort((a, b) => top(a) - top(b) || a.bbox[0] - b.bbox[0]);
    const x0 = Math.min(...ordered.map((b) => b.bbox[0]));
    const x1 = Math.max(...ordered.map((b) => b.bbox[2]));
    return {
      columns: [[x0, x1]],
      blocks: ordered,
      column: ordered.map(() => 0),
      breaks: false,
      top: Math.min(...ordered.map((b) => b.bbox[1])),
      bottom: Math.max(...ordered.map((b) => b.bbox[3])),
    };
  };
  const span = (list: WordBlock[]): [number, number] => [
    Math.min(...list.map((b) => b.bbox[0])),
    Math.max(pageWidth - 36, ...list.map((b) => b.bbox[2])),
  ];
  for (const run of runs) {
    if (!run.gaps.length) {
      bands.push(single(joinSideBySide(run.blocks, span(run.blocks), nextId)));
      continue;
    }
    const columns = columnsOf(run.blocks, minGutter);
    const byColumn = columns.map((c) =>
      joinSideBySide(
        run.blocks.filter((b) => {
          const mid = (b.bbox[0] + b.bbox[2]) / 2;
          return mid >= c[0] - 0.5 && mid <= c[1] + 0.5;
        }),
        c,
        nextId,
      ),
    );
    const paragraphsOnly = run.blocks.every((b) => b.type === 'paragraph');
    const oneLineEach =
      paragraphsOnly &&
      byColumn.every((list) => list.length === 1) &&
      run.blocks.every((b) => (b as WordParagraph).lines.length === 1) &&
      run.blocks.every(
        (b) =>
          Math.abs(
            (b as WordParagraph).lines[0].baseline -
              (run.blocks[0] as WordParagraph).lines[0].baseline,
          ) <= 2,
      ) &&
      !run.blocks.some((b) => (b as WordParagraph).rtl);
    const runTop = Math.min(...run.blocks.map((b) => b.bbox[1]));
    const runBottom = Math.max(...run.blocks.map((b) => b.bbox[3]));
    const lines = (list: WordBlock[]) =>
      list.reduce(
        (n, b) =>
          n + (b.type === 'paragraph' ? b.lines.length : b.type === 'table' ? b.ys.length : 3),
        0,
      );
    // columns of text: each column has lines of its own (pictures side by side are a row of a table)
    const tall =
      runBottom - runTop >= body * 8 &&
      byColumn.every((list) => lines(list.filter((b) => b.type !== 'picture')) >= 3);
    const widths = columns.map((c) => c[1] - c[0]);
    const narrow = Math.min(...widths);
    const wide = Math.max(...widths);
    if (oneLineEach) {
      bands.push(single([tabbed(run.blocks as WordParagraph[], span(run.blocks), nextId)]));
      continue;
    }
    if (columns.length > 4 || byColumn.some((list) => !list.length)) {
      bands.push(single(run.blocks));
      continue;
    }
    // notes beside the text: a narrow column of short paragraphs next to a wide one
    if (columns.length === 2 && wide >= narrow * 2.2) {
      const k = widths.indexOf(narrow);
      const notes = byColumn[k];
      const main = byColumn[1 - k];
      const stacked = main.every((b, n) =>
        main.every((c, m) => m === n || overlap(b.bbox[1], b.bbox[3], c.bbox[1], c.bbox[3]) < 1),
      );
      const mainLines = main.reduce((n, b) => n + (b.type === 'paragraph' ? b.lines.length : 0), 0);
      if (
        stacked &&
        mainLines >= 4 &&
        notes.every((b) => b.type === 'paragraph' && b.lines.length <= 8)
      ) {
        const ordered = [...main].sort((a, b) => top(a) - top(b));
        for (const note of [...notes].sort((a, b) => top(b) - top(a))) {
          (note as WordParagraph).side = true;
          let at = ordered.findIndex((b) => b.bbox[3] >= note.bbox[1]);
          if (at < 0) at = ordered.length;
          ordered.splice(at, 0, note);
        }
        bands.push({ ...single(main), blocks: ordered, column: ordered.map(() => 0) });
        continue;
      }
    }
    if (tall) {
      const blocksInOrder: WordBlock[] = [];
      const column: number[] = [];
      byColumn.forEach((list, k) => {
        for (const b of [...list].sort((p, q) => top(p) - top(q))) {
          blocksInOrder.push(b);
          column.push(k);
        }
      });
      // each column starts where it started on the page, whatever the reader's fonts do to the lines
      bands.push({
        columns,
        blocks: blocksInOrder,
        column,
        breaks: true,
        top: runTop,
        bottom: runBottom,
      });
      continue;
    }
    // a few lines side by side: one row of a table without lines
    bands.push(single(rowTable(columns, byColumn, nextId)));
  }
  // pictures that float beside text go just before the paragraph they stand by
  for (const { picture, anchor } of floats) {
    const band =
      bands.find((b) => b.blocks.includes(anchor)) ??
      bands.find((b) =>
        b.blocks.some((x) => x.type === 'table' && x.cells.some((c) => c.blocks.includes(anchor))),
      );
    if (!band) {
      bands.push(single([{ ...picture, float: false }]));
      continue;
    }
    const at = band.blocks.indexOf(anchor);
    if (at < 0) {
      band.blocks.unshift(picture);
      band.column.unshift(0);
    } else {
      band.blocks.splice(at, 0, picture);
      band.column.splice(at, 0, band.column[at]);
    }
  }
  // bands from top to bottom; two bands of one column next to each other become one
  bands.sort((a, b) => a.top - b.top);
  const merged: WordBand[] = [];
  for (const band of bands) {
    const last = merged[merged.length - 1];
    if (
      last &&
      last.columns.length === 1 &&
      band.columns.length === 1 &&
      !last.breaks &&
      !band.breaks
    ) {
      last.blocks.push(...band.blocks);
      last.column.push(...band.column);
      last.columns = [
        [
          Math.min(last.columns[0][0], band.columns[0][0]),
          Math.max(last.columns[0][1], band.columns[0][1]),
        ],
      ];
      last.bottom = Math.max(last.bottom, band.bottom);
    } else merged.push(band);
  }
  return merged;
}

// ---- the page -----------------------------------------------------------------------------------------

/** Reads the page as a person would and finds what Word should make of it. */
export function layoutPage(prims: Primitives, index: number, tools: LayoutTools): WordPage {
  const page: WordPage = { index, width: prims.width, height: prims.height, bands: [] };
  const pageArea = prims.width * prims.height;
  let paragraphs = prims.paragraphs;
  let pictures = prims.pictures;
  const visible = paragraphs.filter((p) => !p.invisible);
  const letters = visible.reduce((n, p) => n + paragraphText(p).replace(/\s/g, '').length, 0);
  const big = pictures.filter((p) => area(p.bbox) >= pageArea * 0.6);
  if (big.length && letters < 20) {
    const hidden = paragraphs.filter((p) => p.invisible);
    if (hidden.length) {
      // text recognition added: the text is used, the scan behind it is left out
      // recognition guesses a size for each word: the words of a line get the size most of the line has
      paragraphs = hidden.map((p) => ({
        ...p,
        invisible: false,
        lines: p.lines.map((line) => {
          const weight = new Map<number, number>();
          for (const run of line.runs)
            weight.set(
              Math.round(run.size),
              (weight.get(Math.round(run.size)) ?? 0) + run.text.length,
            );
          const size = [...weight.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? p.size;
          return {
            ...line,
            runs: line.runs.map((run) =>
              Math.abs(run.size - size) <= size * 0.4 ? { ...run, size } : run,
            ),
          };
        }),
      }));
      pictures = pictures.filter((p) => !big.includes(p));
      page.recognised = true;
    } else {
      const only =
        pictures.length === 1 && !prims.shapes.length && !visible.length && !prims.fields.length;
      const picture =
        only && area(pictures[0].bbox) >= pageArea * 0.95 ? pictures[0] : tools.renderPage();
      page.scanned = true;
      page.bands = [
        {
          columns: [[0, prims.width]],
          blocks: [{ ...picture, bbox: [0, 0, prims.width, prims.height], page: true }],
          column: [0],
          breaks: false,
          top: 0,
          bottom: prims.height,
        },
      ];
      return page;
    }
  } else {
    paragraphs = visible;
    // a picture over most of the page with the text on it is the page's background: it stays behind the text
    const inPicture = (pic: WordPicture) =>
      visible.reduce(
        (n, p) => n + (inside(pic.bbox, ...centre(p.bbox)) ? paragraphText(p).length : 0),
        0,
      );
    const backgrounds = big.filter((pic) => inPicture(pic) >= letters * 0.5);
    if (backgrounds.length) {
      pictures = pictures.filter((pic) => !backgrounds.includes(pic));
      page.overlays = backgrounds.map((pic) => ({ ...pic, behind: true }));
    }
  }
  paragraphs = [
    ...joinLines(
      joinPieces(dropCaps(paragraphs, tools.nextId), tools.nextId).map((p) =>
        p.align !== 'justified' && justifiedLines(p) ? { ...p, align: 'justified' as const } : p,
      ),
      prims.rules,
      tools.nextId,
    )
      .flatMap((p) => splitLeaders(p, tools.nextId))
      .flatMap((p) => splitAtShortLines(p, tools.nextId)),
    ...prims.fields,
  ];
  if (!paragraphs.length && !pictures.length && !prims.shapes.length && !prims.fills.length)
    return page;
  const body = bodySize(paragraphs);
  const used = new Set<Rule>();
  const usedFills = new Set<Fill>();
  markLines(paragraphs, prims.rules, used);
  markLinks(paragraphs, prims.links);
  const taken: Taken = { tables: [], lines: new Set(), pictures: new Set() };
  const frames = ruledTables(prims, paragraphs, pictures, used, usedFills, taken, tools.nextId);
  if (frames.length) page.frame = frames.sort((a, b) => area(b.rect) - area(a.rect))[0];
  const drawn = drawings(prims, paragraphs, pictures, used, usedFills, taken, body, tools);
  // Text at an angle that no table or drawing took (a label up the side, a stamp across the page) stays where
  // it is, as a picture behind the text.
  const turned = paragraphs.filter((p) => p.turned && p.lines.every((l) => !taken.lines.has(l)));
  if (turned.length) {
    const areas = mergeOverlapping(
      turned.map((p) => intersect(pad(p.bbox, 2), [0, 0, prims.width, prims.height])),
      1,
      () => true,
    );
    page.overlays = [...(page.overlays ?? []), ...areas.map((r) => tools.renderTurned(r))];
    for (const p of turned) for (const l of p.lines) taken.lines.add(l);
  }
  filledBoxes(prims, paragraphs, pictures, usedFills, taken, tools.nextId);
  // what is left of each paragraph after tables and drawings took their lines
  let flow: WordParagraph[] = [];
  for (const p of paragraphs) {
    const left = p.lines.filter((l) => !taken.lines.has(l));
    if (!left.length) continue;
    flow.push(left.length === p.lines.length ? p : remake(p, left, tools.nextId()));
  }
  flow = markers(flow, drawn.bullets, tools.nextId);
  flow = splitColumnsOfCells(flow, tools.nextId);
  unruledTables(flow, prims.rules, used, prims.fills, usedFills, taken, body, tools.nextId);
  flow = flow.filter((p) => p.lines.every((l) => !taken.lines.has(l)));
  for (const table of taken.tables)
    for (const cell of table.cells)
      cell.blocks = [
        ...markers(
          cell.blocks.filter((b): b is WordParagraph => b.type === 'paragraph'),
          new Map(),
          tools.nextId,
        ),
        ...cell.blocks.filter((b): b is WordPicture => b.type === 'picture'),
      ].sort((a, b) => a.bbox[1] - b.bbox[1]);
  // separators: lines across the text that nothing else took
  const separators: WordParagraph[] = [];
  for (const rule of prims.rules) {
    if (used.has(rule) || rule.vertical || rule.x1 - rule.x0 < 30) continue;
    if (taken.tables.some((t) => inside(pad(t.bbox, 2), (rule.x0 + rule.x1) / 2, rule.y0)))
      continue;
    if (drawn.pictures.some((d) => inside(d.bbox, (rule.x0 + rule.x1) / 2, rule.y0))) continue;
    used.add(rule);
    separators.push({
      type: 'paragraph',
      id: tools.nextId(),
      bbox: [
        rule.x0,
        rule.y0 - Math.max(rule.width, 0.5) / 2,
        rule.x1,
        rule.y0 + Math.max(rule.width, 0.5) / 2,
      ],
      lines: [],
      rtl: false,
      align: 'left',
      leading: 0,
      size: 1,
      font: 'Arial',
      lineHeight: 1.15,
      bold: false,
      rule: { width: rule.width, color: rule.color },
    });
  }
  const pics = [...pictures.filter((p) => !taken.pictures.has(p)), ...drawn.pictures];
  // a picture with text beside it floats next to that text
  const floats: { picture: WordPicture; anchor: WordParagraph }[] = [];
  const inline: WordPicture[] = [];
  for (const picture of pics) {
    // a picture with words on it (a caption printed over a photo) stays behind them where it was, the words on it
    const onIt = flow.filter(
      (p) =>
        p.bbox[0] >= picture.bbox[0] - 1 &&
        p.bbox[2] <= picture.bbox[2] + 1 &&
        p.bbox[1] >= picture.bbox[1] - 1 &&
        p.bbox[3] <= picture.bbox[3] + 1,
    );
    if (onIt.length && !picture.drawing) {
      page.overlays = [...(page.overlays ?? []), { ...picture, behind: true }];
      for (const p of onIt) p.onPicture = true;
      continue;
    }
    const beside = flow
      .filter((p) => {
        const o = overlap(p.bbox[1], p.bbox[3], picture.bbox[1], picture.bbox[3]);
        const apart = p.bbox[0] >= picture.bbox[2] - 2 || p.bbox[2] <= picture.bbox[0] + 2;
        return apart && o >= Math.min(height(p.bbox), height(picture.bbox)) * 0.4;
      })
      .sort((a, b) => a.bbox[1] - b.bbox[1]);
    if (beside.length) {
      picture.float = true;
      floats.push({ picture, anchor: beside[0] });
    } else inline.push(picture);
  }
  const blocks: WordBlock[] = [...flow, ...separators, ...taken.tables, ...inline];
  if (!blocks.length && floats.length) {
    for (const f of floats) {
      f.picture.float = false;
      blocks.push(f.picture);
    }
    floats.length = 0;
  }
  if (!blocks.length) return page;
  // Light words that stood on a dark box or a picture that does not stay under them in Word: written dark, or
  // they could not be read on the white page.
  const grounds = [
    ...prims.fills.filter((f) => !usedFills.has(f) && !white(f.color)).map((f) => f.rect),
    ...inline.map((p) => p.bbox),
    ...floats.map((f) => f.picture.bbox),
  ];
  for (const p of flow)
    if (grounds.some((g) => inside(g, ...centre(p.bbox))))
      for (const line of p.lines)
        for (const run of line.runs) if (unreadableOnWhite(run.color)) run.color = [0, 0, 0];
  page.bands = bandsOf(blocks, floats, body, prims.width, tools.nextId);
  // lines ended on purpose, judged against the area each paragraph stands in
  const flowParagraphs = page.bands
    .flatMap((b) => b.blocks)
    .filter((b): b is WordParagraph => b.type === 'paragraph' && !b.side);
  const rightmost = Math.max(...flowParagraphs.flatMap((p) => p.lines.map((l) => l.bbox[2])), 0);
  const leftmost = Math.min(
    ...flowParagraphs.flatMap((p) => p.lines.map((l) => l.bbox[0])),
    prims.width,
  );
  for (const band of page.bands) {
    joinSetLines(
      band,
      (c) => (band.columns.length > 1 ? band.columns[c] : [leftmost, rightmost]),
      tools.nextId,
    );
    const blocks: WordBlock[] = [];
    const column: number[] = [];
    band.blocks.forEach((b, k) => {
      const c = band.column[k];
      if (b.type === 'table') {
        for (const cell of b.cells)
          cell.blocks = cell.blocks.flatMap((x): (WordParagraph | WordPicture)[] =>
            x.type === 'paragraph'
              ? splitAtHardBreaks(
                  x,
                  x.rtl ? cell.bbox[0] + 2 : cell.bbox[2] - 2,
                  tools.nextId,
                  x.rtl ? cell.bbox[2] - 2 : cell.bbox[0] + 2,
                )
              : [x],
          );
        blocks.push(b);
        column.push(c);
        return;
      }
      if (b.type !== 'paragraph' || b.side) {
        blocks.push(b);
        column.push(c);
        return;
      }
      const area = band.columns.length > 1 ? band.columns[c] : [leftmost, rightmost];
      for (const part of splitAtHardBreaks(
        b,
        b.rtl ? area[0] : area[1],
        tools.nextId,
        b.rtl ? area[1] : area[0],
      )) {
        blocks.push(part);
        column.push(c);
      }
    });
    band.blocks = blocks;
    band.column = column;
  }
  return page;
}
