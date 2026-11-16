/**
 * Reopen with two independent parsers before the original file is replaced.
 *
 * This runs in the main process, which owns the window: nothing here may draw a page or decode its content.
 * Drawing is the one thing a page can use to freeze MuPDF for ever (a pattern of a million million tiles), and
 * a frozen main process is a frozen application with no way out; decoding can blow a small stream up to
 * gigabytes. So the check reads instead: the file opens without repair, has the expected number of pages,
 * every page's own record is there, and the stored bytes of each of its content streams can be read in full.
 * That finds a truncated or damaged save in time and memory that grow only with the size of the file.
 * pdf.js then counts the pages independently. (Drawing every page here also made a file with a stream MuPDF
 * cannot decode impossible to save at all.)
 */
export async function verifyPdf(
  bytes: Uint8Array,
  expectedPageCount: number,
  password?: string,
): Promise<void> {
  const mupdf = await import('mupdf');
  const document = mupdf.Document.openDocument(bytes, 'application/pdf').asPDF();
  if (!document) throw new Error('Saved file is not a PDF.');
  try {
    if (document.needsPassword() && (!password || !document.authenticatePassword(password)))
      throw new Error('Saved file could not be unlocked for verification.');
    if (document.wasRepaired()) throw new Error('Saved PDF required repair.');
    if (document.countPages() !== expectedPageCount)
      throw new Error('Saved PDF has a different page count.');
    for (let i = 0; i < expectedPageCount; i++) {
      const page = document.findPage(i);
      if (!page.isDictionary()) throw new Error(`Page ${i + 1} could not be read back.`);
      const contents = page.get('Contents');
      const streams = contents.isArray()
        ? Array.from({ length: contents.length }, (_, n) => contents.get(n))
        : [contents];
      for (const stream of streams) {
        if (!stream.isStream()) continue;
        try {
          stream.readRawStream().destroy();
        } catch (error) {
          throw new Error(`Page ${i + 1} could not be read back.`, { cause: error });
        }
      }
    }
  } finally {
    document.destroy();
  }
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const loading = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    password,
    useSystemFonts: false,
    disableFontFace: true,
  });
  const parsed = await loading.promise;
  try {
    if (parsed.numPages !== expectedPageCount)
      throw new Error('Second PDF parser found a different page count.');
  } finally {
    await loading.destroy();
  }
}
