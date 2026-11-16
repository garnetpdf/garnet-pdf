import type { WordPage } from '../../../engine/word/model';

/** "Page 7", "Pages 3 and 7", "Pages 2, 3 and 7". */
export function pagesText(numbers: number[]): string {
  if (numbers.length === 1) return `Page ${numbers[0]}`;
  return `Pages ${numbers.slice(0, -1).join(', ')} and ${numbers[numbers.length - 1]}`;
}

/** What the finished export tells the user beside the file's name: pages that are pictures, pages left out. */
export function exportNotes(pages: WordPage[], leftOut: number[]): string[] {
  const notes: string[] = [];
  const pictures = pages.filter((page) => page.scanned && !page.recognised).length;
  if (pictures === 1)
    notes.push('1 page is a picture of text: it is in the Word file as a picture.');
  else if (pictures > 1)
    notes.push(`${pictures} pages are pictures of text: they are in the Word file as pictures.`);
  if (leftOut.length)
    notes.push(
      `${pagesText(leftOut)} could not be read and ${leftOut.length === 1 ? 'was' : 'were'} left out.`,
    );
  return notes;
}
