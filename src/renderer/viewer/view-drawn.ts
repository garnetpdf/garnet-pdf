/**
 * Thumbnails wait until the view has drawn a page of their document (or a moment has passed). The engine
 * draws one thing at a time and cannot drop what it has started, so a thumbnail that is slow, or never
 * finishes, would otherwise keep the page the user is looking at from appearing.
 */
const THUMBNAILS_WAIT_MS = 1500;
const viewDrawn = new Set<string>();
const awaitingView = new Map<string, Set<() => void>>();
// Outside a window (the unit tests run the thumbnail code in Node) there is no view to wait for.
const inWindow = typeof window !== 'undefined';
if (inWindow)
  window.addEventListener('garnet:paint', (event) => {
    const docId = (event as CustomEvent<{ docId: string }>).detail?.docId;
    if (!docId || viewDrawn.has(docId)) return;
    viewDrawn.add(docId);
    // After the view has asked for its sharp picture, which follows the first, quick one.
    setTimeout(() => {
      for (const go of awaitingView.get(docId) ?? []) go();
      awaitingView.delete(docId);
    }, 30);
  });

/** Resolves once the view has drawn a page of the document, after a moment at the latest, or when aborted. */
export function whenViewHasDrawn(docId: string, signal: AbortSignal): Promise<void> {
  if (!inWindow || viewDrawn.has(docId) || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const waiting = awaitingView.get(docId) ?? new Set<() => void>();
    awaitingView.set(docId, waiting);
    const done = () => {
      waiting.delete(done);
      clearTimeout(timer);
      resolve();
    };
    waiting.add(done);
    const timer = setTimeout(done, THUMBNAILS_WAIT_MS);
    signal.addEventListener('abort', done, { once: true });
  });
}
