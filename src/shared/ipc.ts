import type { P4bBridge } from '../main/ipc/p4b-contract';
import type { WordBridge } from '../main/ipc/word-contract';
import type { MenuState } from './menu';
export type FileKind = 'pdf' | 'image';

/** File handles are random, window-local capabilities. No disk path crosses into the renderer. */
export interface FileDescriptor {
  handle: string;
  name: string;
  kind: FileKind;
  size: number;
  lastModified: number;
}

export interface RecentFile extends FileDescriptor {
  thumbnail?: string;
  lastOpened: number;
  viewState?: RecentViewState;
}
export interface RecentViewState {
  page: number;
  zoom: number;
  fit?: 'width' | 'page';
  rotation: number;
  layout: 'continuous' | 'single' | 'two-page' | 'cover';
}

export interface RecoveryEntry {
  id: string;
  name: string;
  originalHandle?: string;
  createdAt: number;
  revision: number;
  encrypted: boolean;
}

export interface FontEntry {
  family: string;
  style: string;
  handle: string;
}

export interface GarnetSettings {
  theme: 'light' | 'dark' | 'system';
  defaultZoom: 'fit-width' | 'fit-page' | 'actual' | number;
  authorName: string;
  enableJavaScript: boolean;
  recoveryIntervalSeconds: number;
  /** The one line under the tools that says what to do next. "Hide tips" switches it off. */
  showTips: boolean;
}

/**
 * How often a recovery copy of unsaved work is written: 15 seconds to 60 minutes. Settings offers exactly
 * these choices and the main process accepts exactly this range, so the two can never disagree.
 */
export const RECOVERY_INTERVAL_MIN = 15;
export const RECOVERY_INTERVAL_MAX = 3600;
export const RECOVERY_INTERVAL_DEFAULT = 60;
export const RECOVERY_INTERVAL_CHOICES = [15, 30, 60, 120, 300, 600, 1800, 3600] as const;

/** A stored or typed value brought into the accepted range; anything unreadable becomes the default. */
export function clampRecoveryInterval(seconds: unknown): number {
  const value = typeof seconds === 'number' ? seconds : Number.NaN;
  if (!Number.isFinite(value)) return RECOVERY_INTERVAL_DEFAULT;
  return Math.min(RECOVERY_INTERVAL_MAX, Math.max(RECOVERY_INTERVAL_MIN, Math.round(value)));
}

/** The choices Settings lists: the fixed ones, plus the current value when an older version stored another one. */
export function recoveryIntervalChoices(current: unknown): number[] {
  const value = clampRecoveryInterval(current);
  const choices: number[] = [...RECOVERY_INTERVAL_CHOICES];
  if (!choices.includes(value)) choices.push(value);
  return choices.sort((a, b) => a - b);
}

/** "15 seconds", "1 minute", "60 minutes": the words Settings shows for an interval. */
export function recoveryIntervalLabel(seconds: number): string {
  if (seconds < 60 || seconds % 60 !== 0) return `${seconds} second${seconds === 1 ? '' : 's'}`;
  const minutes = seconds / 60;
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

export interface SaveRequest {
  handle?: string;
  bytes: ArrayBuffer;
  expectedPageCount: number;
  saveAs?: boolean;
  suggestedName?: string;
  hasSignatures?: boolean;
  redactionApplied?: boolean;
  recoveryId?: string;
  savedRevision?: number;
  verificationPassword?: string;
}

/**
 * Several new PDFs written into one folder the user picks (split parts, extracted pages).
 * First the folder is chosen and the planned names are checked against it; then the files are written.
 */
export interface SaveFolderRequest {
  /** The file names that will be made, in order. */
  names: string[];
  title?: string;
  /** Start the folder picker next to this open file. */
  nearHandle?: string;
  /** Look again at a folder chosen before (its token) instead of asking for one. */
  folder?: string;
}
export interface SaveFolderPlan {
  /** Token for the chosen folder; its path stays in the main process. */
  folder: string;
  folderName: string;
  /**
   * For each name, made safe: whether something of that name is already there, and the name the new
   * file gets when both are kept. `locked` says the one in the folder can only be kept, never
   * replaced: it is open in a tab, it is read-only, or it is not a file (a folder has the name).
   */
  files: Array<{ name: string; exists: boolean; numbered: string; locked?: 'open' | 'read-only' | 'not-a-file' }>;
}
/** Why a file could not be written into the folder; the dialog has plain words for each. */
export type SaveFailure = 'folder' | 'read-only' | 'locked' | 'not-a-file' | 'open' | 'full' | 'name' | 'check' | 'other';
export interface SaveFilesRequest {
  folder: string;
  files: Array<{ name: string; bytes: ArrayBuffer; expectedPageCount: number }>;
  /**
   * Planned names that may replace the file already in the folder. Every other taken name gets a
   * number. A request to replace a file that is open in a tab is refused.
   */
  replace?: string[];
}
export interface SaveFilesResult {
  folderName: string;
  /** The files that were written, in order. */
  files: FileDescriptor[];
  /** How many files in the folder were replaced. */
  replaced: number;
  /** Set when a file could not be written: the files before it are saved; it and the ones after it are not. */
  failed?: { name: string; reason: SaveFailure };
}

export interface PrintRequest {
  /** PNG pixels are rendered at 300 dpi. Width and height are the PDF page size in points. */
  pages: Array<{ png: ArrayBuffer; width: number; height: number }>;
  copies?: number;
  landscape?: boolean;
  grayscale?: boolean;
  sizing?: 'actual' | 'fit';
}
export type PrintOptions = Omit<PrintRequest, 'pages'>;

export interface SmokeResult {
  checks: Record<string, boolean>;
  error?: string;
  timings?: Record<string, number>;
}

export interface GarnetBridge {
  openDialog(): Promise<FileDescriptor[]>;
  p4b: P4bBridge;
  /** Export to Word: where to save, the checked write, and showing the file in its folder. */
  word: WordBridge;
  registerDroppedFile(file: File): Promise<FileDescriptor>;
  readFile(handle: string): Promise<ArrayBuffer>;
  /**
   * The file again, for the engine to give an open document a fresh worker. `revision` null: the bytes the
   * document was opened from; a number: what a save of that document wrote. Rejects when the file has changed
   * in any other way.
   */
  rereadFile(handle: string, docId: string): Promise<{ bytes: ArrayBuffer; revision: number | null }>;
  /** The files open in the tabs, each time they change: no save ever replaces one of them. */
  setOpenFiles(handles: string[]): Promise<void>;
  saveFile(request: SaveRequest): Promise<FileDescriptor | null>;
  chooseSaveFolder(request: SaveFolderRequest): Promise<SaveFolderPlan | null>;
  saveFiles(request: SaveFilesRequest): Promise<SaveFilesResult>;
  /** Tells the main process which files are open in tabs (their handles), so that only a tab's own Save writes over them. */
  reportOpenDocuments(handles: string[]): Promise<void>;
  recent: {
    list(): Promise<RecentFile[]>;
    setThumbnail(handle: string, png: ArrayBuffer): Promise<void>;
    setView(handle: string, state: RecentViewState): Promise<void>;
    remove(handle: string): Promise<void>;
  };
  settings: {
    get(): Promise<GarnetSettings>;
    set(patch: Partial<GarnetSettings>): Promise<GarnetSettings>;
  };
  recovery: {
    list(): Promise<RecoveryEntry[]>;
    write(
      id: string,
      name: string,
      originalHandle: string | undefined,
      bytes: ArrayBuffer,
      revision?: number,
      encrypted?: boolean,
    ): Promise<void>;
    read(id: string): Promise<ArrayBuffer>;
    delete(id: string): Promise<void>;
  };
  fonts: {
    list(): Promise<FontEntry[]>;
    read(handle: string): Promise<ArrayBuffer>;
  };
  print(request: PrintRequest): Promise<void>;
  printStream: {
    begin(options?: PrintOptions): Promise<string>;
    addPage(id: string, page: PrintRequest['pages'][number]): Promise<void>;
    finish(id: string): Promise<void>;
    cancel(id: string): Promise<void>;
  };
  reveal(handle: string): Promise<void>;
  openExternal(url: string): Promise<boolean>;
  /**
   * "Check for updates": says which version this is and asks; on a yes the download page (or the
   * Microsoft Store) opens in the browser. True when it was opened. Nothing is sent by the app.
   */
  checkForUpdates(): Promise<boolean>;
  window: {
    minimize(): Promise<void>;
    maximize(): Promise<void>;
    /** Closes the window. On a Mac the app stays in the Dock. */
    close(): Promise<void>;
    /**
     * The answer to `onCloseRequested`, once every document is saved or given up: the window
     * closes, and the app quits after it when Quit was what asked.
     */
    answerClose(): Promise<void>;
    fullscreen(value: boolean): Promise<void>;
    isMaximized(): Promise<boolean>;
    /** Told when the window enters or leaves full screen, however that was asked for. */
    onFullScreen(listener: (fullscreen: boolean) => void): () => void;
  };
  /** The menu bar of a Mac (and the hidden shortcut menu elsewhere): its commands arrive here. */
  menu: {
    onCommand(listener: (command: string) => void): () => void;
    setState(state: MenuState): Promise<void>;
  };
  onCloseRequested(listener: () => void): () => void;
  diagnostics: { networkAttempts(): Promise<string[]>; allRequests(): Promise<string[]> };
  /** `packaged` is false for development and test runs (developer-only demos show there). */
  /**
   * `sample`: whether the sample extension for extension authors and the tests is loaded. Never in an
   * installed copy; a copy run from source loads it unless GARNET_NO_SAMPLE=1 asks it not to (pictures
   * of the application as people get it).
   */
  appInfo(): Promise<{ packaged: boolean; version: string; sample: boolean }>;
  startup(): Promise<{ files: FileDescriptor[]; smoke: boolean; platform: NodeJS.Platform }>;
  onOpenFiles(listener: (files: FileDescriptor[]) => void): () => void;
  smoke: {
    request(): Promise<{ input: FileDescriptor } | null>;
    save(bytes: ArrayBuffer, expectedPageCount: number): Promise<FileDescriptor>;
    complete(result: SmokeResult): Promise<void>;
  };
}

declare global {
  interface Window {
    garnet: GarnetBridge;
  }
}
