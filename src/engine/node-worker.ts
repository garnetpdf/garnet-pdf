/**
 * The engine inside a Node worker thread: the same runtime as the app's document worker, for the corpus check
 * (scripts/corpus) and for tests that need a real engine that can be ended while it is stuck.
 * Start it with `new Worker('node_modules/vite-node/vite-node.mjs', { argv: ['src/engine/node-worker.ts'] })`.
 */
import { parentPort } from 'node:worker_threads';
import { startEngine, type ClientMessage } from './runtime';

if (!parentPort) throw new Error('node-worker.ts runs only as a worker thread.');
const port = parentPort;
startEngine({
  post: (message, transfer) => port.postMessage(message, (transfer ?? []) as never[]),
  listen: (handler) => {
    port.on('message', (message: ClientMessage) => handler(message));
  },
});
port.postMessage({ type: 'ready' });
