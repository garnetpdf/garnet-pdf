/** The engine inside the app's document worker: binds the shared runtime (runtime.ts) to the worker's messages. */
import { startEngine, type ClientMessage } from './runtime';

const scope = self as DedicatedWorkerGlobalScope;
startEngine({
  post: (message, transfer) => scope.postMessage(message, transfer ?? []),
  listen: (handler) => {
    scope.onmessage = (event: MessageEvent) => handler(event.data as ClientMessage);
  },
});
// The client sends nothing before this: MuPDF's WebAssembly is loaded and the message handler is in place.
scope.postMessage({ type: 'ready' });
