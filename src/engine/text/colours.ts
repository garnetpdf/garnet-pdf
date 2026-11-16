// The colour each letter of a page is drawn in, where the content engine can only guess it.
import type * as mupdf from 'mupdf';
import {
  flattenObjects,
  transformRect,
  type PageModel,
  type RGB,
  type TextRun,
} from '@garnet/pdf-content';

/** How far apart two colours are: the largest difference of red, green and blue. */
const colourGap = (a: RGB, b: RGB) =>
  Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));

interface Letter {
  c: string;
  x: number;
  y: number;
  colour: RGB;
}
/** Letters found by place: the page in squares of this many points. */
const CELL = 8;

/**
 * Text in a spot colour (a separation, as printers use), an indexed palette, Lab or a pattern: the content
 * engine reads the numbers of such a colour as grey or RGB. A spot colour at full strength is 1, and was read
 * as white: the paragraph showed white in the edit box and was written white when applied, so it vanished
 * from the page. MuPDF draws these colours properly, and its reading of the text gives each letter the colour
 * it is drawn in; a run takes the colour most of its letters have there.
 *
 * Only a page where the content engine says it guessed a colour is read again: every other page costs
 * nothing. Runs whose colour was read right keep it.
 */
export function trueTextColours(pdf: mupdf.PDFDocument, index: number, model: PageModel): void {
  if (!model.warnings.some((warning) => warning.includes('Approximate colour'))) return;
  const runs = flattenObjects(model.objects).filter(
    (o): o is TextRun => o.kind === 'text' && o.glyphs.some((g) => g.unicode.trim()),
  );
  if (!runs.length) return;
  const letters = new Map<string, Letter[]>();
  const page = pdf.loadPage(index);
  try {
    const text = page.toStructuredText('preserve-whitespace');
    try {
      text.walk({
        onChar(c, _origin, _font, _size, quad, colour) {
          if (!c.trim() || colour.length !== 3) return;
          const x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4,
            y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4;
          const key = `${Math.floor(x / CELL)},${Math.floor(y / CELL)}`;
          const list = letters.get(key);
          const letter = { c, x, y, colour: [colour[0], colour[1], colour[2]] as RGB };
          if (list) list.push(letter);
          else letters.set(key, [letter]);
        },
      });
    } finally {
      text.destroy();
    }
  } finally {
    page.destroy();
  }
  if (!letters.size) return;
  /** The letter MuPDF read at the place of a glyph: the same letter if there is one, otherwise any. */
  const letterAt = (x: number, y: number, c: string, reach: number): Letter | undefined => {
    let same: Letter | undefined,
      other: Letter | undefined,
      sameDistance = reach,
      otherDistance = reach;
    for (let cx = Math.floor((x - reach) / CELL); cx <= Math.floor((x + reach) / CELL); cx++)
      for (let cy = Math.floor((y - reach) / CELL); cy <= Math.floor((y + reach) / CELL); cy++)
        for (const letter of letters.get(`${cx},${cy}`) ?? []) {
          const distance = Math.hypot(letter.x - x, letter.y - y);
          if (letter.c === c && distance <= sameDistance) {
            same = letter;
            sameDistance = distance;
          } else if (distance <= otherDistance) {
            other = letter;
            otherDistance = distance;
          }
        }
    return same ?? other;
  };
  for (const run of runs) {
    const tally = new Map<string, { colour: RGB; count: number }>();
    for (const glyph of run.glyphs) {
      const c = glyph.unicode.trim();
      if (!c) continue;
      const [x0, y0, x1, y1] = transformRect(glyph.bbox, model.userToPage);
      const reach = Math.max(1.5, Math.min(x1 - x0, y1 - y0) / 2);
      const letter = letterAt((x0 + x1) / 2, (y0 + y1) / 2, c[0], reach);
      if (!letter) continue;
      const key = letter.colour.map((v) => Math.round(v * 255)).join(',');
      const entry = tally.get(key);
      if (entry) entry.count++;
      else tally.set(key, { colour: letter.colour, count: 1 });
    }
    let best: { colour: RGB; count: number } | undefined;
    for (const entry of tally.values()) if (!best || entry.count > best.count) best = entry;
    if (best && colourGap(best.colour, run.fill ?? [0, 0, 0]) > 0.02) run.fill = best.colour;
  }
}
