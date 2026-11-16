/**
 * Saving several new files (split parts, pages extracted one by one) into a folder.
 * The folder is asked for once. Before anything is written the dialog lists the names that will be
 * made there. When a name is already used in the folder the user chooses: Keep both (the new file gets
 * a number), Replace, or Cancel. A file that is open in a tab, a read-only file and a folder are never
 * replaced: the list says so and the new file is kept beside them. When a file cannot be written the
 * dialog says why in plain words, reads the folder again, shows what is saved already, and goes on
 * with the files that are left, so nothing is written twice. After writing, the folder can be shown.
 */
import { useEffect, useRef, useState } from 'react';
import { FolderOpen } from 'lucide-react';
import type { SaveFailure, SaveFolderPlan } from '../../../../shared/ipc';
import { Button } from '../../../ui';
import { reportOpenDocuments } from '../../organize/open-documents';
import { friendlyError, isCancel, plural } from '../../organize/pageActions';

export interface NewFile {
  name: string;
  bytes: ArrayBuffer;
  pageCount: number;
}

type Plan = SaveFolderPlan;
type PlanFile = Plan['files'][number];
type Step = { kind: 'review'; plan: Plan } | { kind: 'saving'; plan: Plan; keepBoth: boolean } | { kind: 'done' };

/** A file this dialog has written. */
interface SavedFile {
  name: string;
  handle: string;
  folderName: string;
}

export interface FolderSaveOptions {
  /** Title of the system folder dialog. */
  title: string;
  nearHandle?: string;
  /** Makes the files; called only after the user has seen the names and chosen. Null when it failed (the reason was shown) or was cancelled. */
  produce: (progress: (text: string) => void, signal: AbortSignal) => Promise<NewFile[] | null>;
  /** Runs after every file is safely written (for example: remove the extracted pages). */
  afterSave?: () => Promise<void>;
}

/** Why a file was not written, in words for this dialog. */
export function failureText(failed: { name: string; reason: SaveFailure }, saved: number, total: number): string {
  const { name } = failed;
  const reasons: Record<SaveFailure, string> = {
    folder: 'The folder is missing or cannot be written to. Choose another folder.',
    'read-only': `${name} is read-only, so it was not replaced. Keep both saves the new file beside it.`,
    locked: `${name} is in use by another program, so it was not replaced. Close it there, or keep both.`,
    'not-a-file': `${name} is the name of a folder here, so it was not replaced. Keep both saves the new file beside it.`,
    open: `${name} is open in Garnet PDF, so it was not replaced. Keep both saves the new file beside it.`,
    full: `There is not enough room on this disk for ${name}. Free some space or choose another folder.`,
    name: `${name} is too long a name for this folder. Choose another folder, or a shorter name.`,
    check: `${name} did not pass its check after it was written, so it was not kept. Try again.`,
    other: `${name} could not be saved. Try again, or choose another folder.`,
  };
  const before = saved > 0 ? `${saved.toLocaleString()} of ${total.toLocaleString()} files ${saved === 1 ? 'was' : 'were'} saved. ` : '';
  return before + (reasons[failed.reason] ?? reasons.other);
}

export function useFolderSave(options: FolderSaveOptions) {
  const [step, setStep] = useState<Step | null>(null);
  const [folder, setFolder] = useState<string | undefined>();
  const [asking, setAsking] = useState(false);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState<string | null>(null);
  /** True once the files are being written to the folder: too late to cancel. */
  const [writing, setWriting] = useState(false);
  /** The files written so far, over one try or several. */
  const [saved, setSaved] = useState<SavedFile[]>([]);
  const [replaced, setReplaced] = useState(0);
  const written = useRef<SavedFile[]>([]);
  /** Files that are made and not written yet: a try stopped before or at them. They are not made again. */
  const left = useRef<NewFile[] | null>(null);
  const total = useRef(0);
  const stop = useRef<AbortController | null>(null);
  const latest = useRef(options);
  latest.current = options;

  /** Asks what saving these names into the folder would do, for the tabs that are open at this moment. */
  const ask = async (names: string[], token: string | undefined): Promise<Plan | null> => {
    await reportOpenDocuments();
    return window.garnet.chooseSaveFolder({ names, title: latest.current.title, nearHandle: latest.current.nearHandle, folder: token });
  };

  /** Reads the folder again for the files that are still to save. */
  const again = async (plan: Plan, files: NewFile[] | null): Promise<Plan> => {
    const names = files ? files.map((file) => file.name) : plan.files.map((file) => file.name);
    try {
      const next = await ask(names, plan.folder);
      if (next) return next;
    } catch {
      /* The list from before the try is shown, cut down to what is left. */
    }
    return { ...plan, files: plan.files.slice(plan.files.length - names.length) };
  };

  /** Shows the names for the chosen folder; asks for the folder the first time, or when `another` is set. */
  const review = async (names: string[], another = false): Promise<void> => {
    setAsking(true);
    setError(null);
    try {
      const plan = await ask(left.current ? left.current.map((file) => file.name) : names, another ? undefined : folder);
      if (!plan) return;
      setFolder(plan.folder);
      setStep({ kind: 'review', plan });
    } catch (e) {
      setError(friendlyError(e));
    } finally {
      setAsking(false);
    }
  };

  const write = async (plan: Plan, keepBoth: boolean): Promise<void> => {
    setError(null);
    setProgress('');
    setStep({ kind: 'saving', plan, keepBoth });
    const abort = new AbortController();
    stop.current = abort;
    try {
      if (!left.current) {
        const made = await latest.current.produce(setProgress, abort.signal);
        if (!made || abort.signal.aborted) {
          setStep({ kind: 'review', plan });
          return;
        }
        // Each file goes under the name that was shown for it.
        left.current = made.map((file, i) => (made.length === plan.files.length ? { ...file, name: plan.files[i].name } : file));
        total.current = made.length;
      }
      const files = left.current;
      setWriting(true);
      setProgress('Saving…');
      await reportOpenDocuments();
      const ours = new Set(written.current.map((file) => file.name.toLowerCase()));
      const result = await window.garnet.saveFiles({
        folder: plan.folder,
        files: files.map((file) => ({ name: file.name, bytes: file.bytes, expectedPageCount: file.pageCount })),
        // Only what was shown as a file that can be replaced, and never a file this dialog has just saved.
        replace: keepBoth ? [] : plan.files.filter((file) => file.exists && !file.locked && !ours.has(file.name.toLowerCase())).map((file) => file.name),
      });
      written.current = [...written.current, ...result.files.map((file) => ({ name: file.name, handle: file.handle, folderName: result.folderName }))];
      setSaved(written.current);
      setReplaced((count) => count + result.replaced);
      if (result.failed) {
        left.current = files.slice(result.files.length);
        setError(failureText(result.failed, written.current.length, total.current));
        setStep({ kind: 'review', plan: await again(plan, left.current) });
        return;
      }
      left.current = null;
      try {
        await latest.current.afterSave?.();
      } finally {
        // Every file is written, whatever comes after: the list of saved files is shown, never the names again.
        setStep({ kind: 'done' });
      }
    } catch (e) {
      if (!isCancel(e)) setError(friendlyError(e));
      if (left.current) setStep({ kind: 'review', plan: await again(plan, left.current) });
      else if (!written.current.length) setStep({ kind: 'review', plan });
    } finally {
      stop.current = null;
      setWriting(false);
      setProgress('');
    }
  };

  return {
    step,
    asking,
    progress,
    error,
    writing,
    saved,
    replaced,
    hasFolder: Boolean(folder),
    review,
    write,
    /** Back to the choices. The files that were made are dropped: other choices make other files. */
    back: () => {
      left.current = null;
      setError(null);
      setStep(null);
    },
    /** Stops the files being made (before any is written). */
    stop: () => stop.current?.abort(),
  };
}

const SHOWN = 200;

/** What the list says about a name that is taken in the folder. */
function Taken({ file }: { file: PlanFile }) {
  if (file.locked) {
    const why = file.locked === 'open' ? 'Open in Garnet PDF' : file.locked === 'read-only' ? 'Read-only' : 'A folder has this name';
    return (
      <span className="pt-save-note">
        <span className="pt-tag">{why}</span>
        Will be saved as {file.numbered}
      </span>
    );
  }
  if (!file.exists) return null;
  return (
    <span className="pt-save-note">
      <span className="pt-tag">Already there</span>
      Keep both saves it as {file.numbered}
    </span>
  );
}

/** One line for the names that are in the folder and cannot be replaced, with the reason. */
function keptLine(files: PlanFile[], reason: (file: PlanFile) => string, many: string): string | null {
  if (!files.length) return null;
  if (files.length === 1) return `${files[0].name} ${reason(files[0])}, so it will not be replaced. The new file will be saved as ${files[0].numbered}.`;
  return `${files.length.toLocaleString()} of these files ${many}, so they will not be replaced. The new files will be saved with a number added.`;
}

/** The dialog's body and buttons once a folder has been chosen. */
export function FolderSaveSteps({ save, names, onClose }: { save: ReturnType<typeof useFolderSave>; names: string[]; onClose: () => void }) {
  const { step, saved } = save;
  const main = useRef<HTMLButtonElement>(null);
  const kind = step?.kind;
  useEffect(() => {
    // The folder dialog took the keyboard away; give it to the main button of the step.
    main.current?.focus();
  }, [kind]);
  if (!step) return null;

  if (step.kind === 'done') {
    const places = [...new Set(saved.map((file) => file.folderName))];
    return (
      <>
        <div className="pt-body pt-save">
          <p className="pt-save-lead" role="status">
            <span>
              Saved {plural(saved.length, 'file')} in {places.length === 1 ? <strong>{places[0]}</strong> : `${places.length.toLocaleString()} folders`}.
              {save.replaced > 0 && ` ${plural(save.replaced, 'file')} ${save.replaced === 1 ? 'was' : 'were'} replaced.`}
            </span>
          </p>
          <div className="pt-plan pt-save-list" aria-label="Saved files">
            <ol>
              {saved.slice(0, SHOWN).map((file, i) => (
                <li key={i}>
                  <span className="pt-plan-name" title={file.name}>
                    {file.name}
                  </span>
                  {places.length > 1 && <span className="pt-save-note">In {file.folderName}</span>}
                </li>
              ))}
              {saved.length > SHOWN && <li className="muted">and {(saved.length - SHOWN).toLocaleString()} more</li>}
            </ol>
          </div>
        </div>
        <footer className="pt-footer">
          <div className="pt-footer-start" />
          <Button type="button" onClick={() => void window.garnet.reveal(saved[0].handle).catch(() => {})}>
            <FolderOpen size={15} />
            Show in folder
          </Button>
          <button ref={main} type="button" className="primary" onClick={onClose}>
            Done
          </button>
        </footer>
      </>
    );
  }

  const { plan } = step;
  const saving = step.kind === 'saving';
  const some = saved.length > 0;
  const replaceable = plan.files.filter((file) => file.exists && !file.locked);
  const taken = plan.files.some((file) => file.exists);
  const kept = [
    keptLine(
      plan.files.filter((file) => file.locked === 'open'),
      () => 'is open in Garnet PDF',
      'are open in Garnet PDF',
    ),
    keptLine(
      plan.files.filter((file) => file.locked === 'read-only' || file.locked === 'not-a-file'),
      (file) => (file.locked === 'read-only' ? 'is read-only' : 'is the name of a folder here'),
      'are read-only or are folders',
    ),
  ].filter((line): line is string => line !== null);
  const room = Math.max(0, SHOWN - saved.length);
  return (
    <>
      <div className="pt-body pt-save">
        <p className="pt-save-lead">
          <span>
            {some && `${plural(saved.length, 'file')} ${saved.length === 1 ? 'is' : 'are'} saved. `}
            {plan.files.length === 1 ? 'This file' : `These ${plan.files.length.toLocaleString()} files`} will be saved in <strong>{plan.folderName}</strong>.
          </span>
          <Button type="button" className="pt-save-change" disabled={saving || save.asking} onClick={() => void save.review(names, true)}>
            Change folder…
          </Button>
        </p>
        {save.error && (
          <p className="pt-error pt-save-problem" role="alert">
            {save.error}
          </p>
        )}
        {(replaceable.length > 0 || kept.length > 0) && (
          <div className="pt-save-clash" role="alert">
            {replaceable.length > 0 && (
              <>
                <strong>
                  {replaceable.length === 1 ? 'A file with one of these names is' : `${replaceable.length.toLocaleString()} files with these names are`} already in this folder.
                </strong>
                <span>
                  Keep both saves the new {replaceable.length === 1 ? 'file' : 'files'} with a number added. Replace puts the new {replaceable.length === 1 ? 'file' : 'files'} in place of the old.
                </span>
              </>
            )}
            {kept.map((line) => (
              <span key={line}>{line}</span>
            ))}
          </div>
        )}
        <div className="pt-plan pt-save-list" aria-label="Files to save">
          <ol>
            {saved.slice(0, SHOWN).map((file, i) => (
              <li key={`saved-${i}`} className="pt-save-done">
                <span className="pt-plan-name" title={file.name}>
                  {file.name}
                </span>
                <span className="pt-save-note">
                  <span className="pt-tag">Saved</span>
                </span>
              </li>
            ))}
            {plan.files.slice(0, room).map((file, i) => (
              <li key={i} className={file.exists ? 'pt-save-taken' : ''}>
                <span className="pt-plan-name" title={file.name}>
                  {file.name}
                </span>
                <Taken file={file} />
              </li>
            ))}
            {saved.length + plan.files.length > SHOWN && <li className="muted">and {(saved.length + plan.files.length - SHOWN).toLocaleString()} more</li>}
          </ol>
        </div>
        <p className="pt-note">{some ? 'The files marked Saved are in the folder. The others are not saved yet.' : 'Nothing has been saved yet.'}</p>
      </div>
      <footer className="pt-footer">
        <div className="pt-footer-start">
          {!some && (
            <Button type="button" disabled={saving} onClick={save.back}>
              Back
            </Button>
          )}
          {saving && (
            <span className="pt-progress" role="status">
              {save.progress || 'Working…'}
            </span>
          )}
        </div>
        <Button type="button" disabled={save.writing} onClick={saving ? save.stop : onClose}>
          {some ? 'Close' : 'Cancel'}
        </Button>
        {taken ? (
          <>
            {replaceable.length > 0 && (
              <Button type="button" disabled={saving} onClick={() => void save.write(plan, false)}>
                Replace
              </Button>
            )}
            <button ref={main} type="button" className="primary" disabled={saving} onClick={() => void save.write(plan, true)}>
              Keep both
            </button>
          </>
        ) : (
          <button ref={main} type="button" className="primary" disabled={saving} onClick={() => void save.write(plan, true)}>
            Save {plural(plan.files.length, 'file')}
          </button>
        )}
      </footer>
    </>
  );
}
