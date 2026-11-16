/**
 * The right-click menu of a place where text is typed: what it holds at each moment. Nothing is
 * drawn here (that is spelling.tsx), so that the rules can be held against every case by the tests.
 *
 * The menu is on screen before Chromium has gathered what it knows about the place, because finding
 * suggestions takes Chromium longer the more languages are ticked (a second and more with twelve),
 * and the window cannot do anything else meanwhile. So the editing commands are there at once, and
 * the suggestions are filled in when they arrive.
 */
import type { TextMenuAction, TextMenuData } from '../main/ipc/spelling-bridge';

export interface TextMenuEntry {
  /** The same for the same entry before and after the suggestions arrive. */
  id: string;
  /** 'line' divides two groups; 'note' says something and cannot be chosen. */
  kind: 'entry' | 'note' | 'line';
  label: string;
  disabled?: boolean;
  action?: TextMenuAction;
}

/**
 * The entries of the menu.
 * @param data what Chromium knows about the place, null until it has arrived. Until then the menu
 * holds the editing commands; whether the word under the pointer is marked, only Chromium can say.
 */
export function textMenuEntries(data: TextMenuData | null): TextMenuEntry[] {
  const entries: TextMenuEntry[] = [];
  const word = data?.word;
  if (word) {
    if (!data.suggestions.length)
      entries.push({ id: 'none', kind: 'note', label: 'No suggestions' });
    else
      for (const suggestion of data.suggestions.slice(0, 5))
        entries.push({
          id: `suggestion:${suggestion}`,
          kind: 'entry',
          label: suggestion,
          action: { kind: 'replace', word: suggestion },
        });
    entries.push(
      { id: 'line:spelling', kind: 'line', label: '' },
      { id: 'add', kind: 'entry', label: 'Add to dictionary', action: { kind: 'add', word } },
      { id: 'ignore', kind: 'entry', label: 'Ignore', action: { kind: 'ignore', word } },
      { id: 'line:editing', kind: 'line', label: '' },
    );
  }
  // Until Chromium has said which of them apply, the editing commands can all be chosen: one that
  // does not apply does nothing.
  const can = data?.can ?? { cut: true, copy: true, paste: true, selectAll: true };
  entries.push(
    { id: 'cut', kind: 'entry', label: 'Cut', disabled: !can.cut, action: { kind: 'cut' } },
    { id: 'copy', kind: 'entry', label: 'Copy', disabled: !can.copy, action: { kind: 'copy' } },
    { id: 'paste', kind: 'entry', label: 'Paste', disabled: !can.paste, action: { kind: 'paste' } },
    {
      id: 'selectAll',
      kind: 'entry',
      label: 'Select all',
      disabled: !can.selectAll,
      action: { kind: 'selectAll' },
    },
  );
  return entries;
}

/** The entries that can be chosen, in order: what the arrow keys move through. */
export const choosable = (entries: readonly TextMenuEntry[]): TextMenuEntry[] =>
  entries.filter((entry) => entry.kind === 'entry' && !entry.disabled);

/** The entry the arrow keys move to from `active` (null: none yet). Wraps round at both ends. */
export function nextEntry(
  entries: readonly TextMenuEntry[],
  active: string | null,
  step: 1 | -1 | 'first' | 'last',
): string | null {
  const list = choosable(entries);
  if (!list.length) return null;
  if (step === 'first') return list[0].id;
  if (step === 'last') return list[list.length - 1].id;
  const at = list.findIndex((entry) => entry.id === active);
  if (at < 0) return step === 1 ? list[0].id : list[list.length - 1].id;
  return list[(at + step + list.length) % list.length].id;
}

/**
 * How long after the menu last changed its shape a click is not acted on. When the suggestions arrive,
 * they go in at the top, where everyone looks for them, and the editing commands move down; a click
 * that was already on its way then lands on another entry than the one aimed at. Nobody reads a new
 * entry and clicks it in a quarter of a second.
 */
export const SETTLE_MS = 250;

/** True when a click made at `clickedAt` may be acted on, for a menu that last changed shape at `changedAt`. */
export const clickCounts = (clickedAt: number, changedAt: number): boolean =>
  clickedAt >= changedAt + SETTLE_MS;

/** Where the top left corner of the menu goes, so that the whole menu is inside the window. */
export function menuPlace(
  at: { x: number; y: number },
  size: { width: number; height: number },
  window: { width: number; height: number },
): { left: number; top: number } {
  const margin = 8;
  return {
    left: Math.max(margin, Math.min(at.x, window.width - size.width - margin)),
    top: Math.max(margin, Math.min(at.y, window.height - size.height - margin)),
  };
}
