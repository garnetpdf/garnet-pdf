/**
 * Fonts for the Word export. A PDF names its fonts as they were embedded ("ABCDEF+Helvetica-Bold",
 * "TimesNewRomanPSMT", "LiberationSans"); Word wants the name of a font the reader has. Fonts are not
 * embedded in the Word file: the common PDF fonts are given the Windows font they stand for (the free
 * Liberation, Carlito and Caladea fonts are made to the measure of these, so the lines break alike).
 */
import { spokenFamily } from '../text/font-names';

/** Families a Word user has, by the family a PDF names (lower case, without spaces). */
const WORD_FONTS: Record<string, string> = {
  helvetica: 'Arial',
  helveticaneue: 'Arial',
  arial: 'Arial',
  arialmt: 'Arial',
  liberationsans: 'Arial',
  arimo: 'Arial',
  nimbussans: 'Arial',
  nimbussansl: 'Arial',
  freesans: 'Arial',
  times: 'Times New Roman',
  timesroman: 'Times New Roman',
  timesnewroman: 'Times New Roman',
  liberationserif: 'Times New Roman',
  tinos: 'Times New Roman',
  nimbusroman: 'Times New Roman',
  nimbusromanno9l: 'Times New Roman',
  freeserif: 'Times New Roman',
  courier: 'Courier New',
  couriernew: 'Courier New',
  liberationmono: 'Courier New',
  cousine: 'Courier New',
  nimbusmono: 'Courier New',
  nimbusmonops: 'Courier New',
  freemono: 'Courier New',
  carlito: 'Calibri',
  caladea: 'Cambria',
  symbol: 'Symbol',
  zapfdingbats: 'Segoe UI Symbol',
  dingbats: 'Segoe UI Symbol',
};

/**
 * The height of one line set "single" in the font, for one point of size: what Word and LibreOffice give a
 * line before any spacing. Measured in LibreOffice on the metric twins (Liberation, Carlito) and taken from the
 * fonts' own tables for the rest. The line spacing of a paragraph is written as a multiple of this, so the
 * lines stand as far apart as in the PDF and still grow when a reader makes the text larger.
 */
const LINE_HEIGHT: Record<string, number> = {
  arial: 1.15,
  timesnewroman: 1.15,
  couriernew: 1.133,
  calibri: 1.221,
  cambria: 1.172,
  dejavusans: 1.165,
  dejavuserif: 1.165,
  dejavusansmono: 1.165,
  notosans: 1.362,
  notoserif: 1.362,
  verdana: 1.215,
  georgia: 1.136,
  tahoma: 1.207,
  segoeui: 1.33,
  trebuchetms: 1.161,
  garamond: 1.12,
  cairo: 1.875,
};

const key = (family: string) => family.toLowerCase().replace(/[\s_-]+/g, '');

export interface FontFacts {
  baseName: string;
  serif?: boolean;
  fixedPitch?: boolean;
  /** Ascent and descent of the font in thousandths of its size, as its PDF description gives them. */
  ascent?: number;
  descent?: number;
}

/**
 * The family name a Word reader gets for a PDF font. Names that are only codes inside the file (F1, T3) say
 * nothing: those get the common font of their kind (serif, fixed pitch or plain).
 */
export function wordFamily(font: FontFacts | undefined): string {
  const spoken = font ? spokenFamily(font.baseName) : undefined;
  if (spoken) return WORD_FONTS[key(spoken)] ?? spoken;
  if (font?.fixedPitch) return 'Courier New';
  if (font?.serif) return 'Times New Roman';
  return 'Arial';
}

/** The height of a "single" line in `family`, per point of size (see LINE_HEIGHT). */
export function lineHeight(family: string, font?: FontFacts): number {
  const known = LINE_HEIGHT[key(family)];
  if (known) return known;
  const ascent = font?.ascent ?? 0;
  const descent = font?.descent ?? 0;
  const own = (ascent - descent) / 1000;
  // A font's own numbers when they look like a font's; a description with nothing in it says nothing.
  if (own >= 0.9 && own <= 2.4) return own;
  return 1.17;
}
