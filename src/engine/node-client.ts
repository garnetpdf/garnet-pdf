/**
 * The engine client for Node: the same client and stuck-call guard as in the app, with each document's engine
 * in a worker thread (node-worker.ts) instead of a browser worker. A thread that is stuck inside MuPDF can be
 * ended like a browser worker can. Used by the corpus check and by tests; never bundled into the app.
 */
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { createEngineClient, type EngineClientOptions, type GuardedEngineClient, type WorkerLike } from './client';

const runner = fileURLToPath(new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url));
const entry = fileURLToPath(new URL('./node-worker.ts', import.meta.url));

export function nodeEngineWorker(): WorkerLike {
  const thread = new Worker(runner, { argv: [entry] });
  let ended = false;
  const worker: WorkerLike = {
    onmessage: null,
    onerror: null,
    postMessage: (message, transfer) => thread.postMessage(message, (transfer ?? []) as never[]),
    terminate: () => {
      ended = true;
      void thread.terminate();
    },
  };
  thread.on('message', (data) => worker.onmessage?.({ data }));
  thread.on('error', (error) => {
    if (!ended) worker.onerror?.({ message: String((error as Error)?.message ?? error) });
  });
  thread.on('exit', (code) => {
    if (!ended && code !== 0) worker.onerror?.({ message: `The engine thread ended with code ${code}.` });
  });
  return worker;
}

export function createNodeEngineClient(options: EngineClientOptions = {}): GuardedEngineClient {
  return createEngineClient({ createWorker: nodeEngineWorker, ...options });
}
