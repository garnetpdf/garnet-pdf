import { create } from 'zustand';
import type { ReactNode } from 'react';
import { createEngineClient } from '../engine/client';
import { listChanges, reopenedText, type GuardEvent } from '../engine/guard';
import type { EngineClient, EngineOps, OpResult } from '../shared/engine-api';
import { activeTab, useApp } from './store';
import { discoverPlugins, PluginHost } from './plugin-host/host';
import { notShownActions, pageCountText, stillNotApplied, useNotShown } from './viewer/not-shown-store';
const raw = createEngineClient();
export { actions } from './actions';
export interface UIRequest {
  kind: 'prompt' | 'confirm' | 'dialog' | 'close' | 'encryption' | 'print';
  title: string;
  initial?: string;
  content?: ReactNode;
  resolve: (v: string | null) => void;
}
export const useUI = create<{
  toast: string;
  request: UIRequest | null;
  set: (p: Partial<{ toast: string; request: UIRequest | null }>) => void;
}>((set) => ({ toast: '', request: null, set }));
let toastTimer: ReturnType<typeof setTimeout>;
export function toast(message: string) {
  useUI.getState().set({ toast: message });
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => useUI.getState().set({ toast: '' }), 7000);
}
function request(kind: UIRequest['kind'], title: string, initial?: string, content?: ReactNode) {
  return new Promise<string | null>((resolve) =>
    useUI.getState().set({ request: { kind, title, initial, content, resolve } }),
  );
}
export const engine: EngineClient = {
  terminate: () => raw.terminate(),
  async call<K extends keyof EngineOps>(
    method: K,
    args: EngineOps[K]['args'],
    options?: Parameters<EngineClient['call']>[2],
  ): Promise<EngineOps[K]['result']> {
    const result = await raw.call(method, args, options);
    if (
      method !== 'core.history' &&
      (!transactionDepth ||
        method === 'core.endTransaction' ||
        method === 'core.abortTransaction') &&
      result &&
      typeof result === 'object' &&
      'journal' in result &&
      'changedPages' in result &&
      args &&
      typeof args === 'object' &&
      'docId' in args
    ) {
      const r = result as OpResult;
      if (r.historyDropped)
        toast('Older undo steps were cleared to keep this document safe and responsive.');
      useApp.getState().updateInfo(String(args.docId), {
        pages: r.pages,
        pageCount: r.pageCount,
        dirty: r.dirty,
        revision: r.revision,
      });
      const tab = activeTab();
      if (tab) {
        if (tab.page >= r.pageCount)
          useApp.getState().updateTab(tab.info.docId, { page: Math.max(0, r.pageCount - 1) });
        host.emitDocument('changed', {
          docId: tab.info.docId,
          name: tab.file.name,
          pageId: tab.info.pages[tab.page]?.id,
          pageCount: r.pageCount,
        });
      }
      host.emit();
    }
    return result;
  },
};
let transactionDepth = 0;
export const host = new PluginHost({
  engine,
  active: () => {
    const tab = activeTab();
    return tab
      ? {
          docId: tab.info.docId,
          name: tab.file.name,
          pageId: tab.info.pages[tab.page]?.id,
          pageCount: tab.info.pageCount,
        }
      : null;
  },
  getSettings: () => useApp.getState().settings,
  setSettings: async (patch) => {
    const settings = await window.garnet.settings.set(patch);
    useApp.getState().set({ settings });
  },
  ui: {
    toast,
    prompt: (m, i) => request('prompt', m, i),
    confirm: async (m) => (await request('confirm', m)) === 'yes',
    dialog: async (content, title) => {
      await request('dialog', title || 'Garnet PDF', undefined, content);
    },
  },
  transaction: async (label, fn) => {
    const tab = activeTab();
    if (!tab || transactionDepth) return await fn();
    transactionDepth++;
    await engine.call('core.beginTransaction', { docId: tab.info.docId, label });
    try {
      const result = await fn();
      await engine.call('core.endTransaction', { docId: tab.info.docId });
      return result;
    } catch (error) {
      await engine.call('core.abortTransaction', { docId: tab.info.docId });
      throw error;
    } finally {
      transactionDepth--;
    }
  },
});
export function initializePlugins() {
  for (const plugin of discoverPlugins()) host.activate(plugin);
}

/**
 * What the stuck-call guard reports.
 *
 * Most of the time a document that got a fresh worker is exactly the document it was (`identical`): same ids,
 * same revision, same Undo history, and whatever was asked meanwhile has been asked of the fresh worker.
 * Nothing on screen changes and nothing is said.
 *
 * A document that could only be reopened from other bytes keeps its id and its page ids, but everything else
 * read from it before (comments, form fields, selections) belongs to the old copy: the page list and revision
 * are replaced, the selection is dropped and plugins are told the document changed. The user is told exactly
 * what could not be done again, never that everything is kept when it is not.
 */
function onGuardEvent(event: GuardEvent) {
  const app = useApp.getState();
  const tab = app.tabs.find((t) => t.info.docId === event.docId);
  if (event.type === 'blocked') {
    if (tab) useNotShown.getState().setBlocked(event.docId, event.pages);
    return;
  }
  if (!tab) return;
  if (event.type === 'restarted' && event.identical) return;
  if (event.type === 'restarted' || event.type === 'refreshed') {
    app.updateInfo(event.docId, {
      pages: event.pages,
      pageCount: event.pageCount,
      dirty: event.dirty,
      revision: event.revision,
      ...(event.type === 'refreshed' ? { repaired: true } : {}),
    });
    if (tab.page >= event.pageCount)
      app.updateTab(event.docId, { page: Math.max(0, event.pageCount - 1) });
    if (app.activeId === event.docId) host.ctx.selection.set([]);
    host.emitDocument('changed', {
      docId: event.docId,
      name: tab.file.name,
      pageId: event.pages[Math.min(tab.page, event.pageCount - 1)]?.id,
      pageCount: event.pageCount,
    });
    host.emit();
    // Said only when something is different for the user: a page's own stand-in needs no second message.
    // Said last: calls that could not be made again are answered right after this event, and whatever
    // they make appear must not cover the one line that says which they were.
    // A moment is left for controls that hold what was typed to send it again (a form field does): what
    // they have made again by then is not named as missing.
    if (event.type === 'restarted') {
      const { undoLost, notApplied } = event;
      setTimeout(
        () => {
          const words = reopenedText({ undoLost, notApplied: stillNotApplied(notApplied) });
          if (words) toast(words);
        },
        notApplied.length ? 1200 : 50,
      );
    }
    return;
  }
  if (event.type === 'skipped') {
    // Find shows its own count next to the results.
    if (event.method !== 'core.search')
      toast(
        `${pageCountText(event.pages.length)} ${event.pages.length === 1 ? 'was' : 'were'} left out: too complex to show.`,
      );
    return;
  }
  // The document could not be brought back. What the guard still holds is kept as a recovery copy.
  const keep =
    event.bytes && event.dirty
      ? window.garnet.recovery.write(
          // Its own name: closing the tab clears the recovery copies kept under the document's id.
          `${event.docId}-kept`,
          tab.file.name,
          tab.file.handle || undefined,
          event.bytes,
          event.revision,
          tab.info.encrypted,
        )
      : Promise.reject(new Error('nothing to keep'));
  // Never "your changes are kept" over a change that is not in what is kept: each of those is named.
  const missing = event.notApplied.length
    ? ` Not in it: ${listChanges(event.notApplied)}.`
    : '';
  void keep.then(
    () =>
      toast(
        `${tab.file.name} could not be reopened. What Garnet PDF still holds of it is kept: close the file, and it is offered the next time Garnet PDF starts.${missing}`,
      ),
    () =>
      toast(
        `${tab.file.name} could not be reopened. Close it and open it again.${
          event.notApplied.length ? ` Not saved: ${listChanges(event.notApplied)}.` : ''
        }`,
      ),
  );
}
raw.subscribe(onGuardEvent);
notShownActions.retry = (docId, pageId) => raw.retryPage(docId, pageId);
host.ctx.documents.subscribe('closed', (doc) => useNotShown.getState().forget(doc.docId));
export async function closeChoice(name: string) {
  return request('close', `Save changes to ${name}?`);
}

export async function encryptionChoice(recovered = false) {
  return request('encryption', 'Save encrypted document', recovered ? 'recovery' : undefined);
}

export function printChoice(total: number) {
  return request('print', 'Print document', String(total));
}
