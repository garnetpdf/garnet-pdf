import * as mupdf from 'mupdf';
import { interpretPage, setPageGate, type PageModel } from '@garnet/pdf-content';
import { guardResources, prewarmFonts } from './resource-guard';
import { HISTORY_STEPS, MEMORY_CHECKPOINT, TOO_COMPLEX, type RestoreState } from './guard';
import type { JournalState, OpResult, PageId, PageInfo } from '../shared/engine-api';

/** Page methods that run the page's content through MuPDF. A page that was given up on refuses them. */
const RUNS_CONTENT = [
  'run',
  'runPageContents',
  'toPixmap',
  'toDisplayList',
  'toStructuredText',
  'search',
  'applyRedactions',
] as const;
/** Read pages kept per document, and the number of objects they may hold together (a big drawing is kept alone). */
const MODELS_KEPT = 4;
const MODEL_OBJECTS_KEPT = 60_000;

export interface OpenDocument {
  pdf: mupdf.PDFDocument;
  /** MuPDF's own loadPage. `pdf.loadPage` itself is watched: it reports the page and refuses blocked ones. */
  loadPage: (index: number) => mupdf.PDFPage;
  /** Pages the stuck-call guard gave up on: they are not run again until the user asks. */
  blocked: Set<PageId>;
  /** What those pages draw, as a short mark each: a copy of such a page is recognised by it (see blockedLike). */
  blockedContent: Map<PageId, string>;
  /** Marks of pages that were compared already, by page id. */
  contentMarks: Map<PageId, string>;
  /**
   * A tiny file that carries the password protection of the file as it was opened. The live document stops
   * being a witness of its own passwords when it is rebuilt from an unprotected copy; this one stays.
   */
  protectionWitness?: Uint8Array;
  /** Pages as last read by the content package, valid until the next change of any kind (see pageModel). */
  models: Map<number, { model: PageModel; objects: number }>;
  revision: number;
  stateIds: number[];
  savedStateId: number;
  stateIdByRevision: Map<number, number>;
  objectToPageId: Map<number, PageId>;
  pageIdToIndex: Map<PageId, number>;
  nextPageId: number;
  transaction?: {
    label: string;
    changedPages: Set<PageId> | 'all';
    beforePosition: number;
    beforeJournal: JournalState;
  };
  droppedHistory: boolean;
  encryptedOriginal: boolean;
  originalEncryptionMethod: 'aes-256' | 'aes-128' | 'rc4-128' | 'rc4-40' | null;
  originalPermissions: number | null;
  openingPassword?: string;
  openingPasswordRole?: 'user' | 'owner';
  knownUserPassword?: string;
  knownOwnerPassword?: string;
  protectionMatchesLive: boolean;
  /** Object count when the journal started: references at or above it were made in this session. */
  baseObjects: number;
  /** Number of the first object of the file not read yet (see readObjects); 0 when all of it has been read. */
  unread: number;
}

/** Told by the context while a call runs: the page being worked on, and remembered pages that were left out. */
export interface PageWatcher {
  page(docId: string, pageId: PageId): void;
  skipped(docId: string, pageId: PageId): void;
}

/**
 * Reads the objects of a file one by one, from number `from` on, for at most `budget` milliseconds. Returns
 * the number of the first object not read, or 0 when there is nothing left to read.
 *
 * MuPDF reads an object when it is first used. If one turns out to be damaged then (the file lists it at the
 * wrong place, say), MuPDF rebuilds its whole table of objects from the file's bytes on the spot. Changes made
 * since the file was opened live in that table and are thrown away with it, without a word: a page turned or
 * a comment added before the damaged part was first drawn, or before the first save, was simply gone
 * (fixtures/damaged/late-damage.pdf shows it). Four of the 1,064 files of the public pdf.js test set that open
 * carry damage of this kind; with one of them the first save undid every change in the open document.
 *
 * MuPDF makes that repair once per document and never again. So every object is read here, while the file
 * opens and nothing can be lost; from then on no read can undo a change. Only each object's own record is
 * read, never the data of a picture or a page: under a millionth of a second per object (65,000 objects in
 * 50 ms, measured cold). `isStream` is used because it reads the object and hands nothing back to free.
 */
export function readObjects(pdf: mupdf.PDFDocument, from: number, budget: number): number {
  if (pdf.wasRepaired()) return 0; // the one repair has been made: nothing later can be lost
  const total = pdf.countObjects();
  if (from >= total) return 0;
  if (budget <= 0) return from;
  const deadline = performance.now() + budget;
  for (let number = from; number < total; number++) {
    if ((number & 15) === 0) {
      // every sixteen objects: one object of a file built to be slow must not use up the whole allowance
      if (pdf.wasRepaired()) return 0;
      if (performance.now() > deadline) return number;
    }
    const reference = pdf.newIndirect(number);
    try {
      reference.isStream();
    } catch {
      // an object that cannot be read at all is reported when something uses it
    } finally {
      reference.destroy();
    }
  }
  return 0;
}

let nextStateId = 1;
export class EngineContext {
  readonly documents = new Map<string, OpenDocument>();
  private nextDocId = 1;
  /**
   * The longest time, in milliseconds, spent on reading every object of a file (see readObjects): while it
   * opens (most files are read through in that time: about 25,000 objects), in each idle moment after that
   * (so the first page of a very large file is not kept waiting), and, for what is still left, before the
   * first change. A file built to be slow to read is given up on there and opens as it did before.
   */
  readonly readBudget = { atOpen: 40, idle: 25, beforeChange: 10_000 };
  /** Set by the worker runtime for the length of each call. */
  watcher?: PageWatcher;
  /**
   * Whether the change being run may start the history afresh because the engine's memory is past
   * MEMORY_CHECKPOINT. Set by the worker runtime for each call: the stuck-call guard allows it only at a change
   * it already guards as able to leave the document unable to be made again; without the guard every change may.
   */
  memoryCheckpoint = true;

  /** The engine's memory: the size of MuPDF's WebAssembly memory, which grows and never shrinks. */
  memory(): number {
    const module = globalThis.$libmupdf_wasm_Module as { HEAPU8?: Uint8Array } | undefined;
    return module?.HEAPU8?.byteLength ?? 0;
  }

  add(
    pdf: mupdf.PDFDocument,
    preferredId?: string,
    unsaved = false,
    openingPassword?: string,
    openingPasswordRole?: 'user' | 'owner',
  ): string {
    pdf.disableJS();
    prewarmFonts(pdf);
    pdf.enableJournal();
    const docId = preferredId || `doc-${this.nextDocId++}`;
    if (this.documents.has(docId)) throw new Error('Document ID already exists.');
    const stateId = nextStateId++;
    const encryption = pdf.getMetaData('encryption');
    const encryptedOriginal = Boolean(encryption && encryption !== 'None');
    const encryptDict = encryptedOriginal ? pdf.getTrailer().get('Encrypt') : null;
    const v = encryptDict?.get('V').asNumber() ?? 0;
    const length = encryptDict?.get('Length').asNumber() ?? 0;
    const cfm = v === 4 ? encryptDict?.get('CF').get('StdCF').get('CFM').asName() : '';
    const originalEncryptionMethod = !encryptedOriginal
      ? null
      : v === 5
        ? 'aes-256'
        : v === 4 && cfm === 'AESV2'
          ? 'aes-128'
          : v === 4 || (v === 2 && length > 40)
            ? 'rc4-128'
            : v === 1 || v === 2
              ? 'rc4-40'
              : null;
    const originalPermissions = encryptDict ? encryptDict.get('P').asNumber() : null;
    this.documents.set(docId, {
      pdf,
      loadPage: pdf.loadPage.bind(pdf),
      blocked: new Set(),
      blockedContent: new Map(),
      contentMarks: new Map(),
      protectionWitness: encryptedOriginal ? protectionWitness(pdf) : undefined,
      models: new Map(),
      revision: 0,
      stateIds: [stateId],
      savedStateId: unsaved ? -1 : stateId,
      stateIdByRevision: new Map([[0, stateId]]),
      objectToPageId: new Map(),
      pageIdToIndex: new Map(),
      nextPageId: 1,
      droppedHistory: false,
      encryptedOriginal,
      originalEncryptionMethod,
      originalPermissions,
      openingPassword,
      openingPasswordRole,
      knownUserPassword: openingPasswordRole === 'user' ? openingPassword : undefined,
      knownOwnerPassword: openingPasswordRole === 'owner' ? openingPassword : undefined,
      protectionMatchesLive: true,
      baseObjects: pdf.countObjects(),
      unread: 0,
    });
    this.watch(docId, pdf);
    return docId;
  }

  /** Before the first change: what could not be read while a very large file opened is read now. */
  private readRest(doc: OpenDocument) {
    if (!doc.unread) return;
    const repaired = doc.pdf.wasRepaired();
    try {
      readObjects(doc.pdf, doc.unread, this.readBudget.beforeChange);
    } finally {
      doc.unread = 0; // read, or given up on for good: a file this large is not read a third time
    }
    if (doc.pdf.wasRepaired() !== repaired) this.repairedLate(doc);
  }

  /** MuPDF rebuilt its table of objects: nothing read from the document before stays valid. */
  private repairedLate(doc: OpenDocument) {
    doc.models.clear();
    doc.contentMarks.clear();
    doc.pageIdToIndex.clear();
  }

  /**
   * One idle moment's worth of reading the rest of a large file. `'repaired'`: MuPDF met damage and rebuilt
   * the file's table (no change can have been lost: the first change waits for this reading); the document
   * counts as changed, so that whatever shows it asks again.
   */
  readMore(docId: string): 'done' | 'more' | 'repaired' {
    const doc = this.documents.get(docId);
    if (!doc || !doc.unread || doc.transaction) return 'done';
    const repaired = doc.pdf.wasRepaired();
    doc.unread = readObjects(doc.pdf, doc.unread, this.readBudget.idle);
    if (doc.pdf.wasRepaired() === repaired) return doc.unread ? 'more' : 'done';
    this.repairedLate(doc);
    doc.revision++;
    doc.stateIdByRevision.set(doc.revision, doc.stateIds[doc.pdf.getJournal().position]);
    return 'repaired';
  }

  get(docId: string): OpenDocument {
    const document = this.documents.get(docId);
    if (!document) throw new Error('Document is closed or unavailable.');
    return document;
  }

  /**
   * Every page any operation loads from the live document passes through here. The page is reported (the
   * client then knows which page a long job was on when the worker went silent), and a page that was given
   * up on is handed out with its content-running methods refusing: page operations that only move, turn or
   * copy it keep working, nothing draws or reads it again.
   */
  private watch(docId: string, pdf: mupdf.PDFDocument) {
    const load = pdf.loadPage.bind(pdf);
    // The content package reads a page without MuPDF's drawing methods, so it asks before it reads.
    setPageGate(pdf, (index) => {
      if (this.documents.get(docId)?.pdf === pdf) this.assertRunnable(docId, index);
    });
    pdf.loadPage = (index: number) => {
      const page = load(index);
      const doc = this.documents.get(docId);
      if (!doc || doc.pdf !== pdf) return page;
      const pageId = this.pageIdAt(doc, index);
      if (pageId === undefined) return page;
      this.watcher?.page(docId, pageId);
      if (doc.blocked.has(pageId)) {
        const refuse = () => {
          throw new Error(`${TOO_COMPLEX}:${pageId}`);
        };
        for (const method of RUNS_CONTENT)
          (page as unknown as Record<string, unknown>)[method] = refuse;
      }
      return page;
    };
  }

  /** The application id of the page at a position, when it has one already. */
  private pageIdAt(doc: OpenDocument, index: number): PageId | undefined {
    if (!Number.isInteger(index) || index < 0 || index >= doc.pdf.countPages()) return undefined;
    const pageObject = doc.pdf.findPage(index);
    try {
      return doc.objectToPageId.get(pageObject.asIndirect());
    } finally {
      pageObject.destroy();
    }
  }

  /** True for a page that is not run any more. */
  pageBlocked(docId: string, index: number): boolean {
    const doc = this.get(docId);
    if (!doc.blocked.size) return false;
    const pageId = this.pageIdAt(doc, index);
    return pageId !== undefined && doc.blocked.has(pageId);
  }

  /**
   * For jobs that go through many pages: true when the page at `index` must be left out. The page is noted, and
   * the client tells the user in plain words that it was left out.
   */
  skipBlocked(docId: string, index: number): boolean {
    const doc = this.get(docId);
    if (!doc.blocked.size) return false;
    const pageId = this.pageIdAt(doc, index);
    if (pageId === undefined || !doc.blocked.has(pageId)) return false;
    this.watcher?.skipped(docId, pageId);
    return true;
  }

  /** Refuses a single-page read of a page that is not run any more. */
  assertRunnable(docId: string, index: number): void {
    const doc = this.get(docId);
    if (!doc.blocked.size) return;
    const pageId = this.pageIdAt(doc, index);
    if (pageId !== undefined && doc.blocked.has(pageId)) throw new Error(`${TOO_COMPLEX}:${pageId}`);
  }

  setBlocked(docId: string, pageIds: PageId[]): void {
    const doc = this.get(docId);
    doc.blocked = new Set(pageIds);
    // What each of these pages draws is remembered, so that a copy of it is not run either.
    for (const id of [...doc.blockedContent.keys()]) if (!doc.blocked.has(id)) doc.blockedContent.delete(id);
    for (const id of pageIds) {
      if (doc.blockedContent.has(id)) continue;
      const index = doc.pageIdToIndex.get(id) ?? this.pages(docId).findIndex((page) => page.id === id);
      if (index >= 0) doc.blockedContent.set(id, this.contentMark(doc, id, index));
    }
  }

  /**
   * A short mark of what a page draws: its content streams, byte for byte. Two pages with the same mark draw
   * the same thing with the same resources by name; nothing is run to find it out.
   */
  private contentMark(doc: OpenDocument, pageId: PageId, index: number): string {
    const known = doc.contentMarks.get(pageId);
    if (known !== undefined) return known;
    let length = 0,
      hash = 0x811c9dc5,
      other = 5381;
    try {
      const page = doc.pdf.findPage(index);
      const contents = page.get('Contents');
      const streams = contents.isArray()
        ? Array.from({ length: contents.length }, (_, i) => contents.get(i))
        : [contents];
      for (const stream of streams) {
        if (!stream.isStream()) continue;
        const buffer = stream.readRawStream();
        const bytes = buffer.asUint8Array();
        length += bytes.length;
        for (let i = 0; i < bytes.length; i++) {
          hash = Math.imul(hash ^ bytes[i], 0x01000193);
          other = (Math.imul(other, 33) + bytes[i]) | 0;
        }
        buffer.destroy();
      }
      page.destroy();
    } catch {
      return `unreadable-${pageId}`;
    }
    const mark = `${length}:${(hash >>> 0).toString(16)}:${(other >>> 0).toString(16)}`;
    doc.contentMarks.set(pageId, mark);
    return mark;
  }

  /** Pages that draw exactly what a page that was given up on draws (a duplicate, a copy put back in). */
  blockedLike(docId: string): PageId[] {
    const doc = this.get(docId);
    if (!doc.blockedContent.size) return [];
    const marks = new Set(doc.blockedContent.values());
    return this.pages(docId)
      .filter((page) => !doc.blocked.has(page.id) && marks.has(this.contentMark(doc, page.id, page.index)))
      .map((page) => page.id);
  }

  /**
   * The page as read by the content package. Reading a page is the expensive part of every edit (a drawing with
   * 33,000 objects takes seconds), so the result is kept until the document changes in any way: listing a
   * page's objects and then editing one reads the page once, not three times. `take` removes it from the store:
   * an edit marks up the model it works on, so that model must not be used again.
   */
  pageModel(docId: string, index: number, take = false): PageModel {
    const doc = this.get(docId);
    this.assertRunnable(docId, index);
    const kept = doc.models.get(index);
    if (kept) {
      doc.models.delete(index);
      if (!take) doc.models.set(index, kept);
      return kept.model;
    }
    const model = interpretPage(doc.pdf, index);
    if (!take) this.keepPageModel(docId, index, model);
    return model;
  }

  /** Stores a model that is known to be the page as it is now (the one an edit built when it finished). */
  keepPageModel(docId: string, index: number, model: PageModel): void {
    const doc = this.get(docId);
    if (model.pageIndex !== index) return;
    const count = (objects: PageModel['objects']): number =>
      objects.reduce((n, o) => n + 1 + (o.kind === 'form' ? count(o.children) : 0), 0);
    doc.models.delete(index);
    doc.models.set(index, { model, objects: count(model.objects) });
    let total = 0;
    for (const entry of doc.models.values()) total += entry.objects;
    for (const [key, entry] of doc.models) {
      if (doc.models.size <= 1 || (doc.models.size <= MODELS_KEPT && total <= MODEL_OBJECTS_KEPT)) break;
      doc.models.delete(key);
      total -= entry.objects;
    }
  }

  /** Called at every change of the document and every step of its history: nothing read before stays valid. */
  private changed(doc: OpenDocument, content = true) {
    if (!content) return;
    doc.models.clear();
    doc.contentMarks.clear();
  }

  pageIndex(docId: string, pageId: PageId): number {
    const doc = this.get(docId);
    const cached = doc.pageIdToIndex.get(pageId);
    if (cached !== undefined) return cached;
    const { pdf } = doc;
    for (let i = 0; i < pdf.countPages(); i++) {
      if (this.pageInfo(docId, i).id === pageId) return i;
    }
    throw new Error(`Page ${pageId} is no longer in this document.`);
  }

  pageInfo(docId: string, index: number): PageInfo {
    const { pdf, loadPage } = this.get(docId);
    if (!Number.isInteger(index) || index < 0 || index >= pdf.countPages())
      throw new Error('Page number is out of range.');
    // Size and label only: not a use of the page, so it is neither reported nor refused.
    const page = loadPage(index);
    const bounds = page.getBounds();
    const rotationObject = page.getObject().getInheritable('Rotate');
    const pageObject = pdf.findPage(index);
    const objectNumber = pageObject.asIndirect();
    pageObject.destroy();
    const doc = this.get(docId);
    let id = doc.objectToPageId.get(objectNumber);
    if (!id) {
      id = doc.nextPageId++;
      doc.objectToPageId.set(objectNumber, id);
    }
    doc.pageIdToIndex.set(id, index);
    const info = {
      id,
      index,
      width: bounds[2] - bounds[0],
      height: bounds[3] - bounds[1],
      rotation: rotationObject.isNull() ? 0 : Number(rotationObject.valueOf()) || 0,
      label: page.getLabel() || String(index + 1),
    };
    page.destroy();
    return info;
  }

  pages(docId: string): PageInfo[] {
    const doc = this.get(docId);
    const count = doc.pdf.countPages();
    doc.pageIdToIndex.clear();
    return Array.from({ length: count }, (_, i) => this.pageInfo(docId, i));
  }

  journal(docId: string): JournalState {
    return this.get(docId).pdf.getJournal();
  }

  dirty(docId: string): boolean {
    const doc = this.get(docId);
    const { position } = doc.pdf.getJournal();
    return doc.stateIds[position] !== doc.savedStateId;
  }

  result(docId: string, changedPages: PageId[] | 'all'): OpResult {
    const doc = this.get(docId);
    const result = {
      journal: doc.pdf.getJournal(),
      changedPages,
      pageCount: doc.pdf.countPages(),
      dirty: this.dirty(docId),
      revision: doc.revision,
      pages: this.pages(docId),
      historyDropped: doc.droppedHistory,
      objects: doc.pdf.countObjects(),
      encrypted: doc.encryptedOriginal,
      encryptionMethod: doc.originalEncryptionMethod,
      permissionsBits: doc.originalPermissions,
    };
    doc.droppedHistory = false;
    return result;
  }

  mutate(
    docId: string,
    label: string,
    changedPages: PageId[] | 'all',
    fn: (pdf: mupdf.PDFDocument) => void,
  ): OpResult {
    const doc = this.get(docId);
    this.readRest(doc);
    if (doc.transaction) {
      try {
        fn(doc.pdf);
      } finally {
        doc.models.clear();
      }
      if (changedPages === 'all') doc.transaction.changedPages = 'all';
      else if (doc.transaction.changedPages !== 'all')
        changedPages.forEach((id) => (doc.transaction!.changedPages as Set<PageId>).add(id));
      return {
        journal: doc.transaction.beforeJournal,
        changedPages,
        pageCount: doc.pdf.countPages(),
        dirty: true,
        revision: doc.revision,
        pages: this.pages(docId),
        objects: doc.pdf.countObjects(),
      };
    }
    const before = doc.pdf.getJournal();
    doc.pdf.beginOperation(label);
    try {
      fn(doc.pdf);
      this.guard(docId, changedPages);
      doc.pdf.endOperation();
    } catch (error) {
      doc.pdf.abandonOperation();
      // Rolling back swaps objects underneath anything read before: nothing kept stays valid.
      doc.models.clear();
      throw error;
    }
    doc.models.clear();
    this.recordMutation(docId, before.position);
    return this.result(docId, changedPages);
  }

  private recordMutation(docId: string, beforePosition: number) {
    const doc = this.get(docId);
    const after = doc.pdf.getJournal();
    if (after.position !== beforePosition || after.steps.length !== doc.stateIds.length - 1) {
      doc.stateIds.length = beforePosition + 1;
      doc.stateIds.push(nextStateId++);
      doc.revision++;
      doc.stateIdByRevision.set(doc.revision, doc.stateIds[doc.pdf.getJournal().position]);
      this.changed(doc, false);
    }
    if (
      doc.pdf.getJournal().steps.length > HISTORY_STEPS ||
      (this.memoryCheckpoint && this.memory() > MEMORY_CHECKPOINT)
    )
      this.checkpoint(docId);
  }

  beginTransaction(docId: string, label: string) {
    const doc = this.get(docId);
    if (doc.transaction) throw new Error('A document transaction is already open.');
    this.readRest(doc);
    const beforeJournal = doc.pdf.getJournal();
    const beforePosition = beforeJournal.position;
    doc.pdf.beginOperation(label);
    doc.transaction = { label, changedPages: new Set<PageId>(), beforePosition, beforeJournal };
  }

  endTransaction(docId: string): OpResult {
    const doc = this.get(docId);
    const transaction = doc.transaction;
    if (!transaction) throw new Error('No document transaction is open.');
    try {
      this.guard(docId, transaction.changedPages === 'all' ? 'all' : [...transaction.changedPages]);
    } catch (error) {
      this.abortTransaction(docId);
      throw error;
    }
    doc.pdf.endOperation();
    doc.transaction = undefined;
    doc.models.clear();
    this.recordMutation(docId, transaction.beforePosition);
    return this.result(
      docId,
      transaction.changedPages === 'all' ? 'all' : [...transaction.changedPages],
    );
  }

  abortTransaction(docId: string): OpResult {
    const doc = this.get(docId);
    if (!doc.transaction) throw new Error('No document transaction is open.');
    doc.pdf.abandonOperation();
    doc.transaction = undefined;
    doc.revision++;
    doc.stateIdByRevision.set(doc.revision, doc.stateIds[doc.pdf.getJournal().position]);
    this.changed(doc);
    return this.result(docId, 'all');
  }

  private checkpoint(docId: string) {
    const doc = this.get(docId);
    const wasClean = !this.dirty(docId);
    const pageIds = this.pages(docId).map((page) => page.id);
    const copy = deepCopy(doc.pdf);
    let bytes: Uint8Array;
    try {
      const buffer = copy.saveToBuffer('garbage=compact,compress,objstms');
      bytes = Uint8Array.from(buffer.asUint8Array());
      buffer.destroy();
    } finally {
      copy.destroy();
    }
    const replacement = mupdf.Document.openDocument(bytes, 'application/pdf').asPDF();
    if (!replacement || replacement.countPages() !== pageIds.length || replacement.wasRepaired())
      throw new Error('History checkpoint failed verification.');
    replacement.disableJS();
    prewarmFonts(replacement);
    replacement.enableJournal();
    // Layer visibility is view state: it is not in the saved bytes, so it is carried over by hand.
    const layers = Array.from({ length: doc.pdf.countLayers() }, (_, i) => doc.pdf.isLayerVisible(i));
    if (replacement.countLayers() === layers.length)
      layers.forEach((visible, i) => replacement.setLayerVisible(i, visible));
    doc.pdf.destroy();
    doc.pdf = replacement;
    doc.loadPage = replacement.loadPage.bind(replacement);
    this.watch(docId, replacement);
    this.changed(doc);
    doc.baseObjects = replacement.countObjects();
    doc.protectionMatchesLive = false;
    doc.objectToPageId.clear();
    doc.pageIdToIndex.clear();
    for (let i = 0; i < pageIds.length; i++) {
      const pageObject = replacement.findPage(i);
      doc.objectToPageId.set(pageObject.asIndirect(), pageIds[i]);
      doc.pageIdToIndex.set(pageIds[i], i);
      pageObject.destroy();
    }
    doc.stateIds = [nextStateId++];
    doc.stateIdByRevision.clear();
    doc.stateIdByRevision.set(doc.revision, doc.stateIds[0]);
    if (wasClean) doc.savedStateId = doc.stateIds[0];
    doc.droppedHistory = true;
  }

  /** Runs inside the open operation: repairs or refuses fonts and pictures broken by MuPDF's reuse tables. */
  private guard(docId: string, changedPages: PageId[] | 'all') {
    const doc = this.get(docId);
    const indexes: number[] | 'all' = changedPages === 'all' ? 'all' : [];
    if (indexes !== 'all')
      for (const id of changedPages as PageId[]) {
        try {
          indexes.push(this.pageIndex(docId, id));
        } catch {
          // Pages removed by this operation have nothing left to check.
        }
      }
    guardResources(doc.pdf, doc.baseObjects, indexes);
  }

  clearHistory(docId: string): OpResult {
    if (this.get(docId).transaction)
      throw new Error('Finish the current edit before clearing history.');
    this.checkpoint(docId);
    return this.result(docId, 'all');
  }

  travelled(docId: string): OpResult {
    const doc = this.get(docId);
    doc.revision++;
    doc.stateIdByRevision.set(doc.revision, doc.stateIds[doc.pdf.getJournal().position]);
    this.changed(doc);
    return this.result(docId, 'all');
  }

  /**
   * What a reopened copy of this document needs to carry on as if nothing had happened: page ids, revision,
   * saved state, protection and layer visibility. Handed to the client with every recovery point.
   */
  recoveryState(docId: string): RestoreState {
    const doc = this.get(docId);
    const pages = this.pages(docId);
    return {
      revision: doc.revision,
      pageIds: pages.map((page) => page.id),
      nextPageId: doc.nextPageId,
      dirty: this.dirty(docId),
      encrypted: doc.encryptedOriginal,
      encryptionMethod: doc.originalEncryptionMethod,
      permissions: doc.originalPermissions,
      userPassword: doc.knownUserPassword,
      ownerPassword: doc.knownOwnerPassword,
      witness: doc.protectionWitness
        ? Uint8Array.from(doc.protectionWitness).buffer
        : undefined,
      layers: Array.from({ length: doc.pdf.countLayers() }, (_, i) => doc.pdf.isLayerVisible(i)),
      historySteps: doc.pdf.getJournal().steps.length,
      blocked: [...doc.blocked],
    };
  }

  /**
   * Gives a document that was just reopened (from a recovery point, or from its file) the identity it had:
   * the same page ids, a revision that keeps counting upwards, the pages that are not run, and, when it comes
   * from a recovery point, the protection the saved bytes no longer carry. Undo history cannot be restored.
   */
  restore(docId: string, state: Partial<RestoreState>, fromRecoveryPoint: boolean): void {
    const doc = this.get(docId);
    const count = doc.pdf.countPages();
    if (state.pageIds && state.pageIds.length === count) {
      doc.objectToPageId.clear();
      doc.pageIdToIndex.clear();
      for (let i = 0; i < count; i++) {
        const pageObject = doc.pdf.findPage(i);
        doc.objectToPageId.set(pageObject.asIndirect(), state.pageIds[i]);
        doc.pageIdToIndex.set(state.pageIds[i], i);
        pageObject.destroy();
      }
      doc.nextPageId = Math.max(state.nextPageId ?? 1, ...state.pageIds.map((id) => id + 1));
    }
    if (state.revision !== undefined && state.revision > doc.revision) {
      doc.stateIdByRevision.clear();
      doc.revision = state.revision;
      doc.stateIdByRevision.set(doc.revision, doc.stateIds[0]);
    }
    if (state.blocked) doc.blocked = new Set(state.blocked);
    if (state.layers && state.layers.length === doc.pdf.countLayers())
      state.layers.forEach((visible, i) => doc.pdf.setLayerVisible(i, visible));
    if (fromRecoveryPoint) {
      // A recovery point is written without its password protection: the facts about it come back by hand.
      doc.encryptedOriginal = Boolean(state.encrypted);
      doc.originalEncryptionMethod = state.encryptionMethod ?? null;
      doc.originalPermissions = state.permissions ?? null;
      doc.knownUserPassword = state.userPassword;
      doc.knownOwnerPassword = state.ownerPassword;
      doc.protectionWitness = state.witness ? new Uint8Array(state.witness) : undefined;
      doc.protectionMatchesLive = false;
    }
  }

  markSaved(
    docId: string,
    revision?: number,
    encryption?:
      | { mode: 'remove' }
      | { mode: 'keep'; userPassword?: string; ownerPassword?: string }
      | { mode: 'set'; userPassword: string; ownerPassword: string; permissions?: number },
  ): OpResult {
    const doc = this.get(docId);
    const savedState = doc.stateIdByRevision.get(revision ?? doc.revision);
    if (!savedState) throw new Error('The document changed before the save completed. Save again.');
    doc.savedStateId = savedState;
    if (encryption?.mode === 'remove') {
      doc.encryptedOriginal = false;
      doc.originalEncryptionMethod = null;
      doc.originalPermissions = null;
      doc.knownUserPassword = undefined;
      doc.knownOwnerPassword = undefined;
      doc.protectionMatchesLive = false;
      doc.protectionWitness = undefined;
    } else if (encryption?.mode === 'set') {
      doc.encryptedOriginal = true;
      doc.originalEncryptionMethod = 'aes-256';
      doc.originalPermissions = encryption.permissions ?? doc.originalPermissions ?? -4;
      doc.knownUserPassword = encryption.userPassword;
      doc.knownOwnerPassword = encryption.ownerPassword;
      doc.protectionMatchesLive = false;
      // The file now carries the passwords just chosen, which are known exactly: the witness of the old
      // protection would refuse them.
      doc.protectionWitness = undefined;
    } else if (encryption?.mode === 'keep') {
      doc.knownUserPassword = encryption.userPassword ?? doc.knownUserPassword;
      doc.knownOwnerPassword = encryption.ownerPassword ?? doc.knownOwnerPassword;
    }
    // The saved state and the protection are part of what a reopened copy must know.
    this.changed(doc, false);
    return this.result(docId, []);
  }
}

/**
 * A file of one empty page with the password protection of `pdf`: its encryption dictionary and file id, which
 * is all a password is checked against. Opening it and trying a password says what the original would say.
 */
export function protectionWitness(pdf: mupdf.PDFDocument): Uint8Array | undefined {
  try {
    const trailer = pdf.getTrailer();
    const encrypt = trailer.get('Encrypt');
    const id = trailer.get('ID');
    if (!encrypt.isDictionary()) return undefined;
    // Printed with every reference inside resolved (a crypt filter can be an object of its own), so that the
    // witness holds all of it.
    const text = (value: mupdf.PDFObject, depth = 0): string => {
      const item = value.resolve();
      if (depth > 6) return 'null';
      if (item.isDictionary()) {
        let out = '<<';
        item.forEach((entry, key) => {
          out += `/${String(key)} ${text(entry, depth + 1)}`;
        });
        return `${out}>>`;
      }
      if (item.isArray())
        return `[${Array.from({ length: item.length }, (_, i) => text(item.get(i), depth + 1)).join(' ')}]`;
      return item.toString(true, true);
    };
    const objects = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 72 72] >>',
      text(encrypt),
    ];
    let out = '%PDF-1.7\n';
    const offsets: number[] = [];
    objects.forEach((body, i) => {
      offsets.push(out.length);
      out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    });
    const xref = out.length;
    out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (const offset of offsets) out += `${String(offset).padStart(10, '0')} 00000 n \n`;
    out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Encrypt 4 0 R${id.isArray() ? ` /ID ${text(id)}` : ''} >>\nstartxref\n${xref}\n%%EOF\n`;
    // Printed in ASCII (binary strings as hex), so one byte per character.
    return Uint8Array.from(out, (character) => character.charCodeAt(0) & 0xff);
  } catch {
    return undefined;
  }
}

/**
 * What the original file says to a password, asked of its witness: 0 wrong, else MuPDF's answer (bit 2: opens
 * the document, bit 4: owner). Undefined when there is no witness to ask.
 */
export function witnessAnswer(witness: Uint8Array | undefined, password: string): number | undefined {
  if (!witness) return undefined;
  let pdf: mupdf.Document | undefined;
  try {
    pdf = mupdf.Document.openDocument(Uint8Array.from(witness), 'application/pdf');
    return pdf.authenticatePassword(password);
  } catch {
    return undefined;
  } finally {
    pdf?.destroy();
  }
}

export function deepCopy(src: mupdf.PDFDocument): mupdf.PDFDocument {
  const dst = new mupdf.PDFDocument();
  const map = dst.newGraftMap();
  dst.getTrailer().put('Root', map.graftObject(src.getTrailer().get('Root')));
  const info = src.getTrailer().get('Info');
  if (!info.isNull()) dst.getTrailer().put('Info', map.graftObject(info));
  map.destroy();
  return dst;
}
