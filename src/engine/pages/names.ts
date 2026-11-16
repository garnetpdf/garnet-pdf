/**
 * File names for pages taken out of a document. Pure TypeScript, no MuPDF: the engine names the
 * files with it and the dialog lists the same names before anything is written.
 */
export function extractedFileNames(baseName: string | undefined, indices: readonly number[], each: boolean): string[] {
  const base = (baseName || 'Pages').replace(/\.pdf$/i, '');
  return each ? indices.map((index) => `${base} - page ${index + 1}.pdf`) : [`${base} - pages.pdf`];
}
