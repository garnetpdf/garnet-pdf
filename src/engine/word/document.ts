/**
 * The document as a whole, for the Word export. What repeats near the top or the bottom of three pages or more
 * (a running title, the page number) becomes the Word header and footer, with the page number as a field;
 * larger or bold short lines above body text become headings (Heading 1 to 3 by size); paragraphs that start
 * with a bullet or a number become real lists, with their levels.
 *
 * Plain data in, plain data out: the pages come from layout.ts, the result goes to the writer (docx.ts).
 */
import { paragraphText, wordCount } from './layout';
import type { ListMarker, RGB, WordBand, WordPage, WordParagraph, WordRun } from './model';

export interface ListLevel {
  kind: 'bullet' | 'number';
  /** The bullet sign as written. */
  text: string;
  format?: ListMarker['format'];
  /** What is written around the number: "%1." for "3.", "(%1)" for "(c)". */
  pattern?: string;
  start: number;
  /** Where the sign starts and where the text after it starts, across the page. */
  x: number;
  textX: number;
  rtl: boolean;
}
export interface WordList {
  id: number;
  levels: ListLevel[];
}
export interface Look {
  size: number;
  font: string;
  lineHeight: number;
  bold: boolean;
  color: RGB;
}
export interface WordDocument {
  pages: WordPage[];
  header?: WordParagraph[];
  footer?: WordParagraph[];
  /** The first page's own header and footer (a title page without the running ones). */
  titlePage: boolean;
  firstHeader?: WordParagraph[];
  firstFooter?: WordParagraph[];
  /** The number the first page has, when the pages are numbered from another number than 1. */
  firstNumber?: number;
  body: Look;
  /** Heading 1 to 3: the look most headings of each level have. */
  headings: (Look | undefined)[];
  lists: WordList[];
}

const DIGITS = /[0-9٠-٩۰-۹]+/gu;
const toNumber = (text: string) =>
  Number(
    text
      .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x660))
      .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x6f0)),
  );
const normal = (text: string) =>
  text.replace(DIGITS, '#').replace(/\s+/g, ' ').trim().toLowerCase();
const colourGap = (a: RGB, b: RGB) =>
  Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));

/** Every paragraph of a page, in reading order, with where it stands: in the flow of a band, or in a cell. */
function* paragraphsOf(
  page: WordPage,
): Generator<{ p: WordParagraph; band: WordBand; inCell: boolean }> {
  for (const band of page.bands)
    for (const block of band.blocks) {
      if (block.type === 'paragraph') yield { p: block, band, inCell: false };
      else if (block.type === 'table')
        for (const cell of block.cells)
          for (const inner of cell.blocks)
            if (inner.type === 'paragraph') yield { p: inner, band, inCell: true };
    }
}

/** The size, family and colour most of the text is in (by number of letters). */
function bodyLook(pages: WordPage[]): Look {
  const looks = new Map<string, { look: Look; count: number }>();
  for (const page of pages)
    for (const { p } of paragraphsOf(page))
      for (const line of p.lines)
        for (const run of line.runs) {
          const count = run.text.replace(/\s/g, '').length;
          if (!count) continue;
          const size = Math.round(run.size * 2) / 2;
          const key = `${size}|${run.font}|${run.color.map((c) => Math.round(c * 20)).join(',')}`;
          const entry = looks.get(key);
          if (entry) entry.count += count;
          else
            looks.set(key, {
              look: {
                size,
                font: run.font,
                lineHeight: run.lineHeight,
                bold: run.bold,
                color: run.color,
              },
              count,
            });
        }
  let best: { look: Look; count: number } | undefined;
  for (const entry of looks.values()) if (!best || entry.count > best.count) best = entry;
  return best?.look ?? { size: 11, font: 'Arial', lineHeight: 1.15, bold: false, color: [0, 0, 0] };
}

// ---- headers and footers ------------------------------------------------------------------------------

interface Occurrence {
  page: number;
  p: WordParagraph;
  band: WordBand;
}

/** The runs of a running line with its numbers as fields, or undefined when the numbers cannot be told apart. */
function withFields(
  p: WordParagraph,
  kinds: ('page' | 'pages' | undefined)[],
): WordParagraph | undefined {
  let j = 0;
  const lines = p.lines.map((line) => ({
    ...line,
    runs: line.runs.flatMap((run): WordRun[] => {
      const out: WordRun[] = [];
      let at = 0;
      for (const m of run.text.matchAll(DIGITS)) {
        const kind = kinds[j++];
        if (!kind) continue;
        if (m.index! > at) out.push({ ...run, text: run.text.slice(at, m.index) });
        out.push({ ...run, text: m[0], field: kind });
        at = m.index! + m[0].length;
      }
      if (at < run.text.length) out.push({ ...run, text: run.text.slice(at) });
      return out.map((r) => {
        const copy = { ...r };
        delete copy.xs;
        return copy;
      });
    }),
  }));
  if (j !== kinds.length) return undefined;
  return { ...p, lines };
}

/** Running lines of one zone that stand on one baseline: one line, with tab stops keeping each piece in place. */
function oneLine(pieces: WordParagraph[], width: number): WordParagraph {
  const sorted = [...pieces].sort((a, b) => a.bbox[0] - b.bbox[0]);
  const anchor = (p: WordParagraph): 'left' | 'centre' | 'right' => {
    const mid = (p.bbox[0] + p.bbox[2]) / 2;
    if (Math.abs(mid - width / 2) <= width * 0.04) return 'centre';
    if (p.bbox[2] >= width * 0.6 && p.bbox[0] > width * 0.45) return 'right';
    return 'left';
  };
  if (sorted.length === 1) {
    const p = sorted[0];
    const where = anchor(p);
    return { ...p, align: where === 'centre' ? 'centre' : where === 'right' ? 'right' : 'left' };
  }
  const runs: WordRun[] = [];
  const tabs: NonNullable<WordParagraph['tabs']> = [];
  sorted.forEach((p, k) => {
    const where = anchor(p);
    if (k > 0 || where !== 'left') {
      const x = where === 'centre' ? width / 2 : where === 'right' ? p.bbox[2] : p.bbox[0];
      tabs.push({ x, align: where });
      runs.push({
        ...p.lines[0].runs[0],
        text: '\t',
        underline: false,
        link: undefined,
        field: undefined,
      });
    }
    runs.push(...p.lines.flatMap((l) => l.runs));
  });
  const first = sorted[0];
  return {
    ...first,
    bbox: [
      Math.min(...sorted.map((p) => p.bbox[0])),
      first.bbox[1],
      Math.max(...sorted.map((p) => p.bbox[2])),
      first.bbox[3],
    ],
    lines: [{ ...first.lines[0], runs }],
    align: 'left',
    tabs,
  };
}

function runningLines(pages: WordPage[]) {
  const zoneOf = (p: WordParagraph, page: WordPage) =>
    p.bbox[3] <= page.height * 0.15
      ? 'header'
      : p.bbox[1] >= page.height * 0.85
        ? 'footer'
        : undefined;
  const groups = new Map<string, Occurrence[]>();
  pages.forEach((page, k) => {
    if (page.scanned) return;
    for (const band of page.bands)
      for (const block of band.blocks) {
        if (
          block.type !== 'paragraph' ||
          !block.lines.length ||
          block.lines.length > 2 ||
          block.rule ||
          block.field
        )
          continue;
        const zone = zoneOf(block, page);
        if (!zone) continue;
        const text = normal(paragraphText(block));
        if (!text) continue;
        const key = `${zone}|${text}`;
        const list = groups.get(key) ?? [];
        if (!list.some((o) => o.page === k)) list.push({ page: k, p: block, band });
        groups.set(key, list);
      }
  });
  const running: {
    zone: 'header' | 'footer';
    occurrences: Occurrence[];
    p: WordParagraph;
    offset?: number;
  }[] = [];
  for (const [key, occurrences] of groups) {
    // in one place on every page: by its left edge, its right edge or its middle
    const first = occurrences[0].p.bbox;
    const steady = occurrences.filter(
      ({ p }) =>
        Math.abs(p.bbox[0] - first[0]) <= 6 ||
        Math.abs(p.bbox[2] - first[2]) <= 6 ||
        Math.abs((p.bbox[0] + p.bbox[2]) / 2 - (first[0] + first[2]) / 2) <= 6,
    );
    if (steady.length < 3) continue;
    // Its numbers: the page's own number, the number of pages, or a number that stays (a year). A number that is
    // different on some pages and is not the page's number ("Chapter 2", an amount carried forward) belongs to its
    // page: the line is no running line, and stays on each page as it is.
    const values = steady.map(({ p }) =>
      [...paragraphText(p).matchAll(DIGITS)].map((m) => toNumber(m[0])),
    );
    const count = values[0].length;
    if (values.some((v) => v.length !== count)) continue;
    let offset: number | undefined;
    let varies = false;
    const kinds = Array.from({ length: count }, (_, j): 'page' | 'pages' | undefined => {
      const shifts = steady.map((o, i) => values[i][j] - (o.page + 1));
      const same = values.every((v) => v[j] === values[0][j]);
      if (shifts.every((d) => d === shifts[0])) {
        offset ??= shifts[0];
        return 'page';
      }
      if (same && values[0][j] === pages.length) return 'pages';
      if (!same) varies = true;
      return undefined;
    });
    if (varies) continue;
    const made = withFields(steady[0].p, kinds) ?? steady[0].p;
    running.push({
      zone: key.startsWith('header') ? 'header' : 'footer',
      occurrences: steady,
      p: made,
      ...(offset !== undefined ? { offset } : {}),
    });
  }
  return running;
}

// ---- headings -----------------------------------------------------------------------------------------

function headings(pages: WordPage[], body: Look): (Look | undefined)[] {
  const candidates: WordParagraph[] = [];
  for (const page of pages) {
    const blocks = page.bands.flatMap((b) => b.blocks);
    blocks.forEach((p, k) => {
      if (
        p.type !== 'paragraph' ||
        !p.lines.length ||
        p.lines.length > 3 ||
        p.rule ||
        p.field ||
        p.side ||
        p.onPicture ||
        p.marker?.kind === 'bullet'
      )
        return;
      const text = paragraphText(p).trim();
      const words = wordCount(text);
      if (words === 0 || words > 20 || text.replace(/\s/g, '').length < 2) return;
      // an amount or a date by itself is not a title
      if (
        /[£$€¥]\s?\d|\d[\d,.]*\s?(?:%|£|€)/u.test(text) ||
        text.replace(/[^\p{N}]/gu, '').length > text.length * 0.4
      )
        return;
      if (/[.;,]$/u.test(text) && words > 6) return;
      const runs = p.lines.flatMap((l) => l.runs).filter((r) => /[\p{L}\p{N}]/u.test(r.text));
      if (!runs.length) return;
      const size = Math.max(...runs.map((r) => r.size));
      const bigger = size >= body.size * 1.08;
      const bold = runs.every((r) => r.bold);
      const coloured = runs.every((r) => colourGap(r.color, body.color) > 0.25);
      const standsOut =
        bigger || (bold && size >= body.size * 0.95) || (coloured && size >= body.size * 1.04);
      if (!standsOut) return;
      // above what it heads: something follows it on the page (the last line of a page heads nothing), text that is
      // not larger than the line itself, a table or a picture
      const next = blocks
        .slice(k + 1)
        .find((b) => b.type !== 'paragraph' || (!b.side && !b.rule && b.lines.length));
      if (!next) return;
      if (
        next.type === 'paragraph' &&
        Math.max(...next.lines.flatMap((l) => l.runs).map((r) => r.size)) > size + 0.25
      )
        return;
      // A line in bold or in colour at the size of the text heads what follows only when it reads like a heading:
      // it does not end like a sentence or a label (a full stop, a colon), and running text, a list or a table
      // follows it.
      if (!bigger) {
        if (/[.!?;:,]$/u.test(text)) return;
        if (next.type === 'paragraph') {
          const after = wordCount(paragraphText(next));
          if (next.lines.length < 2 && after < 8 && !next.marker) return;
        }
      }
      candidates.push(p);
    });
  }
  if (!candidates.length) return [];
  const sizeOf = (p: WordParagraph) =>
    Math.round(
      Math.max(
        ...p.lines
          .flatMap((l) => l.runs)
          .filter((r) => /[\p{L}\p{N}]/u.test(r.text))
          .map((r) => r.size),
      ) * 2,
    ) / 2;
  const sizes = [...new Set(candidates.map(sizeOf))].sort((a, b) => b - a);
  const looks: (Look | undefined)[] = [];
  for (const p of candidates) {
    const level = Math.min(sizes.indexOf(sizeOf(p)), 2);
    p.heading = level + 1;
    delete p.marker;
    delete p.numberStop;
    const run = p.lines[0].runs.find((r) => /[\p{L}\p{N}]/u.test(r.text)) ?? p.lines[0].runs[0];
    looks[level] ??= {
      size: sizeOf(p),
      font: run.font,
      lineHeight: run.lineHeight,
      bold: run.bold,
      color: run.color,
    };
  }
  return looks;
}

// ---- lists --------------------------------------------------------------------------------------------

function lists(pages: WordPage[]): WordList[] {
  const out: WordList[] = [];
  let id = 0;
  // lists by where they are: the page's flow, or each cell of a table by itself
  interface Open {
    list: WordList;
    last: number[];
    textX: number;
  }
  let open: Open | undefined;
  let where: unknown;
  const ended: Open[] = [];
  const fits = (
    level: { kind: string; format?: string; pattern?: string; text: string },
    m: ListMarker,
  ) =>
    level.kind === m.kind &&
    (m.kind === 'bullet' || (level.format === m.format && level.pattern === m.pattern));
  const take = (p: WordParagraph, container: unknown) => {
    if (container !== where) {
      if (open) ended.push(open);
      open = undefined;
      where = container;
    }
    let m = p.marker;
    if (!m || p.heading) {
      // a paragraph under an item, set in from the item's sign, belongs to that item and keeps the list going
      if (
        open &&
        !p.heading &&
        p.lines.length &&
        Math.abs((p.rtl ? p.bbox[2] : p.bbox[0]) - open.textX) <= 3
      )
        return;
      if (open) ended.push(open);
      open = undefined;
      return;
    }
    const x = m.x;
    const rtl = p.rtl;
    const deeper = (a: number, b: number) => (rtl ? a < b - 4 : a > b + 4);
    // "i." is the first roman number or the ninth letter: the reading that goes on with the list it stands in
    if (m.alt) {
      const other: ListMarker = { ...m, value: m.alt.value, format: m.alt.format };
      delete other.alt;
      const plain: ListMarker = { ...m };
      delete plain.alt;
      const continues = (reading: ListMarker) => {
        const lists = [...(open ? [open] : []), ...[...ended].reverse()];
        return lists.some((o) =>
          o.list.levels.some(
            (l, k) =>
              Math.abs(l.x - x) <= 4 &&
              fits(l, reading) &&
              o.last[k] !== undefined &&
              (reading.value ?? 1) === o.last[k] + 1,
          ),
        );
      };
      m = !continues(plain) && continues(other) ? other : plain;
      p.marker = m;
    }
    const value = m.value ?? 1;
    if (open) {
      const levels = open.list.levels;
      let level = levels.findIndex((l) => Math.abs(l.x - x) <= 4);
      if (level < 0 && deeper(x, levels[levels.length - 1].x) && levels.length < 9) {
        levels.push({
          kind: m.kind,
          text: m.text,
          format: m.format,
          pattern: m.pattern,
          start: value,
          x,
          textX: m.textX,
          rtl,
        });
        level = levels.length - 1;
      }
      if (
        level >= 0 &&
        fits(levels[level], m) &&
        (m.kind === 'bullet' ||
          level > 0 ||
          value === open.last[level] + 1 ||
          level >= open.last.length)
      ) {
        open.last[level] = value;
        open.last.length = level + 1;
        open.textX = m.textX;
        p.list = { id: open.list.id, level };
        return;
      }
      ended.push(open);
      open = undefined;
    }
    // a numbered list that goes on after something else came between: the same list
    const again =
      m.kind === 'number' && value > 1
        ? [...ended]
            .reverse()
            .find(
              (o) =>
                fits(o.list.levels[0], m) &&
                Math.abs(o.list.levels[0].x - x) <= 4 &&
                o.last[0] === value - 1,
            )
        : undefined;
    if (again) {
      ended.splice(ended.indexOf(again), 1);
      open = again;
      open.last = [value];
      open.textX = m.textX;
      p.list = { id: open.list.id, level: 0 };
      return;
    }
    const list: WordList = {
      id: ++id,
      levels: [
        {
          kind: m.kind,
          text: m.text,
          format: m.format,
          pattern: m.pattern,
          start: value,
          x,
          textX: m.textX,
          rtl,
        },
      ],
    };
    out.push(list);
    open = { list, last: [value], textX: m.textX };
    p.list = { id: list.id, level: 0 };
  };
  for (const page of pages)
    for (const band of page.bands)
      for (const block of band.blocks) {
        if (block.type === 'paragraph') take(block, 'flow');
        else if (block.type === 'table')
          for (const cell of block.cells)
            for (const inner of cell.blocks) if (inner.type === 'paragraph') take(inner, cell);
      }
  return out;
}

// ---- the document -------------------------------------------------------------------------------------

/** The pages read as one document: running lines lifted out, headings and lists found. Changes `pages`. */
export function shapeDocument(pages: WordPage[]): WordDocument {
  const doc: WordDocument = {
    pages,
    titlePage: false,
    body: bodyLook(pages),
    headings: [],
    lists: [],
  };
  if (pages.length >= 3) {
    const running = runningLines(pages);
    for (const zone of ['header', 'footer'] as const) {
      const mine = running.filter((r) => r.zone === zone);
      if (!mine.length) continue;
      // lines that stand on one baseline become one line with tab stops
      const sorted = mine.sort(
        (a, b) => a.occurrences[0].p.lines[0].baseline - b.occurrences[0].p.lines[0].baseline,
      );
      const rows: (typeof mine)[] = [];
      for (const r of sorted) {
        const row = rows[rows.length - 1];
        if (
          row &&
          Math.abs(
            row[0].occurrences[0].p.lines[0].baseline - r.occurrences[0].p.lines[0].baseline,
          ) <= 2
        )
          row.push(r);
        else rows.push([r]);
      }
      const width = pages[mine[0].occurrences[0].page].width;
      const paragraphs = rows.map((row) =>
        oneLine(
          row.map((r) => r.p),
          width,
        ),
      );
      const onFirst = mine.some((r) => r.occurrences.some((o) => o.page === 0));
      if (zone === 'header') doc.header = paragraphs;
      else doc.footer = paragraphs;
      if (!onFirst) doc.titlePage = true;
      const offset = mine.find((r) => r.offset !== undefined)?.offset;
      if (offset !== undefined && doc.firstNumber === undefined && offset !== 0)
        doc.firstNumber = 1 + offset;
      // lifted out of the pages
      for (const r of mine)
        for (const o of r.occurrences) {
          const at = o.band.blocks.indexOf(o.p);
          if (at < 0) continue;
          o.band.blocks.splice(at, 1);
          o.band.column.splice(at, 1);
        }
    }
    if (doc.titlePage) {
      const firstHas = (zone: 'header' | 'footer') =>
        running.some((r) => r.zone === zone && r.occurrences.some((o) => o.page === 0));
      if (firstHas('header')) doc.firstHeader = doc.header;
      if (firstHas('footer')) doc.firstFooter = doc.footer;
    }
    for (const page of pages) page.bands = page.bands.filter((b) => b.blocks.length);
  }
  doc.headings = headings(pages, doc.body);
  doc.lists = lists(pages);
  return doc;
}
