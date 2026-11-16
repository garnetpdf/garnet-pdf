/**
 * Spelling in the window: where it is checked, the right-click menu of a place where text is typed,
 * and the Spelling section of Settings. The checking itself is Chromium's, set up in main
 * (src/main/spelling.ts) from dictionaries that are installed with the application.
 */
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import type { SpellingState, TextMenuData } from '../main/ipc/spelling-bridge';
import {
  clickCounts,
  menuPlace,
  nextEntry,
  SETTLE_MS,
  textMenuEntries,
  type TextMenuEntry,
} from './spelling-menu';
import './styles/spelling.css';

// Spelling is checked only where people write sentences. Those places say so themselves
// (spellCheck on the element); everything else (file names, page ranges, search) is left alone.
document.documentElement.setAttribute('spellcheck', 'false');

const TEXT_TYPES = new Set(['text', 'search', 'url', 'tel', 'email', 'password', 'number']);
/** True for a place where text can be typed. Chromium calls these "editable". */
export function isTextEntry(target: EventTarget | null): boolean {
  if (target instanceof HTMLTextAreaElement) return !target.readOnly && !target.disabled;
  if (target instanceof HTMLInputElement)
    return TEXT_TYPES.has(target.type) && !target.readOnly && !target.disabled;
  return target instanceof HTMLElement && target.isContentEditable;
}
/** The whole place where text is typed that an element belongs to: the field, or the edit box. */
function textEntryOf(target: EventTarget | null): HTMLElement | null {
  if (!isTextEntry(target)) return null;
  let place = target as HTMLElement;
  while (place.parentElement?.isContentEditable) place = place.parentElement;
  return place;
}
// ---------------------------------------------------------------------------------------------
// The right-click menu of a place where text is typed.
//
// Chromium gathers what it knows about the place (the marked word, its suggestions, which editing
// commands apply) before it tells anyone about a right-click, and it looks for suggestions in every
// ticked language first: a second and more with twelve, during which the window can do nothing.
// So on Windows and Linux the window holds the right-click back, draws its menu with the editing
// commands at once, and only then has Chromium gather its data (main presses Shift+F10 for it, the
// key for the menu of the place the caret is in). The suggestions are filled in when they arrive.
// On a Mac the system finds the suggestions while it checks, there is nothing to wait for, and the
// menu is drawn when Chromium's data arrive.
// ---------------------------------------------------------------------------------------------
interface OpenMenu {
  /** Counts the menus of this run: Chromium's answer is for one of them only. */
  id: number;
  x: number;
  y: number;
  /** The place where text is typed that the menu belongs to. */
  place: HTMLElement;
  /** What Chromium knows about the place; null until it has arrived. */
  data: TextMenuData | null;
  /** When the entries last changed place (performance.now()). */
  changedAt: number;
  /** The entry the arrow keys are on. */
  active: string | null;
}
let menu: OpenMenu | null = null;
let menus = 0;
const watchers = new Set<() => void>();
function show(next: OpenMenu | null): void {
  menu = next;
  for (const watcher of watchers) watcher();
}
/** True where the right-click is not held back: the menu is drawn when Chromium's data arrive. */
let direct = /Mac/i.test(navigator.userAgent);
/** How many menus in a row Chromium gave no answer for. */
let unanswered = 0;
/** The last right-click that was not held back, until Chromium's data for it arrive. */
let passed: { id: number; x: number; y: number; place: HTMLElement } | null = null;
/**
 * Set from the moment main is asked to press Shift+F10 for a menu until the key has come and gone:
 * which menu it is for, and whether the right-click that the key makes has been seen.
 */
let asking: { id: number; place: HTMLElement; seen: boolean } | null = null;
/** True from a press of a mouse button on the menu until that button is let go. */
let pressedOnMenu = false;

/** Nothing else in the window hears of the event, and Chromium does nothing more with it. */
const swallow = (event: Event) => {
  event.preventDefault();
  event.stopImmediatePropagation();
};
const menuBox = () => document.querySelector<HTMLElement>('[data-testid=text-menu]');
/**
 * True for a mouse event over the menu. Told by where the pointer is, not by what the event names
 * as its target: until Chromium's data are in, the menu lets the mouse through to the text under
 * it (see .text-menu in spelling.css), and a click made in that time still belongs to the menu.
 */
function overMenu(event: MouseEvent): boolean {
  const box = menuBox()?.getBoundingClientRect();
  return (
    !!menu &&
    !!box &&
    event.clientX >= box.left &&
    event.clientX <= box.right &&
    event.clientY >= box.top &&
    event.clientY <= box.bottom
  );
}
function closeMenu(): void {
  if (menu) show(null);
}
function fill(data: TextMenuData): void {
  if (!menu) return;
  const before = textMenuEntries(menu.data).map((entry) => entry.id);
  const after = textMenuEntries(data);
  const moved =
    before.length !== after.length || after.some((entry, at) => entry.id !== before[at]);
  show({
    ...menu,
    data,
    changedAt: moved ? performance.now() : menu.changedAt,
    active: after.some((entry) => entry.id === menu!.active && !entry.disabled)
      ? menu.active
      : null,
  });
}
function choose(entry: TextMenuEntry, clickedAt?: number): void {
  if (!menu || !entry.action || entry.disabled) return;
  // A click that was on its way while the entries moved is not acted on (see SETTLE_MS).
  if (clickedAt !== undefined && !clickCounts(clickedAt, menu.changedAt)) return;
  void window.garnet.spelling.menu.run(entry.action).catch(() => undefined);
  closeMenu();
}
/** After the menu has been drawn: Chromium is asked for its data of the place. */
function askChromium(id: number): void {
  if (menu?.id !== id || menu.data) return;
  asking = { id, place: menu.place, seen: false };
  void window.garnet.spelling.menu.ask(id, true).catch(() => undefined);
  // While Chromium looks for suggestions no timer runs here, so this is not a limit on that. It only
  // notices an answer that never comes. The menu is then complete without suggestions; and on a
  // system where Shift+F10 opens no menu, which shows as no answer twice in a row, a right-click is
  // not held back from then on: the menu is drawn when Chromium's data arrive, as on a Mac.
  setTimeout(() => {
    setTimeout(() => {
      if (asking?.id === id) asking = null; // the key never came: the next one is the user's own
      if (menu?.id !== id || menu.data) return;
      if (++unanswered >= 2) direct = true;
      fill({
        word: '',
        suggestions: [],
        can: { cut: true, copy: true, paste: true, selectAll: true },
      });
    }, 500);
  }, 3000);
}

function rightClick(event: MouseEvent): void {
  if (asking && !asking.seen && event.button !== 2) {
    // The Shift+F10 that main pressed for a menu (a key, not the right mouse button): Chromium
    // goes on from here and its data follow. Should that menu be gone by now, or the caret be
    // somewhere else, nothing comes of it.
    asking.seen = true;
    if (menu?.id !== asking.id || textEntryOf(event.target) !== asking.place) swallow(event);
    return;
  }
  if (overMenu(event)) {
    swallow(event); // a right-click on the menu itself
    return;
  }
  const place = textEntryOf(event.target);
  if (!place) {
    closeMenu(); // somewhere else: the menus of the window, as always
    return;
  }
  const at = { x: event.clientX, y: event.clientY };
  if (direct) {
    // Not held back: Chromium goes on, and main is told which right-click its data will be for.
    passed = { id: ++menus, ...at, place };
    void window.garnet.spelling.menu.ask(passed.id, false).catch(() => undefined);
    return;
  }
  event.preventDefault();
  show({ id: ++menus, ...at, place, data: null, changedAt: performance.now(), active: null });
}
// One menu, never two. A right-click where text is typed belongs to the text menu drawn here
// (spelling suggestions, Cut, Copy, Paste). It is kept from every other menu of the window, before
// any of them hears of it; a right-click anywhere else goes on to them as it always did.
window.addEventListener(
  'contextmenu',
  (event) => {
    if (isTextEntry(event.target)) event.stopPropagation();
    rightClick(event);
  },
  true,
);
window.garnet.spelling.menu.onData((data, asked) => {
  if (menu && asked === menu.id) {
    unanswered = 0;
    fill(data);
  } else if (passed && asked === passed.id) {
    // The last right-click that was not held back: the whole menu at once.
    const { id, x, y, place } = passed;
    passed = null;
    show({ id, x, y, place, data, changedAt: performance.now(), active: null });
  }
});

for (const type of ['keydown', 'keyup'] as const)
  window.addEventListener(
    type,
    (event) => {
      if (asking && event.key === 'F10' && event.shiftKey) {
        // The key main presses for the menu: nothing else in the window is to take it for a key.
        event.stopImmediatePropagation();
        if (type === 'keyup') asking = null;
        return;
      }
      if (!menu || type === 'keyup') return;
      const entries = textMenuEntries(menu.data);
      const move = (step: 1 | -1 | 'first' | 'last') => {
        show({ ...menu!, active: nextEntry(entries, menu!.active, step) });
        swallow(event);
      };
      // The keys of a menu, pressed by themselves. Anything else is meant for the text: the menu
      // goes away and the key does what it does there.
      const plain = !event.ctrlKey && !event.altKey && !event.metaKey;
      if (plain && event.key === 'Escape') {
        closeMenu();
        swallow(event);
      } else if (plain && event.key === 'ArrowDown') move(1);
      else if (plain && event.key === 'ArrowUp') move(-1);
      else if (plain && event.key === 'Home') move('first');
      else if (plain && event.key === 'End') move('last');
      else if (plain && (event.key === 'Enter' || event.key === ' ') && menu.active) {
        const entry = entries.find((candidate) => candidate.id === menu!.active);
        if (entry) choose(entry);
        swallow(event);
      } else if (!['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) closeMenu();
    },
    true,
  );
// The mouse on the menu: the caret stays where it is, and nothing else in the window takes a press
// on the menu for a press outside the place where text is being typed. A press anywhere else takes
// the menu away and does what it does there. The button that opened the menu is let go over its
// corner; that belongs to the right-click, not to the menu, and goes where it always went.
for (const type of ['pointerdown', 'mousedown'] as const)
  window.addEventListener(
    type,
    (event) => {
      pressedOnMenu = overMenu(event);
      if (pressedOnMenu) swallow(event);
      else closeMenu();
    },
    true,
  );
for (const type of ['pointerup', 'mouseup', 'auxclick', 'dblclick'] as const)
  window.addEventListener(
    type,
    (event) => {
      if (pressedOnMenu) swallow(event);
    },
    true,
  );
window.addEventListener(
  'click',
  (event) => {
    const mine = pressedOnMenu;
    pressedOnMenu = false; // the click ends what the press began
    if (!mine) return;
    swallow(event);
    if (!menu || !overMenu(event)) return;
    // The entry under the pointer, by its place on screen.
    const entries = textMenuEntries(menu.data);
    const rows = [...(menuBox()?.querySelectorAll<HTMLElement>('[data-entry]') ?? [])];
    const row = rows.find((candidate) => {
      const box = candidate.getBoundingClientRect();
      return event.clientY >= box.top && event.clientY < box.bottom;
    });
    const entry = entries.find((candidate) => candidate.id === row?.dataset.entry);
    if (entry) choose(entry, event.timeStamp);
  },
  true,
);
window.addEventListener(
  'wheel',
  (event) => {
    if (menu && !overMenu(event)) closeMenu();
  },
  { capture: true, passive: true },
);
window.addEventListener('resize', closeMenu);
window.addEventListener('blur', closeMenu);
window.addEventListener(
  'focusout',
  (event) => {
    if (menu && event.target === menu.place) closeMenu();
  },
  true,
);

function TextMenu() {
  const open = useSyncExternalStore(
    (watcher) => {
      watchers.add(watcher);
      return () => watchers.delete(watcher);
    },
    () => menu,
  );
  const box = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ id: number; left: number; top: number } | null>(null);
  const [settled, setSettled] = useState(false);
  const entries = open ? textMenuEntries(open.data) : [];
  useLayoutEffect(() => {
    if (!open || !box.current) return;
    const rect = box.current.getBoundingClientRect();
    const next = menuPlace(
      { x: open.x, y: open.y },
      { width: rect.width, height: rect.height },
      { width: window.innerWidth, height: window.innerHeight },
    );
    setPlace((last) =>
      last && last.id === open.id && last.left === next.left && last.top === next.top
        ? last
        : { id: open.id, ...next },
    );
  }, [open]);
  useEffect(() => {
    if (!open || open.data || direct) return;
    // Drawn first, asked after: the timer runs once the frame with the menu is on screen.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const frame = requestAnimationFrame(() => {
      timer = setTimeout(() => askChromium(open.id), 0);
    });
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [open?.id]); // once for each menu
  useEffect(() => {
    if (!open) return;
    setSettled(false);
    const timer = setTimeout(() => setSettled(true), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [open?.id, open?.changedAt]);
  if (!open) return null;
  const placed = place?.id === open.id;
  const suggestions = open.data?.suggestions ?? [];
  return (
    <div
      ref={box}
      role="menu"
      aria-label="Text"
      className="context-menu text-menu"
      data-testid="text-menu"
      data-ready={open.data ? 'true' : 'false'}
      data-settled={settled ? 'true' : 'false'}
      style={{
        left: placed ? place.left : open.x,
        top: placed ? place.top : open.y,
        visibility: placed ? 'visible' : 'hidden',
      }}
    >
      {entries.map((entry) =>
        entry.kind === 'line' ? (
          <div key={entry.id} role="separator" className="text-menu-line" />
        ) : entry.kind === 'note' ? (
          <div key={entry.id} role="menuitem" aria-disabled="true" className="text-menu-note">
            {entry.label}
          </div>
        ) : (
          // Chosen by the click handler on the window above, which goes by the place of the pointer.
          <button
            key={entry.id}
            type="button"
            role="menuitem"
            tabIndex={-1}
            disabled={entry.disabled}
            data-entry={entry.id}
            className={entry.id === open.active ? 'active' : undefined}
          >
            {entry.label}
          </button>
        ),
      )}
      {/* The caret stays in the text, so the menu is said aloud from here. */}
      <span className="text-menu-said" aria-live="polite">
        {!open.data?.word
          ? 'Text menu'
          : suggestions.length
            ? `Suggestions: ${suggestions.join(', ')}`
            : 'No suggestions'}
      </span>
    </div>
  );
}
const menuHost = document.createElement('div');
document.body.append(menuHost);
createRoot(menuHost).render(<TextMenu />);

/** The Spelling section of Settings. */
export function SpellingSettings() {
  const [state, setState] = useState<SpellingState | null>(null);
  const asked = useRef(0);
  useEffect(() => {
    let open = true;
    void window.garnet.spelling
      .get()
      .then((next) => open && setState(next))
      .catch(() => undefined);
    return () => {
      open = false;
    };
  }, []);
  if (!state) return null;
  const change = (patch: { enabled?: boolean; languages?: string[]; removeWord?: string }) => {
    // Shown at once; main then answers with what really applies. Only the answer to the last
    // change counts: an earlier one, arriving late, would untick a box that was ticked after it.
    setState({
      ...state,
      enabled: patch.enabled ?? state.enabled,
      languages: state.languages.map((language) => ({
        ...language,
        selected: patch.languages ? patch.languages.includes(language.code) : language.selected,
      })),
      words: state.words.filter((word) => word !== patch.removeWord),
    });
    const mine = ++asked.current;
    void window.garnet.spelling
      .set(patch)
      .then((next) => mine === asked.current && setState(next))
      .catch(() => undefined);
  };
  const chosen = state.languages.filter((language) => language.selected).map(({ code }) => code);
  return (
    <section className="spelling-settings" aria-label="Spelling">
      <h3>Spelling</h3>
      <label className="field">
        Check spelling as I type
        <input
          type="checkbox"
          checked={state.enabled}
          onChange={(e) => change({ enabled: e.target.checked })}
        />
      </label>
      {state.source === 'system' ? (
        <p className="settings-help">
          Your Mac checks the spelling, in the languages chosen in System Settings.
        </p>
      ) : state.languages.length ? (
        <>
          <fieldset className="spelling-languages" disabled={!state.enabled}>
            <legend>Languages</legend>
            {state.languages.map((language) => (
              <label key={language.code}>
                <input
                  type="checkbox"
                  checked={language.selected}
                  onChange={(e) =>
                    change({
                      languages: e.target.checked
                        ? [...chosen, language.code]
                        : chosen.filter((code) => code !== language.code),
                    })
                  }
                />
                {language.name}
              </label>
            ))}
          </fieldset>
          <p className="settings-help">
            {state.enabled && !chosen.length && 'Tick a language to check spelling. '}
            The dictionaries are installed with Garnet PDF. Nothing is fetched from the internet.
          </p>
        </>
      ) : (
        <p className="settings-help">
          The dictionaries are missing. Install Garnet PDF again to check spelling.
        </p>
      )}
      <div className="spelling-words" role="group" aria-labelledby="spelling-words-title">
        <p id="spelling-words-title" className="spelling-words-title">
          Words you added
        </p>
        {state.words.length ? (
          <ul>
            {state.words.map((word) => (
              <li key={word}>
                <span>{word}</span>
                <button
                  type="button"
                  aria-label={`Remove ${word}`}
                  onClick={() => change({ removeWord: word })}
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="settings-help">
            None yet. To add a word, right-click it where it is marked and choose Add to dictionary.
          </p>
        )}
      </div>
    </section>
  );
}
