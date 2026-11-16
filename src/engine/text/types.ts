import type { FontInfo, Matrix, Point, Rect, RGB } from '@garnet/pdf-content';
import type { OpResult, PageId } from '../../shared/engine-api';
import type { Paragraph } from './paragraphs';
import type { GrowthFrame } from './growth-frame';

export interface TextStyle {
  fontKey?: string;
  family?: string;
  size: number;
  color: RGB;
  bold: boolean;
  italic: boolean;
  charSpacing: number;
  /**
   * How far the letters stand above the baseline of their line, below it when negative, in page units: a
   * citation or footnote mark beside a word (see ParagraphLine.rises).
   */
  rise?: number;
}
export interface StyledText {
  text: string;
  style?: Partial<TextStyle>;
}
export interface SystemFontInput {
  family: string;
  style: string;
  bytes: ArrayBuffer;
}
export interface ParagraphsResult {
  revision: number;
  paragraphs: Paragraph[];
  fonts: FontInfo[];
  userToPage: Matrix;
  rotate: number;
  /**
   * From the space the text of this page is read and typeset in (the page turned so that its text runs
   * from left to right, see engine/text/basis.ts) to the page as it is shown. New text boxes are laid out
   * in this space.
   */
  layoutToPage: Matrix;
}
export interface TextCommitArgs {
  docId: string;
  pageId: PageId;
  paragraphId?: string;
  expectedRevision: number;
  spans: StyledText[];
  style?: Partial<TextStyle>;
  width?: number;
  alignment?: 'left' | 'right' | 'centre' | 'justified';
  leading?: number;
  /** New box in displayed page coordinates. First baseline is supplied or derived from the size. */
  box?: { bbox: Rect; autoWidth: boolean; baseline?: Point };
  /**
   * How the edit box showed a paragraph that grows along its line when the change was applied. The edit box
   * and the engine do not measure text to the same hair; near the point where the line has to wrap, the
   * engine follows what was on screen.
   */
  shown?: 'one-line' | 'wrapped';
}
export interface TextCommitResult extends OpResult {
  tier: 1 | 2;
  notices: string[];
  overlap: boolean;
  paragraphId?: string;
  lineCount: number;
  elapsedMs: number;
}
/** Which fonts an edit would be written in (see the `text.fonts` operation). */
export interface TextFontPlan {
  /** True when the edit is written in the fonts the paragraph has on the page. */
  kept: boolean;
  /** Otherwise: the font each piece of the paragraph gets, by the font it has now. */
  fonts: { fontKey: string; family: string; source: 'original' | 'system' | 'bundled' }[];
  /** What the user is told when the text is applied (a font that is not on the computer, for example). */
  notices: string[];
}
export interface FontFaceResult {
  fontKey: string;
  family: string;
  bytes: ArrayBuffer;
  bold: boolean;
  italic: boolean;
}
export interface TextPreviewResult {
  png: ArrayBuffer;
  width: number;
  height: number;
  faces: FontFaceResult[];
  notices: string[];
  elapsedMs: number;
  /** Room for a paragraph that grows along its line instead of wrapping; absent for one with a fixed width. */
  grow?: GrowthFrame;
}

declare module '../../shared/engine-api' {
  interface EngineOps {
    'text.paragraphs': { args: { docId: string; pageId: PageId }; result: ParagraphsResult };
    'text.registerFonts': {
      args: { docId: string; fonts: SystemFontInput[] };
      result: { registered: number };
    };
    'text.preview': {
      args: { docId: string; pageId: PageId; paragraphId: string; scale?: number };
      result: TextPreviewResult;
    };
    'text.commit': { args: TextCommitArgs; result: TextCommitResult };
    'text.fonts': { args: TextCommitArgs; result: TextFontPlan };
    /** Room for a new text box that grows along its line: `bbox` is the box in displayed page coordinates,
     * as in `text.commit`. */
    'text.room': {
      args: { docId: string; pageId: PageId; bbox: Rect; size?: number };
      result: GrowthFrame;
    };
    'text.transform': {
      args: { docId: string; pageId: PageId; paragraphIds: string[]; matrix: Matrix };
      result: OpResult;
    };
    'text.delete': {
      args: { docId: string; pageId: PageId; paragraphIds: string[] };
      result: OpResult;
    };
  }
}
