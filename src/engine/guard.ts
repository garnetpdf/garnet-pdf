/**
 * The stuck-call guard: rules shared by the engine client (which watches) and the engine worker (which works).
 *
 * MuPDF runs inside WebAssembly, one call at a time per document. A page can make it loop for ever (a pattern
 * of a million million tiny tiles), and a loop inside WebAssembly cannot be interrupted: the only cure is to
 * end the worker. So the client times the silence of each worker. Every result, every "started", every
 * progress or page message is a sign of life.
 *
 * Two things happen to a call that stays silent (client.ts has the details):
 *   - after HANDOVER_AFTER, when the call only reads: the document gets a fresh worker, opened from the same
 *     file with every change made again in the same order, and the old worker goes on with the slow call in
 *     the background. The user's work never waits for a slow page, and nothing is lost: not a change, not the
 *     Undo history, not what was typed while the page was slow.
 *   - after the limit of the call: the worker is ended and the page it was on is remembered as too complex.
 *
 * Limits (see `stuckLimit`) are sixteen times the worst time measured on the build machine, so that a
 * computer four times slower still has a margin of four. Measured on the heaviest pages of 1,095 real-world
 * files and on the largest fixtures (worst case, then the limit):
 *   drawing a page       7.7 s first drawing (a shading with many inputs, any size)            -> 180 s
 *                        plus 1.27 s per million pixels (stacked transparency)                 -> 24 s per million
 *   reading text         0.33 s                                                                -> 30 s
 *   listing objects      5.7 s (a 33,000-object drawing, paragraphs)                           -> 120 s
 *   opening              4.0 s (4 million objects, 257 MB)                                     -> 90 s + 1 s per MB
 *   saving, copies       1.8 s                                                                 -> 120 s + 1 s per MB
 *   anything else        23.2 s (retyping a paragraph on a 65,000-object page)                 -> 480 s
 *   a worker starting    1.8 s                                                                 -> 60 s
 * These are gaps between two signs of life, never the length of a whole job. A page that is slow but honest
 * gets more: once it has been drawn at one size, the limit for a larger size is at least four times the time
 * that drawing predicts, and every "Try again" doubles the limit for that page.
 */
import type { PageId, PageInfo } from '../shared/engine-api';

/** Marker at the start of an engine error for a page that is not run: the client turns it into the error below. */
export const TOO_COMPLEX = 'PAGE_TOO_COMPLEX';
/** Marker for a page that holds something MuPDF cannot decode (Brotli streams, a giant JPEG 2000 picture). */
export const NOT_SHOWN = 'PAGE_NOT_SHOWN';

export const TOO_COMPLEX_TEXT = 'This page is too complex to show.';
export const NOT_SHOWN_TEXT =
  'Part of this page uses a newer kind of PDF that Garnet PDF cannot show yet. The file itself is not changed.';
/** Said once when a document had to be reopened without its Undo history and nothing else was lost. */
export const REOPENED_TEXT =
  'Garnet PDF had to reopen this file. Your changes are kept; Undo starts fresh from here.';
export const RETRY_TEXT = 'Garnet PDF had to reopen this file. Please try that again.';
export const STOPPED_TEXT = 'That took too long and was stopped. Your changes are kept.';
/** The same, when the document came back without some changes: the line about the reopen names them. */
export const STOPPED_ONLY_TEXT = 'That took too long and was stopped.';
export const OPEN_STUCK_TEXT = 'This file took too long to open and was stopped.';
export const LOST_TEXT = 'This file could not be reopened. Close it and open it again.';

/** A change in plain words, for the one sentence that says what could not be done again after a reopen. */
export function changeName(method: string): string {
  const names: [RegExp, string][] = [
    [/^forms\./, 'a form entry'],
    [/^annots\./, 'a comment'],
    [/^text\./, 'a text change'],
    [/^objects\./, 'a change to a picture or shape'],
    [/^pages\./, 'a change to the pages'],
    [/^redact\./, 'a redaction mark'],
    [/^outline\./, 'a bookmark change'],
    [/^attachments\./, 'an attachment'],
    [/^metadata\./, 'a change to the properties'],
    [/^security\./, 'a protection change'],
    [/^core\.(undo|redo|gotoHistory)$/, 'an Undo or Redo'],
  ];
  return names.find(([pattern]) => pattern.test(method))?.[1] ?? 'a change';
}

/** "a form entry (2), a comment": equal names are counted, the order of first mention is kept. */
export function listChanges(names: string[]): string {
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts].map(([name, count]) => (count > 1 ? `${name} (${count})` : name)).join(', ');
}

/**
 * What the user is told after a document had to be reopened. Nothing at all when the document is exactly as
 * it was. Never "your changes are kept" when one was not: each change that could not be made again is named.
 */
export function reopenedText(event: { undoLost: boolean; notApplied: string[] }): string {
  if (!event.notApplied.length) return event.undoLost ? REOPENED_TEXT : '';
  const again = event.notApplied.length === 1 ? 'Please make that change again.' : 'Please make those changes again.';
  return `Garnet PDF had to reopen this file. Not applied: ${listChanges(event.notApplied)}. ${again}${
    event.undoLost ? ' Undo starts fresh from here.' : ''
  }`;
}

/** Errors whose text is already a plain sentence: shown as it is, without a technical prefix. */
class PlainError extends Error {
  toString(): string {
    return this.message;
  }
}

/** A page that was given up on (it made the engine loop), or that holds content the engine cannot decode. */
export class PageNotShownError extends PlainError {
  readonly code: typeof TOO_COMPLEX | typeof NOT_SHOWN;
  constructor(
    readonly reason: 'too-complex' | 'undecodable',
    readonly pageId?: PageId,
  ) {
    super(reason === 'too-complex' ? TOO_COMPLEX_TEXT : NOT_SHOWN_TEXT);
    this.name = 'PageNotShownError';
    this.code = reason === 'too-complex' ? TOO_COMPLEX : NOT_SHOWN;
  }
}

/** The call was waiting when the document had to be reopened, or it was the one that took too long. */
export class EngineRestartedError extends PlainError {
  readonly code = 'ENGINE_RESTARTED';
  constructor(message = RETRY_TEXT) {
    super(message);
    this.name = 'EngineRestartedError';
  }
}

export function pageNotShown(error: unknown): PageNotShownError | null {
  if (error instanceof PageNotShownError) return error;
  const text = String((error as Error | undefined)?.message ?? error ?? '');
  const match = /(PAGE_TOO_COMPLEX|PAGE_NOT_SHOWN)(?::(\d+))?/.exec(text);
  if (!match) return null;
  return new PageNotShownError(
    match[1] === TOO_COMPLEX ? 'too-complex' : 'undecodable',
    match[2] ? Number(match[2]) : undefined,
  );
}

/** What the worker hands over with every recovery point, and what a reopened document is given back. */
export interface RestoreState {
  revision: number;
  /** Application page ids, by page position. Kept across a reopen so nothing on screen loses its page. */
  pageIds: PageId[];
  nextPageId: number;
  dirty: boolean;
  encrypted: boolean;
  encryptionMethod: 'aes-256' | 'aes-128' | 'rc4-128' | 'rc4-40' | null;
  permissions: number | null;
  userPassword?: string;
  ownerPassword?: string;
  /** A tiny file that carries the protection of the original: the passwords are checked against it (see context.ts). */
  witness?: ArrayBuffer;
  /** Layer visibility is view state: it is not in the file. */
  layers: boolean[];
  /** Undo steps the document had. Zero means a reopen loses no history. */
  historySteps: number;
  /** Pages that are not run again until the user asks. */
  blocked?: PageId[];
}

/**
 * What a call is given for everything in it that is left to chance: a seed for random numbers and unique names,
 * and the time of day. The same call made again in another worker (see client.ts) is given the same, so it
 * names things the same way: a text box, a stamp or a bookmark keeps the id the app already knows it by.
 */
export interface Chance {
  seed: number;
  time: number;
}

/** Worker to client. */
export type WorkerMessage =
  | { type: 'ready' }
  | { type: 'started'; id: number }
  | { type: 'alive'; id: number }
  | { type: 'page'; id: number; pageId: PageId }
  | { type: 'progress'; id: number; data: unknown }
  /** The document changed by itself (a late repair while the rest of a large file was read): ask for its state. */
  | { type: 'refresh'; docId: string }
  /** `memory`: the engine's memory once the call is done (see MEMORY_CHECKPOINT). */
  | { type?: undefined; id: number; ok: true; result: unknown; skipped?: PageId[]; memory?: number }
  | { type?: undefined; id: number; ok: false; error: string; fatal?: boolean };

/** What the client tells whoever listens (the app shell): a document was reopened, pages were given up on. */
export type GuardEvent =
  | {
      type: 'restarted';
      docId: string;
      pages: PageInfo[];
      pageCount: number;
      dirty: boolean;
      revision: number;
      /**
       * The document is exactly as it was: same ids, same revision, same Undo history, every change made
       * again. Nothing on screen needs to change and nothing is said.
       */
      identical: boolean;
      /** The document had undo steps and they are gone. */
      undoLost: boolean;
      /** Changes that could not be made again, each in plain words. Empty when everything is there. */
      notApplied: string[];
      method: string;
      pageId?: PageId;
    }
  /** The document's own state changed without a call (a late repair): the app refreshes what it shows. */
  | { type: 'refreshed'; docId: string; pages: PageInfo[]; pageCount: number; dirty: boolean; revision: number }
  | { type: 'blocked'; docId: string; pages: PageId[] }
  | { type: 'skipped'; docId: string; method: string; pages: PageId[] }
  | { type: 'lost'; docId: string; bytes?: ArrayBuffer; revision: number; dirty: boolean; notApplied: string[] };

/**
 * Calls that only read: they change nothing in the document and nothing the worker keeps. A read that takes
 * long can be left to finish in a worker of its own, and a read can always be sent again.
 */
export const READS = new Set([
  'annots.list',
  'attachments.list',
  'attachments.read',
  'content.objects',
  'core.getLinks',
  'core.getOutline',
  'core.history',
  'core.memory',
  'core.pageInfo',
  'core.render',
  'core.save',
  'core.search',
  'core.snapshot',
  'core.text',
  'example.pageCount',
  'export.buildFromImages',
  'export.extractPages',
  'export.renderPage',
  'forms.list',
  'layers.list',
  'metadata.get',
  'objects.extract',
  'objects.inspect',
  'optimize.reduce',
  'outline.get',
  'pages.boxes',
  'pages.combine',
  'pages.detectMargins',
  'pages.findBlank',
  'pages.fingerprints',
  'pages.getLabels',
  'pages.listStamps',
  'pages.nup',
  'pages.split',
  'pages.splitPlan',
  'pages.stampPreview',
  'pages.thumbnail',
  'redact.find',
  'redact.marks',
  'security.checkOwnerPassword',
  'security.sanitizeScan',
  'security.status',
  'text.fonts',
  'text.paragraphs',
  'text.preview',
  'text.room',
  'word.build',
  'word.page',
]);

/**
 * Every call that is not a read: it changes the document or what the worker keeps (opening, closing, Undo,
 * transactions, the guard's own notes). Each call is in exactly one of READS and CHANGES
 * (tests/unit/engine-guard-classes.test.ts): a call nobody sorted would be guarded as an unknown change, and a
 * page that never finishes in it would hold up everything behind it for the longest limit.
 */
export const CHANGES = new Set([
  'annots.create',
  'annots.delete',
  'annots.flatten',
  'annots.reply',
  'annots.transform',
  'annots.update',
  'attachments.add',
  'attachments.remove',
  'core.abortTransaction',
  'core.beginTransaction',
  'core.blockedLike',
  'core.clearHistory',
  'core.close',
  'core.endTransaction',
  'core.gotoHistory',
  'core.markSaved',
  'core.open',
  'core.redo',
  'core.setBlockedPages',
  'core.undo',
  'erase.area',
  'example.rotate',
  'forms.calculate',
  'forms.flatten',
  'forms.reset',
  'forms.setValue',
  'layers.setVisible',
  'metadata.set',
  'objects.edit',
  'optimize.apply',
  'outline.set',
  'pages.crop',
  'pages.delete',
  'pages.duplicate',
  'pages.extract',
  'pages.insertBlank',
  'pages.insertFrom',
  'pages.interleave',
  'pages.move',
  'pages.removeStamps',
  'pages.reorder',
  'pages.replace',
  'pages.resize',
  'pages.reverse',
  'pages.rotate',
  'pages.setLabels',
  'pages.stamp',
  'redact.apply',
  'redact.markAreas',
  'redact.markHits',
  'redact.markTextRanges',
  'redact.removeMarks',
  'security.sanitize',
  'text.commit',
  'text.delete',
  'text.registerFonts',
  'text.transform',
]);

/**
 * Reads that name nothing but the document and its pages. After a reopen that could not bring back the same
 * object numbers these are still sent again by themselves; every other waiting call may name things of the
 * old copy and is answered with a plain sentence instead.
 */
export const SENT_AGAIN = new Set([
  'core.render',
  'core.text',
  'core.getLinks',
  'core.search',
  'core.pageInfo',
  'core.history',
  'core.getOutline',
  'core.memory',
  'core.save',
  'core.snapshot',
  'annots.list',
  'forms.list',
  'layers.list',
  'metadata.get',
  'outline.get',
  'attachments.list',
  'security.status',
  'pages.detectMargins',
  'pages.findBlank',
  'pages.getLabels',
  'pages.listStamps',
  'pages.thumbnail',
  'redact.find',
  'redact.marks',
]);

/**
 * Changes that name nothing but the document, its pages and plain values. After a reopen that could not bring
 * back the same object numbers these are made again all the same, as long as the document still has the same
 * pages; a change that names a comment, a form field or an object by its number is named to the user instead.
 */
export const CHANGES_SENT_AGAIN = new Set([
  'annots.create',
  'attachments.add',
  'layers.setVisible',
  'metadata.set',
  'outline.set',
  'pages.crop',
  'pages.delete',
  'pages.duplicate',
  'pages.insertBlank',
  'pages.move',
  'pages.reorder',
  'pages.resize',
  'pages.reverse',
  'pages.rotate',
  'pages.setLabels',
  'pages.stamp',
  'redact.markAreas',
  // a paragraph is named by what its page draws, and that is the same in a copy of the page (see `aliased`)
  'text.commit',
]);

/** Calls for one page that draw it or read its content: refused at once for a page that was given up on. */
export const RUNS_PAGE = new Set([
  'core.render',
  'core.text',
  'export.renderPage',
  'objects.inspect',
  'objects.edit',
  'objects.extract',
  'content.objects',
  'text.paragraphs',
  'text.preview',
  'text.commit',
  'text.transform',
  'text.delete',
  'pages.stampPreview',
  'pages.thumbnail',
  'redact.markTextRanges',
  'text.fonts',
  'text.room',
  // the page the box was drawn on; other pages of its size that were given up on are left out (erase.ts)
  'erase.area',
  // the Word export reads a page's text and draws its drawings and pictures
  'word.page',
]);

/** Calls that draw one page. A page that has not been drawn safely yet is the one thing known to get stuck. */
export const DRAWS = new Set(['core.render', 'export.renderPage', 'pages.stampPreview', 'pages.thumbnail', 'text.preview']);
// A page read for the Word export draws its drawings and pictures: it is guarded as a drawing of the page.
DRAWS.add('word.page');
/** Tools that draw one page after the other inside one call: each page gets the time of a drawing. */
export const WALKS = new Set(['pages.detectMargins', 'pages.findBlank']);
/**
 * Reads that run a page's content without drawing it: its text (the text layer, Find, Find for redaction), or
 * the list of what it draws (Edit mode asks for that before any change on the page). A page can get stuck in
 * them as it can in a drawing (forms nested ten deep, each drawing the next ten times). Each read is paired with
 * the read a helper makes first to show that the page finishes it; Find reads the text of every page.
 */
export const PAGE_READS: ReadonlyMap<string, string> = new Map([
  ['core.text', 'core.text'],
  ['core.search', 'core.text'],
  ['redact.find', 'core.text'],
  ['redact.marks', 'core.text'],
  ['text.paragraphs', 'text.paragraphs'],
  // room to grow and the fonts of an edit read the page as its paragraphs do
  ['text.room', 'text.paragraphs'],
  ['text.fonts', 'text.paragraphs'],
  ['content.objects', 'content.objects'],
  ['objects.inspect', 'objects.inspect'],
  ['objects.extract', 'objects.inspect'],
]);
/** Reads over every page whose end shows that each page's text was read to the end. */
export const READS_EVERY_PAGE = new Set(['core.search', 'redact.find']);
/**
 * Undo steps the worker keeps for a document. A change that makes one more starts the history afresh from what
 * the document holds then, under other object numbers: from there the document cannot be made again from its
 * file and its changes.
 */
export const HISTORY_STEPS = 500;
/**
 * Engine memory past which a change starts the history afresh in the same way, to free what the history holds.
 * The worker tells its memory with every answer. With the guard, it does so only at a change the guard allows it
 * for: one it already guards as able to leave the document unable to be made again (see client.ts `flips`).
 */
export const MEMORY_CHECKPOINT = 1.2 * 1024 ** 3;
/**
 * State the worker keeps beside the document: sent again to every new worker of that document. An owner
 * password that was confirmed is part of it: protection can then be changed without asking for it again.
 */
export const WORKER_STATE = new Set(['text.registerFonts', 'security.checkOwnerPassword']);

const SECOND = 1000;
const MB = 1024 * 1024;
export const DRAW_LIMIT = 180 * SECOND;
export const DRAW_LIMIT_PER_MEGAPIXEL = 24 * SECOND;
export const TEXT_LIMIT = 30 * SECOND;
export const LIST_LIMIT = 120 * SECOND;
export const OPEN_LIMIT = 90 * SECOND;
export const SAVE_LIMIT = 120 * SECOND;
export const SIZE_LIMIT_PER_MB = 1 * SECOND;
export const OTHER_LIMIT = 480 * SECOND;
/** A worker that has work waiting and does not even start it, or that never says it is ready. */
export const START_LIMIT = 60 * SECOND;
/**
 * A read that has been silent this long is left to finish in the background while the document gets a fresh
 * worker. Not a verdict on the page: only the moment the user stops waiting for it.
 */
export const HANDOVER_AFTER = 4 * SECOND;
/** Size of the first, small drawing a helper makes of a page nobody has drawn yet, in millions of pixels. */
export const PROBE_MEGAPIXELS = 0.05;

const READS_TEXT = new Set(['core.text', 'core.getLinks', 'core.search', 'redact.find', 'redact.marks']);
const LISTS = new Set(['objects.inspect', 'objects.extract', 'content.objects', 'text.paragraphs', 'text.room', 'text.fonts']);
const SAVES = new Set(['core.save', 'core.snapshot']);

interface Sized {
  scale?: number;
  dpr?: number;
  dpi?: number;
  rect?: [number, number, number, number];
}

/** Pixels a drawing call will fill, in millions; `page` is the page size in points when it is known. */
export function megapixels(args: unknown, page?: { width: number; height: number }): number {
  const a = (args ?? {}) as Sized;
  const factor = a.dpi ? a.dpi / 72 : (a.scale ?? 1) * (a.dpr ?? 1);
  const [width, height] = a.rect
    ? [a.rect[2] - a.rect[0], a.rect[3] - a.rect[1]]
    : [page?.width ?? 612, page?.height ?? 792];
  const pixels = Math.abs(width * factor * height * factor);
  return Number.isFinite(pixels) ? pixels / 1e6 : 0;
}

/** What one finished drawing of a page says about it: so many million pixels took so many milliseconds. */
export interface Evidence {
  megapixels: number;
  ms: number;
}

/**
 * The time a drawing of `megapixels` is expected to take at most, from a drawing of the same page that
 * finished. Time is assumed to grow with the square of the picture: the worst page measured (a tiling pattern
 * with tiny steps) grows with the power 1.6, ordinary pages grow in proportion or less.
 */
export function predicted(evidence: Evidence, megapixels: number): number {
  const ratio = Math.max(1, megapixels / Math.max(evidence.megapixels, 0.001));
  return evidence.ms * ratio * ratio;
}

/**
 * The longest silence allowed while `method` runs, in milliseconds. `bytes` is the size of the document (or of
 * the file being opened); `patience` doubles each time the user asks to try a page again; `evidence` is a
 * drawing of the same page that finished, which earns a slow but honest page four times its predicted time.
 */
export function stuckLimit(
  method: string,
  args?: unknown,
  context: {
    page?: { width: number; height: number };
    bytes?: number;
    patience?: number;
    evidence?: Evidence;
  } = {},
): number {
  const patience = Math.max(1, context.patience ?? 1);
  const size = Math.ceil((context.bytes ?? 0) / MB) * SIZE_LIMIT_PER_MB;
  if (DRAWS.has(method)) {
    const pixels = megapixels(args, context.page);
    const fixed = DRAW_LIMIT + pixels * DRAW_LIMIT_PER_MEGAPIXEL;
    const earned = context.evidence ? 4 * predicted(context.evidence, pixels) : 0;
    return Math.round(Math.max(fixed, earned)) * patience;
  }
  // A tool that walks the pages draws each at a small size: one sign of life per page.
  if (WALKS.has(method)) return (DRAW_LIMIT + DRAW_LIMIT_PER_MEGAPIXEL) * patience;
  if (READS_TEXT.has(method)) return TEXT_LIMIT * patience;
  if (LISTS.has(method)) return LIST_LIMIT * patience;
  if (method === 'core.open') return OPEN_LIMIT + size;
  if (SAVES.has(method)) return SAVE_LIMIT + size;
  return OTHER_LIMIT * patience;
}
