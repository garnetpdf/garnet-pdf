/**
 * Fill & Sign mode: fill form fields, sign with a typed, drawn or imported signature (kept encrypted
 * on this computer when the system allows it), add initials, text, today's date, ticks, crosses and
 * dots, then optionally flatten them into the page. Placed items are annotations marked as
 * Fill & Sign items, so they can be moved and resized until flattened.
 */
import {
  ArrowDownToLine,
  CalendarDays,
  Check,
  Dot,
  Layers,
  PenTool,
  RotateCcw,
  Signature,
  SquareDashed,
  Type,
  X,
} from 'lucide-react';
import { definePlugin, type EditPage } from '../../plugin-host/types';
import type { FillSignKind } from '../../../engine/tools/annots/types';
import { useApp } from '../../store';
import { connectAnnotStore, flattenAnnotations, useAnnots } from '../comment/shared/store';
import { mountDialogRoot, openDialog } from '../comment/shared/ui-root';
import { installAnnotKeys } from '../comment/shared/keys';
import {
  connectForms,
  flattenForm,
  OUTSIDE_STANDARD_FONTS,
  resetForm,
  setHighlight,
  useForms,
  type FormWidget,
} from '../forms/store';
import { loadSignStore, useSignStore, type StoredSignItem } from './store';
import { SignatureDialog, SignaturePicker, type SignKind } from './SignatureDialog';
import { FillSignSelectOverlay, PlaceOverlay, setFillSignApi, signInto, usePlacing } from './tools';
import '../comment/comment.css';
import '../forms/forms.css';
import './fill-sign.css';

const MODE = 'Fill & Sign';
const SELECT = 'fillsign.select';
const PLACE = 'fillsign.place';

export default definePlugin({
  id: 'fill-sign',
  name: 'Fill & Sign',
  version: '1.0.0',
  activate(ctx) {
    const disposers: (() => void)[] = [connectAnnotStore(ctx, 'fill-sign'), connectForms(ctx, 'fill-sign'), mountDialogRoot()];
    const own = (id: string | null) => id === SELECT || id === PLACE;

    const finish = () => {
      usePlacing.setState({ placement: null });
      if (useApp.getState().mode === MODE) ctx.tools.activate(SELECT);
    };
    const place = (kind: FillSignKind, item?: StoredSignItem) => {
      const app = useApp.getState();
      if (app.mode !== MODE) app.set({ mode: MODE });
      if (useApp.getState().hand) useApp.getState().set({ hand: false });
      useAnnots.getState().set({ selected: null, popup: null, editing: null });
      usePlacing.setState({ placement: { kind, item } });
      ctx.tools.activate(PLACE);
    };

    const create = (kind: SignKind, then: (item: StoredSignItem) => void) =>
      void openDialog(kind === 'initials' ? 'Create initials' : 'Create signature', (close) => (
        <SignatureDialog kind={kind} close={close} onDone={then} />
      ), { wide: true });
    const choose = async (kind: SignKind, then: (item: StoredSignItem) => void) => {
      await loadSignStore();
      const saved = useSignStore.getState().items.filter((i) => i.kind === kind);
      if (!saved.length) {
        create(kind, then);
        return;
      }
      void openDialog(kind === 'initials' ? 'Your initials' : 'Your signatures', (close) => (
        <SignaturePicker kind={kind} close={close} onPick={then} onCreate={() => create(kind, then)} />
      ));
    };
    setFillSignApi({
      finish,
      signField: (w: FormWidget) => void choose('signature', (item) => void signInto(w, item)),
    });

    const SelectOverlay = ({ page }: { page: EditPage }) => <FillSignSelectOverlay page={page} />;
    ctx.tools.register({ id: SELECT, cursor: 'default', overlay: SelectOverlay });
    ctx.tools.register({ id: PLACE, cursor: 'copy', overlay: PlaceOverlay });

    const hasDoc = () => !!ctx.documents.active();
    /** True while the thing being put on the page is of this kind: its button is shown pressed. */
    const placing = (kind: FillSignKind) => () =>
      ctx.tools.active() === PLACE && usePlacing.getState().placement?.kind === kind;
    const hasFields = () => useForms.getState().widgets.some((w) => w.type !== 'button' && w.type !== 'signature');
    /** Choosing the thing in hand a second time puts it down. */
    const toggle = (kind: FillSignKind) => () => (placing(kind)() ? finish() : place(kind));
    const commands: {
      id: string;
      title: string;
      icon: typeof Signature;
      run: () => void | Promise<void>;
      enabled?: () => boolean;
      active?: () => boolean;
    }[] = [
      { id: 'fillsign.sign', title: 'Sign', icon: Signature, active: placing('signature'), run: () => (placing('signature')() ? finish() : choose('signature', (item) => place('signature', item))) },
      { id: 'fillsign.initials', title: 'Initials', icon: PenTool, active: placing('initials'), run: () => (placing('initials')() ? finish() : choose('initials', (item) => place('initials', item))) },
      { id: 'fillsign.text', title: 'Add text', icon: Type, active: placing('text'), run: toggle('text') },
      { id: 'fillsign.date', title: 'Add date', icon: CalendarDays, active: placing('date'), run: toggle('date') },
      { id: 'fillsign.tick', title: 'Tick', icon: Check, active: placing('tick'), run: toggle('tick') },
      { id: 'fillsign.cross', title: 'Cross', icon: X, active: placing('cross'), run: toggle('cross') },
      { id: 'fillsign.dot', title: 'Dot', icon: Dot, active: placing('dot'), run: toggle('dot') },
      {
        id: 'fillsign.highlight',
        title: 'Highlight fields',
        icon: SquareDashed,
        active: () => useForms.getState().highlight,
        run: () => {
          const on = !useForms.getState().highlight;
          setHighlight(on);
          ctx.ui.toast(on ? 'The boxes to fill are shown in colour.' : 'The boxes to fill are no longer coloured.');
          ctx.tools.activate(ctx.tools.active());
        },
      },
      {
        id: 'fillsign.reset',
        title: 'Reset form',
        icon: RotateCcw,
        enabled: () => hasDoc() && hasFields(),
        run: async () => {
          if (await ctx.ui.confirm('Clear every form field back to its default value? You can undo this.')) await resetForm();
        },
      },
      {
        id: 'fillsign.flattenForm',
        title: 'Flatten form',
        icon: Layers,
        enabled: () => hasDoc() && hasFields(),
        run: async () => {
          const widgets = useForms.getState().widgets;
          const lists = widgets.some((w) => w.type === 'listbox' && w.values.length);
          const unseen = widgets.some((w) => w.type !== 'listbox' && OUTSIDE_STANDARD_FONTS.test(w.value));
          const message =
            'Make the form permanent? The filled values become part of the page and the fields can no longer be edited. You can undo this.' +
            (lists ? ' Selections in list boxes are not shown afterwards.' : '') +
            (unseen
              ? ' Arabic and other text the standard PDF fonts cannot show is left out of the fields; add it with Type an answer instead.'
              : '');
          if (await ctx.ui.confirm(message)) await flattenForm();
        },
      },
      {
        id: 'fillsign.flattenItems',
        title: 'Flatten signatures and text',
        icon: ArrowDownToLine,
        run: async () => {
          const count = useAnnots.getState().items.filter((a) => a.fillSign).length;
          if (!count) {
            ctx.ui.toast('There are no signatures or added text to make permanent.');
            return;
          }
          if (
            await ctx.ui.confirm(
              'Make your signatures and added text part of the page? They can no longer be moved or removed. You can undo this.',
            )
          ) {
            const baked = await flattenAnnotations('fill-sign');
            if (baked) ctx.ui.toast(`${baked} ${baked === 1 ? 'item is' : 'items are'} now part of the page.`);
          }
        },
      },
    ];
    for (const command of commands) {
      ctx.commands.register({ ...command, enabled: command.enabled ?? hasDoc });
      ctx.toolbar.addItem(MODE, { id: command.id, command: command.id });
    }

    const enter = () =>
      queueMicrotask(() => {
        if (useApp.getState().mode === MODE && !own(ctx.tools.active())) ctx.tools.activate(SELECT);
      });
    const leave = () => {
      usePlacing.setState({ placement: null });
      if (own(ctx.tools.active())) ctx.tools.activate(null);
      useAnnots.getState().set({ draft: null, editing: null });
    };
    disposers.push(
      useApp.subscribe((s, previous) => {
        if (s.mode === previous.mode) return;
        if (previous.mode === MODE) leave();
        if (s.mode === MODE) enter();
      }),
      installAnnotKeys({
        active: () => useApp.getState().mode === MODE,
        allow: (a) => !!a.fillSign,
        onEscape: () => {
          if (!usePlacing.getState().placement) return false;
          finish();
          return true;
        },
      }),
    );
    if (useApp.getState().mode === MODE) enter();
    return () => {
      leave();
      disposers.reverse().forEach((d) => d());
    };
  },
});
