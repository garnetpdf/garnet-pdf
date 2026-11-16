/**
 * What the Word export reads from a page and what it hands on to the writer. Everything here is plain data:
 * it crosses from the engine worker to the window and back. Geometry is in the page's layout space (see
 * engine/text/basis.ts): points, the page turned so that its text runs from left to right, y going down.
 */
export type Rect = [number, number, number, number];
export type RGB = [number, number, number];
export type Align = 'left' | 'right' | 'centre' | 'justified';

/** A piece of text in one look, in reading order. */
export interface WordRun {
  text: string;
  /** The family a Word reader gets (see fonts.ts). */
  font: string;
  /** The height of a "single" line in that family, per point of size. */
  lineHeight: number;
  size: number;
  bold: boolean;
  italic: boolean;
  color: RGB;
  script?: 'super' | 'sub';
  underline?: boolean;
  strike?: boolean;
  link?: string;
  /** Right-to-left letters (Arabic, Hebrew): the run is set as complex script. */
  rtl: boolean;
  /** Where the run stands across the line, for the lines drawn under text and for links. */
  x0: number;
  x1: number;
  /** Where each letter starts, when the letters are known one by one (a line under one word of a run). */
  xs?: number[];
  /** In a header or footer: the run stands for the page's number or the number of pages. */
  field?: 'page' | 'pages';
}

export interface WordLine {
  bbox: Rect;
  baseline: number;
  runs: WordRun[];
  rtl: boolean;
}

/** A number or a bullet in front of a paragraph, read off its first line. */
export interface ListMarker {
  kind: 'bullet' | 'number';
  /** The sign as written: "•", "3.", "(b)", "iv)". */
  text: string;
  /** For numbers: the value, its style and what is written around it ("%1." or "(%1)"). */
  value?: number;
  format?: 'decimal' | 'lowerLetter' | 'upperLetter' | 'lowerRoman' | 'upperRoman';
  pattern?: string;
  /**
   * The other way a single letter that is also a roman number can be read ("i." is the first roman number or the
   * ninth letter, "c)" the third letter or a hundred): the list it stands in decides.
   */
  alt?: { value: number; format: 'lowerLetter' | 'upperLetter' | 'lowerRoman' | 'upperRoman' };
  /** Where the sign starts, and where the text after it starts. */
  x: number;
  textX: number;
  /** How many letters at the start of the first line are the sign and the space after it (left out of the text). */
  strip?: number;
}

export interface WordParagraph {
  type: 'paragraph';
  id: number;
  bbox: Rect;
  lines: WordLine[];
  rtl: boolean;
  align: Align;
  /** Baseline to baseline. */
  leading: number;
  /** The size and family most of the text is in. */
  size: number;
  font: string;
  lineHeight: number;
  bold: boolean;
  /** Text that recognition added over a scan: drawn invisibly. */
  invisible?: boolean;
  /** Where the text after a number or bullet starts, from the paragraph's left edge (see Paragraph). */
  numberStop?: number;
  marker?: ListMarker;
  /** Set by the document: 1 to 3 for a heading. */
  heading?: number;
  /** Set by the document: the list this paragraph is an item of, and its level. */
  list?: { id: number; level: number };
  /** One line whose pieces stand apart on the line ("Date:" here, "Total" there): tab stops keep them. */
  tabs?: { x: number; align: 'left' | 'right' | 'centre'; leader?: 'dot' }[];
  /** A note beside the text: it stays where it is, next to the paragraph it stands beside. */
  side?: boolean;
  /** A form field's value. */
  field?: boolean;
  /** A line drawn across the text and nothing else (a separator): the paragraph is that line. */
  rule?: Border;
  /** Its lines run at an angle or from top to bottom: it goes in as a picture where it stands. */
  turned?: boolean;
  /** It stands on a picture (a caption printed over a photo): not a heading of the document, whatever its size. */
  onPicture?: boolean;
}

export interface WordPicture {
  type: 'picture';
  id: number;
  bbox: Rect;
  data: ArrayBuffer;
  format: 'png' | 'jpg';
  /** Fractions of the picture cut off at each edge (a JPEG kept as it is, under a clip). */
  crop?: { left: number; top: number; right: number; bottom: number };
  /** Drawn from lines and shapes (a chart, a diagram, a logo of paths). */
  drawing?: boolean;
  /** Stands beside text: floats at its place with the text around it. */
  float?: boolean;
  /** Stands where it is on the page, behind the text (text drawn at an angle, a stamp across the page). */
  behind?: boolean;
  /** The whole page, for a scanned page without text. */
  page?: boolean;
}

export interface Border {
  width: number;
  color: RGB;
}

export interface WordCell {
  row: number;
  col: number;
  rowSpan: number;
  colSpan: number;
  bbox: Rect;
  fill?: RGB;
  borders: { top?: Border; bottom?: Border; left?: Border; right?: Border };
  blocks: (WordParagraph | WordPicture)[];
}

export interface WordTable {
  type: 'table';
  id: number;
  bbox: Rect;
  /** Column edges from left to right (one more than the columns). */
  xs: number[];
  /** Row edges from top to bottom (one more than the rows). */
  ys: number[];
  cells: WordCell[];
  ruled: boolean;
  rtl: boolean;
  /** A box filled with a colour with text in it (a banner): it may stand out into the page's margins. */
  box?: boolean;
}

export type WordBlock = WordParagraph | WordPicture | WordTable;

/** A stretch of a page laid out in one way: one column, or two or three side by side. */
export interface WordBand {
  /** Column edges: [left, right] for each column. */
  columns: [number, number][];
  /** Column by column, each column top to bottom. */
  blocks: WordBlock[];
  /** For each block: the column it is in. */
  column: number[];
  /** Each column after the first starts with a column break, where it started on the page. */
  breaks: boolean;
  top: number;
  bottom: number;
}

export interface WordPage {
  /** The page's place in the document (0 is the first page). */
  index: number;
  width: number;
  height: number;
  bands: WordBand[];
  /** A page that is a picture of text: it goes in as a picture of the whole page. */
  scanned?: boolean;
  /** A scanned page with text recognition added: its text is used and the scan is left out. */
  recognised?: boolean;
  /** Pictures that stand where they are on the page, behind the text (text drawn at an angle). */
  overlays?: WordPicture[];
  /** A frame drawn around the page's content: the Word page border. */
  frame?: { rect: Rect; border: Border };
}

/** The result of reading one page. */
export interface WordPageResult {
  page: WordPage;
  /** How long it took, in milliseconds. */
  ms: number;
}

export interface WordBuildResult {
  bytes: ArrayBuffer;
  pages: number;
  pictures: number;
  tables: number;
  headings: number;
  ms: number;
}
