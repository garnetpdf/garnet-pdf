import { getFontProgram, type FontInfo } from '@garnet/pdf-content';
import type { PDFDocument } from 'mupdf';
import { bundledFonts } from './bundled';
import { isOpenType, readAsset, supports } from './shaping';
import type { SystemFontInput, TextStyle } from './types';
import { subsetShapingProgram } from './subset-cmap';
import { fallbackFamily, familyKey, normaliseFontName, spokenFamily } from './font-names';

export { fallbackFamily, normaliseFontName } from './font-names';

export interface ChosenFont {
  family: string;
  program: Uint8Array;
  source: 'original' | 'system' | 'bundled';
  bold: boolean;
  italic: boolean;
  /** Everything there is to tell about this font, in one piece (the edit box preview uses this). */
  notice?: string;
  /** Set when this is another family than the one asked for: which one that was, and why it was not used. */
  instead?: { of: string; lacking: boolean };
  /** What there is to tell besides the family (italic made by slanting upright letters). */
  note?: string;
}
const installed = new Map<string, ChosenFont>();
const bundled = new Map<string, Promise<Uint8Array>>();
/** Actual face style, independent of the PDF's resource/display name. */
function programStyle(program: Uint8Array, fallback: { bold: boolean; italic: boolean }) {
  if (program.length < 12) return fallback;
  const v = new DataView(program.buffer, program.byteOffset, program.byteLength),
    count = v.getUint16(4);
  if (12 + count * 16 > program.length) return fallback;
  for (let i = 0; i < count; i++) {
    const at = 12 + i * 16,
      offset = v.getUint32(at + 8),
      length = v.getUint32(at + 12);
    if (v.getUint32(at) === 0x4f532f32 && length >= 64 && offset + length <= program.length) {
      const flags = v.getUint16(offset + 62);
      return { bold: !!(flags & 32) || v.getUint16(offset + 4) >= 700, italic: !!(flags & 1) };
    }
  }
  return fallback;
}
function key(family: string, bold: boolean, italic: boolean) {
  return `${familyKey(family)}:${bold}:${italic}`;
}
export function registerSystemFonts(inputs: SystemFontInput[]): number {
  if (inputs.length > 64) throw new Error('Too many fonts in one request.');
  for (const input of inputs) {
    if (input.bytes.byteLength > 32 * 1024 * 1024) throw new Error('Font file is too large.');
    const program = new Uint8Array(input.bytes),
      style = normaliseFontName(`${input.family}-${input.style}`);
    if (!isOpenType(program)) continue;
    installed.set(key(input.family, style.bold, style.italic), {
      family: input.family,
      program,
      source: 'system',
      bold: style.bold,
      italic: style.italic,
    });
  }
  return installed.size;
}
export async function chooseFont(
  doc: PDFDocument,
  info: FontInfo | undefined,
  text: string,
  style: TextStyle,
): Promise<ChosenFont> {
  const originalName = normaliseFontName(info?.baseName ?? 'Carlito');
  const family = normaliseFontName(style.family ?? originalName.family).family;
  // True when the wanted font is at hand but does not hold these letters (Arabic typed into a Latin font):
  // the user is then told that, not that the font is missing from the computer.
  let lacking = false;
  if (
    info &&
    !info.subset &&
    info.subtype !== 'Type3' &&
    family === originalName.family &&
    style.bold === info.bold &&
    style.italic === info.italic
  ) {
    const program = getFontProgram(doc, info);
    if (program && (await supports(program, text)))
      return { family, program, source: 'original', ...programStyle(program, style) };
    if (program && isOpenType(program)) lacking = true;
  }
  // The same font from this computer: the text looks as it did, so there is nothing to tell.
  const exact = installed.get(key(family, style.bold, style.italic));
  if (exact && (await supports(exact.program, text))) return { ...exact };
  if (exact) lacking = true;
  const fallback = fallbackFamily(family, text);
  const candidate = installed.get(key(fallback, style.bold, style.italic));
  if (candidate && (await supports(candidate.program, text)))
    return {
      ...candidate,
      notice: substituteNotice(family, candidate.family, lacking),
      instead: insteadOf(family, candidate.family, lacking),
    };
  if (/\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u.test(text)) {
    for (const font of installed.values())
      if (await supports(font.program, text))
        return {
          ...font,
          notice: substituteNotice(family, font.family, true),
          instead: insteadOf(family, font.family, true),
        };
    throw new Error(
      'No font on this computer has the Chinese, Japanese or Korean letters of this text. Choose a font that has them.',
    );
  }
  const styleName = style.bold
    ? style.italic
      ? 'BoldItalic'
      : 'Bold'
    : style.italic
      ? 'Italic'
      : 'Regular';
  const descriptor =
    bundledFonts.find((f) => f.family === fallback && f.style === styleName) ??
    bundledFonts.find(
      (f) => f.family === fallback && f.style === (style.bold ? 'Bold' : 'Regular'),
    ) ??
    bundledFonts.find((f) => f.family === fallback && f.style === 'Regular')!;
  let program = bundled.get(descriptor.url);
  if (!program) {
    program = readAsset(descriptor.url);
    bundled.set(descriptor.url, program);
  }
  const bytes = await program;
  if (!(await supports(bytes, text)))
    throw new Error(
      // letters the file gives no name to (they are read as the sign for "unknown") cannot be typed again
      text.includes('\ufffd')
        ? 'Some letters of this text have no name in the file (they show as \ufffd), so the text cannot be written again.'
        : `The font ${fallback} does not have all the letters of this text. Choose another font.`,
    );
  const note =
    style.italic && !descriptor.style.includes('Italic')
      ? `Italic is simulated: ${fallback} has no italic letters of its own in this weight.`
      : undefined;
  return {
    family: fallback,
    program: bytes,
    source: 'bundled',
    bold: descriptor.style.includes('Bold'),
    italic: descriptor.style.includes('Italic'),
    notice: [substituteNotice(family, fallback, lacking), note].filter(Boolean).join(' '),
    instead: insteadOf(family, fallback, lacking),
    note,
  };
}
const insteadOf = (wanted: string, used: string, lacking: boolean) =>
  familyKey(wanted) === familyKey(used) ? undefined : { of: wanted, lacking };
/**
 * What to tell the user when text is set in another font than the document's, in plain words. Nothing when
 * the family is the same: the letters look as they did.
 */
function substituteNotice(wanted: string, used: string, lacking = false): string | undefined {
  if (familyKey(wanted) === familyKey(used)) return undefined;
  const name = spokenFamily(wanted);
  if (lacking)
    return `${name ? `The font ${name}` : "This document's own font"} does not have these letters. They use ${used}.`;
  return name
    ? `The font ${name} is not on this computer. This text now uses ${used}.`
    : `This document's own font cannot be used for new text. This text now uses ${used}.`;
}
export { substituteNotice };
/** FontFace may display an original subset; it is never used to typeset new missing glyphs. */
export async function previewFont(
  doc: PDFDocument,
  info: FontInfo,
  text: string,
  style: TextStyle,
  pageIndex = 0,
): Promise<ChosenFont> {
  let program = getFontProgram(doc, info);
  if (program && info.subset)
    program = subsetShapingProgram(doc, info, program, text, pageIndex) ?? program;
  if (program && isOpenType(program) && (await supports(program, text)))
    return {
      family: normaliseFontName(info.baseName).family,
      program,
      source: 'original',
      ...programStyle(program, info),
    };
  try {
    return await chooseFont(doc, info, text, style);
  } catch (error) {
    // No single substitute holds every script of the text (an Arabic line with Latin words or digits in a
    // font that is not on this computer). Show the script most of the text is in; the edit box draws the
    // rest in its own fallback, and the applied text is typeset script by script anyway.
    const arabic = [...text].filter((c) => /\p{Script=Arabic}/u.test(c)).length;
    const other = [...text].filter((c) => /[\p{Letter}\p{Number}]/u.test(c)).length - arabic;
    const main = [...text]
      .filter((c) =>
        arabic >= other ? /\p{Script=Arabic}|\s/u.test(c) : !/\p{Script=Arabic}/u.test(c),
      )
      .join('');
    if (!main.trim() || main === text) throw error;
    return chooseFont(doc, info, main, style);
  }
}
