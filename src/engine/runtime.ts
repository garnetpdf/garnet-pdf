/**
 * The engine's side of the worker protocol: one queue, one MuPDF call at a time. The same code runs in the
 * browser worker of the app (worker-runtime.ts) and in a Node worker thread (node-worker.ts, used by the corpus
 * check and by tests), so both speak to the same stuck-call guard in client.ts.
 *
 * Besides results the worker sends signs of life, which is all the guard can see of a call:
 *   started   the call has left the queue and is running
 *   page      the page the call has just loaded from the document (a job over many pages sends one per page)
 *   alive     the call gave the queue a turn between two pieces of work
 *   progress  whatever the operation reports itself
 *   refresh   the document changed by itself (a late repair while the rest of a large file was read)
 */
import * as mupdf from 'mupdf';
import { EngineContext } from './context';
import type { Handler, RenderResult } from './ops/core';
import { PriorityQueue } from './scheduler';
import type { Chance, WorkerMessage } from './guard';
import { seededBy } from './chance';
import type { PageId } from '../shared/engine-api';

interface OpModule {
  ops: Record<string, Handler>;
}
interface Call {
  id: number;
  method: string;
  args: unknown;
  priority: number;
  chance?: Chance;
  /** Whether a change may start the history afresh because the engine's memory is past its limit (see guard.ts). */
  checkpoint?: boolean;
}

/**
 * Runs `work` with what is left to chance fed from the call's seed: Math.random, Date.now and the names the
 * engine invents (see chance.ts). A call that is made again with the same seed in another worker (the
 * stuck-call guard does that) then gives the same document down to the names it invents. One call runs at a
 * time, so nothing else sees the borrowed values; they are put back when the call is over. The platform's
 * crypto functions are never replaced: MuPDF takes the keys and salts of a password-protected save from them.
 */
async function withChance<T>(chance: Chance | undefined, work: () => T | Promise<T>): Promise<T> {
  if (!chance) return await work();
  let state = chance.seed >>> 0 || 0x9e3779b9;
  const next = () => {
    // mulberry32
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const kept = { random: Math.random, now: Date.now };
  Math.random = next;
  Date.now = () => chance.time;
  try {
    return await seededBy(next, work);
  } finally {
    Math.random = kept.random;
    Date.now = kept.now;
  }
}
export type ClientMessage = ({ type: 'call' } & Call) | { type: 'cancel'; id: number };
export interface EnginePort {
  post(message: WorkerMessage, transfer?: Transferable[]): void;
  listen(handler: (message: ClientMessage) => void): void;
}

/** Everything MuPDF reports while a call runs. One list per worker: a worker runs one call at a time. */
const diagnostics: string[] = [];
let logCaptured = false;
export function captureDiagnostics(): string[] {
  if (!logCaptured) {
    logCaptured = true;
    mupdf.setLog({
      error(message) {
        diagnostics.push(message);
      },
      warning(message) {
        diagnostics.push(message);
      },
    });
  }
  return diagnostics;
}

export function loadOperations(): Map<string, Handler> {
  const modules = import.meta.glob<OpModule>('./ops/*.ts', { eager: true });
  const operations = new Map<string, Handler>();
  for (const module of Object.values(modules)) {
    for (const [method, handler] of Object.entries(module.ops)) {
      if (operations.has(method)) throw new Error(`Duplicate engine operation: ${method}`);
      operations.set(method, handler);
    }
  }
  return operations;
}

/** A trap inside WebAssembly leaves MuPDF's memory in an unknown state: the worker must not be used again. */
function trapped(error: unknown): boolean {
  return typeof WebAssembly !== 'undefined' && error instanceof WebAssembly.RuntimeError;
}

export function startEngine(port: EnginePort): EngineContext {
  captureDiagnostics();
  const operations = loadOperations();
  const context = new EngineContext();
  const queue = new PriorityQueue<Call>();
  const cancelled = new Set<number>();
  let busy = false;
  let dead = false;
  const renderCache = new Map<string, { pixels: Uint8ClampedArray; width: number; height: number }>();
  let cacheBytes = 0;

  function cacheKey(args: unknown) {
    const request = args as {
      docId: string;
      pageId: number;
      scale: number;
      dpr?: number;
      rect?: unknown;
      annots?: boolean;
      forms?: boolean;
    };
    const revision = context.get(request.docId).revision;
    return JSON.stringify([
      request.docId,
      revision,
      request.pageId,
      Math.round(request.scale * 1000) / 1000,
      request.dpr ?? 1,
      request.annots !== false,
      request.forms !== false,
      request.rect,
    ]);
  }

  function remember(key: string, result: RenderResult) {
    if (!result.pixels) return;
    const pixels = new Uint8ClampedArray(result.pixels);
    renderCache.set(key, { pixels, width: result.width, height: result.height });
    cacheBytes += pixels.byteLength;
    while (cacheBytes > 128 * 1024 * 1024 && renderCache.size) {
      const first = renderCache.keys().next().value;
      if (first === undefined) break;
      const entry = renderCache.get(first)!;
      cacheBytes -= entry.pixels.byteLength;
      renderCache.delete(first);
    }
  }

  /**
   * With nothing waiting: the rest of a large file is read, a moment at a time (see readObjects in
   * context.ts), so that it is done before the first change without keeping the first page waiting.
   */
  let reading = false;
  function readInIdleTime() {
    if (reading) return;
    reading = true;
    setTimeout(() => {
      reading = false;
      if (busy || dead || queue.size) return; // the next idle moment takes it up again
      let more = false;
      for (const docId of context.documents.keys()) {
        const state = context.readMore(docId);
        if (state === 'repaired') port.post({ type: 'refresh', docId });
        more = more || state === 'more';
      }
      if (more) readInIdleTime();
    }, 0);
  }

  async function runNext() {
    if (busy || dead) return;
    const call = queue.shift();
    if (!call) return;
    busy = true;
    let lastPage: PageId | undefined;
    const skipped = new Set<PageId>();
    try {
      diagnostics.length = 0;
      context.memoryCheckpoint = call.checkpoint !== false;
      if (cancelled.has(call.id)) throw new Error('CANCELLED');
      const handler = operations.get(call.method);
      if (!handler) throw new Error(`Unknown engine operation: ${call.method}`);
      port.post({ type: 'started', id: call.id });
      context.watcher = {
        page(_docId, pageId) {
          if (pageId === lastPage) return;
          lastPage = pageId;
          port.post({ type: 'page', id: call.id, pageId });
        },
        skipped(_docId, pageId) {
          skipped.add(pageId);
        },
      };
      const key =
        call.method === 'core.render' && (call.args as { cache?: boolean }).cache !== false
          ? cacheKey(call.args)
          : undefined;
      const cached = key ? renderCache.get(key) : undefined;
      if (cached && key) {
        renderCache.delete(key);
        renderCache.set(key, cached);
      }
      const result = cached
        ? {
            pixels: new Uint8ClampedArray(cached.pixels),
            width: cached.width,
            height: cached.height,
            elapsedMs: 0,
          }
        : await withChance(call.chance, () =>
            handler(context, call.args as never, {
              cancelled: () => cancelled.has(call.id),
              progress: (data: unknown) => port.post({ id: call.id, type: 'progress', data }),
              yield: () =>
                new Promise<void>((resolve) => {
                  port.post({ id: call.id, type: 'alive' });
                  setTimeout(resolve, 0);
                }),
              diagnostics: () => [...diagnostics],
            }),
          );
      if (call.method === 'core.open' && result && typeof result === 'object' && diagnostics.length) {
        (result as { diagnostics?: string[] }).diagnostics = [...diagnostics];
      }
      if (key && !cached) remember(key, result as RenderResult);
      if (cancelled.has(call.id)) throw new Error('CANCELLED');
      const transfers: Transferable[] = [];
      if (call.method === 'core.render') {
        const render = result as RenderResult;
        if (render.pixels && typeof createImageBitmap === 'function') {
          const bitmap = await createImageBitmap(
            new ImageData(new Uint8ClampedArray(render.pixels), render.width, render.height),
          );
          render.bitmap = bitmap;
          delete render.pixels;
          transfers.push(bitmap);
        } else if (render.pixels) transfers.push(render.pixels.buffer);
      }
      if (
        (call.method === 'core.save' || call.method === 'core.snapshot') &&
        result &&
        typeof result === 'object' &&
        'bytes' in result
      ) {
        transfers.push((result as { bytes: ArrayBuffer }).bytes);
      }
      if (
        cancelled.has(call.id) &&
        (call.method === 'core.render' || call.method === 'core.search')
      ) {
        if (result && typeof result === 'object' && 'bitmap' in result)
          (result as { bitmap?: ImageBitmap }).bitmap?.close();
        throw new Error('CANCELLED');
      }
      port.post(
        {
          id: call.id,
          ok: true,
          result,
          ...(skipped.size ? { skipped: [...skipped] } : {}),
          memory: context.memory(),
        },
        transfers,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const fatal = trapped(error);
      if (fatal) dead = true;
      port.post({
        id: call.id,
        ok: false,
        error: diagnostics.length ? `${message} (${diagnostics.join('; ')})` : message,
        ...(fatal ? { fatal } : {}),
      });
    } finally {
      context.watcher = undefined;
      // Between calls nothing may start the history afresh: the guard has not been asked.
      context.memoryCheckpoint = false;
      cancelled.delete(call.id);
      busy = false;
      void runNext();
      if (!queue.size) readInIdleTime();
    }
  }

  port.listen((message) => {
    if (message.type === 'cancel') {
      cancelled.add(message.id);
      return;
    }
    queue.push(message);
    void runNext();
  });
  return context;
}
