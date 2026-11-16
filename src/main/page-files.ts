/**
 * Writes several new PDFs (split parts, extracted pages) into one folder the user picks.
 *
 * The folder is asked for once. Before anything is written the application shows the names that will
 * be made, so this file answers two questions: which of the planned names are already in the folder
 * (and what each would be called with a number added), and then writes the files. A file that is
 * already in the folder is replaced only when the user chose Replace for exactly that name; any other
 * name that turns out to be taken gets a number instead. A file that is open in a tab is never
 * replaced, whatever is asked: its new file is kept beside it. Names come from the renderer but are
 * reduced to safe base names here, and the folder itself never crosses into the renderer: it is known
 * there by a random token. Each file is verified before it is renamed into place, like a normal save.
 */
import { dialog, type BrowserWindow } from 'electron';
import { randomUUID } from 'node:crypto';
import { lstat, stat } from 'node:fs/promises';
import { basename as folderBaseName, dirname, join, posix } from 'node:path';
import { z } from 'zod';
import { saveAtomically } from './atomic-save';
import { verifyPdf } from './verify-pdf';
import { OpenFiles, type OpenCheck } from './open-files';
import type { FileStore } from './file-store';
import { MAX_FILE_NAME_BYTES, cleanFileStem, fitFileStem, nameBytes } from '../shared/file-names';
import type { FileDescriptor, SaveFailure, SaveFilesRequest, SaveFilesResult, SaveFolderPlan, SaveFolderRequest } from '../shared/ipc';

/** Names come in at any sensible length; they are made safe and shortened here before anything is written. */
const fileName = z.string().min(1).max(1000);

export const saveFolderSchema = z
  .object({
    names: z.array(fileName).min(1).max(2000),
    title: z.string().max(120).optional(),
    nearHandle: z.string().uuid().optional(),
    folder: z.string().uuid().optional(),
  })
  .strict();

export const saveFilesSchema = z
  .object({
    folder: z.string().uuid(),
    files: z
      .array(
        z.object({
          name: fileName,
          bytes: z.instanceof(ArrayBuffer),
          expectedPageCount: z.number().int().positive(),
        }),
      )
      .min(1)
      .max(2000),
    replace: z.array(fileName).max(2000).optional(),
  })
  .strict();

export const openDocumentsSchema = z.object({ handles: z.array(z.string().uuid()).max(1000) }).strict();

/** Longest file name written, in bytes (see shared/file-names.ts). */
export const MAX_NAME_BYTES = MAX_FILE_NAME_BYTES;
/** The highest number tried for one name before giving up. */
const MOST_NUMBERS = 99999;
/** For folders that take much shorter names (an encrypted home folder on Linux: 143 bytes). */
const SHORT_NAME_BYTES = 92;

/**
 * The last part of a name that may hold slashes, cut the same way on every system. The rule of the
 * system the application runs on is not used: on Windows it also takes a letter and a colon off the
 * front as a drive ("C:evil.pdf" gave "evil.pdf" there and "Cevil.pdf" everywhere else), so a name
 * shown in the list of parts was written as another name. The colon goes with the other characters
 * no system takes, in cleanFileStem.
 */
const { basename } = posix;

/** A file name that every system accepts, ending in ".pdf", at most `maxBytes` bytes long. */
export function safeBaseName(name: string, maxBytes = MAX_NAME_BYTES): string {
  // The last part of a path, whichever way its slashes lean.
  const stem = cleanFileStem(basename(name.replace(/\\/g, '/')), '.pdf') || 'Document';
  return `${fitFileStem(stem, maxBytes) || 'Document'}.pdf`;
}

/** What is at a path: nothing, an ordinary file (also through a link), or something else (a folder, a link that leads nowhere). */
interface Entry {
  kind: 'none' | 'file' | 'other';
  readOnly?: boolean;
  /** Volume and file number of the entry itself. */
  id?: string;
}

async function entryAt(path: string): Promise<Entry> {
  let own;
  try {
    own = await lstat(path, { bigint: true });
  } catch {
    // Nothing there, or the name cannot be looked up at all: the write itself then says what is wrong.
    return { kind: 'none' };
  }
  const id = own.ino ? `${own.dev}:${own.ino}` : undefined;
  try {
    const target = own.isSymbolicLink() ? await stat(path, { bigint: true }) : own;
    if (!target.isFile()) return { kind: 'other', id };
    return { kind: 'file', readOnly: (target.mode & 0o222n) === 0n, id };
  } catch {
    return { kind: 'other', id };
  }
}

const lower = (name: string) => name.toLowerCase();
const numberedName = (safe: string, k: number) => `${safe.slice(0, -4)} (${k}).pdf`;

/** The safe names of one batch, in order, with repeats inside the batch told apart by a number. */
function batchNames(names: readonly string[], maxBytes = MAX_NAME_BYTES): string[] {
  const taken = new Set<string>();
  return names.map((name) => {
    const safe = safeBaseName(name, maxBytes);
    let candidate = safe;
    for (let k = 2; taken.has(lower(candidate)); k++) candidate = numberedName(safe, k);
    taken.add(lower(candidate));
    return candidate;
  });
}

const nobodyOpen: OpenCheck = async () => false;

/**
 * What saving these names into the folder would do: for each one whether something of that name is
 * already there, the name it gets when both are kept, and whether the one in the folder can only be
 * kept (it is open in a tab, read-only, or not a file).
 */
export async function planNames(folder: string, names: readonly string[], isOpen: OpenCheck = nobodyOpen): Promise<SaveFolderPlan['files']> {
  const taken = new Set<string>();
  const files: SaveFolderPlan['files'] = [];
  for (const name of batchNames(names)) {
    const entry = await entryAt(join(folder, name));
    let numbered = name;
    for (let k = 2; taken.has(lower(numbered)) || (numbered === name ? entry.kind : (await entryAt(join(folder, numbered))).kind) !== 'none'; k++) numbered = numberedName(name, k);
    taken.add(lower(numbered));
    const file: SaveFolderPlan['files'][number] = { name, exists: entry.kind !== 'none', numbered };
    if (entry.kind === 'other') file.locked = 'not-a-file';
    else if (entry.kind === 'file' && (await isOpen(join(folder, name)))) file.locked = 'open';
    else if (entry.kind === 'file' && entry.readOnly) file.locked = 'read-only';
    files.push(file);
  }
  return files;
}

export interface WrittenFile {
  name: string;
  path: string;
  replaced: boolean;
}

export interface WriteOutcome {
  written: WrittenFile[];
  /** Set when a file could not be written: the files before it are saved; it and the ones after it are not. */
  failed?: { name: string; reason: SaveFailure };
}

export interface WriteOptions {
  verify?: (bytes: Uint8Array, expectedPageCount: number) => Promise<void> | void;
  /** Tells whether a path is a file that is open in a tab. */
  isOpen?: OpenCheck;
  save?: typeof saveAtomically;
}

function errorCode(error: unknown): string | undefined {
  for (let step = error, depth = 0; step instanceof Error && depth < 5; step = step.cause, depth++) {
    const code = (step as NodeJS.ErrnoException).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

/** Why a file could not be written, as one of the reasons the dialog has words for. */
export function failureOf(error: unknown): SaveFailure {
  const message = error instanceof Error ? error.message : String(error);
  const code = errorCode(error);
  if (code === 'ENOSPC' || code === 'EDQUOT') return 'full';
  if (code === 'ENAMETOOLONG') return 'name';
  if (/destination folder/.test(message)) return 'folder';
  if (/read-only/.test(message)) return 'read-only';
  if (/not a file/.test(message)) return 'not-a-file';
  if (/locked/.test(message)) return 'locked';
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS' || code === 'ENOENT') return 'folder';
  // No system error behind it: the written file did not pass its check.
  return code ? 'other' : 'check';
}

/**
 * Writes the files. `replace` holds the planned names the user allowed to be replaced; every other
 * name that is taken, in the folder or by this batch, gets a number, so nothing is replaced unasked
 * even when a file appeared in the folder after the names were shown. A request to replace a file
 * that is open in a tab is refused before anything is written. When a file cannot be written the
 * work stops there and the answer says which file, why, and what was written before it.
 */
export async function writeFiles(
  folder: string,
  files: ReadonlyArray<{ name: string; bytes: Uint8Array; expectedPageCount: number }>,
  replace: readonly string[] = [],
  options: WriteOptions = {},
): Promise<WriteOutcome> {
  const verify = options.verify ?? verifyPdf;
  const isOpen = options.isOpen ?? nobodyOpen;
  const save = options.save ?? saveAtomically;
  const allowed = new Set(replace.map((name) => lower(safeBaseName(name))));
  const planned = batchNames(files.map((file) => file.name));
  for (const name of planned) {
    if (!allowed.has(lower(name))) continue;
    const path = join(folder, name);
    if ((await entryAt(path)).kind === 'file' && (await isOpen(path))) throw new Error(`${name} is open in Garnet PDF, so it cannot be replaced. Close it first, or keep both files.`);
  }
  const used = new Set<string>();
  /** Files this batch has written, by volume and file number: one part never replaces another. */
  const ours = new Set<string>();
  const written: WrittenFile[] = [];
  for (let i = 0; i < files.length; i++) {
    let name = planned[i];
    for (let attempt = 0; ; attempt++) {
      let target = name;
      let replaced = false;
      for (let k = 2; ; k++) {
        const entry = used.has(lower(target)) ? null : await entryAt(join(folder, target));
        if (entry?.kind === 'none') break;
        // Only the planned name itself, when the user allowed it, when an ordinary file has it, and never a part of this batch.
        if (entry?.kind === 'file' && target === name && allowed.has(lower(name)) && !(entry.id && ours.has(entry.id))) {
          replaced = true;
          break;
        }
        if (k > MOST_NUMBERS) return { written, failed: { name, reason: 'other' } };
        target = numberedName(name, k);
      }
      const path = join(folder, target);
      try {
        // Asked again at the last moment: the file may have been opened since the request came in.
        if (replaced && (await isOpen(path))) return { written, failed: { name: target, reason: 'open' } };
        await save(path, files[i].bytes, (data) => verify(data, files[i].expectedPageCount));
      } catch (error) {
        const reason = failureOf(error);
        // The folder takes only shorter names than most: try once with a much shorter one.
        if (reason === 'name' && attempt === 0 && nameBytes(name) > SHORT_NAME_BYTES) {
          name = safeBaseName(files[i].name, SHORT_NAME_BYTES);
          continue;
        }
        return { written, failed: { name: target, reason } };
      }
      used.add(lower(target));
      const made = await entryAt(path);
      if (made.id) ours.add(made.id);
      written.push({ name: target, path, replaced });
      break;
    }
  }
  return { written };
}

/** Folders picked in this session, by token. */
const folders = new Map<string, string>();

function remember(folder: string): string {
  for (const [token, path] of folders) if (path === folder) return token;
  // A handful of folders is plenty for one session; the oldest token goes first.
  if (folders.size >= 50) folders.delete(folders.keys().next().value!);
  const token = randomUUID();
  folders.set(token, folder);
  return token;
}

function folderOf(token: string): string {
  const folder = folders.get(token);
  if (!folder) throw new Error('Choose the folder again.');
  return folder;
}

/** The files open in the window's tabs: see open-files.ts. */
export const openFiles = new OpenFiles();

/** Asks for the folder (once), or looks again at one chosen before, and says what saving there would do. */
export async function chooseSaveFolder(window: BrowserWindow, fileStore: FileStore, request: SaveFolderRequest, open: OpenFiles = openFiles): Promise<SaveFolderPlan | null> {
  let folder: string;
  if (request.folder) folder = folderOf(request.folder);
  else {
    let defaultPath: string | undefined;
    if (request.nearHandle) {
      try {
        defaultPath = dirname(fileStore.path(request.nearHandle));
      } catch {
        defaultPath = undefined;
      }
    }
    const picked = await dialog.showOpenDialog(window, {
      title: request.title || 'Choose a folder for the new files',
      buttonLabel: 'Save here',
      defaultPath,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (picked.canceled || !picked.filePaths[0]) return null;
    folder = picked.filePaths[0];
  }
  return { folder: remember(folder), folderName: folderBaseName(folder) || folder, files: await planNames(folder, request.names, await open.check()) };
}

export async function saveFilesToFolder(fileStore: FileStore, request: SaveFilesRequest, open: OpenFiles = openFiles): Promise<SaveFilesResult> {
  const folder = folderOf(request.folder);
  const outcome = await writeFiles(
    folder,
    request.files.map((file) => ({ name: file.name, bytes: new Uint8Array(file.bytes), expectedPageCount: file.expectedPageCount })),
    request.replace,
    { isOpen: await open.check() },
  );
  const files: FileDescriptor[] = [];
  for (const file of outcome.written) files.push(await fileStore.descriptor(file.path));
  return { folderName: folderBaseName(folder) || folder, files, replaced: outcome.written.filter((file) => file.replaced).length, failed: outcome.failed };
}

/** The window's list of the files in its tabs; handles it does not hold any more are left out. */
export function reportOpenDocuments(fileStore: FileStore, handles: readonly string[], open: OpenFiles = openFiles): void {
  const paths: string[] = [];
  for (const handle of handles) {
    try {
      paths.push(fileStore.path(handle));
    } catch {
      /* A handle from before the window was reloaded. */
    }
  }
  open.report(paths);
}

type Handle = <T extends z.ZodTypeAny>(channel: string, schema: T, run: (value: z.infer<T>) => Promise<unknown> | unknown) => void;

/** Registers the channels with the main process's checked handler. */
export function registerPageFiles(handle: Handle, window: () => BrowserWindow, fileStore: () => FileStore): void {
  handle('save-folder', saveFolderSchema, (value) => chooseSaveFolder(window(), fileStore(), value));
  handle('save-files', saveFilesSchema, (value) => saveFilesToFolder(fileStore(), value));
  handle('open-documents', openDocumentsSchema, (value) => reportOpenDocuments(fileStore(), value.handles));
}
