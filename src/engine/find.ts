/**
 * Finding text on a page, the way a person means it.
 *
 * MuPDF's own search compares letters one to one: with "ignore case" it finds "Report" for "report", but not
 * "İSTANBUL" for "istanbul" (the capital dotted I is one letter, its small form is two code points) and not
 * "Straße" for "strasse" (ß is one letter, its capital form is two). It also stops at 500 finds a page. This
 * search folds both sides the way Unicode says words are to be compared without regard to case, and keeps
 * track of which letters of the page each folded letter came from.
 *
 * Folding, letter by letter:
 *   - case: upper case, then lower case, which is Unicode's full case folding for all practical purposes
 *     (ß and ẞ become ss, the ligature ﬁ becomes fi, the final sigma ς becomes σ, ǅ becomes ǆ, the long ſ
 *     becomes s);
 *   - the Turkish and Azeri letters: İ, I, ı and i are one letter here, as they are for someone who types
 *     "istanbul" and expects to find the name on a Turkish letterhead;
 *   - composed and decomposed forms are the same text (é typed as one letter finds e followed by a
 *     combining accent, and the other way round). Accents themselves count: "ecole" is not "école".
 * With "Case" ticked only the last rule applies. Any run of spaces and line ends is one space, so a phrase is
 * found across a line break.
 */
import type { Quad } from '../shared/engine-api';

/** One letter of the page as MuPDF read it, or a gap between two lines (no quad). */
export interface PageChar {
  c: string;
  quad?: Quad;
  /** Letters of one line share a number: a find is one box per line. */
  line: number;
}

const DOT_ABOVE = '̇';
const cache = new Map<string, string>();

/** One letter folded for comparison without regard to case. */
export function foldLetter(letter: string): string {
  const known = cache.get(letter);
  if (known !== undefined) return known;
  let folded = letter.toUpperCase().toLowerCase();
  // ẞ (capital sharp s) has no upper case of its own and comes back as ß; ß itself went through "SS".
  if (folded.includes('ß')) folded = folded.replaceAll('ß', 'ss');
  folded = folded.normalize('NFD');
  // i with the dot written out (from İ) is i.
  if (folded.startsWith('i') && folded.includes(DOT_ABOVE)) folded = folded.replace(DOT_ABOVE, '');
  if (cache.size < 20_000) cache.set(letter, folded);
  return folded;
}

const exact = (letter: string) => letter.normalize('NFD');
const isSpace = (letter: string) => letter === '\n' || /\s/u.test(letter);
const WORD = /[\p{L}\p{N}_]/u;
const MARK = /\p{M}/u;

/** Text prepared for searching: the folded string, and for each of its units the letter it came from. */
interface Folded {
  text: string;
  /** Index of the source letter for every unit of `text`. */
  from: number[];
}

function fold(letters: string[], caseSensitive: boolean): Folded {
  let text = '';
  const from: number[] = [];
  let spaceBefore = true; // leading spaces are dropped
  letters.forEach((letter, index) => {
    if (isSpace(letter)) {
      if (!spaceBefore) {
        text += ' ';
        from.push(index);
      }
      spaceBefore = true;
      return;
    }
    const folded = caseSensitive ? exact(letter) : foldLetter(letter);
    if (!folded) return;
    for (let i = 0; i < folded.length; i++) from.push(index);
    text += folded;
    spaceBefore = false;
  });
  return { text, from };
}

/** The query as it is compared: folded like the page, without spaces at its ends. */
export function foldQuery(query: string, caseSensitive: boolean): string {
  const { text } = fold(Array.from(query), caseSensitive);
  return text.replace(/ $/, '');
}

/**
 * The box around several letters of one line. Upright text (the usual case, in either writing direction) gets
 * the rectangle around all of them; turned or slanted text gets the box from the first letter's leading edge
 * to the last one's trailing edge.
 */
function span(quads: Quad[]): Quad {
  const upright = quads.every(
    (q) => Math.abs(q[1] - q[3]) < 0.01 && Math.abs(q[5] - q[7]) < 0.01 && Math.abs(q[0] - q[4]) < 0.01,
  );
  if (!upright) {
    const first = quads[0],
      last = quads[quads.length - 1];
    return [first[0], first[1], last[2], last[3], first[4], first[5], last[6], last[7]];
  }
  let left = Infinity,
    right = -Infinity,
    top = Infinity,
    bottom = -Infinity;
  for (const q of quads) {
    left = Math.min(left, q[0], q[2]);
    right = Math.max(right, q[0], q[2]);
    top = Math.min(top, q[1], q[5]);
    bottom = Math.max(bottom, q[1], q[5]);
  }
  return [left, top, right, top, left, bottom, right, bottom];
}

/**
 * Every place on the page where the query is found. Each find is a list of boxes, one for each line it
 * touches. A find never starts or ends inside a letter (the second s of a ß is not an "s").
 */
export function findOnPage(
  chars: PageChar[],
  query: string,
  options: { caseSensitive?: boolean; wholeWord?: boolean } = {},
): Quad[][] {
  const needle = foldQuery(query, Boolean(options.caseSensitive));
  if (!needle) return [];
  const page = fold(
    chars.map((char) => char.c),
    Boolean(options.caseSensitive),
  );
  const hits: Quad[][] = [];
  let at = page.text.indexOf(needle);
  while (at >= 0) {
    const end = at + needle.length;
    const first = page.from[at],
      last = page.from[end - 1];
    // Not inside a letter, and not between a letter and the accent that is written after it.
    const whole =
      (at === 0 || page.from[at - 1] !== first) &&
      (end === page.text.length || (page.from[end] !== last && !MARK.test(page.text[end])));
    const word =
      !options.wholeWord ||
      (!WORD.test(chars[first - 1]?.c ?? '') && !WORD.test(chars[last + 1]?.c ?? ''));
    let next = at + 1;
    if (whole && word) {
      const quads: Quad[] = [];
      let line: Quad[] = [],
        lineNumber = -1;
      const close = () => {
        if (line.length) quads.push(span(line));
        line = [];
      };
      for (let i = first; i <= last; i++) {
        const char = chars[i];
        if (!char.quad) continue;
        if (char.line !== lineNumber) close();
        lineNumber = char.line;
        line.push(char.quad);
      }
      close();
      if (quads.length) hits.push(quads);
      next = end; // finds do not overlap
    }
    at = page.text.indexOf(needle, Math.max(next, at + 1));
  }
  return hits;
}
