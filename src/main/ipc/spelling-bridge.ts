/**
 * Spelling: renderer-facing contract. Pure types plus the preload factory, so the preload bundle
 * never imports Electron main-process modules.
 */
export interface SpellingState {
  /**
   * 'bundled': the dictionaries inside the application (Windows, Linux).
   * 'system': the computer's own spelling checker with its own languages (macOS).
   */
  source: 'bundled' | 'system';
  enabled: boolean;
  /** The languages that can be checked, in the order they are offered. Empty for 'system'. */
  languages: Array<{ code: string; name: string; selected: boolean }>;
  /** The words added with "Add to dictionary", in the order of the alphabet. */
  words: string[];
}

/**
 * What Chromium knows about the place of a right-click where text is typed: the marked word under
 * it, if any, with suggestions, and which editing commands can be used there.
 */
export interface TextMenuData {
  /** The marked word, or '' when the word there is not marked. */
  word: string;
  /** Up to five suggestions for it. */
  suggestions: string[];
  can: { cut: boolean; copy: boolean; paste: boolean; selectAll: boolean };
}
/** What an entry of the text menu does. Carried out by main, on the place the caret is in. */
export type TextMenuAction =
  | { kind: 'replace'; word: string }
  | { kind: 'add'; word: string }
  | { kind: 'ignore'; word: string }
  | { kind: 'cut' | 'copy' | 'paste' | 'selectAll' };

export interface SpellingBridge {
  get(): Promise<SpellingState>;
  set(patch: {
    enabled?: boolean;
    languages?: string[];
    /** Takes a word out of the words that were added. */
    removeWord?: string;
  }): Promise<SpellingState>;
  menu: {
    /**
     * Tells main that Chromium's next menu data are for the menu with this number; they arrive
     * through onData with it. With `press`, main also has Chromium gather them now, for the place
     * the caret is in; without, Chromium is already doing so for a right-click of its own.
     */
    ask(menu: number, press: boolean): Promise<void>;
    /**
     * @param listener called with the menu data and the number of the menu they are for; null
     * when no menu was named for them.
     */
    onData(listener: (data: TextMenuData, menu: number | null) => void): () => void;
    run(action: TextMenuAction): Promise<void>;
  };
}

declare module '../../shared/ipc' {
  interface GarnetBridge {
    spelling: SpellingBridge;
  }
}

export function createSpellingBridge(
  invoke: <T>(method: string, payload?: unknown) => Promise<T>,
  listen: (channel: string, listener: (value: unknown) => void) => () => void,
): SpellingBridge {
  return {
    get: () => invoke('spelling-get'),
    set: (patch) => invoke('spelling-set', patch),
    menu: {
      ask: (menu, press) => invoke('spelling-menu-ask', { menu, press }),
      onData: (listener) =>
        listen('spelling-menu', (value) => {
          const { menu, ...data } = value as TextMenuData & { menu: number | null };
          listener(data, menu);
        }),
      run: (action) => invoke('spelling-menu-run', action),
    },
  };
}
