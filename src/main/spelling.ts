/**
 * Spelling check that never uses the internet.
 *
 * How Chromium (Electron 45, Chromium 156) finds its dictionaries, read in its source and checked by
 * tests/e2e/offline.spec.ts:
 * - Windows and Linux: the Hunspell engine reads one file per language, for example en-GB-10-2.bdic,
 *   from the folder "Dictionaries" of the profile. If the file is missing, or fails Chromium's check
 *   (it is then deleted), Chromium asks Google for it (redirector.gvt1.com). That request is what
 *   the application must never make. On Windows, a language that Windows itself can check (a
 *   language pack with spelling is installed) is checked by Windows and needs no file; the choice is
 *   Chromium's and cannot be switched off.
 * - macOS: the system's own spelling checker; there are no files and no languages to set.
 *
 * So the dictionaries are installed with the application (resources/dictionaries, the files Electron
 * publishes for this Chromium version). Before Chromium has a session, the files of the chosen
 * languages are checked against the list compiled into this file and copied into the profile; then
 * Chromium is given exactly the languages whose files are in place, and never any other. A language
 * whose file is missing or damaged is not offered. The files are read and compared off the main
 * thread, and not at all while spelling is switched off.
 *
 * Chromium also keeps settings of its own in the profile's Preferences file. Two of them cannot be
 * changed through Electron and would bring the internet back: a language forced on, and the online
 * spelling service, which sends what is typed to Google. No part of the application sets them, but
 * Chromium must never read a file that carries them: see cleanBrowserPreferences.
 */
import type { ContextMenuParams } from 'electron';
import { createHash, randomUUID, webcrypto } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import manifest from '../../resources/dictionaries/manifest.json';
import type { SpellingState, TextMenuAction, TextMenuData } from './ipc/spelling-bridge';

/** One dictionary that is installed with the application. */
export interface ShippedDictionary {
  /** The name Chromium knows the language by. */
  code: string;
  /** The name shown in Settings. */
  name: string;
  file: string;
  bytes: number;
  sha256: string;
}
export const SHIPPED: readonly ShippedDictionary[] = manifest.languages;
/** The dictionary file names belong to one Chromium version: the files are those of this Electron. */
export const DICTIONARIES_FOR_ELECTRON: string = manifest.electron;

/**
 * SHA-256 of a file's bytes, worked out off the main thread: the largest dictionary is nearly 10 MB,
 * and the window must not wait for it.
 */
async function sha256(bytes: Buffer): Promise<string> {
  try {
    return Buffer.from(await webcrypto.subtle.digest('SHA-256', bytes)).toString('hex');
  } catch {
    return createHash('sha256').update(bytes).digest('hex');
  }
}

/**
 * The checks Chromium makes before it uses a dictionary (third_party/hunspell/google/bdict.cc,
 * BDict::Verify). A file that fails them is deleted by Chromium, which then asks for a new one.
 * The tests hold every published file against it. While the application runs a file is taken only
 * if it is the published file bit for bit (its SHA-256), and so one that passes.
 */
export function validDictionary(bytes: Buffer): boolean {
  if (bytes.length <= 32 || bytes.readUInt32LE(0) !== 0x63694442 || bytes.readUInt16LE(4) > 2)
    return false;
  const aff = bytes.readUInt32LE(8);
  const dic = bytes.readUInt32LE(12);
  if (aff > bytes.length || dic > bytes.length || aff + 16 > bytes.length) return false;
  if (bytes.readUInt32LE(aff) + 4 > bytes.length) return false;
  return (
    bytes.readUInt16LE(4) < 2 ||
    createHash('md5').update(bytes.subarray(aff)).digest().equals(bytes.subarray(16, 32))
  );
}

/** Runs a job for each item, a few at a time, and gives the results in the order of the items. */
async function each<T, R>(items: readonly T[], run: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, items.length) }, worker));
  return results;
}

/** The dictionary files inside the application, and their copies where Chromium looks for them. */
export class Dictionaries {
  private readonly known = new Map<string, { stamp: string; good: Promise<boolean> }>();
  constructor(
    /** The folder inside the application. */
    private readonly bundleDir: string,
    /** The folder "Dictionaries" of the profile: the only place Chromium looks. */
    private readonly profileDir: string,
    private readonly electronVersion: string,
    private readonly shipped: readonly ShippedDictionary[] = SHIPPED,
    private readonly forElectron: string = DICTIONARIES_FOR_ELECTRON,
  ) {}

  /** False when the files were made for another Electron: its Chromium may ask for other names. */
  private get usable(): boolean {
    return this.electronVersion === this.forElectron;
  }

  /** The complete, unchanged bytes of a language's file inside the application, or null. */
  private async read(language: ShippedDictionary): Promise<Buffer | null> {
    try {
      const bytes = await readFile(join(this.bundleDir, language.file));
      return bytes.length === language.bytes && (await sha256(bytes)) === language.sha256
        ? bytes
        : null;
    } catch {
      return null;
    }
  }

  /** True when the copy in the profile is the published file, bit for bit. */
  private async copied(language: ShippedDictionary): Promise<boolean> {
    try {
      const copy = join(this.profileDir, language.file);
      if ((await stat(copy)).size !== language.bytes) return false;
      return (await sha256(await readFile(copy))) === language.sha256;
    } catch {
      return false;
    }
  }

  /** Languages whose file is there with the right size: quick, for choosing the default languages. */
  present(): ShippedDictionary[] {
    if (!this.usable) return [];
    return this.shipped.filter((language) => {
      try {
        return statSync(join(this.bundleDir, language.file)).size === language.bytes;
      } catch {
        return false;
      }
    });
  }

  /**
   * Languages that can be checked: the file inside the application is complete and unchanged, or
   * its copy in the profile is. The list offered in Settings. A file is read once, and again only
   * after it has changed.
   */
  async available(): Promise<ShippedDictionary[]> {
    if (!this.usable) return [];
    const good = await each(this.shipped, async (language) => {
      let stamp: string;
      try {
        const found = await stat(join(this.bundleDir, language.file));
        stamp = `${found.size}:${found.mtimeMs}`;
      } catch {
        return false;
      }
      const seen = this.known.get(language.code);
      if (seen?.stamp === stamp) return seen.good;
      const check = (async () =>
        (await this.read(language)) !== null || (await this.copied(language)))();
      this.known.set(language.code, { stamp, good: check });
      return check;
    });
    return this.shipped.filter((_, index) => good[index]);
  }

  /**
   * Puts a language's file where Chromium looks for it, unless the same file is already there.
   * False when the file inside the application is missing or damaged, or cannot be copied: the
   * language must then not be given to Chromium.
   */
  async install(code: string): Promise<boolean> {
    const language = this.shipped.find((entry) => entry.code === code);
    if (!language || !this.usable) return false;
    // The usual start: the copy is there and right. One read, nothing written.
    if (await this.copied(language)) return true;
    const bytes = await this.read(language);
    if (!bytes) return false;
    const target = join(this.profileDir, language.file);
    // Written under another name and renamed, so the file is never there half written.
    const temp = `${target}.${randomUUID()}.tmp`;
    try {
      await mkdir(this.profileDir, { recursive: true });
      for (const name of await readdir(this.profileDir))
        if (name.startsWith(`${language.file}.`) && name.endsWith('.tmp'))
          await rm(join(this.profileDir, name), { force: true });
      const file = await open(temp, 'wx');
      try {
        await file.writeFile(bytes);
        await file.sync();
      } finally {
        await file.close();
      }
      await replace(temp, target);
      return true;
    } catch {
      await rm(temp, { force: true }).catch(() => undefined);
      return false;
    }
  }
}

/** True for the errors a file gives while another program holds it for a moment. */
const held = (error: unknown): boolean =>
  ['EBUSY', 'EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '');
/**
 * Renames a finished file over its target. On Windows a virus scanner often holds a file for a
 * moment after it was written; a few short waits get past that.
 */
async function replace(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      if (!held(error) || attempt >= 4) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25 * 2 ** attempt));
    }
  }
}
/** The same for the small settings files, which are written before anything else may go on. */
function replaceNow(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      if (!held(error) || attempt >= 4) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * 2 ** attempt);
    }
  }
}

/** Where English is spelt the American way: the United States, its territories, the Philippines. */
const AMERICAN_SPELLING = new Set(['us', 'ph', 'pr', 'gu', 'vi', 'as', 'mp', 'um']);
/**
 * The languages to check when the user has not chosen: the computer's languages that have a
 * dictionary, otherwise both kinds of English.
 */
export function defaultLanguages(
  system: readonly string[],
  available: readonly string[],
): string[] {
  const chosen: string[] = [];
  const add = (...codes: string[]) => {
    for (const code of codes)
      if (available.includes(code) && !chosen.includes(code)) chosen.push(code);
  };
  for (const tag of system) {
    const [language, ...rest] = tag.toLowerCase().split(/[-_.@]/);
    const region = rest.find((part) => part.length === 2);
    if (language === 'en') {
      if (AMERICAN_SPELLING.has(region ?? '')) add('en-US');
      // Canada writes "colour" and "organize": both lists together accept its spelling.
      else if (!region || region === 'ca') add('en-GB', 'en-US');
      else add('en-GB');
    } else if (language === 'pt') add(!region || region === 'br' ? 'pt-BR' : 'pt-PT');
    else add(language);
  }
  if (!chosen.length) add('en-GB', 'en-US');
  return chosen;
}

/** What the user chose, kept in spelling.json in the application's data folder. */
export interface SpellingSettings {
  enabled: boolean;
  /** null: follow the computer's languages. */
  languages: string[] | null;
  /** Words under "Ignore": held in Chromium's word list until the application closes. */
  ignored: string[];
}
const words = (value: unknown): string[] =>
  Array.isArray(value)
    ? [...new Set(value.filter((word): word is string => typeof word === 'string' && !!word))]
    : [];
export function readSettings(file: string): SpellingSettings {
  let saved: Partial<Record<keyof SpellingSettings, unknown>> = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object') saved = parsed;
  } catch {
    /* No file yet, or one that cannot be read: the defaults. */
  }
  return {
    enabled: saved.enabled !== false,
    languages: Array.isArray(saved.languages) ? words(saved.languages) : null,
    ignored: words(saved.ignored),
  };
}
function writeSettings(file: string, settings: SpellingSettings): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const temp = `${file}.${randomUUID()}.tmp`;
    writeFileSync(temp, JSON.stringify(settings, null, 2));
    replaceNow(temp, file);
  } catch {
    /* The choice then lasts until the application closes. */
  }
}

/** What an empty settings file holds: Chromium then starts from its defaults, which are safe. */
const NO_SETTINGS = '{}';
/** The byte order mark that some editors on Windows put at the start of a file they save. */
const BYTE_ORDER_MARK = Buffer.from([0xef, 0xbb, 0xbf]);

/**
 * The settings in a file that is plain JSON, as JSON.parse and Chromium both read it; null for
 * anything else. A byte order mark at the start is the one thing looked past, because what follows
 * it is read the same way by both.
 */
function plainSettings(bytes: Buffer): { value: Record<string, unknown>; marked: boolean } | null {
  const marked = bytes.subarray(0, 3).equals(BYTE_ORDER_MARK);
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      marked ? bytes.subarray(3) : bytes,
    );
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value)
      ? { value: value as Record<string, unknown>, marked }
      : null;
  } catch {
    return null;
  }
}

/** Puts a settings file in place: complete or not at all. False when that cannot be done. */
function putSettings(file: string, text: string): boolean {
  const folder = dirname(file);
  // Not a name that Chromium takes for a file of its own (see the note on missing files below).
  const temp = join(folder, `garnet-${randomUUID()}.tmp`);
  const written = () => readFileSync(file, 'utf8') === text;
  try {
    mkdirSync(folder, { recursive: true });
    writeFileSync(temp, text, { flag: 'wx' });
    replaceNow(temp, file);
    return written();
  } catch {
    try {
      rmSync(temp, { force: true });
      // A file that cannot be written over (marked read-only on Windows) can often be removed.
      rmSync(file, { force: true });
      writeFileSync(file, text, { flag: 'wx' });
      return written();
    } catch {
      return false;
    }
  }
}

/**
 * Chromium's own settings file of the profile ("Preferences"), before Chromium reads it. Two spelling
 * settings in it would use the internet and cannot be changed through Electron: a language forced on
 * (its dictionary is fetched whatever the application sets, even with spelling off) and the online
 * spelling service (what is typed goes to Google).
 *
 * When this returns true, the file is there, is plain JSON, and carries neither setting. That is the
 * only state in which Chromium may start on this profile, because Chromium reads the file more
 * loosely than JSON (components/prefs/json_pref_store.cc, base/json/json_reader.h): it looks past a
 * byte order mark, takes comments, line breaks inside a string and "\x" in a string, and when the
 * file is missing it puts the newest file that an unfinished save left behind in its place
 * (base/files/important_file_writer.cc, RestoreMissingFileIfNeeded). So:
 * - plain JSON, with or without a byte order mark: the two settings are put right and everything
 *   else is kept; a file with nothing to put right is not touched;
 * - anything else that is there (comments, a damaged file, another encoding, a file that cannot be
 *   read): replaced by an empty settings file, the old one kept beside it as Preferences.bad, the
 *   name Chromium itself gives a settings file it cannot use;
 * - no file: an empty one is written, so that nothing is put in its place.
 * False when none of that could be done: Chromium must then not use this profile.
 */
export function cleanBrowserPreferences(file: string): boolean {
  let bytes: Buffer;
  try {
    bytes = readFileSync(file);
  } catch {
    return putSettings(file, NO_SETTINGS);
  }
  const read = plainSettings(bytes);
  if (!read) {
    try {
      copyFileSync(file, `${file}.bad`);
    } catch {
      /* Kept only as a help to whoever wrote the file. */
    }
    return putSettings(file, NO_SETTINGS);
  }
  let changed = read.marked;
  const spelling = read.value.spellcheck as Record<string, unknown> | null | undefined;
  if (spelling && typeof spelling === 'object') {
    // The online spelling service: it sends what is typed to Google.
    if (spelling.use_spelling_service !== undefined && spelling.use_spelling_service !== false) {
      spelling.use_spelling_service = false;
      changed = true;
    }
    // Languages forced on (a company policy in Chrome): Chromium loads them whatever the application
    // sets, and fetches their files.
    const forced = spelling.forced_dictionaries;
    if (forced !== undefined && !(Array.isArray(forced) && !forced.length)) {
      spelling.forced_dictionaries = [];
      changed = true;
    }
  }
  return changed ? putSettings(file, JSON.stringify(read.value)) : true;
}

/**
 * The folder, inside the profile, that Chromium keeps its files in for one run when its settings file
 * in the profile can be neither put right nor replaced (another program holds it).
 */
export const SPARE_PROFILE = 'Spare profile';
/**
 * What the application keeps in Chromium's profile, and a run in the spare folder must not lose: the
 * words added to the dictionary (Chromium's word list, and the copy it makes of it before each save)
 * and the window's saved choices (Local Storage). Neither the dictionaries nor the settings file are
 * among them.
 */
const CARRIED = ['Custom Dictionary.txt', 'Custom Dictionary.txt.backup', 'Local Storage'];
/** In the spare folder: what was copied in from the profile, and how each was in the profile then. */
const CARRIED_NOTE = 'garnet-carried-over.json';

/** True when nothing is at the path. False for anything else, a path that cannot be looked at too. */
function missing(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}
/**
 * How a file or folder is, as one value made from its names and bytes. "missing" when nothing is
 * there; null when it cannot be read.
 */
function fingerprint(path: string): string | null {
  if (missing(path)) return 'missing';
  const hash = createHash('sha256');
  const add = (at: string, name: string): void => {
    if (lstatSync(at).isDirectory()) {
      hash.update(`folder ${name}\n`);
      for (const entry of readdirSync(at).sort()) add(join(at, entry), `${name}/${entry}`);
    } else {
      const bytes = readFileSync(at);
      hash.update(`file ${name} ${bytes.length}\n`).update(bytes);
    }
  };
  try {
    add(path, '.');
    return hash.digest('hex');
  } catch {
    return null;
  }
}
/**
 * Puts a copy of a file or folder in place of another, whole or not at all: the copy is made beside
 * the target under another name, and only then is the target moved aside and the copy put in its
 * place. Nothing at the source takes the target away. False when it could not be done; the target is
 * then as it was.
 */
function putCopy(from: string, to: string): boolean {
  const id = randomUUID();
  const copy = join(dirname(to), `garnet-${id}.tmp`);
  const aside = join(dirname(to), `garnet-${id}.old`);
  const remove = (path: string) => {
    try {
      rmSync(path, { recursive: true, force: true });
    } catch {
      /* Left beside it under its other name, unused. */
    }
  };
  const source = !missing(from);
  try {
    if (source) cpSync(from, copy, { recursive: true, force: false, errorOnExist: true });
  } catch {
    remove(copy);
    return false;
  }
  const target = !missing(to);
  try {
    if (target) replaceNow(to, aside);
  } catch {
    remove(copy);
    return false;
  }
  try {
    if (source) replaceNow(copy, to);
  } catch {
    remove(copy);
    try {
      if (target) replaceNow(aside, to);
    } catch {
      /* Kept beside it under its other name: nothing is lost. */
    }
    return false;
  }
  if (target) remove(aside);
  return true;
}
function readNote(spare: string): Record<string, string> {
  try {
    const value: unknown = JSON.parse(readFileSync(join(spare, CARRIED_NOTE), 'utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value))
      return Object.fromEntries(
        Object.entries(value).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      );
  } catch {
    /* No note: nothing was copied in, or it has gone back. */
  }
  return {};
}
/**
 * Before a run in the spare folder: the words added and the saved choices are copied in from the
 * profile, so that the run shows them. A copy that an earlier run in the spare folder changed and that
 * has not gone back yet is newer, and stays, as long as the profile's own is still as it was when it
 * was copied. The note of what was copied, and of how each was in the profile, is written last.
 */
function carryOver(profile: string, spare: string): void {
  const before = readNote(spare);
  const note: Record<string, string> = {};
  for (const name of CARRIED) {
    const now = fingerprint(join(profile, name));
    // One that cannot be read is neither copied nor, later, brought back.
    if (now !== null && (before[name] === now || putCopy(join(profile, name), join(spare, name))))
      note[name] = now;
  }
  try {
    writeFileSync(join(spare, CARRIED_NOTE), JSON.stringify(note));
  } catch {
    /* Then nothing goes back from this run, and the profile's own copies stay as they are. */
  }
}
/**
 * At a start in the profile itself, before Chromium opens it: what runs in the spare folder changed
 * comes back. A copy goes back only while the profile's own is exactly as it was when it was copied;
 * a profile used meanwhile (by an older version of the application) keeps its own, newer one.
 */
function bringBack(profile: string, spare: string): void {
  const note = readNote(spare);
  const names = CARRIED.filter((name) => note[name] !== undefined);
  if (!names.length) return;
  for (const name of names)
    if (fingerprint(join(profile, name)) === note[name])
      putCopy(join(spare, name), join(profile, name));
  try {
    rmSync(join(spare, CARRIED_NOTE), { force: true });
  } catch {
    /* Harmless: the profile's copies no longer match the note, so nothing goes back twice. */
  }
}

/** The part of Electron's session that spelling uses. */
export interface SpellingSession {
  setSpellCheckerLanguages(languages: string[]): void;
  setSpellCheckerEnabled(enabled: boolean): void;
  addWordToSpellCheckerDictionary(word: string): boolean;
  removeWordFromSpellCheckerDictionary(word: string): boolean;
  listWordsInSpellCheckerDictionary(): Promise<string[]>;
  on(event: string, listener: (event: unknown, language: string) => void): unknown;
}

export interface SpellingOptions {
  /** resources/dictionaries inside the application. */
  bundleDir: string;
  /** The profile folder Chromium keeps its files in (Electron's "sessionData"). */
  profileDir: string;
  /** Where the user's choice is kept. */
  settingsFile: string;
  electronVersion: string;
  platform: NodeJS.Platform;
  /** The computer's languages, most wanted first. */
  systemLanguages: () => string[];
  /**
   * Tells Chromium to keep its files in another folder for this run. Only possible before Chromium
   * has a session. False when it could not be done.
   */
  moveProfile?: (folder: string) => boolean;
  /** Chromium announced that it will fetch a dictionary. Must never happen; reported, not hidden. */
  onFetchAttempt?: (language: string) => void;
}

/** What Settings can change. */
export interface SpellingChange {
  enabled?: boolean;
  languages?: string[];
  /** A word to take out of the words that were added. */
  removeWord?: string;
}

export class Spelling {
  private dictionaries: Dictionaries;
  private settings: SpellingSettings = { enabled: true, languages: null, ignored: [] };
  /** macOS: the system checks, there are no files. */
  private readonly system: boolean;
  /** Languages whose files are in place. Chromium is never given any other. */
  private active: string[] = [];
  private session: SpellingSession | null = null;
  /** Words ignored in an earlier run that are still in Chromium's word list. */
  private stale: string[] = [];
  /** False when Chromium's settings file could not be made safe, here or in a spare folder. */
  private safe = true;
  private tidy: ReturnType<typeof setTimeout> | undefined;
  private early: Promise<void> = Promise.resolve();
  /** The dictionary files are changed by one job at a time, in the order the jobs were asked for. */
  private turn: Promise<unknown> = Promise.resolve();
  /** The job that will put the files in place for the latest change, while it has not begun. */
  private waiting: Promise<void> | null = null;

  /** Nothing is read here: a second start of the application leaves the profile alone. */
  constructor(private readonly options: SpellingOptions) {
    this.system = options.platform === 'darwin';
    this.dictionaries = this.dictionariesIn(options.profileDir);
  }
  private dictionariesIn(profile: string): Dictionaries {
    return new Dictionaries(
      this.options.bundleDir,
      join(profile, 'Dictionaries'),
      this.options.electronVersion,
    );
  }

  /** The languages the user chose, or the computer's. Only languages that ship. */
  private wanted(): string[] {
    const codes = this.dictionaries.present().map((language) => language.code);
    if (this.settings.languages)
      return this.settings.languages.filter((code) => codes.includes(code));
    let system: string[] = [];
    try {
      system = this.options.systemLanguages();
    } catch {
      /* The computer does not say: both kinds of English. */
    }
    return defaultLanguages(system, codes);
  }

  /**
   * Step one, before Chromium has a session (nothing of Chromium can be reading the files yet).
   * At once, before this returns: Chromium's settings file is made safe. Then, off the main thread:
   * the dictionaries of the chosen languages are put in place. The start of the application waits
   * for the promise before it lets Chromium have a session.
   */
  prepare(): Promise<void> {
    this.settings = readSettings(this.options.settingsFile);
    this.stale = [...this.settings.ignored];
    let profile = this.options.profileDir;
    try {
      this.safe = cleanBrowserPreferences(join(profile, 'Preferences'));
      const spare = join(profile, SPARE_PROFILE);
      // After runs in the spare folder: what they changed comes back.
      if (this.safe) bringBack(profile, spare);
      // Chromium must not read that file. For this run it keeps its files in a folder of their
      // own, whose settings file is made safe in the same way. The words added and the saved
      // choices go with it.
      else if (
        cleanBrowserPreferences(join(spare, 'Preferences')) &&
        this.options.moveProfile?.(spare)
      ) {
        carryOver(profile, spare);
        profile = spare;
        this.safe = true;
      }
    } catch {
      this.safe = false;
    }
    if (profile !== this.options.profileDir) this.dictionaries = this.dictionariesIn(profile);
    return this.inTurn(() => this.place());
  }
  private inTurn<T>(job: () => Promise<T>): Promise<T> {
    const done = this.turn.then(job);
    this.turn = done.catch(() => undefined);
    return done;
  }
  /**
   * Whatever goes wrong with the files, the application starts: that language is left out. With
   * spelling switched off no file is read or copied.
   */
  private async place(): Promise<void> {
    let active: string[] = [];
    try {
      if (!this.system && this.safe && this.settings.enabled) {
        const wanted = this.wanted();
        const placed = await each(wanted, (code) => this.dictionaries.install(code));
        active = wanted.filter((_, index) => placed[index]);
      }
    } catch {
      active = [];
    }
    this.active = active;
  }

  /** Step two, as soon as the session exists and before any window does. */
  attach(session: SpellingSession): void {
    this.session = session;
    session.on('spellcheck-dictionary-download-begin', (_event, language) => {
      // Chromium did not find a file it was told is there. It cannot reach anything (no host name
      // can be looked up), but it must not try again: the language is dropped and the try reported.
      this.options.onFetchAttempt?.(language);
      // Not from inside this call: Chromium is in the middle of the dictionary that announces the
      // download, and a new list of languages destroys it under its feet (the application closed).
      setImmediate(() => {
        this.active = this.active.filter((code) => code !== language);
        this.apply();
      });
    });
    session.on('spellcheck-dictionary-initialized', () => this.tidySoon());
    this.apply();
    if (this.stale.length) this.early = this.tidyEarly(session);
  }
  /**
   * Resolves when the words ignored in an earlier run are out of Chromium's word list (at once when
   * there are none, and after a second at most). Waited for before the first window, so that such a
   * word is marked again from the first check.
   */
  settled(): Promise<void> {
    return this.early;
  }
  private apply(): void {
    if (!this.session) return;
    const on = this.settings.enabled && this.safe;
    const languages = on ? this.active : [];
    try {
      if (!this.system) this.session.setSpellCheckerLanguages(languages);
      this.session.setSpellCheckerEnabled(on && (this.system || !!languages.length));
    } catch {
      // Electron refuses a language name it does not know: better no spelling than a wrong start.
      this.active = [];
      if (!this.system) this.session.setSpellCheckerLanguages([]);
      this.session.setSpellCheckerEnabled(false);
    }
  }

  async state(): Promise<SpellingState> {
    const wanted = this.wanted();
    // With spelling switched off the list is greyed out and no dictionary is read for it: the
    // languages whose files are there. Switched on, each file is compared before it is offered.
    const [available, words] = await Promise.all([
      this.system
        ? []
        : this.settings.enabled
          ? this.dictionaries.available()
          : this.dictionaries.present(),
      this.addedWords(),
    ]);
    return {
      source: this.system ? 'system' : 'bundled',
      enabled: this.settings.enabled,
      languages: available.map(({ code, name }) => ({
        code,
        name,
        selected: wanted.includes(code),
      })),
      words,
    };
  }
  /**
   * The words added with "Add to dictionary", in the order of the alphabet. Chromium keeps them in
   * one list with the words that are only ignored for now; those are left out.
   */
  private async addedWords(): Promise<string[]> {
    if (!this.session) return [];
    const late = new Promise<string[]>((resolve) => setTimeout(() => resolve([]), 1000).unref?.());
    const listed = this.session.listWordsInSpellCheckerDictionary().catch(() => [] as string[]);
    const hidden = new Set([...this.settings.ignored, ...this.stale]);
    return (await Promise.race([listed, late]))
      .filter((word) => !hidden.has(word))
      .sort((a, b) => a.localeCompare(b));
  }

  /**
   * A change made in Settings. The choice is kept at once. The dictionaries are then put in place
   * for the choice as it stands when their turn comes: of several changes that follow each other
   * quickly, only the last makes files move, and every answer shows the state after it.
   */
  update(patch: SpellingChange): Promise<SpellingState> {
    if (patch.removeWord !== undefined)
      this.session?.removeWordFromSpellCheckerDictionary(patch.removeWord);
    if (patch.enabled === false && this.settings.enabled) {
      // Switched off: the ignored words leave Chromium's list while the languages are still loaded.
      this.forget(this.settings.ignored);
      this.settings.ignored = [];
      this.stale = [];
    }
    if (patch.enabled !== undefined) this.settings.enabled = patch.enabled;
    if (patch.languages) {
      const shipped = SHIPPED.map((language) => language.code);
      this.settings.languages = shipped.filter((code) => patch.languages!.includes(code));
    }
    if (patch.enabled === undefined && !patch.languages) return this.state();
    writeSettings(this.options.settingsFile, this.settings);
    this.waiting ??= this.inTurn(async () => {
      this.waiting = null; // a change that arrives from here on gets a turn of its own
      await this.place();
      this.apply();
    });
    return this.waiting.then(() => this.state());
  }

  /** "Add to dictionary": kept in Chromium's word list in the profile, for good. */
  addWord(word: string): void {
    this.session?.addWordToSpellCheckerDictionary(word);
    this.stale = this.stale.filter((entry) => entry !== word);
    if (this.settings.ignored.includes(word)) {
      this.settings.ignored = this.settings.ignored.filter((entry) => entry !== word);
      writeSettings(this.options.settingsFile, this.settings);
    }
  }

  /**
   * "Ignore": not marked again until the application closes. Chromium has no list for that, so the
   * word goes into its word list and is noted here, to be taken out again when the application
   * closes, or at the next start if it could not close properly.
   */
  ignoreWord(word: string): void {
    if (!this.session?.addWordToSpellCheckerDictionary(word)) return;
    this.stale = this.stale.filter((entry) => entry !== word);
    if (!this.settings.ignored.includes(word)) {
      this.settings.ignored.push(word);
      writeSettings(this.options.settingsFile, this.settings);
    }
  }

  private forget(list: string[]): void {
    for (const word of list) this.session?.removeWordFromSpellCheckerDictionary(word);
  }
  /**
   * The words ignored in an earlier run are still in Chromium's word list when the application did
   * not close properly (Chromium writes its list in the background and may not finish). They are
   * taken out twice: as soon as Chromium has loaded its list, before any text is checked; and once
   * more when the languages are loaded, because on Windows a word leaves Windows' own word list only
   * through a loaded language. Then the note is cleared.
   */
  private async tidyEarly(session: SpellingSession): Promise<void> {
    const loaded = session.listWordsInSpellCheckerDictionary().then(
      () => true,
      () => false,
    );
    const late = new Promise<boolean>((resolve) =>
      setTimeout(() => resolve(false), 1000).unref?.(),
    );
    if (await Promise.race([loaded, late])) this.forget(this.stale);
    this.tidySoon();
  }
  private tidySoon(): void {
    if (!this.stale.length || !this.session) return;
    clearTimeout(this.tidy);
    this.tidy = setTimeout(() => void this.tidyNow(), 1500);
    this.tidy.unref?.();
  }
  private async tidyNow(): Promise<void> {
    if (!this.stale.length || !this.session) return;
    try {
      await this.session.listWordsInSpellCheckerDictionary(); // waits until the list is loaded
    } catch {
      return;
    }
    const list = this.stale; // read after the wait: a word ignored again meanwhile is not in it
    this.stale = [];
    this.forget(list);
    this.settings.ignored = this.settings.ignored.filter((word) => !list.includes(word));
    writeSettings(this.options.settingsFile, this.settings);
  }
  /** The application is ending (will-quit): ignored words leave Chromium's list. The note stays for the next start. */
  beforeQuit(): void {
    clearTimeout(this.tidy);
    this.forget([...new Set([...this.stale, ...this.settings.ignored])]);
  }

  /** Carries out an entry of the text menu on the place the caret is in. */
  act(action: TextMenuAction, target: TextMenuTarget): void {
    if (action.kind === 'replace') target.replaceMisspelling(action.word);
    else if (action.kind === 'add') this.addWord(action.word);
    else if (action.kind === 'ignore') this.ignoreWord(action.word);
    else target[action.kind]();
  }
}

/** The part of Electron's webContents that the text menu uses. */
export interface TextMenuTarget {
  replaceMisspelling(word: string): void;
  cut(): void;
  copy(): void;
  paste(): void;
  selectAll(): void;
}

/** What the text menu holds when Chromium knows nothing about the place: the editing commands. */
export const NOTHING_KNOWN: TextMenuData = {
  word: '',
  suggestions: [],
  can: { cut: true, copy: true, paste: true, selectAll: true },
};

/**
 * What the window is told about a right-click, from the menu data Chromium gathers for it. Null
 * anywhere but a place where text is typed: a right-click there shows what it always did.
 */
export function textMenuData(
  params: Pick<
    ContextMenuParams,
    'isEditable' | 'misspelledWord' | 'dictionarySuggestions' | 'editFlags'
  >,
): TextMenuData | null {
  if (!params.isEditable) return null;
  const can = params.editFlags;
  return {
    word: params.misspelledWord,
    suggestions: params.misspelledWord ? params.dictionarySuggestions.slice(0, 5) : [],
    can: { cut: can.canCut, copy: can.canCopy, paste: can.canPaste, selectAll: can.canSelectAll },
  };
}

type Handle = <T extends z.ZodTypeAny>(
  channel: string,
  schema: T,
  run: (value: z.infer<T>) => unknown,
) => void;
const word = z.string().min(1).max(200);
/**
 * The channels behind the Spelling section of Settings and the text menu. `window` gives the
 * window's contents and a way to ask Chromium for its menu data once more.
 */
export function registerSpellingIpc(
  handle: Handle,
  spelling: Spelling,
  window: () =>
    (TextMenuTarget & { askForMenuData(menu: number, press: boolean): void }) | null | undefined,
): void {
  handle('spelling-get', z.undefined(), () => spelling.state());
  handle(
    'spelling-set',
    z
      .object({
        enabled: z.boolean().optional(),
        languages: z.array(z.string().max(20)).max(100).optional(),
        removeWord: word.optional(),
      })
      .strict(),
    (patch) => spelling.update(patch),
  );
  handle(
    'spelling-menu-ask',
    z.object({ menu: z.number().int().nonnegative(), press: z.boolean() }).strict(),
    ({ menu, press }) => window()?.askForMenuData(menu, press),
  );
  handle(
    'spelling-menu-run',
    z.union([
      z.object({ kind: z.enum(['replace', 'add', 'ignore']), word }).strict(),
      z.object({ kind: z.enum(['cut', 'copy', 'paste', 'selectAll']) }).strict(),
    ]),
    (action) => {
      const target = window();
      if (target) spelling.act(action, target);
    },
  );
}
