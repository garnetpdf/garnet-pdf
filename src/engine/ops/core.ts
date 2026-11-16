import * as mupdf from 'mupdf';
import { deepCopy, readObjects, witnessAnswer, type EngineContext } from '../context';
import { findOnPage, type PageChar } from '../find';
import { NOT_SHOWN, TOO_COMPLEX, type RestoreState } from '../guard';
import type { DocumentInfo, LinkInfo, OpResult, OutlineItem, PageId, PageInfo, Quad, Rect, SearchHit, TextLine } from '../../shared/engine-api';

interface DocArg { docId: string }
interface PageArg extends DocArg { pageId: PageId }
export interface RenderArgs extends PageArg {
  scale: number;
  dpr?: number;
  rect?: Rect;
  annots?: boolean;
  forms?: boolean;
  /** Bypass the worker's bitmap cache for independent timing samples. */
  cache?: boolean;
}
export interface RenderResult {
  bitmap?: ImageBitmap;
  pixels?: Uint8ClampedArray;
  width: number;
  height: number;
  elapsedMs: number;
}
/**
 * Reads the document's file again: its bytes, and which revision of the document they hold (`null`: what the
 * document was opened from; a number: what a save has written since). Rejects when the file has changed in any
 * other way. Kept by the engine client, never sent to the worker.
 */
export type OpenSource = () => Promise<{ bytes: ArrayBuffer; revision: number | null }>;

/** How a document is opened: `restore` and `recoveryPoint` are used by the stuck-call guard when it reopens one. */
export interface OpenArgs {
  bytes: ArrayBuffer;
  password?: string;
  docId?: string;
  mime?: 'application/pdf' | 'image/png' | 'image/jpeg';
  unsaved?: boolean;
  /** Where the guard gets the file again when it needs it. Without one it keeps a copy of `bytes` itself. */
  source?: OpenSource;
  /** A helper's copy: it only draws, so the file is not read through for late damage. */
  helper?: boolean;
  /** The identity the document had before it was reopened: page ids, revision, pages that are not run. */
  restore?: Partial<RestoreState>;
  /** The bytes are a copy of the document made by the engine (written without its password protection), not its file. */
  recoveryPoint?: boolean;
}
type EncryptionDecision =
  | { mode: 'remove' }
  | { mode: 'keep'; userPassword?: string; ownerPassword?: string }
  | { mode: 'set'; userPassword: string; ownerPassword: string; permissions?: number };

declare module '../../shared/engine-api' {
  interface EngineOps {
    'core.open': { args: OpenArgs; result: DocumentInfo };
    'core.close': { args: DocArg; result: void };
    'core.render': { args: RenderArgs; result: RenderResult };
    'core.text': { args: PageArg; result: { text: string; lines: TextLine[] } };
    /**
     * Pages that are not run any more, and pages whose text cannot be read, are left out: each is reported as
     * progress `{ type: 'searchSkipped', pageId, pageIndex }` so the app can say how many were not searched.
     */
    'core.search': { args: DocArg & { query: string; caseSensitive?: boolean; wholeWord?: boolean }; result: SearchHit[] };
    'core.undo': { args: DocArg; result: OpResult };
    'core.redo': { args: DocArg; result: OpResult };
    'core.history': { args: DocArg; result: OpResult };
    'core.gotoHistory': { args: DocArg & { position: number }; result: OpResult };
    'core.save': { args: DocArg & { options?: string; encryption?: EncryptionDecision }; result: { bytes: ArrayBuffer; pageCount: number; revision: number; hasSignatures: boolean } };
    /** `state`: what a document reopened from these bytes needs to be told (page ids, protection, hidden layers). */
    'core.snapshot': { args: DocArg; result: { bytes: ArrayBuffer; pageCount: number; revision: number; state?: RestoreState } };
    'core.pageInfo': { args: DocArg; result: PageInfo[] };
    'core.getOutline': { args: DocArg; result: OutlineItem[] };
    'core.getLinks': { args: PageArg; result: LinkInfo[] };
    'core.markSaved': { args: DocArg & { revision?: number; encryption?: EncryptionDecision }; result: OpResult };
    'core.memory': { args: DocArg; result: { wasmHeapBytes: number | null; jsHeapBytes: number | null; journalSteps: number } };
    'core.clearHistory': { args: DocArg; result: OpResult };
    'core.beginTransaction': { args: DocArg & { label: string }; result: void };
    'core.endTransaction': { args: DocArg; result: OpResult };
    'core.abortTransaction': { args: DocArg; result: OpResult };
    /** Pages that must not be drawn or read again until the user asks (kept in step by the stuck-call guard). */
    'core.setBlockedPages': { args: DocArg & { pageIds: PageId[] }; result: void };
    /** Pages that draw exactly what one of those pages draws (a duplicate): they are not run either. */
    'core.blockedLike': { args: DocArg; result: PageId[] };
  }
}

export interface OperationRequest {
  cancelled: () => boolean;
  progress: (data: unknown) => void;
  yield: () => Promise<void>;
  /** What MuPDF has reported (errors and warnings) since this call started. */
  diagnostics: () => string[];
}
export type Handler = (ctx: EngineContext, args: never, request: OperationRequest) => unknown | Promise<unknown>;

function getOutline(pdf: mupdf.PDFDocument): OutlineItem[] {
  function map(items: ReturnType<mupdf.PDFDocument['loadOutline']>): OutlineItem[] {
    return (items || []).map(item => ({
      title: item.title || '', page: item.page, uri: item.uri,
      children: item.down ? map(item.down) : undefined,
    }));
  }
  return map(pdf.loadOutline());
}

/** One error for every way a broken file fails to open; the app shows it as "damaged", with the detail kept. */
function damagedFile(error: unknown): Error {
  const detail = String((error as Error)?.message ?? error);
  return detail.startsWith('DAMAGED_FILE') || detail.startsWith('UNSUPPORTED_FILE')
    ? (error as Error)
    : new Error(`DAMAGED_FILE: ${detail.slice(0, 200)}`);
}

/**
 * MuPDF 1.28.6 is built without Brotli, the compression PDF 2.0 added. A file whose own index is compressed
 * that way opens with no pages and looks damaged; it is not, so the app says what is true instead.
 */
const UNDECODABLE = /brotli compression not enabled/i;
/** What MuPDF says when a page holds something it cannot decode: the page cannot be drawn, the file is fine. */
const UNDECODABLE_PAGE = /brotli compression not enabled|failed to decode|cannot decode|unknown filter|unknown compression|jpx|jbig2/i;
function unsupportedFile(request: OperationRequest | undefined, error: unknown): Error | null {
  const said = [String((error as Error)?.message ?? error), ...(request?.diagnostics() ?? [])];
  return said.some(text => UNDECODABLE.test(text)) ? new Error('UNSUPPORTED_FILE: it uses Brotli compression') : null;
}

function hasSignatures(pdf: mupdf.PDFDocument): boolean {
  const catalog = pdf.getTrailer().get('Root');
  const acroForm = catalog.get('AcroForm');
  if (acroForm.isNull()) return false;
  const fields = acroForm.get('Fields');
  if (!fields.isArray()) return false;
  const inspect = (field: mupdf.PDFObject): boolean => {
    const resolved = field.resolve();
    const type = resolved.get('FT');
    if (!type.isNull() && type.asName() === 'Sig' && !resolved.get('V').isNull()) return true;
    const kids = resolved.get('Kids');
    if (kids.isArray()) {
      for (let i = 0; i < kids.length; i++) if (inspect(kids.get(i))) return true;
    }
    return false;
  };
  for (let i = 0; i < fields.length; i++) if (inspect(fields.get(i))) return true;
  return false;
}

function copiedBytes(bytes: Uint8Array): ArrayBuffer {
  return Uint8Array.from(bytes).buffer;
}

function isEncrypted(pdf: mupdf.PDFDocument) {
  const value = pdf.getMetaData('encryption');
  return Boolean(value && value !== 'None');
}

function openImage(bytes: ArrayBuffer): mupdf.PDFDocument {
  const image = new mupdf.Image(bytes);
  const pdf = new mupdf.PDFDocument();
  try {
    const width = image.getWidth() * 72 / (image.getXResolution() || 72);
    const height = image.getHeight() * 72 / (image.getYResolution() || 72);
    const reference = pdf.addImage(image);
    const xObject = pdf.newDictionary();
    xObject.put('Image0', reference);
    const resources = pdf.newDictionary();
    resources.put('XObject', xObject);
    const page = pdf.addPage([0, 0, width, height], 0, resources, `q ${width} 0 0 ${height} 0 0 cm /Image0 Do Q`);
    pdf.insertPage(0, page);
    return pdf;
  } catch (error) { pdf.destroy(); throw error; }
  finally { image.destroy(); }
}

function saveBytes(ctx: EngineContext, args: DocArg & { options?: string; encryption?: EncryptionDecision }, recovery = false) {
  const doc = ctx.get(args.docId);
  const signatures = hasSignatures(doc.pdf);
  const encrypted = doc.encryptedOriginal;
  if (encrypted && !args.encryption && !recovery && (doc.knownUserPassword === undefined || doc.knownOwnerPassword === undefined)) throw new Error('ENCRYPTION_DECISION_REQUIRED');
  const encryption = args.encryption ?? (encrypted && !recovery ? { mode: 'keep' as const } : undefined);
  const options: Record<string, string | number | boolean> = {};
  for (const entry of (args.options ?? 'garbage=compact,compress,objstms').split(',')) {
    const [name, value] = entry.split('=', 2);
    if (name) options[name] = value ?? true;
  }
  if ('encrypt' in options || 'user-password' in options || 'owner-password' in options) {
    throw new Error('Specify PDF encryption through the encryption decision.');
  }
  if (encryption && encryption.mode !== 'remove') {
    let method: string, permissions: number | null;
    let userPassword: string | undefined, ownerPassword: string | undefined;
    if (encryption.mode === 'keep') {
      if (!doc.encryptedOriginal) throw new Error('This document has no encryption to keep.');
      method = doc.originalEncryptionMethod || '';
      if (!method) throw new Error('The original encryption method is unsupported. Choose new protection or remove it.');
      permissions = doc.originalPermissions;
      userPassword = encryption.userPassword ?? doc.knownUserPassword;
      ownerPassword = encryption.ownerPassword ?? doc.knownOwnerPassword;
      if (userPassword === undefined) throw new Error('USER_PASSWORD_REQUIRED');
      if (ownerPassword === undefined) throw new Error('OWNER_PASSWORD_REQUIRED');
      if (doc.protectionMatchesLive) {
        try {
          if (!doc.pdf.authenticatePassword(userPassword)) throw new Error('USER_PASSWORD_INCORRECT');
          if (!(doc.pdf.authenticatePassword(ownerPassword) & 4)) throw new Error('OWNER_PASSWORD_INCORRECT');
        } finally {
          if (doc.openingPassword !== undefined) doc.pdf.authenticatePassword(doc.openingPassword);
        }
      } else {
        // The live document was rebuilt from an unprotected copy of itself (after a reopen, or when old undo
        // steps were cleared), so it cannot say any more whether a password is right. The protection of the
        // file as it was opened can: a small witness file carries it. Keeping the passwords works as before.
        const user = witnessAnswer(doc.protectionWitness, userPassword);
        const owner = witnessAnswer(doc.protectionWitness, ownerPassword);
        if (user === undefined ? userPassword !== doc.knownUserPassword : !user) throw new Error('USER_PASSWORD_INCORRECT');
        if (owner === undefined ? ownerPassword !== doc.knownOwnerPassword : !(owner & 4)) throw new Error('OWNER_PASSWORD_INCORRECT');
      }
    } else {
      method = 'aes-256';
      permissions = encryption.permissions ?? doc.originalPermissions ?? -4;
      userPassword = encryption.userPassword;
      ownerPassword = encryption.ownerPassword;
    }
    for (const password of [userPassword, ownerPassword]) {
      if ([...password].some(character => {
        const code = character.codePointAt(0) || 0;
        return code < 32 || code === 127;
      })) throw new Error('Passwords cannot contain line breaks or control characters.');
    }
    options.encrypt = method;
    options['user-password'] = userPassword;
    options['owner-password'] = ownerPassword;
    if (permissions !== null) options.permissions = permissions;
  }
  const copy = deepCopy(doc.pdf);
  let retry: mupdf.PDFDocument | undefined;
  try {
    let buffer: mupdf.Buffer;
    try {
      buffer = copy.saveToBuffer(options);
    } catch (error) {
      // MuPDF 1.28.6 cannot write a stream that lists more filters than decode parameters when the first
      // filter is ASCIIHex or ASCII85 ("index out of bounds"), and it has already altered the copy by then.
      // Start again from a second fresh copy with those lists made equally long; any other failure is passed on.
      if (!/index out of bounds/.test(String((error as Error)?.message ?? error))) throw error;
      retry = deepCopy(doc.pdf);
      if (!padDecodeParms(retry)) throw error;
      buffer = retry.saveToBuffer(options);
    }
    try { return { bytes: copiedBytes(buffer.asUint8Array()), pageCount: doc.pdf.countPages(), revision: doc.revision, hasSignatures: signatures }; }
    finally { buffer.destroy(); }
  } finally {
    copy.destroy();
    retry?.destroy();
  }
}

/** Makes every stream's DecodeParms list as long as its Filter list (missing entries are null). Returns the number changed. */
function padDecodeParms(pdf: mupdf.PDFDocument): number {
  let changed = 0;
  const total = pdf.countObjects();
  for (let number = 1; number < total; number++) {
    const ref = pdf.newIndirect(number);
    if (!ref.isStream()) continue;
    const dict = ref.resolve(), filters = dict.get('Filter'), parms = dict.get('DecodeParms');
    if (!parms.isArray()) continue;
    if (filters.isArray() && parms.length < filters.length) {
      while (parms.length < filters.length) parms.push(pdf.newNull());
      changed++;
    } else if (!filters.isArray() && parms.length === 0) {
      dict.delete('DecodeParms');
      changed++;
    }
  }
  return changed;
}

/** Draws the page, or the part of it in `args.rect`, into a new pixmap. The device is closed on every path. */
function draw(page: mupdf.PDFPage, matrix: mupdf.Matrix, factor: number, args: RenderArgs): mupdf.Pixmap {
  if (!args.rect && args.annots !== false && args.forms !== false)
    return page.toPixmap(matrix, mupdf.ColorSpace.DeviceRGB, false, true);
  let bounds: Rect;
  if (args.rect) {
    const [x0, y0, x1, y1] = args.rect;
    bounds = [Math.floor(x0 * factor), Math.floor(y0 * factor), Math.ceil(x1 * factor), Math.ceil(y1 * factor)];
  } else bounds = mupdf.Rect.transform(page.getBounds(), matrix);
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, bounds, false);
  try {
    pixmap.clear(255);
    const device = new mupdf.DrawDevice(mupdf.Matrix.identity, pixmap);
    try {
      page.runPageContents(device, matrix);
      if (args.annots !== false) page.runPageAnnots(device, matrix);
      if (args.forms !== false) page.runPageWidgets(device, matrix);
      device.close();
    } finally {
      device.destroy();
    }
    return pixmap;
  } catch (error) {
    pixmap.destroy();
    throw error;
  }
}

const methods = {
  'core.open': (ctx: EngineContext, args: OpenArgs, request?: OperationRequest): DocumentInfo => {
    const head = new Uint8Array(args.bytes, 0, Math.min(8, args.bytes.byteLength));
    const pdfMagic = head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46;
    const pngMagic = head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47;
    const jpegMagic = head[0] === 0xff && head[1] === 0xd8;
    const image = args.mime?.startsWith('image/') || (!pdfMagic && (pngMagic || jpegMagic));
    let pdf: mupdf.PDFDocument | null;
    try {
      pdf = image ? openImage(args.bytes) : mupdf.Document.openDocument(args.bytes, 'application/pdf').asPDF();
    } catch (error) {
      throw unsupportedFile(request, error) ?? damagedFile(error);
    }
    if (!pdf) throw new Error('This file is not a PDF.');
    let openingPasswordRole: 'user' | 'owner' | undefined;
    if (pdf.needsPassword()) {
      if (args.password === undefined) { pdf.destroy(); throw new Error('PASSWORD_REQUIRED'); }
      const authenticated = pdf.authenticatePassword(args.password);
      if (!authenticated) { pdf.destroy(); throw new Error('PASSWORD_INCORRECT'); }
      openingPasswordRole = authenticated & 4 ? 'owner' : 'user';
    }
    // Every object of the file is read now, before anything can be changed: damage that MuPDF would otherwise
    // meet in the middle of the user's work, and answer by forgetting that work, is met here (see readObjects).
    // A copy and a picture were written by this engine a moment ago, and a helper's document is never changed.
    let unread = 0;
    try {
      if (!image && !args.recoveryPoint && !args.helper) unread = readObjects(pdf, 1, ctx.readBudget.atOpen);
    } catch (error) {
      pdf.destroy();
      throw damagedFile(error);
    }
    const repaired = pdf.wasRepaired();
    // A damaged file can open with no pages, or fail only when its page tree is read: refuse it cleanly here.
    let pageTotal = 0;
    try {
      pageTotal = pdf.countPages();
    } catch (error) {
      pdf.destroy();
      throw unsupportedFile(request, error) ?? damagedFile(error);
    }
    if (pageTotal < 1) {
      pdf.destroy();
      const unsupported = unsupportedFile(request, '');
      if (unsupported) throw unsupported;
      throw damagedFile('it has no readable pages');
    }
    // A page whose own record cannot be read (a syntax error in the file) is still counted by the page list.
    // Shown as a blank page it made every saved copy invalid, so it is left out here, before undo history
    // starts, and the document is flagged as repaired with a plain note.
    const unreadablePages: number[] = [];
    try {
      for (let i = 0; i < pageTotal; i++) if (!pdf.findPage(i).isDictionary()) unreadablePages.push(i);
      if (unreadablePages.length === pageTotal) throw new Error('it has no readable pages');
      for (const i of [...unreadablePages].reverse()) pdf.deletePage(i);
    } catch (error) {
      pdf.destroy();
      throw damagedFile(error);
    }
    // From here the engine owns the document: any failure must release it and report the file as damaged.
    let docId: string | undefined;
    try {
      docId = ctx.add(pdf, args.docId, Boolean(args.unsaved || image), openingPasswordRole ? args.password : undefined, openingPasswordRole);
      const openDocument = ctx.get(docId);
      openDocument.unread = unread;
      if (args.restore) ctx.restore(docId, args.restore, Boolean(args.recoveryPoint));
      const metadata: Record<string, string> = {};
      for (const key of ['format', 'encryption', 'info:Title', 'info:Author', 'info:Subject', 'info:Keywords', 'info:Creator', 'info:Producer']) {
        const value = pdf.getMetaData(key);
        if (value) metadata[key] = value;
      }
      const permissions: Record<string, boolean> = {};
      for (const key of ['print', 'copy', 'edit', 'annotate', 'form', 'accessibility', 'assemble', 'print-hq'] as mupdf.DocumentPermission[]) permissions[key] = pdf.hasPermission(key);
      // Bookmarks and signature fields are extras: a damaged one must not stop the document from opening.
      const notices: string[] = [];
      if (unreadablePages.length)
        notices.push(
          unreadablePages.length === 1
            ? `Page ${unreadablePages[0] + 1} is damaged in the file and could not be read. It is left out.`
            : `${unreadablePages.length} pages are damaged in the file and could not be read (pages ${unreadablePages.slice(0, 8).map(i => i + 1).join(', ')}${unreadablePages.length > 8 ? ' and more' : ''}). They are left out.`,
        );
      const optional = <T,>(label: string, read: () => T, fallback: T): T => {
        try {
          return read();
        } catch {
          notices.push(`${label}.`);
          return fallback;
        }
      };
      const pages = ctx.pages(docId);
      // Read before the result is built, so a note from either reaches it.
      const outline = optional('Bookmarks could not be read', () => getOutline(pdf), []);
      const signed = optional('Signature fields could not be read', () => hasSignatures(pdf), false);
      return {
        docId, pageCount: pages.length, pages, outline, metadata, permissions, repaired: repaired || unreadablePages.length > 0,
        ...(notices.length ? { notices } : {}),
        encrypted: isEncrypted(pdf) || openDocument.encryptedOriginal, encryptionMethod: openDocument.originalEncryptionMethod, encryptionPermissions: openDocument.originalPermissions,
        hasSignatures: signed, dirty: ctx.dirty(docId), revision: openDocument.revision,
      };
    } catch (error) {
      if (docId !== undefined) ctx.documents.delete(docId);
      try {
        pdf.destroy();
      } catch {
        /* already released */
      }
      const text = String((error as Error)?.message ?? error);
      if (text === 'Document ID already exists.') throw error;
      throw damagedFile(error);
    }
  },
  'core.close': (ctx: EngineContext, args: DocArg) => {
    const doc = ctx.get(args.docId);
    ctx.documents.delete(args.docId);
    doc.pdf.destroy();
  },
  'core.render': (ctx: EngineContext, args: RenderArgs): RenderResult => {
    const started = performance.now();
    const factor = args.scale * (args.dpr || 1);
    if (!(factor > 0) || !Number.isFinite(factor) || factor > 64) throw new Error('Zoom is out of range.');
    const page = ctx.get(args.docId).pdf.loadPage(ctx.pageIndex(args.docId, args.pageId));
    const matrix = mupdf.Matrix.scale(factor, factor);
    let pixmap: mupdf.Pixmap;
    try {
      pixmap = draw(page, matrix, factor, args);
    } catch (error) {
      page.destroy();
      // A stream or picture MuPDF cannot decode (Brotli, a giant JPEG 2000 picture) makes the whole page fail.
      // The page is reported as one that cannot be shown, so the app says so calmly instead of staying blank.
      const text = String((error as Error)?.message ?? error);
      if (!text.startsWith(TOO_COMPLEX) && UNDECODABLE_PAGE.test(text)) throw new Error(`${NOT_SHOWN}:${args.pageId} ${text.slice(0, 120)}`);
      throw error;
    }
    const width = pixmap.getWidth(), height = pixmap.getHeight();
    const source = pixmap.getPixels();
    const pixels = new Uint8ClampedArray(width * height * 4);
    const n = pixmap.getNumberOfComponents();
    for (let i = 0, p = 0; i < width * height; i++, p += n) {
      pixels[4 * i] = source[p]; pixels[4 * i + 1] = source[p + 1]; pixels[4 * i + 2] = source[p + 2]; pixels[4 * i + 3] = 255;
    }
    pixmap.destroy(); page.destroy();
    return { pixels, width, height, elapsedMs: performance.now() - started };
  },
  'core.text': (ctx: EngineContext, args: PageArg) => {
    const page = ctx.get(args.docId).pdf.loadPage(ctx.pageIndex(args.docId, args.pageId));
    const stext = page.toStructuredText('preserve-whitespace');
    const lines: TextLine[] = [];
    let line: TextLine | undefined;
    stext.walk({
      beginLine(bbox, _wmode, direction) { line = { text: '', bbox, direction, chars: [] }; },
      onChar(c, origin, font, size, quad, _color, bidi) {
        if (!line) return;
        line.text += c;
        line.chars.push({ c, origin, quad, font: font.getName(), size, bidi });
      },
      endLine() { if (line) lines.push(line); line = undefined; },
    });
    const text = stext.asText();
    stext.destroy(); page.destroy();
    return { text, lines };
  },
  'core.search': async (ctx: EngineContext, args: DocArg & { query: string; caseSensitive?: boolean; wholeWord?: boolean }, request: OperationRequest): Promise<SearchHit[]> => {
    if (!args.query) return [];
    const { pdf } = ctx.get(args.docId);
    const hits: SearchHit[] = [];
    for (let i = 0; i < pdf.countPages(); i++) {
      if (request.cancelled()) throw new Error('CANCELLED');
      // A page that is not run any more is left out, and so is a page whose text cannot be read at all (a
      // stream MuPDF cannot decode): the search finishes and the app says how many pages were not searched.
      const skip = () => request.progress({ type: 'searchSkipped', pageId: ctx.pageInfo(args.docId, i).id, pageIndex: i });
      if (ctx.skipBlocked(args.docId, i)) {
        skip();
        request.progress({ type: 'searchProgress', page: i + 1, pages: pdf.countPages() });
        continue;
      }
      const page = pdf.loadPage(i);
      let quads: Quad[][];
      try {
        // The page's letters in reading order, a line end between two lines; the comparison is in find.ts
        // (MuPDF's own search compares letter for letter: "istanbul" did not find "İSTANBUL", "strasse" did
        // not find "Straße", and it stops at 500 finds a page).
        const chars: PageChar[] = [];
        let line = 0;
        const st = page.toStructuredText('preserve-whitespace');
        try {
          st.walk({
            beginLine() { line++; },
            onChar(c, _origin, _font, _size, quad) { chars.push({ c, quad, line }); },
            endLine() { chars.push({ c: '\n', line }); },
          });
        } finally {
          st.destroy();
        }
        quads = findOnPage(chars, args.query, args);
      } catch (error) {
        page.destroy();
        if (String((error as Error)?.message ?? error) === 'CANCELLED') throw error;
        skip();
        request.progress({ type: 'searchProgress', page: i + 1, pages: pdf.countPages() });
        await request.yield();
        continue;
      }
      for (const match of quads) {
        const hit = { pageId: ctx.pageInfo(args.docId, i).id, pageIndex: i, quads: match };
        hits.push(hit); request.progress({ type: 'searchHit', hit });
      }
      request.progress({ type: 'searchProgress', page: i + 1, pages: pdf.countPages() });
      page.destroy();
      await request.yield();
    }
    return hits;
  },
  'core.undo': (ctx: EngineContext, args: DocArg) => {
    const doc = ctx.get(args.docId);
    if (!doc.pdf.canUndo()) return ctx.result(args.docId, []);
    doc.pdf.undo();
    return ctx.travelled(args.docId);
  },
  'core.redo': (ctx: EngineContext, args: DocArg) => {
    const doc = ctx.get(args.docId);
    if (!doc.pdf.canRedo()) return ctx.result(args.docId, []);
    doc.pdf.redo();
    return ctx.travelled(args.docId);
  },
  'core.history': (ctx: EngineContext, args: DocArg) => ctx.result(args.docId, []),
  'core.gotoHistory': (ctx: EngineContext, args: DocArg & { position: number }) => {
    const doc = ctx.get(args.docId);
    const journal = doc.pdf.getJournal();
    if (!Number.isInteger(args.position) || args.position < 0 || args.position > journal.steps.length) throw new Error('History position is out of range.');
    while (doc.pdf.getJournal().position > args.position) doc.pdf.undo();
    while (doc.pdf.getJournal().position < args.position) doc.pdf.redo();
    return ctx.travelled(args.docId);
  },
  'core.save': (ctx: EngineContext, args: DocArg & { options?: string; encryption?: EncryptionDecision }) => saveBytes(ctx, args),
  'core.snapshot': (ctx: EngineContext, args: DocArg) => {
    const state = ctx.recoveryState(args.docId);
    const result = saveBytes(ctx, args, true);
    return { bytes: result.bytes, pageCount: result.pageCount, revision: result.revision, state };
  },
  'core.pageInfo': (ctx: EngineContext, args: DocArg) => ctx.pages(args.docId),
  'core.getOutline': (ctx: EngineContext, args: DocArg) => getOutline(ctx.get(args.docId).pdf),
  'core.getLinks': (ctx: EngineContext, args: PageArg): LinkInfo[] => {
    const page = ctx.get(args.docId).pdf.loadPage(ctx.pageIndex(args.docId, args.pageId));
    const links = page.getLinks().map(link => {
      const value = { bounds: link.getBounds(), uri: link.getURI(), external: link.isExternal() };
      link.destroy(); return value;
    });
    page.destroy();
    return links;
  },
  'core.markSaved': (ctx: EngineContext, args: DocArg & { revision?: number; encryption?: EncryptionDecision }) => ctx.markSaved(args.docId, args.revision, args.encryption),
  'core.memory': (ctx: EngineContext, args: DocArg) => {
    const module = globalThis.$libmupdf_wasm_Module as { HEAPU8?: Uint8Array } | undefined;
    const memory = performance as Performance & { memory?: { usedJSHeapSize?: number } };
    return {
      wasmHeapBytes: module?.HEAPU8?.byteLength ?? null,
      jsHeapBytes: memory.memory?.usedJSHeapSize ?? null,
      journalSteps: ctx.get(args.docId).pdf.getJournal().steps.length,
    };
  },
  'core.clearHistory': (ctx: EngineContext, args: DocArg) => ctx.clearHistory(args.docId),
  'core.beginTransaction': (ctx: EngineContext, args: DocArg & { label: string }) => ctx.beginTransaction(args.docId, args.label),
  'core.endTransaction': (ctx: EngineContext, args: DocArg) => ctx.endTransaction(args.docId),
  'core.abortTransaction': (ctx: EngineContext, args: DocArg) => ctx.abortTransaction(args.docId),
  'core.setBlockedPages': (ctx: EngineContext, args: DocArg & { pageIds: PageId[] }) => ctx.setBlocked(args.docId, args.pageIds),
  'core.blockedLike': (ctx: EngineContext, args: DocArg) => ctx.blockedLike(args.docId),
} satisfies Record<string, Handler>;

export const namespace = 'core';
export const ops = methods;
