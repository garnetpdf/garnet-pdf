import { useEffect, useRef, useState } from 'react';
import { FileText } from 'lucide-react';
import { definePlugin, type PluginContext } from '../../plugin-host/types';
import { parsePageRange, safeBaseName } from '../../../engine/tools/export/pages';
import { pageNotShown } from '../../../engine/guard';
import type { WordPage } from '../../../engine/word/model';
import { errorText, Field, openDialog, Progress, tabFor, withIsolatedCopy } from '../protect/kit';
import { exportNotes } from './notes';

type Scope = 'all' | 'current' | 'range';

interface Done {
  name: string;
  token: string;
  notes: string[];
}

function WordForm({ ctx, docId, close }: { ctx: PluginContext; docId: string; close: () => void }) {
  const tab = tabFor(docId)!;
  const count = tab.info.pageCount;
  const [scope, setScope] = useState<Scope>('all');
  const [range, setRange] = useState('');
  const [error, setError] = useState('');
  const [progress, setProgress] = useState<{ label: string; done: number; total: number } | null>(
    null,
  );
  const [done, setDone] = useState<Done | null>(null);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);
  let indices: number[] = [];
  let rangeError = '';
  try {
    indices =
      scope === 'all'
        ? Array.from({ length: count }, (_, i) => i)
        : scope === 'current'
          ? [tab.page ?? 0]
          : parsePageRange(range, count);
  } catch (cause) {
    rangeError = errorText(cause);
  }

  const run = async () => {
    if (!indices.length) return setError(rangeError || 'Choose at least one page.');
    setError('');
    const place = await window.garnet.word.choose({
      suggestedName: `${safeBaseName(tab.file.name)}.docx`,
    });
    if (!place) return;
    const controller = new AbortController();
    abort.current = controller;
    const reading = (n: number) =>
      setProgress({ label: 'Reading pages', done: n, total: indices.length });
    reading(0);
    const pages: WordPage[] = [];
    const leftOut: number[] = [];
    try {
      const file = await withIsolatedCopy(ctx, docId, async (client, copy) => {
        for (const [k, index] of indices.entries()) {
          if (controller.signal.aborted) throw new Error('CANCELLED');
          // a page the engine gave up on (too complex to read) is left out and named at the end
          const page = await client
            .call(
              'word.page',
              { docId: copy.docId, pageId: copy.pages[index].id },
              { signal: controller.signal },
            )
            .catch((cause) => {
              if (!pageNotShown(cause)) throw cause;
              leftOut.push(index + 1);
              return null;
            });
          if (page) pages.push(page);
          reading(k + 1);
        }
        if (!pages.length) throw new Error('No page could be read.');
        setProgress({ label: 'Writing the Word file', done: 0, total: 0 });
        return client.call(
          'word.build',
          { docId: copy.docId, pages, title: safeBaseName(tab.file.name) },
          { signal: controller.signal },
        );
      });
      if (controller.signal.aborted) throw new Error('CANCELLED');
      const saved = await window.garnet.word.write({ token: place.token, bytes: file.bytes });
      setDone({ name: saved.name, token: place.token, notes: exportNotes(pages, leftOut) });
    } catch (cause) {
      if (controller.signal.aborted || String(cause).includes('CANCELLED'))
        ctx.ui.toast('Export to Word cancelled.');
      else setError(errorText(cause));
    } finally {
      setProgress(null);
    }
  };

  if (done)
    return (
      <div className="p4b-form" data-testid="word-dialog">
        <p role="status" data-testid="word-done">
          Saved {done.name}.
        </p>
        {done.notes.map((note) => (
          <p className="p4b-hint" key={note}>
            {note}
          </p>
        ))}
        <footer>
          <button
            type="button"
            onClick={() => void window.garnet.word.reveal({ token: done.token })}
          >
            Show in folder
          </button>
          <button type="button" className="primary" onClick={close}>
            Close
          </button>
        </footer>
      </div>
    );
  if (progress)
    return (
      <div className="p4b-form" data-testid="word-dialog">
        <Progress
          label={progress.label}
          done={progress.done}
          total={progress.total}
          onCancel={() => abort.current?.abort()}
        />
      </div>
    );
  return (
    <div className="p4b-form" data-testid="word-dialog">
      <Field label="Pages">
        <span className="p4b-row">
          <select
            aria-label="Pages to export"
            value={scope}
            onChange={(e) => setScope(e.target.value as Scope)}
          >
            <option value="all">All pages ({count})</option>
            <option value="current">Current page</option>
            <option value="range">Page range</option>
          </select>
          {scope === 'range' && (
            <input
              aria-label="Page range"
              placeholder="For example 1-3, 5"
              value={range}
              style={{ flex: 1 }}
              onChange={(e) => setRange(e.target.value)}
            />
          )}
        </span>
      </Field>
      <p className="p4b-hint">
        Text, headings, lists and tables become text you can edit in Word. Photos and drawings come
        out as pictures. This document is not changed.
      </p>
      {(error || rangeError) && (
        <p className="p4b-error" role="alert">
          {error || rangeError}
        </p>
      )}
      <footer>
        <button type="button" onClick={close}>
          Cancel
        </button>
        <button
          type="button"
          className="primary"
          disabled={!indices.length}
          onClick={() => void run()}
        >
          Export
        </button>
      </footer>
    </div>
  );
}

export default definePlugin({
  id: 'word',
  name: 'Export to Word',
  version: '1.0.0',
  activate(ctx) {
    const disposers = [
      ctx.commands.register({
        id: 'word.export',
        title: 'Export to Word',
        icon: FileText,
        enabled: () => !!ctx.documents.active(),
        run: async () => {
          const doc = ctx.documents.active();
          if (doc)
            await openDialog<void>('Export to Word', (close) => (
              <WordForm ctx={ctx} docId={doc.docId} close={close} />
            ));
        },
      }),
      ctx.toolbar.addItem('Tools', {
        id: 'word.export',
        command: 'word.export',
        label: 'Export to Word',
      }),
    ];
    return () => disposers.forEach((dispose) => dispose());
  },
});
