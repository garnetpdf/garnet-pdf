/**
 * Page fingerprints on demand. A fingerprint names what a page looks like; thumbnails are cached by
 * it, so a page that only changed place is never drawn again. Working one out costs time for every
 * page asked about (about 0.1 ms each), so the page lists ask only for the pages they show, once
 * for each state of the document.
 */
import type { PageId } from '../../../shared/engine-api';
import { pageContext } from './pageActions';
import { useOrganize } from './state';

/** Document state (revision) at which each page's stored fingerprint was read. */
const readAt = new Map<string, Map<PageId, number>>();
/** Pages asked about and not answered yet, by document and revision. */
const asked = new Map<string, Set<PageId>>();

export function wantFingerprints(docId: string, revision: number, pageIds: readonly PageId[], priority = 60): void {
  let known = readAt.get(docId);
  if (!known) readAt.set(docId, (known = new Map()));
  const key = `${docId}:${revision}`;
  let waiting = asked.get(key);
  if (!waiting) asked.set(key, (waiting = new Set()));
  const need = pageIds.filter((id) => known.get(id) !== revision && !waiting.has(id));
  if (!need.length) {
    if (!waiting.size) asked.delete(key);
    return;
  }
  for (const id of need) waiting.add(id);
  const done = () => {
    for (const id of need) waiting.delete(id);
    if (!waiting.size) asked.delete(key);
  };
  let context;
  try {
    context = pageContext();
  } catch {
    done();
    return;
  }
  void context.engine
    .call('pages.fingerprints', { docId, pageIds: need }, { priority })
    .then((values) => {
      const current = readAt.get(docId);
      // The document may have been closed while the engine worked.
      if (!current) return;
      for (const id of need) if ((current.get(id) ?? -1) < revision) current.set(id, revision);
      useOrganize.getState().mergeFingerprints(docId, values);
    })
    .catch(() => {})
    .finally(done);
}

/** Forgets documents that are no longer open. */
export function keepFingerprintsOf(openDocIds: ReadonlySet<string>): void {
  for (const docId of [...readAt.keys()]) if (!openDocIds.has(docId)) readAt.delete(docId);
}
