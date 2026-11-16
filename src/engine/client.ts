/**
 * The engine client: one worker per document, typed calls, and the stuck-call guard (rules in guard.ts).
 *
 * What the guard knows about every open document:
 *   - where the bytes it was opened from can be had again (`source`, the file itself, asked from the app; or a
 *     copy kept here when there is no file to ask for);
 *   - every call that changed it since, in order (`log`). The engine gives out the same object numbers for
 *     the same changes, so a fresh worker that opens the same bytes and makes the same changes holds the same
 *     document: same ids, same revision, same Undo history. Each step is checked as it is made again;
 *   - which pages have been drawn to the end, how large and how fast (`evidence`), and which were given up on.
 *
 * What it does with that:
 *   - A read that stays silent for HANDOVER_AFTER is left to finish in the worker it runs in, and the document
 *     gets a fresh worker made as described above. Whatever the user did meanwhile is sent to the fresh worker
 *     in the order it was asked. Nothing waits for a slow page and nothing is lost.
 *   - A document whose file was replaced on disk (after a save), with a change too large to keep, or with more
 *     Undo steps than the worker keeps, cannot be made again from its file. There a page nobody has drawn yet
 *     is first drawn by a helper worker that holds a copy of the document, and a page whose text or content
 *     nobody has read yet is first read by it: the document's own worker never runs such a page before the
 *     helper has finished it.
 *   - A worker that stays silent for the whole limit of its call, or reports a trap inside WebAssembly, is
 *     ended. The page it was on is remembered and not run again by itself. The document is made again from
 *     its file and its changes; when that is not possible it is reopened from the newest bytes there are, and
 *     every change that could not be made again is named to the user in plain words.
 */
import type {
  EngineCallOptions,
  EngineClient,
  EngineOps,
  OpResult,
  PageId,
  PageInfo,
} from '../shared/engine-api';
import type { OpenArgs, OpenSource } from './ops/core';
import {
  CHANGES_SENT_AGAIN,
  DRAWS,
  DRAW_LIMIT,
  DRAW_LIMIT_PER_MEGAPIXEL,
  EngineRestartedError,
  HANDOVER_AFTER,
  HISTORY_STEPS,
  LOST_TEXT,
  MEMORY_CHECKPOINT,
  OPEN_STUCK_TEXT,
  PAGE_READS,
  PROBE_MEGAPIXELS,
  PageNotShownError,
  READS,
  READS_EVERY_PAGE,
  RUNS_PAGE,
  SENT_AGAIN,
  START_LIMIT,
  STOPPED_ONLY_TEXT,
  STOPPED_TEXT,
  WALKS,
  WORKER_STATE,
  changeName,
  megapixels,
  pageNotShown,
  predicted,
  stuckLimit,
  type Chance,
  type Evidence,
  type GuardEvent,
  type RestoreState,
  type WorkerMessage,
} from './guard';

/** The part of a Worker the client uses: the app's module worker, a Node worker thread, or a test double. */
export interface WorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  terminate(): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: { message?: string }) => void) | null;
}

export interface EngineClientOptions {
  /** Makes one document worker. Default: the app's module worker. */
  createWorker?: () => WorkerLike;
  /** Milliseconds between two looks at the workers. */
  tick?: number;
  /** Multiplies every limit; the corpus check and the tests set it. */
  limitScale?: number;
  /** A copy of the opened bytes up to this size is kept for as long as the document is open (default 16 MB). */
  keepBytesUpTo?: number;
}

/** What the stuck-call guard offers besides calls. */
export interface EngineGuard {
  /** Reopened documents, pages that were given up on, pages a job left out. Returns the way to stop listening. */
  subscribe(listener: (event: GuardEvent) => void): () => void;
  /** Pages of a document that are not drawn or read until `retryPage`. */
  blockedPages(docId: string): PageId[];
  /** The user asked to try a page again: it may be run once more, with twice the patience. */
  retryPage(docId: string, pageId: PageId): Promise<void>;
}
export type GuardedEngineClient = EngineClient & EngineGuard;

/** How many pages a job over many pages may lose to the guard before it is given up itself. */
const MAX_RESENT = 8;
/** How long a closing document waits for a worker that says nothing. */
const CLOSE_GRACE = 1_500;
const CLOSED = 'Document is closed or unavailable.';
const STOPPED_BY_FAULT = 'That could not be finished. Your changes are kept.';
const STOPPED_BY_FAULT_ONLY = 'That could not be finished.';
/** Arguments of changes are kept to make the changes again; beyond this much the document relies on helpers. */
const LOG_BYTES = 64 * 1024 * 1024;
/** A copy of the opened bytes this small is kept for as long as the document is open. */
const KEEP_SMALL_DEFAULT = 16 * 1024 * 1024;
/** Helper workers per document, and how long an idle one is kept (in looks at the workers). */
const MAX_SCOUTS = 2;
const SCOUT_IDLE = 30_000;
/** The priority of a call that goes ahead of everything a worker has waiting. */
const FIRST = Number.MAX_SAFE_INTEGER;

/** The caller cancelled the call, or its document was closed. Callers recognise the word. */
const cancelled = () => new Error('CANCELLED');
/** A helper worker broke while it ran something (a trap inside WebAssembly, or the worker failed). */
const broken = (message: string) => Object.assign(new Error(message), { broken: true });
/** A helper was ended with a page still running, or broke on it: the page would do the same to the document's worker. */
const metTrouble = (error: unknown) =>
  String((error as Error | undefined)?.message) === 'STUCK' || (error as { broken?: boolean } | undefined)?.broken === true;

interface Pending {
  id: number;
  doc: Doc;
  method: string;
  args: unknown;
  options?: EngineCallOptions;
  resolve(value: unknown): void;
  reject(error: Error): void;
  /** Sent to the worker of this generation; 0 while it waits (for a worker, a helper or a reopen). */
  posted: number;
  cancelled: boolean;
  abort?: () => void;
  /** The page the call names, and the page the worker last said it was on. */
  pageId?: PageId;
  lastPage?: PageId;
  /** Calls the client makes itself: reopening a document, telling the worker which pages are blocked. */
  internal?: boolean;
  /** How often a job over many pages was sent again after one of its pages was given up on. */
  resent?: number;
  /**
   * The answer a call gets because its document had to be reopened. It is given once the document is back (or
   * lost), so whoever asked finds a document that can be used again.
   */
  refused?: Error;
  /** When the worker said it started the call (for what a finished drawing says about its page). */
  startedAt?: number;
  /** What the call is given for everything left to chance: the same again when it is made again. */
  chance?: Chance;
  /** A change that can leave the document unable to be made again (see `flips`), and the priority it was sent with. */
  flips?: boolean;
  sentPriority?: number;
}

/** What a result says about the whole document. Two documents with equal summaries went the same way. */
interface Summary {
  revision: number;
  dirty: boolean;
  steps: number;
  position: number;
  pages: string;
  objects?: number;
}

/** One finished call that changed the document, kept so that it can be made again. */
interface Logged {
  method: string;
  args: unknown;
  chance?: Chance;
  /** The change in plain words, for the sentence that names what could not be made again. */
  label: string;
  /** Absent for steps inside a change of several steps: only the end of it describes the document. */
  after?: Summary;
  /**
   * The call failed. It is made again all the same: a change that fails half-way can leave numbers in the
   * file's table of objects used up, and the next change must find the table as it found it the first time.
   */
  failed?: boolean;
}

/** A worker, the moment it is ready, and whoever listens to it right now (that changes when it changes roles). */
interface Line {
  worker: WorkerLike;
  ready: Promise<void>;
  failReady(error: Error): void;
  onMessage: (data: Exclude<WorkerMessage, { type: 'ready' }>) => void;
  onError: (message: string) => void;
}

/** A worker and the calls the guard itself sends to it: a document's next worker, or a helper. */
interface Channel {
  line: Line;
  /** The worker has said it is ready: only from then on is its silence counted. */
  up: boolean;
  calls: Map<number, { method: string; limit: number; resolve(value: unknown): void; reject(error: Error): void; startedAt?: number }>;
  running?: number;
  silent: number;
  ended: boolean;
}

/** A helper worker that holds a copy of the document and draws pages nobody has drawn yet. */
interface Scout {
  channel: Channel;
  docId: string;
  /** The revision of the document its copy was made at, and the document's page ids in the copy's page order. */
  revision: number;
  pages: PageId[];
  /** Work is done one after the other. */
  chain: Promise<unknown>;
  busy: number;
  idle: number;
}

/** A worker that was the document's own until a read in it took too long: it finishes that one call. */
interface Leftover {
  line: Line;
  call: Pending;
  /** The document's revision when it was left behind: its answer is the right one while that still holds. */
  revision: number;
  /** What else it holds: changes made, state given to the worker, pages not run (see `takeBack`). */
  held: string;
  silent: number;
  /** Settles when the worker is let go, whatever the outcome: a helper that would draw the same page waits. */
  over: Promise<void>;
  end(): void;
  /**
   * The calls that waited behind the slow read and were taken from this worker. It was told to forget them,
   * but it still answers each one when it gets to it (with CANCELLED, or with a result).
   */
  forgot: number[];
}

interface Doc {
  docId: string;
  line: Line;
  generation: number;
  /** The call the worker says it is running. */
  running?: number;
  /** Looks at this worker since its last sign of life. */
  silent: number;
  /** Calls sent to the current worker and not answered yet. */
  posted: Set<number>;
  /**
   * Calls on their way to the worker: handed to `post`, sent once the worker is ready (by the worker generation
   * they were handed over for). What is asked after them weighs them as under way (see `toLose`, `flipping`).
   */
  sending: Map<number, number>;
  /** Calls that are sent once the document has been reopened, in the order they were asked. */
  waiting: Pending[];

  /** How the document was opened (without its bytes), and where the bytes can be had again. */
  open: Omit<OpenArgs, 'bytes' | 'source'>;
  source?: OpenSource;
  /** The file on disk still holds the bytes the document was opened from (no save has replaced it). */
  diskOriginal: boolean;
  /** The bytes it was opened from, kept here when there is no file to ask, or the file is small. */
  original?: ArrayBuffer;
  /** The newest copy of the document asked from its worker for a helper. */
  copy?: { bytes: ArrayBuffer; revision: number; pages: PageId[]; state?: RestoreState };
  openPages: PageId[];
  /** Page order at revisions that were saved or copied. */
  pagesAt: Map<number, PageId[]>;
  /**
   * Revisions written by a save, with the password that opens what was written ('' for none; absent when the
   * save kept the protection it found). The file on disk can hold one of them before the save is marked.
   */
  saves: Map<number, string | undefined>;
  /** The engine memory the document's worker told with its last answer (see MEMORY_CHECKPOINT). */
  memory: number;
  /** The revision the file on disk holds after a save (its object numbers are not the document's). */
  savedRevision?: number;
  /** The password that opens that saved file, when the save changed it: a new one, or none (empty). */
  savedPassword?: string;
  /** The document still has the object numbers it would get by opening its file and making its changes again. */
  sameIds: boolean;
  log: Logged[];
  /** Every change since the file was opened is in `log` with its arguments. */
  logOK: boolean;
  logBytes: number;
  /** Where in `log` the change of several steps that is open began. */
  transactionStart?: number;
  workerState: { method: string; args: unknown }[];

  revision: number;
  dirty: boolean;
  pages: PageInfo[];
  historySteps: number;
  bytes: number;
  /** A transaction is open in the worker; `ghost`: it was open in a worker that had to be ended. */
  transaction: boolean;
  ghost: boolean;
  /** The revision at which each page last changed, and at which every page did. */
  changedAt: Map<PageId, number>;
  allChangedAt: number;

  blocked: Set<PageId>;
  patience: Map<PageId, number>;
  evidence: Map<PageId, Evidence>;
  /** Pages that were given up on once: a helper draws them first from then on. */
  suspect: Set<PageId>;
  /** Reads of each page that finished (see PAGE_READS): what the page is known to get through. */
  read: Map<PageId, Set<string>>;
  /** Pages a helper is drawing (`draw:<page>`) or reading (`<read>:<page>`) right now: whoever wants the same waits for the verdict. */
  vouching: Map<string, Promise<void>>;
  scouts: Scout[];
  leftovers: Leftover[];
  /** The slowest read that finished, in milliseconds: a document of slow pages is handed over later. */
  slowest: number;
  /** A fresh worker is being prepared while a read is slow. */
  handover?: Promise<void>;
  /** Workers being prepared to become the document's own. */
  preparing: Set<Channel>;
  /**
   * The last time the document came back as another copy: the revision it had before (`from`) and the revision
   * the copy was made at (`source`). A page that did not change between those and since is the same page.
   */
  cameBack?: { from: number; source: number };
  /** Making the document again did not give the same document once: it is not tried again. */
  noHandover: boolean;
  /** Every page id the document has had: a new one is compared with the pages that were given up on. */
  knownPages: Set<PageId>;

  /** Calls wait instead of going to a worker; `reopening`: a new worker is being made after one was ended. */
  restarting: boolean;
  reopening: boolean;
  /** Settles when the reopening under way is over, however it ends. */
  reopened: Promise<void>;
  /** The app asked to close the document: it waits for calls that are still running, but not for a silent worker. */
  closing?: () => void;
  opened: boolean;
  closed: boolean;
  lost: boolean;
}

/** The document state in a result, at the top or one level down (`{ files, op }`). */
function opResultOf(result: unknown): OpResult | undefined {
  const looks = (value: unknown): value is OpResult =>
    !!value &&
    typeof value === 'object' &&
    'journal' in value &&
    'changedPages' in value &&
    typeof (value as OpResult).revision === 'number' &&
    Array.isArray((value as OpResult).pages);
  if (looks(result)) return result;
  if (result && typeof result === 'object' && !ArrayBuffer.isView(result) && !(result instanceof ArrayBuffer))
    for (const value of Object.values(result as Record<string, unknown>)) if (looks(value)) return value;
  return undefined;
}

const pagesKey = (pages: PageInfo[]) => pages.map((page) => `${page.id}:${page.rotation}`).join(',');
function summary(op: OpResult): Summary {
  return {
    revision: op.revision,
    dirty: op.dirty,
    steps: op.journal.steps.length,
    position: op.journal.position,
    pages: pagesKey(op.pages),
    objects: (op as OpResult & { objects?: number }).objects,
  };
}
const sameSummary = (a: Summary, b: Summary) =>
  a.revision === b.revision &&
  a.dirty === b.dirty &&
  a.steps === b.steps &&
  a.position === b.position &&
  a.pages === b.pages &&
  (a.objects === undefined || b.objects === undefined || a.objects === b.objects);

/** Bytes held by the binary parts of a call's arguments. */
function binarySize(value: unknown, depth = 0): number {
  if (value instanceof ArrayBuffer) return value.byteLength;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  if (!value || typeof value !== 'object' || depth > 4) return 0;
  let total = 0;
  for (const item of Array.isArray(value) ? value : Object.values(value as Record<string, unknown>))
    total += binarySize(item, depth + 1);
  return total;
}

export function createEngineClient(options: EngineClientOptions = {}): GuardedEngineClient {
  const tickMs = options.tick ?? 500;
  /** Tests shorten every limit through the option, or in the real app through this one global. */
  const scale = () =>
    options.limitScale ?? (globalThis as { __garnetGuardScale?: number }).__garnetGuardScale ?? 1;
  const KEEP_SMALL = options.keepBytesUpTo ?? KEEP_SMALL_DEFAULT;
  const createWorker =
    options.createWorker ??
    (() => new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' }) as WorkerLike);
  const docs = new Map<string, Doc>();
  const pending = new Map<number, Pending>();
  const channels = new Set<Channel>();
  const listeners = new Set<(event: GuardEvent) => void>();
  let nextId = 1;
  let ticker: ReturnType<typeof setInterval> | undefined;

  const emit = (event: GuardEvent) => {
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        // A listener that fails must not stop the engine.
      }
    }
  };

  /** Looks at the workers only while something is waiting for one. */
  function watch() {
    if (ticker !== undefined) return;
    ticker = setInterval(look, tickMs);
  }
  function rest() {
    if (ticker === undefined || pending.size) return;
    for (const channel of channels) if (channel.calls.size) return;
    for (const doc of docs.values()) if (doc.scouts.length || doc.leftovers.length) return;
    clearInterval(ticker);
    ticker = undefined;
  }

  function settle(call: Pending, error: Error | null, value?: unknown) {
    if (!pending.delete(call.id)) return;
    call.doc.posted.delete(call.id);
    if (call.doc.running === call.id) call.doc.running = undefined;
    if (call.options?.signal && call.abort)
      call.options.signal.removeEventListener('abort', call.abort);
    if (error) call.reject(error);
    else call.resolve(value);
    if (call.doc.closing && !call.doc.posted.size) finishClose(call.doc);
    rest();
  }

  function finishClose(doc: Doc) {
    const done = doc.closing;
    doc.closing = undefined;
    discard(doc);
    done?.();
  }

  // ---- workers -----------------------------------------------------------------------------------------

  /** A worker that says when it is ready, or fails to within the limit for starting. */
  function startLine(): Line {
    const worker = createWorker();
    let resolveReady!: () => void, rejectReady!: (error: Error) => void;
    let readySettled = false;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    // Whoever waits for `ready` handles the failure; this keeps an unobserved one from being reported.
    ready.catch(() => undefined);
    const line: Line = {
      worker,
      ready,
      failReady: (error) => {
        if (readySettled) return;
        readySettled = true;
        clearTimeout(timer);
        rejectReady(error);
        worker.terminate();
      },
      onMessage: () => undefined,
      onError: () => undefined,
    };
    // Starting is not page work: its limit is not shortened with the others.
    const timer = setTimeout(
      () => line.failReady(new Error('PDF engine did not start within a minute.')),
      START_LIMIT,
    );
    worker.onmessage = (event) => {
      const data = event.data as WorkerMessage;
      if (data?.type === 'ready') {
        if (!readySettled) {
          readySettled = true;
          clearTimeout(timer);
          resolveReady();
        }
        return;
      }
      if (data) line.onMessage(data);
    };
    worker.onerror = (event) => {
      const message = event?.message || 'PDF engine worker failed.';
      if (!readySettled) line.failReady(new Error(message));
      else line.onError(message);
    };
    return line;
  }

  /** Makes `line` the document's own worker. */
  function adopt(doc: Doc, line: Line) {
    const generation = ++doc.generation;
    line.onMessage = (data) => {
      if (doc.generation === generation && !doc.closed) onMessage(doc, data);
    };
    line.onError = (message) => {
      if (doc.generation === generation && !doc.closed) fault(doc, message);
    };
    doc.line = line;
    doc.running = undefined;
    doc.silent = 0;
    doc.posted.clear();
    doc.memory = 0;
  }

  /** Ends the document's worker without a word to anyone who listens to it. */
  function endLine(line: Line, why: string) {
    line.onMessage = () => undefined;
    line.onError = () => undefined;
    line.failReady(new Error(why));
    line.worker.terminate();
  }

  function post(call: Pending) {
    const doc = call.doc;
    const generation = doc.generation;
    // A change is weighed as it is handed over: a page asked right after it sees it under way (see `dispatch`).
    if (isChange(call)) call.flips = flips(doc, call);
    doc.sending.set(call.id, generation);
    const arrived = () => {
      if (doc.sending.get(call.id) === generation) doc.sending.delete(call.id);
    };
    doc.line.ready.then(
      () => {
        arrived();
        if (!pending.has(call.id) || doc.generation !== generation || doc.closed) return;
        try {
          const transfers: Transferable[] = [];
          // The caller's bytes go to the worker as before; the guard asks the file again when it needs them.
          if (call.method === 'core.open' && !call.internal)
            transfers.push((call.args as OpenArgs).bytes);
          if (!call.internal) call.args = aliased(doc, call.pageId, call.args);
          const priority = placed(doc, call);
          call.posted = generation;
          doc.posted.add(call.id);
          doc.line.worker.postMessage(
            {
              type: 'call',
              id: call.id,
              method: call.method,
              args: call.args,
              priority,
              chance: call.chance,
              // The worker may start the history afresh for its memory only at a change guarded for it.
              checkpoint: !replayable(doc) || Boolean(call.flips),
            },
            transfers,
          );
        } catch (error) {
          settle(call, error instanceof Error ? error : new Error(String(error)));
        }
      },
      (error) => {
        arrived();
        // A worker that never started.
        if (!pending.has(call.id) || doc.generation !== generation) return;
        settle(call, error instanceof Error ? error : new Error(String(error)));
      },
    );
  }

  // ---- channels: workers the guard talks to itself ------------------------------------------------------

  function openChannel(): Channel {
    const line = startLine();
    const channel: Channel = { line, up: false, calls: new Map(), silent: 0, ended: false };
    line.ready.then(
      () => {
        channel.up = true;
      },
      () => undefined,
    );
    line.onMessage = (data) => {
      if (channel.ended || data.type === 'refresh') return;
      const entry = channel.calls.get(data.id);
      if (!entry) return;
      channel.silent = 0;
      if (data.type === 'started') {
        channel.running = data.id;
        entry.startedAt = performance.now();
        return;
      }
      if (data.type) return; // alive, page, progress: signs of life
      channel.calls.delete(data.id);
      if (channel.running === data.id) channel.running = undefined;
      if (data.ok) entry.resolve(data.result);
      else if (data.fatal) {
        // A trap inside WebAssembly: what the helper was running broke it, and it can do nothing more.
        entry.reject(broken(data.error || 'PDF engine failed.'));
        endChannel(channel, broken('PDF engine helper failed.'));
      } else entry.reject(pageNotShown(data.error) ?? new Error(data.error || 'PDF engine failed.'));
      rest();
    };
    line.onError = (message) => endChannel(channel, broken(message));
    channels.add(channel);
    watch();
    return channel;
  }

  function endChannel(channel: Channel, error: Error = new Error('PDF engine helper was stopped.')) {
    if (channel.ended) return;
    channel.ended = true;
    channels.delete(channel);
    endLine(channel.line, error.message);
    for (const entry of [...channel.calls.values()]) entry.reject(error);
    channel.calls.clear();
    rest();
  }

  /** One call on a channel. `limit` is the silence it is allowed, in milliseconds (already scaled). */
  function channelCall<T>(
    channel: Channel,
    method: string,
    args: unknown,
    limit: number,
    transfer: Transferable[] = [],
    chance?: Chance,
  ): Promise<{ result: T; ms: number }> {
    return new Promise((resolve, reject) => {
      if (channel.ended) return reject(new Error('PDF engine helper was stopped.'));
      const id = nextId++;
      const entry = {
        method,
        limit,
        startedAt: undefined as number | undefined,
        resolve: (result: unknown) =>
          resolve({ result: result as T, ms: performance.now() - (entry.startedAt ?? performance.now()) }),
        reject,
      };
      channel.calls.set(id, entry);
      watch();
      channel.line.ready.then(
        () => {
          if (channel.ended || !channel.calls.has(id)) return;
          try {
            // A worker that is being made the same document again never starts its history afresh for its memory:
            // the document it copies did not (it can still be made again).
            channel.line.worker.postMessage(
              { type: 'call', id, method, args, priority: 0, chance, checkpoint: false },
              transfer,
            );
          } catch (error) {
            channel.calls.delete(id);
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        },
        (error) => {
          channel.calls.delete(id);
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
  }

  // ---- what results teach ------------------------------------------------------------------------------

  const pageOf = (doc: Doc, pageId: PageId | undefined) =>
    pageId === undefined ? undefined : doc.pages.find((page) => page.id === pageId);

  /** A drawing of a page finished: remember how large it was and how long it took. */
  function drawn(doc: Doc, pageId: PageId, pixels: number, ms: number) {
    if (!(pixels > 0)) return;
    const known = doc.evidence.get(pageId);
    // The largest drawing says most about larger ones; of two equal ones the slower counts.
    if (!known || pixels > known.megapixels || (pixels === known.megapixels && ms > known.ms))
      doc.evidence.set(pageId, { megapixels: pixels, ms: Math.max(ms, 1) });
    doc.suspect.delete(pageId);
    release(doc);
  }

  /** Whether a drawing of this size is known to finish in good time, from one that did. */
  function knownSafe(doc: Doc, pageId: PageId, pixels: number): boolean {
    const known = doc.evidence.get(pageId);
    if (!known) return false;
    const allowed = (DRAW_LIMIT + pixels * DRAW_LIMIT_PER_MEGAPIXEL) * scale();
    return predicted(known, pixels) <= allowed / 4;
  }

  /**
   * Once every page has been drawn safely the guard keeps no copy of a large document and no helper. The bytes
   * a document without a file was opened from (restored, or made from other documents) stay: they are the only
   * way to make it again if its worker ever has to be ended (a call can still get stuck, or the engine break,
   * on a page that draws well). A document with a file keeps its bytes only when they are small.
   */
  function release(doc: Doc) {
    if (!doc.pages.length || !doc.pages.every((page) => doc.evidence.has(page.id) || doc.blocked.has(page.id)))
      return;
    if (doc.copy && doc.copy.bytes.byteLength > KEEP_SMALL) doc.copy = undefined;
    for (const scout of [...doc.scouts]) if (!scout.busy) endScout(doc, scout);
  }

  /** Remembers what results say about the document, and every change, so that it can be made again. */
  function learn(doc: Doc, call: Pending, result: unknown) {
    const { method } = call;
    // A password that was refused leaves the worker as it was.
    if (WORKER_STATE.has(method) && !call.internal && (method !== 'security.checkOwnerPassword' || result === true))
      doc.workerState.push({ method, args: call.args });
    if (method === 'core.beginTransaction') {
      doc.transaction = true;
      if (!call.internal) {
        doc.transactionStart = doc.log.length;
        record(doc, { method, args: call.args, chance: call.chance, label: '' });
      }
      return;
    }
    const op = opResultOf(result);
    const stepsBefore = doc.historySteps;
    if (method === 'core.endTransaction' || method === 'core.abortTransaction') {
      doc.transaction = false;
      doc.transactionStart = undefined;
    }
    if ((method === 'core.save' || method === 'core.snapshot') && result && typeof result === 'object') {
      const saved = result as { revision?: number };
      if (saved.revision === doc.revision) doc.pagesAt.set(doc.revision, doc.pages.map((page) => page.id));
      if (method === 'core.save' && saved.revision === doc.revision && !call.internal) {
        // The password that opens what this save wrote, as core.markSaved learns it once the save is marked.
        const encryption = (call.args as { encryption?: { mode: string; userPassword?: string } }).encryption;
        let password: string | undefined;
        if (encryption?.mode === 'set') password = encryption.userPassword ?? '';
        else if (encryption?.mode === 'remove') password = '';
        doc.saves.set(doc.revision, password);
      }
    }
    if (!op) return;
    // Results inside an unfinished change describe a state that may still be abandoned.
    if (!doc.transaction) {
      const before = doc.revision;
      doc.revision = op.revision;
      doc.dirty = op.dirty;
      doc.pages = op.pages;
      doc.historySteps = op.journal.steps.length;
      if (op.revision !== before) {
        if (op.changedPages === 'all') doc.allChangedAt = op.revision;
        else for (const id of op.changedPages) doc.changedAt.set(id, op.revision);
        // A remembered page that was deleted stays remembered: Undo can bring it back, under the same id.
      }
    } else if (op.changedPages === 'all') doc.allChangedAt = doc.revision + 1;
    else for (const id of op.changedPages) doc.changedAt.set(id, doc.revision + 1);
    if (READS.has(method) || call.internal) return;
    if (method === 'core.markSaved') {
      // The file on disk now holds this revision, written with other object numbers than the document has.
      doc.diskOriginal = false;
      const marked = call.args as { revision?: number; encryption?: { mode: string; userPassword?: string } };
      doc.savedRevision = marked.revision ?? op.revision;
      if (marked.encryption?.mode === 'set') doc.savedPassword = marked.encryption.userPassword ?? '';
      else if (marked.encryption?.mode === 'remove') doc.savedPassword = '';
    }
    // History that was cleared means the document was rebuilt from its own bytes: other object numbers.
    if (op.historyDropped || method === 'core.clearHistory') {
      doc.sameIds = false;
      // Only the worker holds the changes now. They stay in the list by name, with what follows (see `record`):
      // a document that has to come back from older bytes names them as not made again.
      for (const kept of doc.log) kept.args = undefined;
      doc.logBytes = 0;
      doc.transactionStart = undefined;
      if (method === 'core.clearHistory') return;
    }
    // In plain words: the name the change has in the History list, when it made a step there.
    const steps = op.journal.steps;
    const label = doc.transaction
      ? ''
      : steps.length > stepsBefore && op.journal.position === steps.length
        ? steps[steps.length - 1]
        : changeName(method);
    record(doc, { method, args: call.args, chance: call.chance, label, after: doc.transaction ? undefined : summary(op) });
  }

  function record(doc: Doc, entry: Logged) {
    if (!doc.sameIds) {
      // Nothing to make it again from: the name is kept, for a reopen from older bytes to say what it left out.
      doc.log.push({ ...entry, args: undefined });
      return;
    }
    doc.log.push(entry);
    if (!doc.logOK) {
      entry.args = undefined;
      return;
    }
    doc.logBytes += binarySize(entry.args);
    if (doc.logBytes > LOG_BYTES) {
      // Too much to hold on to: the changes stay in the list by name, a helper watches over new pages.
      doc.logOK = false;
      for (const kept of doc.log) kept.args = undefined;
    }
  }

  /** Changes of the user in the log (not the steps that only frame them). */
  const changesIn = (entries: Logged[]) =>
    entries.filter((entry) => entry.label && !/^core\.(markSaved|beginTransaction)$/.test(entry.method));

  /**
   * An edit box that was open when the document came back as another copy (see `cameBack`) still names the
   * revision it was opened at. Its page is the same page when nothing changed it between that revision and the
   * copy, and nothing has since: the box then belongs to the document as it is now, and its change is taken
   * as made against the present revision. The user does not have to type it again.
   */
  function aliased(doc: Doc, pageId: PageId | undefined, args: unknown): unknown {
    const expected = (args as { expectedRevision?: unknown } | undefined)?.expectedRevision;
    if (!doc.cameBack || pageId === undefined || typeof expected !== 'number') return args;
    if (expected > doc.cameBack.from || expected === doc.revision) return args;
    const since = Math.min(expected, doc.cameBack.source);
    if (!unchangedSince(doc, pageId, since)) return args;
    return { ...(args as object), expectedRevision: doc.revision };
  }

  /** The document can be made again exactly: its file is there, and so is every change with its arguments. */
  const replayable = (doc: Doc) =>
    doc.sameIds &&
    doc.logOK &&
    !doc.noHandover &&
    (doc.original !== undefined || (doc.source !== undefined && doc.diskOriginal));

  /**
   * Whether a change can leave a document that can be made again unable to be: the first save over a file whose
   * bytes are not kept here, history that is cleared or grows past what the worker keeps (HISTORY_STEPS), any
   * change once the worker's memory is past its limit (MEMORY_CHECKPOINT: the worker starts the history afresh
   * for it only at such a change, see `post`), or arguments past what is held (LOG_BYTES).
   */
  function flips(doc: Doc, call: Pending): boolean {
    if (!replayable(doc)) return false;
    if (doc.memory > MEMORY_CHECKPOINT) return true;
    if (call.method === 'core.markSaved') return doc.original === undefined;
    if (call.method === 'core.clearHistory') return true;
    return doc.historySteps >= HISTORY_STEPS || doc.logBytes + binarySize(call.args) > LOG_BYTES;
  }
  /** A change that can leave the document unable to be made again is under way (see `placed`). */
  const flipping = (doc: Doc) =>
    [...doc.posted, ...doc.sending.keys()].some((id) => pending.get(id)?.flips);
  /** A call that changes the document (as the guard counts them: not a read, not state kept beside it). */
  const isChange = (call: Pending) =>
    !call.internal &&
    !READS.has(call.method) &&
    !WORKER_STATE.has(call.method) &&
    call.method !== 'core.open' &&
    call.method !== 'core.close';
  /** Calls that run a page's content, which can get stuck on it (see `dispatch`). */
  const runsContent = (call: Pending) =>
    !call.internal && (DRAWS.has(call.method) || WALKS.has(call.method) || PAGE_READS.has(call.method));

  /**
   * The priority a call is sent with. A change that can leave the document unable to be made again (see `flips`)
   * goes behind every drawing and read of a page that waits in the worker: those run while the document can
   * still be made again. What is asked of a page while the change is under way goes past a helper first (see
   * `dispatch`), and the changes asked after it stay behind it, in order.
   */
  function placed(doc: Doc, call: Pending): number {
    let priority = call.options?.priority ?? 0;
    if (isChange(call)) {
      for (const id of doc.posted) {
        const other = pending.get(id);
        if (other?.flips) priority = Math.min(priority, other.sentPriority ?? priority);
      }
      call.flips ||= flips(doc, call);
      if (call.flips)
        for (const id of doc.posted) {
          const other = pending.get(id);
          if (other && runsContent(other)) priority = Math.min(priority, other.sentPriority ?? 0);
        }
    }
    call.sentPriority = priority;
    return priority;
  }

  /** A reopen from the file alone would cost the user something. */
  function toLose(doc: Doc): boolean {
    if (doc.log.length || doc.dirty || doc.transaction || doc.historySteps) return true;
    for (const id of [...doc.posted, ...doc.sending.keys()]) {
      const call = pending.get(id);
      if (call && !call.internal && !READS.has(call.method) && !WORKER_STATE.has(call.method)) return true;
    }
    return false;
  }

  function onMessage(doc: Doc, data: Exclude<WorkerMessage, { type: 'ready' }>) {
    doc.silent = 0;
    if (data.type === 'refresh') {
      if (data.docId === doc.docId) void refresh(doc);
      return;
    }
    const call = pending.get(data.id);
    if (!call || call.doc !== doc) return;
    if (data.type === 'started') {
      doc.running = call.id;
      call.startedAt = performance.now();
      return;
    }
    if (data.type === 'alive') return;
    if (data.type === 'page') {
      call.lastPage = data.pageId;
      return;
    }
    if (data.type === 'progress') {
      call.options?.onProgress?.(data.data);
      return;
    }
    if (data.ok) {
      if (typeof data.memory === 'number') doc.memory = data.memory;
      finished(doc, call);
      learn(doc, call, data.result);
      if (data.skipped?.length && !call.internal)
        emit({ type: 'skipped', docId: doc.docId, method: call.method, pages: data.skipped });
      settle(call, null, data.result);
      grown(doc);
      return;
    }
    if (call.method === 'core.endTransaction' || call.method === 'core.abortTransaction') {
      doc.transaction = false;
      doc.transactionStart = undefined;
    }
    if (data.fatal) {
      // The worker's memory cannot be trusted any more: same cure as for a stuck call.
      restart(doc, call, data.error || 'PDF engine failed.');
      return;
    }
    // A change that failed is part of the document's story too (see Logged.failed).
    if (!call.internal && !READS.has(call.method) && !WORKER_STATE.has(call.method) && call.method !== 'core.open')
      record(doc, { method: call.method, args: call.args, chance: call.chance, label: '', failed: true });
    settle(call, pageNotShown(data.error) ?? new Error(data.error || 'PDF engine failed.'));
  }

  /**
   * A call came back: what its time says about the page and about the document's pace. A read that finished in
   * the worker it was left to counts too: it was slow, not stuck, and the next read as slow is waited for
   * instead of being handed over again (each handover opens the document once more).
   */
  function finished(doc: Doc, call: Pending) {
    if (call.startedAt === undefined) return;
    const ms = performance.now() - call.startedAt;
    if (READS.has(call.method)) doc.slowest = Math.max(doc.slowest, ms);
    if (DRAWS.has(call.method) && call.pageId !== undefined)
      drawn(doc, call.pageId, megapixels(call.args, pageOf(doc, call.pageId)), ms);
    const kind = PAGE_READS.get(call.method);
    if (kind && call.pageId !== undefined) readThrough(doc, call.pageId, kind);
    else if (kind && READS_EVERY_PAGE.has(call.method))
      for (const page of doc.pages) if (!doc.blocked.has(page.id)) readThrough(doc, page.id, kind);
  }

  /** A read of a page finished: the page gets through that kind of read. */
  function readThrough(doc: Doc, pageId: PageId, kind: string) {
    const kinds = doc.read.get(pageId);
    if (kinds) kinds.add(kind);
    else doc.read.set(pageId, new Set([kind]));
  }
  const readsThrough = (doc: Doc, pageId: PageId, kind: string) => doc.read.get(pageId)?.has(kind) ?? false;

  /** The document's state changed without a call (the worker read the rest of a large file and repaired it). */
  async function refresh(doc: Doc) {
    try {
      const op = await request<OpResult>(doc, 'core.history', { docId: doc.docId });
      if (doc.closed) return;
      emit({
        type: 'refreshed',
        docId: doc.docId,
        pages: op.pages,
        pageCount: op.pageCount,
        dirty: op.dirty,
        revision: op.revision,
      });
    } catch {
      // The next result tells the app.
    }
  }

  /** New pages of a document that has a remembered page: a copy of that page is remembered too. */
  function grown(doc: Doc) {
    if (!doc.blocked.size || doc.restarting || doc.closed) return;
    const fresh = doc.pages.filter(
      (page) => !doc.knownPages.has(page.id) && !doc.blocked.has(page.id),
    );
    for (const page of doc.pages) doc.knownPages.add(page.id);
    if (!fresh.length) return;
    request<PageId[]>(doc, 'core.blockedLike', { docId: doc.docId }).then(
      (alike) => {
        const added = alike.filter((id) => !doc.blocked.has(id));
        if (!added.length || doc.closed) return;
        for (const id of added) doc.blocked.add(id);
        tellBlocked(doc);
        emit({ type: 'blocked', docId: doc.docId, pages: [...doc.blocked] });
      },
      () => undefined,
    );
  }

  // ---- limits ------------------------------------------------------------------------------------------

  /** The longest silence the document's worker is allowed right now, in milliseconds. */
  function limit(doc: Doc): number {
    const call = doc.running !== undefined ? pending.get(doc.running) : undefined;
    if (!call) return START_LIMIT * scale();
    return callLimit(doc, call);
  }
  function callLimit(doc: Doc, call: Pending): number {
    const pageId = call.pageId ?? call.lastPage;
    return (
      stuckLimit(call.method, call.args, {
        page: pageOf(doc, pageId),
        bytes: doc.bytes,
        patience: pageId === undefined ? 1 : (doc.patience.get(pageId) ?? 1),
        evidence: pageId === undefined ? undefined : doc.evidence.get(pageId),
      }) * scale()
    );
  }
  /** When a read is left to finish in the background: later in a document whose pages are all slow. */
  const handoverAfter = (doc: Doc) =>
    Math.min(Math.max(HANDOVER_AFTER * scale(), 2 * doc.slowest), 30_000 * Math.max(scale(), 1));

  /**
   * Whether anything waits behind a slow read that a fresh worker would serve sooner: a change, or a call about
   * anything but the slow read's page. Nobody waits for a fresh worker otherwise, and the worker that is slow on
   * a page is the one that will draw that page fastest next time (a fresh one starts cold).
   */
  function waitsBehind(doc: Doc, slow: Pending): boolean {
    const page = slow.pageId ?? slow.lastPage;
    for (const id of doc.posted) {
      const call = id === slow.id ? undefined : pending.get(id);
      if (!call) continue;
      if (!READS.has(call.method) || call.pageId === undefined || call.pageId !== page) return true;
    }
    return false;
  }

  function look() {
    for (const doc of [...docs.values()]) {
      if (doc.closed) continue;
      // Helpers first: they are looked at whether or not the document's own worker has work.
      for (const left of [...doc.leftovers]) {
        left.silent++;
        if (left.silent * tickMs >= callLimit(doc, left.call)) giveUpLeftover(doc, left);
      }
      for (const scout of [...doc.scouts]) {
        if (scout.busy) scout.idle = 0;
        else if (++scout.idle * tickMs >= SCOUT_IDLE) endScout(doc, scout);
      }
      if (doc.lost || !doc.posted.size) continue;
      doc.silent++;
      const silence = doc.silent * tickMs;
      if (doc.closing && silence >= CLOSE_GRACE) {
        finishClose(doc);
        continue;
      }
      const running = doc.running !== undefined ? pending.get(doc.running) : undefined;
      if (silence < limit(doc)) {
        if (
          running &&
          doc.opened &&
          !doc.restarting &&
          !doc.handover &&
          !running.internal &&
          READS.has(running.method) &&
          silence >= handoverAfter(doc) &&
          waitsBehind(doc, running) &&
          replayable(doc)
        )
          doc.handover = handOver(doc, running).finally(() => {
            doc.handover = undefined;
          });
        continue;
      }
      if (!doc.opened) {
        // A file that never finishes opening is refused; there is nothing to reopen.
        for (const call of [...pending.values()])
          if (call.doc === doc) settle(call, new EngineRestartedError(OPEN_STUCK_TEXT));
        discard(doc);
        continue;
      }
      restart(doc, running, null);
    }
    for (const channel of [...channels]) {
      if (!channel.calls.size || !channel.up) continue;
      channel.silent++;
      const entry = channel.running !== undefined ? channel.calls.get(channel.running) : undefined;
      if (channel.silent * tickMs >= (entry?.limit ?? START_LIMIT * scale()))
        endChannel(channel, new Error('STUCK'));
    }
    rest();
  }

  /** A worker that reported an error of its own (not a call's). */
  function fault(doc: Doc, message: string) {
    const call = doc.running !== undefined ? pending.get(doc.running) : undefined;
    if (!doc.opened) {
      for (const waiting of [...pending.values()])
        if (waiting.doc === doc) settle(waiting, new Error(message));
      discard(doc);
      return;
    }
    restart(doc, call, message);
  }

  /** Ends a document for good: no worker, nothing waiting. */
  function discard(doc: Doc) {
    if (doc.closed) return;
    doc.closed = true;
    doc.generation++;
    endLine(doc.line, CLOSED);
    for (const scout of [...doc.scouts]) endScout(doc, scout);
    for (const left of doc.leftovers) {
      endLine(left.line, CLOSED);
      left.end();
    }
    for (const channel of [...doc.preparing]) endChannel(channel);
    doc.leftovers = [];
    doc.original = undefined;
    doc.copy = undefined;
    doc.log = [];
    if (docs.get(doc.docId) === doc) docs.delete(doc.docId);
    for (const call of [...pending.values()]) if (call.doc === doc) settle(call, cancelled());
  }

  // ---- where a document's bytes come from ---------------------------------------------------------------

  /** The bytes the document was opened from, when they can still be had. */
  async function originalBytes(doc: Doc): Promise<ArrayBuffer | undefined> {
    if (doc.original) return doc.original.slice(0);
    if (!doc.source || !doc.diskOriginal) return undefined;
    try {
      const read = await doc.source();
      if (read.revision !== null) {
        doc.diskOriginal = false;
        return undefined;
      }
      return read.bytes;
    } catch {
      doc.diskOriginal = false;
      return undefined;
    }
  }

  /** Whether a page is the same in the document now as it was at `revision`. */
  function unchangedSince(doc: Doc, pageId: PageId, revision: number): boolean {
    return (doc.changedAt.get(pageId) ?? 0) <= revision && doc.allChangedAt <= revision;
  }

  /**
   * A new worker that holds exactly what the document's worker holds: the same file, opened the same way, and
   * every change made again in order, each compared with what it gave the first time. `'no file'`: the bytes
   * the document was opened from cannot be had; `'different'`: a change did not come out the same.
   */
  async function twin(doc: Doc): Promise<Channel | 'no file' | 'different'> {
    const bytes = await originalBytes(doc);
    if (!bytes) return 'no file';
    if (doc.closed) return 'no file';
    const channel = openChannel();
    doc.preparing.add(channel);
    const other = stuckLimit('', undefined, {}) * scale();
    try {
      const { result: info } = await channelCall<EngineOps['core.open']['result']>(
        channel,
        'core.open',
        { ...doc.open, bytes, docId: doc.docId },
        stuckLimit('core.open', undefined, { bytes: doc.bytes }) * scale(),
        [bytes],
      );
      // The same file opens to the same pages under the same ids.
      if (info.pages.map((page) => page.id).join() !== doc.openPages.join()) throw new Error('NOT_THE_SAME');
      for (const state of [...doc.workerState])
        await channelCall(channel, state.method, state.args, other).catch(() => undefined);
      for (const entry of [...doc.log]) {
        if (entry.failed) {
          await channelCall(channel, entry.method, entry.args, other, [], entry.chance).catch(() => undefined);
          if (channel.ended) throw new Error('NOT_THE_SAME');
          continue;
        }
        const { result } = await channelCall<unknown>(channel, entry.method, entry.args, other, [], entry.chance);
        const op = opResultOf(result);
        if (entry.after && (!op || !sameSummary(entry.after, summary(op)))) throw new Error('NOT_THE_SAME');
      }
      if (doc.blocked.size)
        await channelCall(channel, 'core.setBlockedPages', { docId: doc.docId, pageIds: [...doc.blocked] }, other);
      return channel;
    } catch {
      endChannel(channel);
      return 'different';
    } finally {
      doc.preparing.delete(channel);
    }
  }

  /** Turns a prepared channel into the document's own worker. */
  function promote(doc: Doc, channel: Channel) {
    channels.delete(channel);
    channel.ended = true; // its calls are over; the worker lives on as the document's
    adopt(doc, channel.line);
  }

  /**
   * A read has been silent for a while. The worker it runs in is left to finish it, and the document gets a
   * fresh worker that holds the same document. Nothing is given up here: when the fresh worker cannot be
   * made, everything stays as it is and the read simply goes on.
   */
  async function handOver(doc: Doc, slow: Pending) {
    const generation = doc.generation;
    const still = () =>
      !doc.closed && !doc.closing && !doc.restarting && doc.generation === generation && pending.has(slow.id) && doc.running === slow.id;
    const made = await twin(doc);
    if (typeof made === 'string') {
      // Not the same document: not tried again. The read goes on where it is, and the limits still apply.
      if (made === 'different') doc.noHandover = true;
      return;
    }
    if (!still()) {
      endChannel(made);
      return;
    }
    const old = doc.line;
    const moved = [...doc.posted]
      .filter((id) => id !== slow.id)
      .sort((a, b) => a - b)
      .map((id) => pending.get(id)!)
      .filter(Boolean);
    let end!: () => void;
    const over = new Promise<void>((resolve) => {
      end = resolve;
    });
    const forgot = moved.map((call) => call.id);
    const left: Leftover = { line: old, call: slow, revision: doc.revision, held: held(doc), silent: doc.silent, over, end, forgot };
    doc.leftovers.push(left);
    // A page that kept the document waiting once is drawn, or read, by a helper first from now on.
    if ((DRAWS.has(slow.method) || PAGE_READS.has(slow.method)) && slow.pageId !== undefined)
      doc.suspect.add(slow.pageId);
    old.onMessage = (data) => onLeftoverMessage(doc, left, data);
    // `held` was taken with the document as the old worker has it: what waited behind the slow read goes to
    // the new worker only, and counts as soon as it is done there.
    old.onError = () => giveUpLeftover(doc, left, true);
    // What was waiting behind the slow read in the old worker is taken back and asked of the new one.
    // It goes the same way as anything asked from now on: the window asks for a page, its text and its links
    // together, and often for its thumbnail as well, so the same page is usually waiting again right behind
    // the slow read. Handed to the fresh worker as it stood, that drawing stuck the fresh worker too, and a
    // change made meanwhile waited until the page was given up on. A helper meets the page first (`dispatch`).
    for (const call of moved) old.worker.postMessage({ type: 'cancel', id: call.id });
    promote(doc, made);
    for (const call of moved) {
      call.posted = 0;
      dispatch(doc, call);
    }
    emit({
      type: 'restarted',
      docId: doc.docId,
      pages: doc.pages,
      pageCount: doc.pages.length,
      dirty: doc.dirty,
      revision: doc.revision,
      identical: true,
      undoLost: false,
      notApplied: [],
      method: slow.method,
      pageId: slow.pageId ?? slow.lastPage,
    });
  }

  function dropLeftover(doc: Doc, left: Leftover) {
    doc.leftovers = doc.leftovers.filter((other) => other !== left);
    endLine(left.line, 'The read it was finishing is over.');
    left.end();
    rest();
  }

  function onLeftoverMessage(doc: Doc, left: Leftover, data: Exclude<WorkerMessage, { type: 'ready' }>) {
    if (data.type === 'refresh' || data.id !== left.call.id) return;
    const call = left.call;
    left.silent = 0;
    if (data.type === 'started' || data.type === 'alive') return;
    if (data.type === 'page') {
      call.lastPage = data.pageId;
      return;
    }
    if (data.type === 'progress') {
      call.options?.onProgress?.(data.data);
      return;
    }
    if (data.ok && pending.has(call.id) && takeBack(doc, left)) {
      if (typeof data.memory === 'number') doc.memory = data.memory;
      finished(doc, call);
      learn(doc, call, data.result);
      if (data.skipped?.length)
        emit({ type: 'skipped', docId: doc.docId, method: call.method, pages: data.skipped });
      settle(call, null, data.result);
      return;
    }
    dropLeftover(doc, left);
    if (!pending.has(call.id)) return closeBitmap(data.ok ? data.result : undefined);
    if (data.ok) finished(doc, call);
    // The answer is the right one while the document is as it was when the worker was left behind.
    if (doc.revision === left.revision && !doc.restarting) {
      if (data.ok) {
        if (data.skipped?.length)
          emit({ type: 'skipped', docId: doc.docId, method: call.method, pages: data.skipped });
        settle(call, null, data.result);
      } else settle(call, pageNotShown(data.error) ?? new Error(data.error || 'PDF engine failed.'));
      return;
    }
    closeBitmap(data.ok ? data.result : undefined);
    again(doc, call);
  }
  function closeBitmap(result: unknown) {
    const bitmap = (result as { bitmap?: { close?: () => void } } | undefined)?.bitmap;
    bitmap?.close?.();
  }

  /** What a worker of the document holds besides its revision: the changes made, and the state it was given. */
  const held = (doc: Doc) => `${doc.log.length}:${doc.workerState.length}`;

  /**
   * A worker that finished the read it was left to holds the same document as the fresh one when nothing was
   * done since: same revision, same changes, same state. When the fresh worker has nothing to do either, it is
   * let go and the other is the document's own again: that one has read what the slow page needs, and draws the
   * page at its next size in a moment, where a fresh worker would take as long as the first time.
   */
  function takeBack(doc: Doc, left: Leftover): boolean {
    if (doc.restarting || doc.closing || doc.handover || doc.preparing.size || doc.posted.size) return false;
    if (doc.leftovers.length !== 1 || doc.revision !== left.revision || held(doc) !== left.held) return false;
    // A call taken from this worker is still without its answer (it waits for a helper to meet its page first):
    // were this worker the document's again, its late CANCELLED for that call would be taken for the answer,
    // and the page would stay on "Loading". The worker is let go instead; the fresh one carries on.
    if (left.forgot.some((id) => pending.has(id))) return false;
    const fresh = doc.line;
    doc.leftovers = [];
    left.end();
    adopt(doc, left.line);
    endLine(fresh, 'The worker that finished the slow read holds the same document.');
    // Pages given up on while it was busy were told to the fresh worker only.
    if (doc.blocked.size) tellBlocked(doc);
    return true;
  }

  /** A call is asked of the document's worker once more (or waits with the others while it is reopened). */
  function again(doc: Doc, call: Pending) {
    call.posted = 0;
    call.startedAt = undefined;
    if (doc.restarting) doc.waiting.push(call);
    else dispatch(doc, call);
  }

  /** The read that was left to finish never did: its page is remembered and the worker ended. */
  function giveUpLeftover(doc: Doc, left: Leftover, failed = false) {
    dropLeftover(doc, left);
    const call = left.call;
    if (!pending.has(call.id)) return;
    const pageId = call.pageId ?? call.lastPage;
    const newly = !failed && block(doc, pageId);
    const resend =
      newly && call.pageId === undefined && SENT_AGAIN.has(call.method) && !call.cancelled &&
      (call.resent = (call.resent ?? 0) + 1) <= MAX_RESENT;
    if (resend) again(doc, call);
    else
      settle(
        call,
        pageId !== undefined && !failed
          ? new PageNotShownError('too-complex', pageId)
          : new EngineRestartedError(failed ? STOPPED_BY_FAULT : STOPPED_TEXT),
      );
  }

  /** Remembers a page as too complex. True when it was not remembered before. */
  function block(doc: Doc, pageId: PageId | undefined): boolean {
    if (pageId === undefined || doc.blocked.has(pageId) || !doc.pages.some((page) => page.id === pageId))
      return false;
    doc.blocked.add(pageId);
    doc.suspect.add(pageId);
    for (const page of doc.pages) doc.knownPages.add(page.id);
    if (!doc.restarting && !doc.closed) tellBlocked(doc);
    emit({ type: 'blocked', docId: doc.docId, pages: [...doc.blocked] });
    return true;
  }

  /**
   * Tells the document's worker which pages it must not run. Ahead of everything it has waiting: a job over many
   * pages that a helper has just checked must find the page it got stuck on already left out.
   */
  function tellBlocked(doc: Doc) {
    void request(doc, 'core.setBlockedPages', { docId: doc.docId, pageIds: [...doc.blocked] }, FIRST).catch(
      () => undefined,
    );
  }

  // ---- helpers that draw a page nobody has drawn yet -----------------------------------------------------

  function endScout(doc: Doc, scout: Scout) {
    doc.scouts = doc.scouts.filter((other) => other !== scout);
    endChannel(scout.channel);
  }

  /** Bytes in which `pageId` is as it is in the document now, with the page order of those bytes. */
  async function bytesWith(
    doc: Doc,
    pageId: PageId,
  ): Promise<
    | { bytes: ArrayBuffer; revision: number; pages: PageId[]; password?: string; transfer: boolean; opened?: boolean }
    | undefined
  > {
    const has = (pages: PageId[], revision: number) => pages.includes(pageId) && unchangedSince(doc, pageId, revision);
    if (doc.copy && has(doc.copy.pages, doc.copy.revision))
      return { bytes: doc.copy.bytes, revision: doc.copy.revision, pages: doc.copy.pages, transfer: false };
    if (doc.original && has(doc.openPages, 0))
      return { bytes: doc.original, revision: 0, pages: doc.openPages, password: doc.open.password, transfer: false, opened: true };
    if (doc.source) {
      const saved = doc.savedRevision === undefined ? undefined : doc.pagesAt.get(doc.savedRevision);
      const usable = doc.diskOriginal ? has(doc.openPages, 0) : saved !== undefined && has(saved, doc.savedRevision!);
      if (usable) {
        try {
          const read = await doc.source();
          if (read.revision === null && doc.diskOriginal)
            return { bytes: read.bytes, revision: 0, pages: doc.openPages, password: doc.open.password, transfer: true, opened: true };
          if (read.revision !== null && read.revision === doc.savedRevision && saved)
            return { bytes: read.bytes, revision: read.revision, pages: saved, password: savedFilePassword(doc), transfer: true };
        } catch {
          // The file changed under us: a copy from the worker is taken instead.
        }
      }
    }
    // The page was changed, or is new, since anything there is: the worker hands over a copy of the document.
    if (doc.restarting || doc.closed) return undefined;
    try {
      const copy = await request<EngineOps['core.snapshot']['result'] & { state?: RestoreState }>(
        doc,
        'core.snapshot',
        { docId: doc.docId },
      );
      const pages = doc.pagesAt.get(copy.revision);
      if (!pages || !pages.includes(pageId)) return undefined;
      doc.copy = { bytes: copy.bytes, revision: copy.revision, pages, state: copy.state };
      return { bytes: copy.bytes, revision: copy.revision, pages, transfer: false };
    } catch {
      return undefined;
    }
  }

  /** What opens the file a save has written: the password it was saved with, else the one the document was opened with. */
  const savedFilePassword = (doc: Doc) =>
    doc.savedPassword === undefined ? doc.open.password : doc.savedPassword || undefined;

  /** A helper whose copy of the document has `pageId` as it is now. */
  async function scoutFor(doc: Doc, pageId: PageId): Promise<Scout | undefined> {
    const fits = (scout: Scout) => scout.pages.includes(pageId) && unchangedSince(doc, pageId, scout.revision);
    const free = doc.scouts.find((scout) => fits(scout) && !scout.busy);
    if (free) return free;
    if (doc.scouts.length >= MAX_SCOUTS) return doc.scouts.find(fits);
    const from = await bytesWith(doc, pageId);
    if (!from || doc.closed) return undefined;
    const channel = openChannel();
    const scout: Scout = {
      channel,
      docId: `${doc.docId}-helper-${nextId++}`,
      revision: from.revision,
      pages: from.pages,
      chain: Promise.resolve(),
      busy: 0,
      idle: 0,
    };
    doc.scouts.push(scout);
    const bytes = from.transfer ? from.bytes : from.bytes.slice(0);
    scout.busy++;
    scout.chain = channelCall(
      channel,
      'core.open',
      // Only the file as it was opened can be a picture; every copy made since is a PDF.
      { bytes, password: from.password, mime: from.opened ? doc.open.mime : undefined, docId: scout.docId, helper: true },
      stuckLimit('core.open', undefined, { bytes: bytes.byteLength }) * scale(),
      [bytes],
    )
      .catch(() => endScout(doc, scout))
      .finally(() => {
        scout.busy--;
      });
    return scout;
  }

  /**
   * Has a helper draw a page that nobody has drawn yet: small first, then as large as asked when the small
   * drawing does not promise that the large one finishes in good time. The page ends up with evidence, or
   * remembered as too complex. The document's own worker is not involved.
   */
  function vouch(doc: Doc, pageId: PageId, pixels: number): Promise<void> {
    const key = `draw:${pageId}`;
    const running = doc.vouching.get(key);
    if (running) return running.then(() => (knownSafe(doc, pageId, pixels) || doc.blocked.has(pageId) ? undefined : vouch(doc, pageId, pixels)));
    const work = (async () => {
      // A worker that was left to finish a drawing of this very page has a head start: its verdict comes first
      // (the page drawn, with its time, or given up on), rather than a second worker running the same page.
      const drawing = doc.leftovers.find((left) => DRAWS.has(left.call.method) && left.call.pageId === pageId);
      if (drawing) {
        await drawing.over;
        if (doc.closed || doc.blocked.has(pageId) || knownSafe(doc, pageId, pixels)) return;
      }
      const info = pageOf(doc, pageId);
      const sizes = pixels > PROBE_MEGAPIXELS * 2 ? [PROBE_MEGAPIXELS, pixels] : [pixels];
      for (const size of sizes) {
        if (size === pixels && size !== sizes[0] && knownSafe(doc, pageId, pixels)) break;
        const scout = await scoutFor(doc, pageId);
        if (!scout || !info || doc.closed) return; // nothing to draw it with: the limits still watch over it
        const index = scout.pages.indexOf(pageId);
        const factor = Math.sqrt((size * 1e6) / Math.max(1, info.width * info.height));
        const allowed =
          stuckLimit('core.render', { scale: factor }, {
            page: info,
            patience: doc.patience.get(pageId) ?? 1,
            evidence: doc.evidence.get(pageId),
          }) * scale();
        scout.busy++;
        const job = scout.chain.then(() =>
          channelCall<{ bitmap?: { close?: () => void } }>(
            scout.channel,
            'core.render',
            { docId: scout.docId, pageId: index + 1, scale: factor, cache: false },
            allowed,
          ),
        );
        scout.chain = job.catch(() => undefined);
        try {
          const done = await job;
          done.result?.bitmap?.close?.();
          drawn(doc, pageId, size, done.ms);
        } catch (error) {
          if (metTrouble(error)) {
            // The helper was ended with the page still drawing, or the page broke it.
            doc.scouts = doc.scouts.filter((other) => other !== scout);
            block(doc, pageId);
            return;
          }
          // The page cannot be drawn for another reason (content this version cannot decode): no danger in
          // letting the document's worker say so itself.
          if (scout.channel.ended) doc.scouts = doc.scouts.filter((other) => other !== scout);
          return;
        } finally {
          scout.busy--;
        }
      }
    })().finally(() => {
      if (doc.vouching.get(key) === work) doc.vouching.delete(key);
    });
    doc.vouching.set(key, work);
    return work;
  }

  /**
   * Has a helper read a page the way `kind` reads it (its text, or the list of what it draws) before the
   * document's own worker does, in a document that cannot be made again. The page ends up known to get through
   * that read, or remembered as too complex. The document's own worker is not involved.
   */
  function vouchRead(doc: Doc, pageId: PageId, kind: string): Promise<void> {
    const key = `${kind}:${pageId}`;
    const running = doc.vouching.get(key);
    if (running) return running;
    const work = (async () => {
      // A worker that was left to finish such a read on this very page has a head start: its verdict comes first.
      const reading = doc.leftovers.find(
        (left) => PAGE_READS.get(left.call.method) === kind && (left.call.pageId ?? left.call.lastPage) === pageId,
      );
      if (reading) {
        await reading.over;
        if (doc.closed || doc.blocked.has(pageId) || readsThrough(doc, pageId, kind)) return;
      }
      const scout = await scoutFor(doc, pageId);
      if (!scout || doc.closed) return; // nothing to read it with: the limits still watch over it
      const index = scout.pages.indexOf(pageId);
      const allowed = stuckLimit(kind, undefined, { patience: doc.patience.get(pageId) ?? 1 }) * scale();
      scout.busy++;
      const job = scout.chain.then(() =>
        channelCall(scout.channel, kind, { docId: scout.docId, pageId: index + 1 }, allowed),
      );
      scout.chain = job.catch(() => undefined);
      try {
        await job;
        readThrough(doc, pageId, kind);
      } catch (error) {
        if (metTrouble(error)) {
          // The helper was ended with the page still being read, or the page broke it.
          doc.scouts = doc.scouts.filter((other) => other !== scout);
          block(doc, pageId);
          return;
        }
        // The read fails at once for another reason: the document's worker may say so itself.
        if (scout.channel.ended) doc.scouts = doc.scouts.filter((other) => other !== scout);
      } finally {
        scout.busy--;
      }
    })().finally(() => {
      if (doc.vouching.get(key) === work) doc.vouching.delete(key);
    });
    doc.vouching.set(key, work);
    return work;
  }

  /** Sends a call on its way: to the document's worker, or first past a helper. */
  function dispatch(doc: Doc, call: Pending) {
    if (!pending.has(call.id)) return;
    const { method } = call;
    const kind = PAGE_READS.get(method);
    const guarded = !call.internal && doc.opened && (DRAWS.has(method) || WALKS.has(method) || kind !== undefined);
    if (!guarded) return post(call);
    // A helper runs a page first when it kept the document waiting once, when a helper is on it right now, and,
    // in a document that cannot be made again (or may not be once the change under way is made) and has
    // something to lose, whenever the page has not got through that kind of work yet: nothing done before a
    // stuck call may be lost.
    const risky = toLose(doc) && (!replayable(doc) || flipping(doc));
    const first = (pageIds: PageId[], through: (id: PageId) => boolean, key: string, check: (id: PageId) => Promise<void>) => {
      const needy = pageIds.filter(
        (id) =>
          !doc.blocked.has(id) &&
          !through(id) &&
          (doc.suspect.has(id) || doc.vouching.has(`${key}:${id}`) || risky),
      );
      if (!needy.length) return false;
      void (async () => {
        for (const id of needy) {
          if (!pending.has(call.id) || doc.closed) return;
          await check(id);
        }
      })().then(() => {
        if (!pending.has(call.id) || doc.closed) return;
        if (call.pageId !== undefined && doc.blocked.has(call.pageId))
          return settle(call, new PageNotShownError('too-complex', call.pageId));
        if (doc.restarting) doc.waiting.push(call);
        else post(call);
      });
      return true;
    };
    if (DRAWS.has(method) && call.pageId !== undefined) {
      const pixels = megapixels(call.args, pageOf(doc, call.pageId));
      if (first([call.pageId], (id) => knownSafe(doc, id, pixels), 'draw', (id) => vouch(doc, id, pixels))) return;
    } else if (WALKS.has(method)) {
      const asked = (call.args as { pageIds?: PageId[] }).pageIds;
      const pageIds = asked ?? doc.pages.map((page) => page.id);
      if (first(pageIds, (id) => doc.evidence.has(id), 'draw', (id) => vouch(doc, id, PROBE_MEGAPIXELS))) return;
    } else if (kind) {
      // A read of one page, or of every page (Find)
      const pageIds = call.pageId !== undefined ? [call.pageId] : doc.pages.map((page) => page.id);
      if (first(pageIds, (id) => readsThrough(doc, id, kind), kind, (id) => vouchRead(doc, id, kind))) return;
    }
    post(call);
  }

  // ---- a worker that had to be ended --------------------------------------------------------------------

  /**
   * The worker is stuck for good (`fault` is null) or its memory is broken. End it, remember the page, and
   * bring the document back. `culprit` is the call it was running, when it had said so.
   */
  function restart(doc: Doc, culprit: Pending | undefined, fault: string | null) {
    doc.generation++;
    endLine(doc.line, 'PDF engine was restarted.');
    // Nothing runs in that worker any more: no silence is counted until the document has a worker again (else
    // the next look would end it a second time and refuse what the first time meant to send again).
    doc.running = undefined;
    doc.silent = 0;
    doc.posted.clear();
    const method = culprit?.method ?? 'start';
    // The page is blamed when the worker went silent on it, or broke while reading it. A change that breaks
    // the worker is not the page's fault: the page stays, the change is answered plainly.
    const pageId =
      culprit && (fault === null || READS.has(culprit.method)) ? (culprit.pageId ?? culprit.lastPage) : undefined;
    const lostTransaction = doc.transaction;
    const reopening = Boolean(culprit?.internal && culprit.method === 'core.open');
    doc.restarting = true; // before the page is remembered: the new worker is told with everything else
    const newlyBlocked = block(doc, pageId);
    // A reading job over many pages (a search, a tool that walks the pages) is sent again: it now leaves the
    // page out and can finish. Each time costs it one more page, so it cannot go round for ever.
    const resend =
      culprit !== undefined &&
      newlyBlocked &&
      culprit.pageId === undefined &&
      !culprit.internal &&
      !culprit.cancelled &&
      SENT_AGAIN.has(culprit.method) &&
      (culprit.resent = (culprit.resent ?? 0) + 1) <= MAX_RESENT;
    if (culprit && !resend && !culprit.internal)
      culprit.refused =
        pageId !== undefined
          ? new PageNotShownError('too-complex', pageId)
          : new EngineRestartedError(fault === null ? STOPPED_TEXT : STOPPED_BY_FAULT);
    // Everything else that was asked waits, in the order it was asked, for the document to be back.
    const again: Pending[] = [];
    for (const call of [...pending.values()].sort((a, b) => a.id - b.id)) {
      if (call.doc !== doc || call.refused || doc.waiting.includes(call)) continue;
      if (doc.leftovers.some((left) => left.call === call)) continue; // finishing in a worker of its own
      if (call.cancelled) settle(call, cancelled());
      else if (call.internal) settle(call, new EngineRestartedError());
      else if (call.posted || call === culprit) {
        call.posted = 0;
        again.push(call);
      }
    }
    doc.transaction = false;
    doc.waiting = [...again, ...doc.waiting].sort((a, b) => a.id - b.id);
    if (doc.closing) {
      finishClose(doc);
      return;
    }
    // When the reopening itself got stuck, `reopen` is waiting on the call just refused and tries once more.
    if (reopening || doc.reopening) return;
    doc.reopening = true;
    doc.reopened = reopen(doc, method, pageId, lostTransaction).finally(() => {
      doc.reopening = false;
    });
  }

  async function reopen(doc: Doc, method: string, pageId: PageId | undefined, lostTransaction: boolean) {
    const hadHistory = doc.historySteps > 0;
    const before = { revision: doc.revision, pages: doc.pages.map((page) => page.id).join() };
    let identical = false;
    let info: { revision: number; dirty: boolean; pages: PageInfo[]; pageCount: number } | undefined;
    const notApplied: string[] = [];
    for (let attempt = 0; attempt < 2 && !info && !doc.closed; attempt++) {
      // First choice: the same document again, from its file and its changes.
      if (replayable(doc) && attempt === 0) {
        const made = await twin(doc);
        if (typeof made !== 'string') {
          if (doc.closed) return endChannel(made);
          promote(doc, made);
          identical = true;
          // A change of several steps that was open is open again: its steps were made again with the rest.
          doc.transaction = lostTransaction;
          info = { revision: doc.revision, dirty: doc.dirty, pages: doc.pages, pageCount: doc.pages.length };
          break;
        }
        if (doc.closed) return;
        continue; // the second try takes the newest bytes there are
      }
      // Otherwise the newest bytes there are; what they do not hold is named.
      const from = await newest(doc);
      if (!from || doc.closed) break;
      endLine(doc.line, 'PDF engine was restarted.');
      adopt(doc, startLine());
      const generation = doc.generation;
      const missing = changesIn(doc.log).filter((entry) => !entry.after || entry.after.revision > from.revision);
      const restore: Partial<RestoreState> = { ...from.state, revision: doc.revision + 1, blocked: [...doc.blocked] };
      if (from.pages) restore.pageIds = from.pages;
      const args: OpenArgs = {
        ...doc.open,
        mime: from.opened ? doc.open.mime : undefined,
        password: from.unprotected ? undefined : from.password,
        bytes: from.bytes,
        docId: doc.docId,
        unsaved: doc.dirty || missing.length > 0 || Boolean(doc.open.unsaved),
        recoveryPoint: from.unprotected,
        restore,
      };
      try {
        const opened = await request<EngineOps['core.open']['result']>(doc, 'core.open', args);
        for (const state of [...doc.workerState])
          await request(doc, state.method, state.args).catch(() => undefined);
        // A worker that was ended while its state was being sent again is no worker to carry on with.
        if (doc.generation !== generation) continue;
        info = opened;
        doc.cameBack = { from: before.revision, source: from.revision };
        notApplied.push(...missing.map((entry) => entry.label));
        // From here the document is what these bytes hold: there is nothing older to make it again from.
        doc.sameIds = false;
        doc.log = [];
        doc.logBytes = 0;
        doc.transactionStart = undefined;
        doc.ghost = doc.ghost || lostTransaction;
      } catch {
        info = undefined;
      }
    }
    doc.restarting = false;
    if (doc.closed) return;
    const waiting = doc.waiting;
    doc.waiting = [];
    if (!info) {
      doc.lost = true;
      doc.generation++;
      endLine(doc.line, LOST_TEXT);
      const names = [...changesIn(doc.log).map((entry) => entry.label)];
      for (const call of waiting) if (!READS.has(call.method) && !call.internal) names.push(changeName(call.method));
      for (const call of [...pending.values()])
        if (call.doc === doc) settle(call, new EngineRestartedError(LOST_TEXT));
      emit({
        type: 'lost',
        docId: doc.docId,
        bytes: doc.copy?.bytes ?? doc.original,
        revision: doc.copy?.revision ?? doc.revision,
        dirty: doc.dirty || names.length > 0,
        notApplied: names,
      });
      return;
    }
    doc.revision = info.revision;
    doc.dirty = info.dirty;
    doc.pages = info.pages;
    if (!identical) doc.historySteps = 0;
    // Into another copy the Undo history did not come along: a remembered page that is not in it is gone.
    if (!identical)
      for (const id of [...doc.blocked])
        if (!doc.pages.some((page) => page.id === id)) doc.blocked.delete(id);
    // What was asked while the document was away. Into the same document everything goes again, in order;
    // into another copy only what names nothing of the old one, and the rest is named to the user.
    const send: Pending[] = [];
    const samePages = info.pages.map((page) => page.id).join() === before.pages;
    for (const call of waiting) {
      if (!pending.has(call.id) || call.refused) continue;
      const stillFits =
        samePages &&
        !doc.ghost &&
        CHANGES_SENT_AGAIN.has(call.method) &&
        (call.method !== 'text.commit' || aliased(doc, call.pageId, call.args) !== call.args);
      if (identical || SENT_AGAIN.has(call.method) || stillFits) send.push(call);
      else {
        if (!READS.has(call.method)) notApplied.push(changeName(call.method));
        call.refused = new EngineRestartedError();
      }
    }
    emit({
      type: 'restarted',
      docId: doc.docId,
      pages: info.pages,
      pageCount: info.pageCount,
      dirty: info.dirty,
      revision: info.revision,
      identical,
      undoLost: !identical && hadHistory,
      notApplied,
      method,
      pageId,
    });
    for (const call of [...pending.values()]) {
      if (call.doc !== doc || !call.refused) continue;
      // "Your changes are kept" only when they are: when some are not, the line about the reopen names them
      // and the call that was stopped says only that it was.
      const said = call.refused.message;
      if (notApplied.length && (said === STOPPED_TEXT || said === STOPPED_BY_FAULT))
        call.refused = new EngineRestartedError(said === STOPPED_TEXT ? STOPPED_ONLY_TEXT : STOPPED_BY_FAULT_ONLY);
      settle(call, call.refused);
    }
    for (const call of send) if (pending.has(call.id)) dispatch(doc, call);
  }

  /** The newest bytes of the document there are, when it cannot be made again exactly. */
  async function newest(
    doc: Doc,
  ): Promise<
    | {
        bytes: ArrayBuffer;
        revision: number;
        pages?: PageId[];
        unprotected: boolean;
        state?: RestoreState;
        opened?: boolean;
        password?: string;
      }
    | undefined
  > {
    const choices: {
      bytes: ArrayBuffer;
      revision: number;
      pages?: PageId[];
      unprotected: boolean;
      state?: RestoreState;
      opened?: boolean;
      password?: string;
    }[] = [];
    if (doc.copy)
      choices.push({ bytes: doc.copy.bytes.slice(0), revision: doc.copy.revision, pages: doc.copy.pages, unprotected: true, state: doc.copy.state });
    if (doc.original)
      choices.push({
        bytes: doc.original.slice(0),
        revision: 0,
        pages: doc.openPages,
        unprotected: false,
        opened: true,
        password: doc.open.password,
      });
    if (doc.source) {
      try {
        const read = await doc.source();
        if (read.revision === null) {
          if (doc.diskOriginal)
            choices.push({
              bytes: read.bytes,
              revision: 0,
              pages: doc.openPages,
              unprotected: false,
              opened: true,
              password: doc.open.password,
            });
        } else if (read.revision === doc.savedRevision)
          choices.push({
            bytes: read.bytes,
            revision: read.revision,
            pages: doc.pagesAt.get(read.revision),
            unprotected: false,
            password: savedFilePassword(doc),
          });
        else if (doc.saves.has(read.revision)) {
          // Written by a save that was not marked yet (the worker got stuck before it could be): the file holds it.
          const written = doc.saves.get(read.revision);
          choices.push({
            bytes: read.bytes,
            revision: read.revision,
            pages: doc.pagesAt.get(read.revision),
            unprotected: false,
            password: written === undefined ? savedFilePassword(doc) : written || undefined,
          });
        }
      } catch {
        // No file to read: what is held here has to do.
      }
    }
    return choices.sort((a, b) => b.revision - a.revision)[0];
  }

  /** A call the client makes for itself. */
  function request<T>(doc: Doc, method: string, args: unknown, priority?: number): Promise<T> {
    return new Promise((resolve, reject) => {
      const call: Pending = {
        id: nextId++,
        doc,
        method,
        args,
        options: priority === undefined ? undefined : { priority },
        resolve: resolve as (value: unknown) => void,
        reject,
        posted: 0,
        cancelled: false,
        internal: true,
      };
      pending.set(call.id, call);
      watch();
      post(call);
    });
  }

  return {
    call<K extends keyof EngineOps>(
      method: K,
      args: EngineOps[K]['args'],
      callOptions?: EngineCallOptions,
    ): Promise<EngineOps[K]['result']> {
      if (callOptions?.signal?.aborted) return Promise.reject(cancelled());
      const opening = method === 'core.open';
      let doc: Doc | undefined;
      let sent: unknown = args;
      if (opening) {
        const { source, ...open } = args as OpenArgs;
        const docId = open.docId ?? `doc-${crypto.randomUUID()}`;
        if (docs.has(docId)) return Promise.reject(new Error('Document ID already exists.'));
        let original: ArrayBuffer | undefined;
        // A copy of the file is kept here only when there is no file to ask again, or the file is small.
        if (!source || open.bytes.byteLength <= KEEP_SMALL) {
          try {
            original = open.bytes.slice(0);
          } catch {
            original = undefined;
          }
        }
        const { bytes: _bytes, ...how } = open;
        doc = {
          docId,
          line: undefined as unknown as Line,
          generation: 0,
          silent: 0,
          posted: new Set(),
          sending: new Map(),
          waiting: [],
          open: { ...how, docId },
          source,
          diskOriginal: Boolean(source),
          original,
          openPages: [],
          pagesAt: new Map(),
          saves: new Map(),
          memory: 0,
          sameIds: true,
          log: [],
          logOK: true,
          logBytes: 0,
          workerState: [],
          revision: 0,
          dirty: false,
          pages: [],
          historySteps: 0,
          bytes: open.bytes.byteLength,
          transaction: false,
          ghost: false,
          changedAt: new Map(),
          allChangedAt: 0,
          blocked: new Set(),
          patience: new Map(),
          evidence: new Map(),
          suspect: new Set(),
          read: new Map(),
          vouching: new Map(),
          scouts: [],
          leftovers: [],
          slowest: 0,
          noHandover: false,
          preparing: new Set(),
          knownPages: new Set(),
          restarting: false,
          reopening: false,
          reopened: Promise.resolve(),
          opened: false,
          closed: false,
          lost: false,
        };
        adopt(doc, startLine());
        docs.set(docId, doc);
        sent = { ...open, docId };
      } else doc = docs.get((args as { docId: string }).docId);
      if (!doc || doc.closed || doc.closing) return Promise.reject(new Error(CLOSED));
      const target = doc;
      if (method === 'core.close') {
        // Closing needs nothing from the worker. Calls that are running get a moment to finish, as they
        // always did; a worker that stays silent, or a document that is being reopened, is not waited for.
        if (!target.posted.size || target.restarting || target.lost) {
          discard(target);
          return Promise.resolve(undefined as EngineOps[K]['result']);
        }
        watch();
        return new Promise<void>((resolve) => {
          target.closing = resolve;
        }) as Promise<EngineOps[K]['result']>;
      }
      if (target.lost) return Promise.reject(new EngineRestartedError(LOST_TEXT));
      const pageId = (args as { pageId?: unknown } | undefined)?.pageId;
      const page = typeof pageId === 'number' ? pageId : undefined;
      if (page !== undefined && target.blocked.has(page) && RUNS_PAGE.has(String(method)))
        return Promise.reject(new PageNotShownError('too-complex', page));
      let name = String(method);
      if (target.ghost) {
        // A change of several steps was under way in a worker that had to be ended, and the document that
        // came back is another copy that knows nothing of it. Its remaining steps are refused, so half of it
        // can never be applied. The step that ends it gets the plain sentence; the step that abandons it
        // (which follows a refused step) reports the document as it is, and with it the lost change is
        // over. So is it when a new change begins.
        if (name === 'core.abortTransaction') {
          target.ghost = false;
          name = 'core.history';
        } else if (name === 'core.beginTransaction') target.ghost = false;
        else if (!READS.has(name)) return Promise.reject(new EngineRestartedError());
      }
      return new Promise((resolve, reject) => {
        const call: Pending = {
          id: nextId++,
          doc: target,
          method: name,
          args: sent,
          options: callOptions,
          resolve: (value) => {
            if (opening) {
              target.opened = true;
              const info = value as EngineOps['core.open']['result'];
              target.revision = info.revision ?? 0;
              target.dirty = info.dirty ?? false;
              target.pages = info.pages ?? [];
              target.openPages = target.pages.map((entry) => entry.id);
              for (const entry of target.pages) target.knownPages.add(entry.id);
            }
            (resolve as (value: unknown) => void)(value);
          },
          reject: (error) => {
            reject(error);
            if (opening && !target.opened) discard(target);
          },
          posted: 0,
          cancelled: false,
          pageId: page,
          chance: { seed: Math.floor(Math.random() * 0x100000000), time: Date.now() },
        };
        if (callOptions?.signal) {
          call.abort = () => {
            call.cancelled = true;
            if (call.posted === target.generation && target.posted.has(call.id))
              target.line.worker.postMessage({ type: 'cancel', id: call.id });
            else if (!target.leftovers.some((left) => left.call === call)) settle(call, cancelled());
            else {
              // The read was left to finish in a worker of its own: nobody waits for it any more.
              const left = target.leftovers.find((other) => other.call === call)!;
              dropLeftover(target, left);
              settle(call, cancelled());
            }
          };
          callOptions.signal.addEventListener('abort', call.abort, { once: true });
        }
        pending.set(call.id, call);
        watch();
        // While the document is being reopened everything waits its turn, in the order it was asked.
        if (target.restarting) target.waiting.push(call);
        else dispatch(target, call);
      });
    },
    terminate() {
      for (const doc of [...docs.values()]) discard(doc);
      for (const call of [...pending.values()]) settle(call, new Error('PDF engine closed.'));
      for (const channel of [...channels]) endChannel(channel);
      docs.clear();
      if (ticker !== undefined) clearInterval(ticker);
      ticker = undefined;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    blockedPages(docId) {
      return [...(docs.get(docId)?.blocked ?? [])];
    },
    async retryPage(docId, pageId) {
      const doc = docs.get(docId);
      if (!doc || doc.closed || doc.lost || !doc.blocked.has(pageId)) return;
      await doc.reopened.catch(() => undefined);
      if (doc.closed || doc.lost || !doc.blocked.has(pageId)) return;
      doc.blocked.delete(pageId);
      // What was learnt stays: the page has shown that it needs more time, and a helper draws it first.
      doc.patience.set(pageId, Math.min(8, (doc.patience.get(pageId) ?? 1) * 2));
      doc.suspect.add(pageId);
      await request(doc, 'core.setBlockedPages', { docId, pageIds: [...doc.blocked] }).catch(
        () => undefined,
      );
      // Told last: whoever redraws the page now finds a worker that will run it.
      emit({ type: 'blocked', docId, pages: [...doc.blocked] });
    },
  };
}

/** Run a long op against a deep-copy snapshot in a disposable worker. */
export async function runDisposableEngineOp<K extends keyof EngineOps>(
  source: EngineClient,
  sourceDocId: string,
  method: K,
  args: Omit<EngineOps[K]['args'], 'docId'>,
  options?: EngineCallOptions,
): Promise<EngineOps[K]['result']> {
  const snapshot = await source.call('core.snapshot', { docId: sourceDocId });
  const isolated = createEngineClient();
  try {
    const opened = await isolated.call('core.open', { bytes: snapshot.bytes });
    return await isolated.call(method, { ...args, docId: opened.docId } as EngineOps[K]['args'], options);
  } finally { isolated.terminate(); }
}
