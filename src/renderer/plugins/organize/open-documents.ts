/**
 * Tells the main process which files are open in tabs. It never writes a new file (a split part, an
 * extracted page) over one of them: only the tab's own Save does. The main process also keeps its
 * own note of every file it reads into the window, so a list that never arrives protects more, not less.
 */
import { useApp } from '../../store';

function handles(): string[] {
  return [...new Set(useApp.getState().tabs.map((tab) => tab.file.handle).filter(Boolean))];
}

/** Sends the list now. Also called before every question about a folder, so the answer is about this moment. */
export async function reportOpenDocuments(): Promise<void> {
  try {
    await window.garnet.reportOpenDocuments(handles());
  } catch {
    /* The main process keeps protecting every file it has read. */
  }
}

/** Sends the list whenever a tab opens, closes or is saved under another name. */
export function watchOpenDocuments(): () => void {
  let last: string | null = null;
  const send = () => {
    const now = handles().join('|');
    if (now === last) return;
    last = now;
    void reportOpenDocuments();
  };
  send();
  return useApp.subscribe(send);
}
