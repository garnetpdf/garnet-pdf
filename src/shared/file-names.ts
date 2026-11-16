/**
 * File names that are safe on Windows, macOS and Linux alike. Pure text work, no file system: the
 * engine names split parts with it and the main process checks every name again before it writes.
 */

/** Characters Windows refuses in a file name. */
const REFUSED = '<>:"/\\|?*';

/**
 * Device names Windows keeps for itself, whatever follows the first dot ("con.txt" is the console
 * too): CON, PRN, AUX, NUL, COM0 to COM9, LPT0 to LPT9, the same with a raised 1, 2 or 3, and the
 * console's CONIN$ and CONOUT$.
 */
const DEVICE = /^(con|prn|aux|nul|conin\$|conout\$|clock\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])$/i;

/** Marks that change the direction text is shown in, so a name could read as something it is not. */
const DIRECTION = /[\u202a-\u202e\u2066-\u2069]/;
/** Characters that take no room on screen: two names could look the same and be different. */
const INVISIBLE = /[\u00ad\u200b\u2060\ufeff]/;

function refused(ch: string): boolean {
  if (DIRECTION.test(ch) || INVISIBLE.test(ch)) return true;
  // A tab or a line break in a title stays, as a space.
  if (/\s/.test(ch)) return false;
  const code = ch.codePointAt(0) ?? 0;
  // Control characters, a half of a pair on its own, and what Windows refuses.
  if (code < 32 || (code >= 0x7f && code <= 0x9f)) return true;
  if (code >= 0xd800 && code <= 0xdfff) return true;
  return REFUSED.includes(ch);
}

/** True for a name Windows treats as a device: the part before the first dot, without spaces at its end. */
export function isDeviceName(stem: string): boolean {
  return DEVICE.test(stem.split('.')[0].trim());
}

/**
 * The name without what no system accepts: refused characters, runs of spaces, dots and spaces at
 * either end (a name that ends in a dot or a space cannot be opened on Windows; one that starts with a
 * dot is hidden on macOS and Linux). A device name gets an underscore in front. With `extension`
 * (".pdf"), one such ending is taken off first. The result has no extension added; it is empty when
 * nothing usable is left.
 */
export function cleanFileStem(input: string, extension = ''): string {
  let stem = '';
  for (const ch of input.normalize('NFC')) if (!refused(ch)) stem += ch;
  stem = stem.replace(/\s+/g, ' ').replace(/[. ]+$/, '');
  if (extension && stem.toLowerCase().endsWith(extension.toLowerCase())) stem = stem.slice(0, -extension.length);
  stem = stem.replace(/[. ]+$/, '').replace(/^[. ]+/, '');
  if (stem && isDeviceName(stem)) stem = `_${stem}`;
  return stem;
}

const encoder = new TextEncoder();
/** Size of a name as most file systems count it: bytes of UTF-8. */
export function nameBytes(text: string): number {
  return encoder.encode(text).length;
}

function pieces(text: string): string[] {
  // Whole characters as a reader sees them (a letter with its marks, an emoji made of several parts).
  if (typeof Intl !== 'undefined' && 'Segmenter' in Intl) return Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text), (part) => part.segment);
  return Array.from(text);
}

/**
 * Longest file name written, in bytes of UTF-8 (the way most file systems count, and never less than
 * the count in UTF-16 units that Windows and macOS use). Their limit is 255; the name of the
 * temporary file a save goes through is 48 bytes longer than the name itself.
 */
export const MAX_FILE_NAME_BYTES = 200;
/** Room kept for a number added to tell two files apart: " (99999)". */
const NUMBER_ROOM_BYTES = 8;

/** A name without its extension, shortened so that the file name fits with room for a number. */
export function fitFileStem(stem: string, maxNameBytes = MAX_FILE_NAME_BYTES, extension = '.pdf'): string {
  return shortenToBytes(stem, maxNameBytes - nameBytes(extension) - NUMBER_ROOM_BYTES);
}

/**
 * Shortens a name to at most `maxBytes` bytes. The start and the end are kept, with "…" between them,
 * because the end is what tells the parts of one document apart (" - part 12"). Whole characters only.
 */
export function shortenToBytes(text: string, maxBytes: number): string {
  if (nameBytes(text) <= maxBytes) return text;
  const all = pieces(text);
  const mark = '…';
  const room = maxBytes - nameBytes(mark);
  const tailRoom = Math.min(48, Math.floor(room / 3));
  let tail = '';
  let end = all.length;
  while (end > 0 && nameBytes(all[end - 1] + tail) <= tailRoom) tail = all[--end] + tail;
  let head = '';
  let start = 0;
  while (start < end && nameBytes(head + all[start]) <= room - nameBytes(tail)) head += all[start++];
  const cut = `${head.replace(/[. ]+$/, '')}${mark}${tail.replace(/^[. ]+/, '')}`;
  return cut === mark ? '' : cut;
}
