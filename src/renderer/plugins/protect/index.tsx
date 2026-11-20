import {
  Eraser,
  Lock,
  LockOpen,
  ScanSearch,
  ShieldAlert,
  SquareDashed,
  TextSelect,
} from 'lucide-react';
import { definePlugin } from '../../plugin-host/types';
import { useApp } from '../../store';
import { addPassword, removePassword } from './password';
import { applyRedactions, findAndRedact, thumbnailRefresh } from './redact';
import { sanitizeDocument } from './sanitize';
import {
  AREA_TOOL,
  areaTool,
  hasMarks,
  MarkLabel,
  markSelection,
  refreshMarks,
  refreshRecentThumbnail,
  watchSelection,
} from './marking';
import { errorText } from './kit';

export default definePlugin({
  id: 'protect',
  name: 'Protect and redact',
  version: '1.0.0',
  activate(ctx) {
    const hasDocument = () => !!ctx.documents.active();
    const guard = (run: () => Promise<void>) => () =>
      run().catch((error) => ctx.ui.toast(errorText(error)));
    const commands = [
      {
        id: 'protect.addPassword',
        title: 'Add password',
        label: 'Add password',
        icon: Lock,
        run: guard(() => addPassword(ctx)),
      },
      {
        id: 'protect.removePassword',
        title: 'Remove password',
        label: 'Remove password',
        icon: LockOpen,
        run: guard(() => removePassword(ctx)),
      },
      {
        id: 'protect.markArea',
        title: 'Mark area for redaction',
        label: 'Mark area',
        icon: SquareDashed,
        active: () => ctx.tools.active() === AREA_TOOL,
        run: () => {
          const active = ctx.tools.active() === AREA_TOOL;
          if (!active && useApp.getState().mode !== 'Protect')
            useApp.getState().set({ mode: 'Protect' });
          ctx.tools.activate(active ? null : AREA_TOOL);
          if (!active) ctx.ui.toast('Drag over what you want to hide. Press Escape to stop.');
        },
      },
      {
        id: 'protect.markSelection',
        title: 'Mark selected text for redaction',
        label: 'Mark selection',
        icon: TextSelect,
        run: guard(() => markSelection(ctx)),
      },
      {
        id: 'protect.findRedact',
        title: 'Find and redact',
        label: 'Find and redact',
        icon: ScanSearch,
        run: guard(() => findAndRedact(ctx)),
      },
      {
        id: 'protect.apply',
        title: 'Apply redactions',
        label: 'Apply redactions',
        icon: Eraser,
        run: guard(() => applyRedactions(ctx)),
      },
      {
        id: 'protect.sanitize',
        title: 'Sanitize document',
        label: 'Sanitize',
        icon: ShieldAlert,
        run: guard(() => sanitizeDocument(ctx)),
      },
    ];
    const disposers = commands.flatMap(({ label, ...command }) => [
      ctx.commands.register({ ...command, enabled: hasDocument }),
      ctx.toolbar.addItem('Protect', { id: command.id, command: command.id, label }),
    ]);
    disposers.push(ctx.tools.register(areaTool(ctx)), watchSelection(ctx));
    // The newest mark on a page says that it is only a mark. The list of marks is read again when the
    // document changes while it has marks (an undo, a mark made from a search), when Protect is
    // picked and when another document comes to the front.
    let markTimer: ReturnType<typeof setTimeout> | undefined;
    const marksSoon = () => {
      clearTimeout(markTimer);
      markTimer = setTimeout(() => void refreshMarks(ctx, ctx.documents.active()?.docId), 120);
    };
    disposers.push(
      ctx.decorations.register('protect.mark-label', MarkLabel),
      ctx.documents.subscribe('changed', (doc) => {
        if (hasMarks(doc.docId) || useApp.getState().mode === 'Protect') marksSoon();
      }),
      ctx.documents.subscribe('closed', () => marksSoon()),
      useApp.subscribe((state, previous) => {
        if (
          (state.mode === 'Protect' && previous.mode !== 'Protect') ||
          (state.activeId !== previous.activeId && state.mode === 'Protect')
        )
          marksSoon();
      }),
      () => clearTimeout(markTimer),
    );
    const stopTool = () => {
      if (ctx.tools.active() === AREA_TOOL) ctx.tools.activate(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') stopTool();
    };
    window.addEventListener('keydown', onKey);
    disposers.push(() => window.removeEventListener('keydown', onKey));
    disposers.push(
      useApp.subscribe((state, previous) => {
        if (state.mode !== previous.mode || state.activeId !== previous.activeId) stopTool();
      }),
    );
    disposers.push(
      ctx.documents.subscribe('saved', (doc) => {
        if (thumbnailRefresh.delete(doc.docId))
          void refreshRecentThumbnail(ctx, doc.docId).catch(() => {});
      }),
    );
    return () => disposers.forEach((dispose) => dispose());
  },
});
