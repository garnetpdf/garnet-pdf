/**
 * The files that are open in the window's tabs, as the main process knows them. Nothing but a tab's
 * own Save may write over one of them: new files made from a document (split parts, extracted pages)
 * are kept beside it instead.
 *
 * Two sources feed the list. The window reports the files of its tabs whenever they change. And the
 * main process itself notes every file it reads into the window or saves from it, and keeps that
 * note until the next report, so a file is protected from the moment it is read and stays protected
 * if a report never comes.
 */
import { realpath, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

/** How one file is recognised whichever way it is reached. */
interface Identity {
  /** Its full path with links followed; on Windows and macOS without regard to letter case. */
  real: string;
  /** Volume and file number, when the file is there and the system gives one. */
  id?: string;
}

const caseBlind = process.platform === 'win32' || process.platform === 'darwin';
const fold = (path: string) => (caseBlind ? path.normalize('NFC').toLowerCase() : path);

async function identify(path: string): Promise<Identity> {
  let real: string;
  try {
    real = await realpath(path);
  } catch {
    // Not there (any more): its folder may still be reached through a link.
    try {
      real = join(await realpath(dirname(path)), basename(path));
    } catch {
      real = resolve(path);
    }
  }
  let id: string | undefined;
  try {
    const info = await stat(path, { bigint: true });
    if (info.ino) id = `${info.dev}:${info.ino}`;
  } catch {
    /* No file: the path alone decides. */
  }
  return { real: fold(real), id };
}

/** Answers, for a path, whether it is one of the open files (by any route: links, letter case, short names). */
export type OpenCheck = (path: string) => Promise<boolean>;

export class OpenFiles {
  private reported = new Set<string>();
  private noted = new Set<string>();

  /** The main process read this file into the window, or saved a document to it. */
  note(path: string): void {
    this.noted.add(resolve(path));
  }

  /** The window says: these are the files of the open tabs now. */
  report(paths: readonly string[]): void {
    this.reported = new Set(paths.map((path) => resolve(path)));
    this.noted.clear();
  }

  paths(): string[] {
    return [...new Set([...this.reported, ...this.noted])];
  }

  /** A check against the files that are open at this moment. */
  async check(): Promise<OpenCheck> {
    const open = await Promise.all(this.paths().map(identify));
    if (!open.length) return async () => false;
    const reals = new Set(open.map((file) => file.real));
    const ids = new Set(open.flatMap((file) => (file.id ? [file.id] : [])));
    return async (path) => {
      const file = await identify(path);
      return reals.has(file.real) || (file.id !== undefined && ids.has(file.id));
    };
  }
}
