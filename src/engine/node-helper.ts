/** The Node tests use the exact operation implementations used by the worker. */
import { EngineContext } from './context';
import { captureDiagnostics, loadOperations } from './runtime';
import type { EngineOps, EngineCallOptions, PageId } from '../shared/engine-api';

const all = loadOperations();
const immediate = { cancelled: () => false, progress: (_data: unknown) => {}, yield: async () => {} };

export function createNodeEngine() {
  const context = new EngineContext();
  const diagnostics = captureDiagnostics();
  /** Remembered pages that the last call left out (the worker sends these with its result). */
  let skipped: PageId[] = [];
  return {
    context,
    skipped: () => skipped,
    async call<K extends keyof EngineOps>(method: K, args: EngineOps[K]['args'], options?: EngineCallOptions): Promise<EngineOps[K]['result']> {
      const handler = all.get(String(method));
      if (!handler) throw new Error(`Unknown engine operation: ${String(method)}`);
      if (options?.signal?.aborted) throw new Error('CANCELLED');
      diagnostics.length = 0;
      const left = new Set<PageId>();
      context.watcher = { page: () => {}, skipped: (_docId, pageId) => left.add(pageId) };
      try {
        const result = await handler(context, args as never, {
          ...immediate,
          cancelled: () => Boolean(options?.signal?.aborted),
          progress: (data: unknown) => options?.onProgress?.(data),
          diagnostics: () => [...diagnostics],
        });
        if (options?.signal?.aborted) throw new Error('CANCELLED');
        return result as EngineOps[K]['result'];
      } finally {
        context.watcher = undefined;
        skipped = [...left];
      }
    },
    terminate() {
      for (const doc of context.documents.values()) doc.pdf.destroy();
      context.documents.clear();
    },
  };
}
