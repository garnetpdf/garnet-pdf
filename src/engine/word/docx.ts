/**
 * Writes the Word file (.docx) from the pages read by layout.ts and shaped by document.ts, with the docx library.
 * Where things stand on the page becomes what Word keeps: margins, indents, the space before each paragraph, line
 * spacing as a multiple of the font's own line (so lines still grow when a reader makes the text larger), tab
 * stops, column widths. Text stays text that reflows; only drawings and scans are pictures.
 */
import type * as Docx from 'docx';
import type { Look, WordDocument, WordList } from './document';
import type {
  Border,
  Rect,
  RGB,
  WordBand,
  WordBlock,
  WordCell,
  WordPage,
  WordParagraph,
  WordPicture,
  WordRun,
  WordTable,
} from './model';

type Lib = typeof Docx;
type Child = Docx.Paragraph | Docx.Table;
type Inline = Docx.ParagraphChild;

const twips = (pt: number) => Math.round(pt * 20);
const half = (pt: number) => Math.max(2, Math.round(pt * 2));
const emu = (pt: number) => Math.round(pt * 12700);
const eighths = (pt: number) => Math.max(2, Math.min(96, Math.round(pt * 8)));
const hex = (c: RGB) =>
  c
    .map((v) =>
      Math.round(Math.max(0, Math.min(1, v)) * 255)
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')
    .toUpperCase();
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const width = (r: Rect) => r[2] - r[0];
const height = (r: Rect) => r[3] - r[1];
const CJK = /[⺀-鿿가-힯豈-﫿＀-￯]/u;
/** About how wide a letter of a list number is in a common font, in parts of its size. */
const letterWidth = (c: string) =>
  /[il.,:;!|]/u.test(c)
    ? 0.25
    : /[-I()[\]]/u.test(c)
      ? 0.33
      : /\d/u.test(c)
        ? 0.556
        : /\p{Lu}/u.test(c)
          ? 0.7
          : 0.5;
/** Prefixes written with a hyphen (self-made, vice-chair, co-operation) that a line break seldom leaves by itself. */
const HYPHEN_PREFIXES = new Set([
  'all',
  'co',
  'half',
  'ill',
  'non',
  'quasi',
  'self',
  'vice',
  'well',
]);
/** Room left under the last line of a page, for fonts that set a little taller than the PDF's. */
const SLACK = 12;

/** The share of a line's height above its baseline, as Word sets common fonts. */
const ASCENT = 0.8;

/** Where a block starts and ends down the page, as Word sets it: the top of its first line, the bottom of its last. */
function extent(b: WordBlock): [number, number] {
  if (b.type === 'paragraph') {
    if (b.rule || !b.lines.length) return [b.bbox[1], b.bbox[3]];
    const first = b.lines[0];
    const last = b.lines[b.lines.length - 1];
    return [first.baseline - b.leading * ASCENT, last.baseline + b.leading * (1 - ASCENT)];
  }
  return [b.bbox[1], b.bbox[3]];
}

/** The left and right edges of the area a block is written in, across the page. */
interface Area {
  left: number;
  right: number;
}

interface Geometry {
  width: number;
  height: number;
  top: number;
  bottom: number;
  left: number;
  right: number;
  header?: number;
  footer?: number;
  frame?: { border: Border; space: { top: number; bottom: number; left: number; right: number } };
}

export interface WriteOptions {
  title: string;
  /** Called between pages: lets the engine answer a cancel, and says how far the writing is. */
  step?: (done: number, total: number) => Promise<void> | void;
}

export interface WriteResult {
  bytes: ArrayBuffer;
  pictures: number;
  tables: number;
  headings: number;
}

class Writer {
  pictures = 0;
  tables = 0;
  headings = 0;
  /** Words that are written with a hyphen in the middle of a line somewhere: a hyphen at a line end keeps them. */
  private hyphenated = new Set<string>();
  /** Words written whole somewhere in the document (not the pieces of a word broken at a line end). */
  private words = new Set<string>();
  /** The document breaks words at line ends by itself (hyphenation): see `onlyForTheLine`. */
  private hyphenates = false;

  constructor(
    private D: Lib,
    private doc: WordDocument,
  ) {
    let lines = 0;
    const breaks: [string, string][] = [];
    const broken = /\p{L}[-\u2010\u00ad]$/u;
    for (const page of doc.pages)
      for (const band of page.bands)
        for (const block of band.blocks)
          for (const p of block.type === 'paragraph'
            ? [block]
            : block.type === 'table'
              ? block.cells.flatMap((c) => c.blocks)
              : [])
            if (p.type === 'paragraph') {
              const texts = p.lines.map((line) =>
                line.runs
                  .map((r) => r.text)
                  .join('')
                  .trimEnd(),
              );
              texts.forEach((text, i) => {
                lines++;
                for (const m of text.matchAll(/\p{L}+-\p{L}+/gu))
                  this.hyphenated.add(m[0].toLowerCase());
                const words = [...text.matchAll(/\p{L}+/gu)].map((m) => m[0]);
                const ends = broken.test(text) && i + 1 < texts.length;
                const goesOn = i > 0 && broken.test(texts[i - 1]);
                words.forEach((w, k) => {
                  if (!(ends && k === words.length - 1) && !(goesOn && k === 0))
                    this.words.add(w.toLowerCase());
                });
                const next = ends ? /^\s*(\p{Ll}+)/u.exec(texts[i + 1])?.[1] : undefined;
                if (next && words.length) breaks.push([words[words.length - 1], next]);
              });
            }
    this.hyphenates =
      breaks.some(([a, b]) => this.words.has(`${a}${b}`.toLowerCase())) ||
      (breaks.length >= 3 && breaks.length >= lines * 0.03);
  }

  /**
   * Whether the hyphen at the end of a line only served the line break (the word goes on whole on the next line), or
   * belongs to the word (vice-chair, co-operation, e-mail). When it cannot be told, the hyphen stays: a hyphen too
   * many is easier to see and take out than one lost. It belongs to the word when the word is written with it
   * elsewhere, when the part before it is one letter, a prefix written with a hyphen or a word that ends in the
   * vowel the next part starts with, when the next part starts with a capital, and (in a document that does not
   * break words itself) when both parts are words of the document. It served the break when the word is written
   * whole elsewhere, when it is a soft hyphen, and otherwise.
   */
  private onlyForTheLine(first: string, sign: string, next: string): boolean {
    if (sign === '\u00ad') return true;
    const a = first.toLowerCase();
    const b = (/^\p{L}+/u.exec(next)?.[0] ?? '').toLowerCase();
    if (!/^\p{Ll}/u.test(next) || !b) return false;
    if (this.hyphenated.has(`${a}-${b}`)) return false;
    if (this.words.has(a + b)) return true;
    if ([...a].length === 1) return false;
    if (/[aeiou]$/u.test(a) && b[0] === a[a.length - 1]) return false;
    if (HYPHEN_PREFIXES.has(a)) return false;
    if (!this.hyphenates && this.words.has(a) && this.words.has(b)) return false;
    return true;
  }

  // ---- runs -------------------------------------------------------------------------------------------

  /** `explicit`: say plainly what is not bold, not italic, black (a heading style would otherwise lend its own). */
  private runOptions(r: WordRun, explicit = false): Docx.IRunOptions {
    const D = this.D;
    return {
      font: { ascii: r.font, hAnsi: r.font, cs: r.font, eastAsia: r.font },
      size: half(r.size),
      sizeComplexScript: half(r.size),
      ...(r.bold
        ? { bold: true, boldComplexScript: true }
        : explicit
          ? { bold: false, boldComplexScript: false }
          : {}),
      ...(r.italic
        ? { italics: true, italicsComplexScript: true }
        : explicit
          ? { italics: false, italicsComplexScript: false }
          : {}),
      ...(r.color.some((c) => c > 0.02) || explicit ? { color: hex(r.color) } : {}),
      ...(r.underline ? { underline: { type: D.UnderlineType.SINGLE } } : {}),
      ...(r.strike ? { strike: true } : {}),
      ...(r.script === 'super'
        ? { superScript: true }
        : r.script === 'sub'
          ? { subScript: true }
          : {}),
      ...(r.rtl ? { rightToLeft: true } : {}),
    };
  }

  private textRun(r: WordRun, explicit = false): Docx.TextRun {
    const D = this.D;
    if (r.field)
      return new D.TextRun({
        ...this.runOptions(r, explicit),
        children: [r.field === 'page' ? D.PageNumber.CURRENT : D.PageNumber.TOTAL_PAGES],
      });
    if (!r.text.includes('\t'))
      return new D.TextRun({ ...this.runOptions(r, explicit), text: r.text });
    const children: (string | Docx.Tab)[] = [];
    r.text.split('\t').forEach((piece, k) => {
      if (k > 0) children.push(new D.Tab());
      if (piece) children.push(piece);
    });
    return new D.TextRun({ ...this.runOptions(r, explicit), children });
  }

  /** The runs of a paragraph's lines joined into one flow of text. */
  private flow(p: WordParagraph): WordRun[] {
    const lines = p.lines.map((l) => l.runs.map((r) => ({ ...r })));
    // the bullet or number written in the text is Word's own now
    let strip = p.list ? (p.marker?.strip ?? 0) : 0;
    if (strip && lines.length) {
      const first = lines[0];
      while (strip > 0 && first.length) {
        const run = first[0];
        if (run.text.length <= strip) {
          strip -= run.text.length;
          first.shift();
        } else {
          run.text = run.text.slice(strip);
          strip = 0;
        }
      }
      if (first.length) first[0].text = first[0].text.replace(/^\s+/u, '');
    }
    const out: WordRun[] = [];
    for (const runs of lines) {
      const visible = runs.filter((r) => r.text.length || r.field);
      if (!visible.length) continue;
      const last = out[out.length - 1];
      if (last && !last.field) {
        const next = visible[0].text;
        const word = /(\p{L}+)([-\u2010\u00ad])$/u.exec(last.text);
        if (word && /^\p{L}/u.test(next)) {
          // a word broken over the line end only for the line's sake loses the hyphen; a word written with its
          // hyphen keeps it; nothing goes between either way
          if (this.onlyForTheLine(word[1], word[2], next)) last.text = last.text.slice(0, -1);
        } else if (
          !/\s$/u.test(last.text) &&
          !/^\s/u.test(next) &&
          !(CJK.test(last.text.slice(-1)) && CJK.test(next[0] ?? ''))
        ) {
          last.text += ' ';
        }
      }
      for (const r of visible) {
        const prev = out[out.length - 1];
        if (
          prev &&
          !prev.field &&
          !r.field &&
          prev.font === r.font &&
          prev.size === r.size &&
          prev.bold === r.bold &&
          prev.italic === r.italic &&
          prev.underline === r.underline &&
          prev.strike === r.strike &&
          prev.script === r.script &&
          prev.link === r.link &&
          prev.rtl === r.rtl &&
          hex(prev.color) === hex(r.color)
        )
          prev.text += r.text;
        else out.push(r);
      }
    }
    return out;
  }

  /** The runs as Word children: links around the runs they cover. */
  private inlines(runs: WordRun[], explicit = false): Inline[] {
    const D = this.D;
    const out: Inline[] = [];
    let k = 0;
    while (k < runs.length) {
      const link = runs[k].link;
      if (!link) {
        out.push(this.textRun(runs[k], explicit));
        k++;
        continue;
      }
      const children: Docx.TextRun[] = [];
      while (k < runs.length && runs[k].link === link)
        children.push(this.textRun(runs[k++], explicit));
      out.push(new D.ExternalHyperlink({ link, children }));
    }
    return out;
  }

  // ---- pictures ---------------------------------------------------------------------------------------

  private image(pic: WordPicture, maxWidth: number, floating?: Docx.IFloating): Docx.ImageRun {
    const D = this.D;
    let w = width(pic.bbox);
    let h = height(pic.bbox);
    if (!floating && w > maxWidth && maxWidth > 10) {
      h *= maxWidth / w;
      w = maxWidth;
    }
    this.pictures++;
    return new D.ImageRun({
      type: pic.format,
      data: new Uint8Array(pic.data),
      transformation: { width: (w * 96) / 72, height: (h * 96) / 72 },
      ...(pic.crop
        ? {
            crop: {
              left: pic.crop.left * 100,
              top: pic.crop.top * 100,
              right: pic.crop.right * 100,
              bottom: pic.crop.bottom * 100,
            },
          }
        : {}),
      ...(floating ? { floating } : {}),
      altText: {
        name: pic.drawing ? 'Drawing' : 'Picture',
        description: pic.drawing ? 'Drawing' : 'Picture',
        title: '',
      },
    });
  }

  /** A picture that stands where it stood on the page: beside the text, behind it, or over the whole page. */
  floating(pic: WordPicture): Docx.ImageRun {
    const D = this.D;
    const behind = Boolean(pic.behind || pic.page);
    return this.image(pic, Infinity, {
      horizontalPosition: {
        relative: D.HorizontalPositionRelativeFrom.PAGE,
        offset: emu(pic.bbox[0]),
      },
      verticalPosition: { relative: D.VerticalPositionRelativeFrom.PAGE, offset: emu(pic.bbox[1]) },
      allowOverlap: true,
      behindDocument: Boolean(pic.behind),
      lockAnchor: true,
      wrap: behind
        ? { type: D.TextWrappingType.NONE }
        : { type: D.TextWrappingType.SQUARE, side: D.TextWrappingSide.BOTH_SIDES },
      margins: behind
        ? { top: 0, bottom: 0, left: 0, right: 0 }
        : { top: 0, bottom: 0, left: emu(6), right: emu(6) },
    });
  }

  // ---- paragraphs -------------------------------------------------------------------------------------

  /** Spacing and line spacing that put a paragraph's lines where they were. */
  private spacing(p: WordParagraph, before: number) {
    const D = this.D;
    const single = p.size * p.lineHeight;
    const factor = single > 0 ? clamp(p.leading / single, 0.75, 2.5) : 1;
    return {
      before: twips(Math.max(0, before)),
      after: 0,
      line: Math.round(240 * factor),
      lineRule: D.LineRuleType.AUTO,
    };
  }

  paragraph(
    p: WordParagraph,
    area: Area,
    before: number,
    extra: { pageBreak?: boolean; columnBreak?: boolean; anchors?: Docx.ImageRun[] } = {},
  ): Docx.Paragraph {
    const D = this.D;
    const lead: Inline[] = [
      ...(extra.columnBreak ? [new D.ColumnBreak()] : []),
      ...(extra.anchors ?? []),
    ];
    if (p.rule) {
      return new D.Paragraph({
        children: lead,
        border: {
          bottom: {
            style: D.BorderStyle.SINGLE,
            size: eighths(p.rule.width),
            color: hex(p.rule.color),
            space: 0,
          },
        },
        spacing: {
          before: twips(Math.max(0, before)),
          after: 0,
          line: 20,
          lineRule: D.LineRuleType.EXACT,
        },
        indent: {
          left: twips(p.bbox[0] - area.left),
          right: twips(Math.max(0, area.right - p.bbox[2])),
        },
        ...(extra.pageBreak ? { pageBreakBefore: true } : {}),
        run: { size: 2 },
      });
    }
    const runs = this.flow(p);
    const rtl = p.rtl;
    // where the lines start and end
    const firstLine = p.lines[0];
    const rest = p.lines.slice(1);
    const startOf = (l: WordParagraph['lines'][number]) =>
      rtl ? area.right - l.bbox[2] : l.bbox[0] - area.left;
    const endOf = (l: WordParagraph['lines'][number]) =>
      rtl ? l.bbox[0] - area.left : area.right - l.bbox[2];
    let start = rest.length ? Math.min(...rest.map(startOf)) : startOf(firstLine);
    let firstShift = rest.length ? startOf(firstLine) - start : 0;
    let end = 0;
    const align = p.align;
    if (p.list && p.marker) {
      // the text starts at the stop after the sign; the sign hangs in front of it
      const textStart = rtl ? area.right - p.marker.textX : p.marker.textX - area.left;
      const signStart = rtl ? area.right - p.marker.x : p.marker.x - area.left;
      start = textStart;
      firstShift = signStart - textStart;
      // A number as wide as the room before its text ("10." in a list set for "9."): with no room for the space
      // after it, Word moves the text on to the next tab stop, far along the line. It gets the room of a space.
      if (p.marker.kind === 'number') {
        const wide = [...p.marker.text].reduce((w, c) => w + letterWidth(c), 0);
        const need = (wide + 0.25) * p.size;
        if (textStart - signStart < need) {
          start = signStart + need;
          firstShift = -need;
        }
      }
    }
    // justified: the lines that reach the far edge show where it is (the last line stops short)
    if (align === 'justified')
      end = p.lines.length > 1 ? Math.min(...p.lines.slice(0, -1).map(endOf)) : 0;
    else if (align === (rtl ? 'left' : 'right')) end = Math.min(...p.lines.map(endOf));
    else if (align === 'centre') {
      const mid = (p.bbox[0] + p.bbox[2]) / 2;
      const areaMid = (area.left + area.right) / 2;
      start = Math.max(0, 2 * (rtl ? areaMid - mid : mid - areaMid));
      end = Math.max(0, 2 * (rtl ? mid - areaMid : areaMid - mid));
      firstShift = 0;
    } else if (rest.length >= 2) {
      // lines of one length that stop well short of the area's edge were set in a narrower box
      const ends = p.lines.slice(0, -1).map(endOf);
      if (Math.max(...ends) - Math.min(...ends) <= 3 && Math.min(...ends) > 24)
        end = Math.max(0, Math.min(...ends) - 3);
    }
    if (align === (rtl ? 'right' : 'left') && !rest.length && !p.list) end = 0;
    // text set against the far side keeps room to grow on the near one: a reader's font may set it a little wider
    if (align === (rtl ? 'left' : 'right')) {
      start = rest.length ? Math.max(0, start - Math.max(12, width(p.bbox) * 0.15)) : 0;
      firstShift = 0;
    }
    const alignment =
      align === 'justified'
        ? D.AlignmentType.BOTH
        : align === 'centre'
          ? D.AlignmentType.CENTER
          : rtl
            ? align === 'right'
              ? D.AlignmentType.START
              : D.AlignmentType.END
            : align === 'right'
              ? D.AlignmentType.RIGHT
              : D.AlignmentType.LEFT;
    const indent: Docx.IIndentAttributesProperties = rtl
      ? {
          start: twips(start),
          end: twips(end),
          ...(firstShift > 0.5
            ? { firstLine: twips(firstShift) }
            : firstShift < -0.5
              ? { hanging: twips(-firstShift) }
              : {}),
        }
      : {
          left: twips(start),
          right: twips(end),
          ...(firstShift > 0.5
            ? { firstLine: twips(firstShift) }
            : firstShift < -0.5
              ? { hanging: twips(-firstShift) }
              : {}),
        };
    const heading = p.heading
      ? [D.HeadingLevel.HEADING_1, D.HeadingLevel.HEADING_2, D.HeadingLevel.HEADING_3][
          p.heading - 1
        ]
      : undefined;
    if (heading) this.headings++;
    const tabStops = p.tabs?.map((t) => ({
      type:
        t.align === 'right'
          ? D.TabStopType.RIGHT
          : t.align === 'centre'
            ? D.TabStopType.CENTER
            : D.TabStopType.LEFT,
      position: twips(t.x - area.left),
      ...(t.leader === 'dot' ? { leader: D.LeaderType.DOT } : {}),
    }));
    return new D.Paragraph({
      children: [...lead, ...this.inlines(runs, Boolean(heading))],
      alignment,
      indent,
      spacing: this.spacing(p, before),
      ...(rtl ? { bidirectional: true } : {}),
      ...(tabStops?.length ? { tabStops } : {}),
      ...(p.list ? { numbering: { reference: `list-${p.list.id}`, level: p.list.level } } : {}),
      ...(heading ? { heading, keepNext: true, keepLines: true } : {}),
      ...(extra.pageBreak ? { pageBreakBefore: true } : {}),
      run: {
        size: half(p.size),
        sizeComplexScript: half(p.size),
        font: { ascii: p.font, hAnsi: p.font, cs: p.font },
      },
    });
  }

  /** A note beside the text: a frame where it stood, so it stays there and the text runs past it. */
  sideNote(
    p: WordParagraph,
    extra: { pageBreak?: boolean; columnBreak?: boolean; anchors?: Docx.ImageRun[] },
  ): Docx.Paragraph {
    const D = this.D;
    const runs = this.flow(p);
    const top = extent(p)[0];
    return new D.Paragraph({
      children: [
        ...(extra.columnBreak ? [new D.ColumnBreak()] : []),
        ...(extra.anchors ?? []),
        ...this.inlines(runs),
      ],
      frame: {
        type: 'absolute',
        position: { x: twips(p.bbox[0]), y: twips(top) },
        width: twips(width(p.bbox) + 2),
        anchor: { horizontal: D.FrameAnchorType.PAGE, vertical: D.FrameAnchorType.PAGE },
        wrap: D.FrameWrap.AROUND,
      },
      alignment:
        p.align === 'right'
          ? D.AlignmentType.RIGHT
          : p.align === 'centre'
            ? D.AlignmentType.CENTER
            : p.align === 'justified'
              ? D.AlignmentType.BOTH
              : D.AlignmentType.LEFT,
      spacing: this.spacing(p, 0),
      ...(p.rtl ? { bidirectional: true } : {}),
      ...(extra.pageBreak ? { pageBreakBefore: true } : {}),
    });
  }

  /** A picture by itself in the flow, where it stood across the area. */
  pictureParagraph(
    pic: WordPicture,
    area: Area,
    before: number,
    extra: { pageBreak?: boolean; columnBreak?: boolean; anchors?: Docx.ImageRun[] } = {},
  ): Docx.Paragraph {
    const D = this.D;
    const avail = area.right - area.left;
    const mid = (pic.bbox[0] + pic.bbox[2]) / 2;
    const centred =
      Math.abs(mid - (area.left + area.right) / 2) <= 6 && width(pic.bbox) < avail - 12;
    const right =
      !centred && Math.abs(pic.bbox[2] - area.right) <= 6 && pic.bbox[0] - area.left > 12;
    const indent =
      centred || right
        ? 0
        : clamp(pic.bbox[0] - area.left, 0, Math.max(0, avail - width(pic.bbox)));
    return new D.Paragraph({
      children: [
        ...(extra.columnBreak ? [new D.ColumnBreak()] : []),
        ...(extra.anchors ?? []),
        this.image(pic, avail - indent),
      ],
      alignment: centred
        ? D.AlignmentType.CENTER
        : right
          ? D.AlignmentType.RIGHT
          : D.AlignmentType.LEFT,
      indent: { left: twips(indent) },
      spacing: {
        before: twips(Math.max(0, before)),
        after: 0,
        line: 240,
        lineRule: D.LineRuleType.AUTO,
      },
      ...(extra.pageBreak ? { pageBreakBefore: true } : {}),
      run: { size: 2 },
    });
  }

  /** An empty paragraph of (almost) no height: carries a page break or pictures anchored to the page. */
  spacer(
    extra: { pageBreak?: boolean; columnBreak?: boolean; anchors?: Docx.ImageRun[] },
    gap = 0,
  ): Docx.Paragraph {
    const D = this.D;
    return new D.Paragraph({
      children: [...(extra.columnBreak ? [new D.ColumnBreak()] : []), ...(extra.anchors ?? [])],
      spacing: {
        before: twips(Math.max(0, gap - 1)),
        after: 0,
        line: 20,
        lineRule: D.LineRuleType.EXACT,
      },
      ...(extra.pageBreak ? { pageBreakBefore: true } : {}),
      run: { size: 2 },
    });
  }

  // ---- tables -----------------------------------------------------------------------------------------

  table(t: WordTable, area: Area): Docx.Table {
    const D = this.D;
    this.tables++;
    const cols = t.xs.length - 1;
    const rows = t.ys.length - 1;
    // room inside the cells: where the text stands from the cell's edges (none in a table without lines)
    const insets: number[] = [];
    const tops: number[] = [];
    if (t.ruled)
      for (const cell of t.cells)
        for (const b of cell.blocks.slice(0, 1))
          if (b.type === 'paragraph' && b.lines.length && b.align !== 'centre') {
            insets.push(Math.min(cell.bbox[2] - b.bbox[2], b.bbox[0] - cell.bbox[0]));
            tops.push(extent(b)[0] - cell.bbox[1]);
          }
    const median = (v: number[]) =>
      v.length ? [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)] : 0;
    const side = t.ruled ? clamp(median(insets), 0, 12) : 0;
    const top = t.ruled ? clamp(median(tops), 0, 8) : 0;
    const none = { style: D.BorderStyle.NONE, size: 0, color: 'auto' };
    const border = (b?: Border) =>
      b ? { style: D.BorderStyle.SINGLE, size: eighths(b.width), color: hex(b.color) } : none;
    const widths = t.xs.slice(1).map((x, k) => Math.max(1, x - t.xs[k]));
    const order = (c: WordCell) => (t.rtl ? cols - (c.col + c.colSpan) : c.col);
    const tableRows: Docx.TableRow[] = [];
    for (let r = 0; r < rows; r++) {
      const cells = t.cells.filter((c) => c.row === r).sort((a, b) => order(a) - order(b));
      const children = cells.map((cell) => {
        const inner: Area = { left: cell.bbox[0] + side, right: cell.bbox[2] - side };
        const content: Child[] = [];
        let cursor = cell.bbox[1] + top;
        cell.blocks.forEach((b, k) => {
          const [y0, y1] = extent(b);
          // (in a box filled with a colour the text keeps its place under the box's top)
          const before = k === 0 && !t.box ? 0 : y0 - cursor;
          if (b.type === 'paragraph') content.push(this.paragraph(b, inner, before));
          else content.push(this.pictureParagraph(b, inner, before));
          cursor = y1;
        });
        if (!content.length)
          content.push(
            new D.Paragraph({ children: [], spacing: { before: 0, after: 0 }, run: { size: 2 } }),
          );
        // text set in the middle or at the foot of its cell
        let verticalAlign:
          (typeof D.VerticalAlignTable)[keyof typeof D.VerticalAlignTable] | undefined;
        if (cell.blocks.length) {
          const first = extent(cell.blocks[0])[0] - cell.bbox[1];
          const last = cell.bbox[3] - extent(cell.blocks[cell.blocks.length - 1])[1];
          if (first > 4 && Math.abs(first - last) <= 3) verticalAlign = D.VerticalAlignTable.CENTER;
          else if (first > last + 6 && last < 4) verticalAlign = D.VerticalAlignTable.BOTTOM;
        }
        const spanWidth = t.xs[cell.col + cell.colSpan] - t.xs[cell.col];
        return new D.TableCell({
          children: content,
          width: { size: twips(spanWidth), type: D.WidthType.DXA },
          ...(cell.colSpan > 1 ? { columnSpan: cell.colSpan } : {}),
          ...(cell.rowSpan > 1 ? { rowSpan: cell.rowSpan } : {}),
          borders: {
            top: border(cell.borders.top),
            bottom: border(cell.borders.bottom),
            left: border(t.rtl ? cell.borders.right : cell.borders.left),
            right: border(t.rtl ? cell.borders.left : cell.borders.right),
          },
          ...(cell.fill
            ? { shading: { fill: hex(cell.fill), type: D.ShadingType.CLEAR, color: 'auto' } }
            : {}),
          ...(verticalAlign ? { verticalAlign } : {}),
        });
      });
      tableRows.push(
        new D.TableRow({
          children,
          height: { value: twips(Math.max(1, t.ys[r + 1] - t.ys[r])), rule: D.HeightRule.ATLEAST },
        }),
      );
    }
    const columnWidths = (t.rtl ? [...widths].reverse() : widths).map(twips);
    const indent = t.rtl ? area.right - t.xs[cols] : t.xs[0] - area.left;
    return new D.Table({
      rows: tableRows,
      columnWidths,
      width: { size: columnWidths.reduce((a, b) => a + b, 0), type: D.WidthType.DXA },
      layout: D.TableLayoutType.FIXED,
      indent: { size: twips(indent), type: D.WidthType.DXA },
      margins: {
        top: twips(top),
        bottom: 0,
        left: twips(side),
        right: twips(side),
        marginUnitType: D.WidthType.DXA,
      },
      borders: {
        top: none,
        bottom: none,
        left: none,
        right: none,
        insideHorizontal: none,
        insideVertical: none,
      },
      ...(t.rtl ? { visuallyRightToLeft: true } : {}),
    });
  }

  // ---- lists ------------------------------------------------------------------------------------------

  numbering(lists: WordList[]): Docx.INumberingOptions {
    const D = this.D;
    const formats: Record<string, (typeof D.LevelFormat)[keyof typeof D.LevelFormat]> = {
      decimal: D.LevelFormat.DECIMAL,
      lowerLetter: D.LevelFormat.LOWER_LETTER,
      upperLetter: D.LevelFormat.UPPER_LETTER,
      lowerRoman: D.LevelFormat.LOWER_ROMAN,
      upperRoman: D.LevelFormat.UPPER_ROMAN,
    };
    const format = (f?: string) => formats[f ?? 'decimal'] ?? D.LevelFormat.DECIMAL;
    return {
      config: lists.map((list) => ({
        reference: `list-${list.id}`,
        levels: list.levels.map((level, k) => ({
          level: k,
          format: level.kind === 'bullet' ? D.LevelFormat.BULLET : format(level.format),
          text:
            level.kind === 'bullet'
              ? level.text
              : (level.pattern ?? '%1.').replace('%1', `%${k + 1}`),
          alignment: D.AlignmentType.START,
          start: level.kind === 'bullet' ? 1 : Math.max(0, level.start),
          style: {
            paragraph: { indent: { left: twips(18 * (k + 1)), hanging: twips(18) } },
            ...(level.kind === 'bullet'
              ? {
                  run: {
                    // Word's own second-level bullet is the letter o in Courier New
                    font:
                      level.text === 'o'
                        ? 'Courier New'
                        : /[•◦▪■–\-*·]/u.test(level.text)
                          ? 'Arial'
                          : 'Segoe UI Symbol',
                  },
                }
              : {}),
          },
        })),
      })),
    };
  }

  // ---- pages ------------------------------------------------------------------------------------------

  /** Margins for pages of one size: from where their content sits. */
  geometry(pages: WordPage[]): Geometry {
    const first = pages[0];
    const g: Geometry = {
      width: first.width,
      height: first.height,
      top: 72,
      bottom: 72,
      left: 72,
      right: 72,
    };
    let x0 = Infinity;
    let x1 = -Infinity;
    let y0 = Infinity;
    let y1 = -Infinity;
    for (const page of pages) {
      if (page.scanned) continue;
      for (const band of page.bands)
        for (const b of band.blocks) {
          if (b.type === 'picture' && b.float) continue;
          if (b.type === 'paragraph' && b.side) continue;
          const [top, bottom] = extent(b);
          y0 = Math.min(y0, top);
          y1 = Math.max(y1, bottom);
          if (b.type === 'paragraph' && b.lines.length) {
            x0 = Math.min(x0, ...b.lines.map((l) => l.bbox[0]), b.marker?.x ?? Infinity);
            x1 = Math.max(x1, ...b.lines.map((l) => l.bbox[2]));
          } else if (b.type === 'table' && b.box) {
            // a banner may stand out into the margins: the text in it says where they are
            for (const cell of b.cells)
              for (const inner of cell.blocks) {
                x0 = Math.min(x0, inner.bbox[0]);
                x1 = Math.max(x1, inner.bbox[2]);
              }
          } else {
            x0 = Math.min(x0, b.bbox[0]);
            x1 = Math.max(x1, b.bbox[2]);
          }
        }
    }
    // the text keeps the width it had (at least two inches of it)
    if (x0 < x1) {
      g.left = clamp(x0 - 0.5, 0, g.width - 144);
      g.right = clamp(g.width - x1 - 0.5, 0, g.width - g.left - 144);
    }
    if (y0 < y1) {
      g.top = clamp(y0 - 0.5, 0, g.height - 144);
      // a page that ends early keeps an ordinary margin under its text: room to grow, not a second page
      g.bottom = clamp(
        Math.min(g.height - y1 - SLACK, Math.max(g.top, 54)),
        0,
        g.height - g.top - 72,
      );
    }
    // a frame around the page: the Word page border, with the margins just inside it
    const frames = pages.map((p) => p.frame);
    const f = frames[0];
    if (
      f &&
      frames.every(
        (o) =>
          o &&
          Math.abs(o.rect[0] - f.rect[0]) < 2 &&
          Math.abs(o.rect[2] - f.rect[2]) < 2 &&
          Math.abs(o.rect[1] - f.rect[1]) < 2 &&
          Math.abs(o.rect[3] - f.rect[3]) < 2,
      )
    ) {
      const space = {
        left: clamp(g.left - f.rect[0], 0, 31),
        right: clamp(
          g.width - g.right - f.rect[2] > 0 ? 0 : f.rect[2] - (g.width - g.right),
          0,
          31,
        ),
        top: clamp(g.top - f.rect[1], 0, 31),
        bottom: 4,
      };
      g.left = f.rect[0] + space.left;
      g.right = g.width - f.rect[2] + space.right;
      g.top = f.rect[1] + space.top;
      g.bottom = Math.max(0, g.height - f.rect[3] + space.bottom);
      g.frame = { border: f.border, space };
    }
    return g;
  }

  /** The size of a page and where its margins are, for Word. */
  pageProperties(
    g: Geometry,
    extra: { header?: number; footer?: number; start?: number } = {},
  ): NonNullable<Docx.ISectionPropertiesOptions['page']> {
    const D = this.D;
    const landscape = g.width > g.height;
    const border = g.frame
      ? (space: number) => ({
          style: D.BorderStyle.SINGLE,
          size: eighths(g.frame!.border.width),
          color: hex(g.frame!.border.color),
          space: Math.round(space),
        })
      : undefined;
    return {
      size: {
        width: twips(landscape ? g.height : g.width),
        height: twips(landscape ? g.width : g.height),
        orientation: landscape ? D.PageOrientation.LANDSCAPE : D.PageOrientation.PORTRAIT,
      },
      margin: {
        top: twips(g.top),
        bottom: twips(g.bottom),
        left: twips(g.left),
        right: twips(g.right),
        header: twips(extra.header ?? Math.min(36, g.top / 2)),
        footer: twips(extra.footer ?? Math.min(36, g.bottom / 2)),
        gutter: 0,
      },
      ...(extra.start !== undefined ? { pageNumbers: { start: extra.start } } : {}),
      ...(border && g.frame
        ? {
            borders: {
              pageBorders: {
                display: D.PageBorderDisplay.ALL_PAGES,
                offsetFrom: D.PageBorderOffsetFrom.TEXT,
                zOrder: D.PageBorderZOrder.FRONT,
              },
              pageBorderTop: border(g.frame.space.top),
              pageBorderBottom: border(g.frame.space.bottom),
              pageBorderLeft: border(g.frame.space.left),
              pageBorderRight: border(g.frame.space.right),
            },
          }
        : {}),
    };
  }

  /** The header or footer paragraphs, set from the page's margins. */
  running(paragraphs: WordParagraph[] | undefined, g: Geometry): Child[] {
    if (!paragraphs?.length) return [];
    const area: Area = { left: g.left, right: g.width - g.right };
    let cursor: number | undefined;
    return paragraphs.map((p) => {
      const [y0, y1] = extent(p);
      const made = this.paragraph(p, area, cursor === undefined ? 0 : y0 - cursor);
      cursor = y1;
      return made;
    });
  }

  async write(options: WriteOptions): Promise<WriteResult> {
    const D = this.D;
    const doc = this.doc;
    const pages = doc.pages;
    // pages of one size share their margins; a new size starts a new section
    const groups: WordPage[][] = [];
    for (const page of pages) {
      const last = groups[groups.length - 1];
      if (
        last &&
        Math.abs(last[0].width - page.width) < 1 &&
        Math.abs(last[0].height - page.height) < 1
      )
        last.push(page);
      else groups.push([page]);
    }
    const geometryOf = new Map<WordPage, Geometry>();
    for (const group of groups) {
      const g = this.geometry(group);
      for (const page of group) geometryOf.set(page, g);
    }
    const sections: Docx.ISectionOptions[] = [];
    interface Open {
      g: Geometry;
      key: string;
      type?: (typeof D.SectionType)[keyof typeof D.SectionType];
      columns?: [number, number][];
      children: Child[];
    }
    let open: Open | undefined;
    const close = () => {
      if (!open) return;
      const o = open;
      const first = sections.length === 0;
      const g = o.g;
      const headerTop = doc.header?.length
        ? Math.max(0, Math.min(...doc.header.map((p) => extent(p)[0])))
        : undefined;
      const footerBottom = doc.footer?.length
        ? Math.max(0, g.height - Math.max(...doc.footer.map((p) => extent(p)[1])))
        : undefined;
      // columns: their widths and the gaps between them; the section's sides are the columns' outer edges
      let column: Docx.IColumnsAttributes | undefined;
      let geometry = g;
      if (o.columns && o.columns.length > 1) {
        const cols = o.columns;
        const widths = cols.map((c) => c[1] - c[0]);
        const gaps = cols.slice(1).map((c, k) => c[0] - cols[k][1]);
        const equal =
          Math.max(...widths) - Math.min(...widths) <= 2 &&
          Math.max(...gaps) - Math.min(...gaps) <= 2;
        column = equal
          ? {
              count: cols.length,
              space: twips(gaps.reduce((a, b) => a + b, 0) / gaps.length),
              equalWidth: true,
            }
          : {
              count: cols.length,
              equalWidth: false,
              children: cols.map(
                (c, k) => new D.Column({ width: twips(widths[k]), space: twips(gaps[k] ?? 0) }),
              ),
            };
        geometry = { ...g, left: cols[0][0], right: g.width - cols[cols.length - 1][1] };
      }
      if (!o.children.length) o.children.push(this.spacer({}));
      sections.push({
        properties: {
          ...(o.type ? { type: o.type } : {}),
          page: this.pageProperties(
            geometry,
            first ? { header: headerTop, footer: footerBottom, start: doc.firstNumber } : {},
          ),
          ...(column ? { column } : {}),
          ...(first && doc.titlePage ? { titlePage: true } : {}),
        },
        ...(first && (doc.header?.length || doc.titlePage)
          ? {
              headers: {
                default: new D.Header({ children: this.running(doc.header, g) }),
                ...(doc.titlePage
                  ? { first: new D.Header({ children: this.running(doc.firstHeader, g) }) }
                  : {}),
              },
            }
          : {}),
        ...(first && (doc.footer?.length || doc.titlePage)
          ? {
              footers: {
                default: new D.Footer({ children: this.running(doc.footer, g) }),
                ...(doc.titlePage
                  ? { first: new D.Footer({ children: this.running(doc.firstFooter, g) }) }
                  : {}),
              },
            }
          : {}),
        children: o.children,
      });
      open = undefined;
    };
    for (const [pi, page] of pages.entries()) {
      const g = geometryOf.get(page)!;
      // pictures that stand where they are on the page ride on the page's first paragraph
      let anchors: Docx.ImageRun[] = [...(page.overlays ?? []).map((pic) => this.floating(pic))];
      let pageBreak = false;
      const bands: WordBand[] = page.bands.length
        ? page.bands
        : [
            {
              columns: [[g.left, g.width - g.right]],
              blocks: [],
              column: [],
              breaks: false,
              top: g.top,
              bottom: g.top,
            },
          ];
      bands.forEach((band, bi) => {
        const key =
          band.columns.length > 1
            ? band.columns.map((c) => c.map((v) => Math.round(v)).join('-')).join('|')
            : 'one';
        if (!open || open.g !== g || open.key !== key) {
          const startsPage = bi === 0;
          close();
          open = {
            g,
            key,
            ...(sections.length || pi > 0
              ? { type: startsPage ? D.SectionType.NEXT_PAGE : D.SectionType.CONTINUOUS }
              : {}),
            ...(band.columns.length > 1 ? { columns: band.columns } : {}),
            children: [],
          };
        } else if (bi === 0 && pi > 0) pageBreak = true;
        const target = open;
        const areas: Area[] =
          band.columns.length > 1
            ? band.columns.map((c) => ({ left: c[0], right: c[1] }))
            : [{ left: g.left, right: g.width - g.right }];
        let cursor = bi === 0 ? g.top : (page.bands[bi - 1]?.bottom ?? g.top);
        const bandTop = cursor;
        let column = 0;
        let pendingFloats: Docx.ImageRun[] = [];
        const take = () => {
          const extra = { pageBreak, anchors: [...anchors, ...pendingFloats] };
          pageBreak = false;
          anchors = [];
          pendingFloats = [];
          return extra;
        };
        if (!band.blocks.length) target.children.push(this.spacer(take()));
        band.blocks.forEach((b, k) => {
          const inColumn = band.column[k] ?? 0;
          let columnBreak = false;
          if (inColumn !== column) {
            column = inColumn;
            cursor = bandTop;
            columnBreak = band.breaks;
          }
          const area = areas[Math.min(column, areas.length - 1)];
          if (b.type === 'picture' && b.float) {
            pendingFloats.push(this.floating(b));
            if (columnBreak) target.children.push(this.spacer({ columnBreak: true }));
            return;
          }
          if (b.type === 'paragraph' && b.side) {
            target.children.push(this.sideNote(b, { ...take(), columnBreak }));
            return;
          }
          const [y0, y1] = extent(b);
          const before = y0 - cursor;
          if (b.type === 'paragraph')
            target.children.push(this.paragraph(b, area, before, { ...take(), columnBreak }));
          else if (b.type === 'picture') {
            if (b.page) {
              const extra = take();
              target.children.push(
                this.spacer({
                  ...extra,
                  columnBreak,
                  anchors: [...extra.anchors, this.floating(b)],
                }),
              );
              cursor = y1;
              return;
            }
            target.children.push(
              this.pictureParagraph(b, area, before, { ...take(), columnBreak }),
            );
          } else {
            const extra = take();
            if (extra.pageBreak || extra.anchors.length || columnBreak || before > 2)
              target.children.push(this.spacer({ ...extra, columnBreak }, Math.max(0, before)));
            target.children.push(this.table(b, area));
          }
          cursor = y1;
        });
        // floats with nothing after them on the page
        if (pendingFloats.length) target.children.push(this.spacer({ anchors: pendingFloats }));
      });
      if (anchors.length && open) (open as Open).children.push(this.spacer({ anchors }));
      await options.step?.(pi + 1, pages.length);
    }
    close();
    const body: Look = doc.body;
    const headingStyle = (
      look: Look | undefined,
      level: number,
    ): Docx.IBaseParagraphStyleOptions => ({
      run: {
        font: look?.font ?? body.font,
        size: half(look?.size ?? body.size * (1.6 - level * 0.2)),
        bold: look?.bold ?? true,
        color: hex(look?.color ?? [0, 0, 0]),
      },
      paragraph: {
        spacing: { before: 0, after: 0 },
        keepNext: true,
        keepLines: true,
        outlineLevel: level,
      },
    });
    const file = new D.Document({
      creator: 'Garnet PDF',
      lastModifiedBy: 'Garnet PDF',
      title: options.title,
      description: '',
      styles: {
        default: {
          document: {
            run: { font: body.font, size: half(body.size) },
            paragraph: { spacing: { before: 0, after: 0, line: 240 } },
          },
          heading1: headingStyle(doc.headings[0], 0),
          heading2: headingStyle(doc.headings[1], 1),
          heading3: headingStyle(doc.headings[2], 2),
        },
      },
      numbering: this.numbering(doc.lists),
      sections,
    });
    const bytes = await D.Packer.toArrayBuffer(file);
    return { bytes, pictures: this.pictures, tables: this.tables, headings: this.headings };
  }
}

/** Writes the document as a .docx file. */
export async function writeDocx(doc: WordDocument, options: WriteOptions): Promise<WriteResult> {
  const D = await import('docx');
  return new Writer(D, doc).write(options);
}
