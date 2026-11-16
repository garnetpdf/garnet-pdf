import { dialog, shell, type BrowserWindow } from 'electron';
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { z } from 'zod';
import { saveAtomically } from '../atomic-save';
import { safeFileName } from './p4b-files';

type Handle = <T extends z.ZodTypeAny>(
  channel: string,
  schema: T,
  run: (value: z.infer<T>) => Promise<unknown> | unknown,
) => void;

/** A place the person chose: the file, until when the token is good, and whether the file was written. */
interface Place {
  path: string;
  until: number;
  written: boolean;
}
/** Chosen places by token. Paths never cross into the renderer. */
const places = new Map<string, Place>();
/**
 * A token is good for one write, within half an hour of the choice: the longest exports (pages the engine gives up
 * on take minutes each) end well inside it, and a window cannot keep rewriting the chosen file later.
 */
export const WRITE_WITHIN = 30 * 60_000;
/** After the write, the token only shows the file in its folder, for an hour. */
export const SHOW_WITHIN = 60 * 60_000;

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

/**
 * The names of the files inside a zip archive, from its central directory. Throws when the bytes are not a
 * whole archive (cut short, or not a zip at all).
 */
export function zipNames(data: Uint8Array): string[] {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (data.length < 22 || view.getUint32(0, true) !== 0x04034b50)
    throw new Error('not a zip archive');
  // the end of the central directory is in the last 22 bytes, after a comment of at most 65535 bytes
  let end = -1;
  for (let i = data.length - 22; i >= Math.max(0, data.length - 22 - 65535); i--)
    if (view.getUint32(i, true) === 0x06054b50) {
      end = i;
      break;
    }
  if (end < 0) throw new Error('the archive is cut short');
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  const names: string[] = [];
  const decoder = new TextDecoder();
  for (let k = 0; k < count; k++) {
    if (at + 46 > end || view.getUint32(at, true) !== 0x02014b50)
      throw new Error('the archive is damaged');
    const nameLength = view.getUint16(at + 28, true);
    const extra = view.getUint16(at + 30, true);
    const comment = view.getUint16(at + 32, true);
    names.push(decoder.decode(data.subarray(at + 46, at + 46 + nameLength)));
    at += 46 + nameLength + extra + comment;
  }
  return names;
}

/** A Word file is a zip archive with the parts every Word file has. */
export function verifyDocx(data: Uint8Array): void {
  let names: string[];
  try {
    names = zipNames(data);
  } catch {
    throw new Error('The Word file could not be written.');
  }
  for (const part of ['[Content_Types].xml', 'word/document.xml'])
    if (!names.includes(part)) throw new Error('The Word file could not be written.');
}

/** Registers the Word export's file channels with the zod-validated, sender-checked handler. */
export function registerWordIpc(handle: Handle, window: () => BrowserWindow | null): void {
  handle(
    'word-choose',
    z.object({ suggestedName: z.string().max(250) }).strict(),
    async (request) => {
      let defaultPath = safeFileName(request.suggestedName || 'Document.docx');
      for (;;) {
        const result = await dialog.showSaveDialog(window()!, {
          title: 'Export to Word',
          defaultPath,
          filters: [{ name: 'Word document', extensions: ['docx'] }],
        });
        if (result.canceled || !result.filePath) return null;
        // some systems hand back the name without the ending the filter asked for
        const target =
          extname(result.filePath).toLowerCase() === '.docx'
            ? result.filePath
            : `${result.filePath}.docx`;
        // The save dialog asked about the name it gave back; with .docx added it names another file, and a file
        // of that name is never replaced without asking.
        if (target !== result.filePath && (await exists(target))) {
          const choice = await dialog.showMessageBox(window()!, {
            type: 'warning',
            buttons: ['Replace', 'Choose another name'],
            defaultId: 1,
            cancelId: 1,
            message: `${basename(target)} already exists.`,
            detail: 'Do you want to replace it?',
          });
          if (choice.response !== 0) {
            defaultPath = target;
            continue;
          }
        }
        const now = Date.now();
        for (const [token, place] of places) if (place.until < now) places.delete(token);
        const token = randomUUID();
        places.set(token, { path: target, until: now + WRITE_WITHIN, written: false });
        return { token, name: basename(target) };
      }
    },
  );
  handle(
    'word-write',
    z.object({ token: z.string().uuid(), bytes: z.instanceof(ArrayBuffer) }).strict(),
    async (request) => {
      const place = places.get(request.token);
      const now = Date.now();
      if (!place || place.written || place.until < now)
        throw new Error('Choose where to save the Word file again.');
      // one write for one choice: the token is spent before the file is written
      place.written = true;
      place.until = now + SHOW_WITHIN;
      const target = place.path;
      await saveAtomically(target, new Uint8Array(request.bytes), verifyDocx);
      return { name: basename(target) };
    },
  );
  handle('word-reveal', z.object({ token: z.string().uuid() }).strict(), async (request) => {
    const place = places.get(request.token);
    if (place?.written && place.until >= Date.now()) shell.showItemInFolder(place.path);
  });
}
