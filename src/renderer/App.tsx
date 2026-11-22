import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Bookmark,
  ChevronLeft,
  ChevronRight,
  CircleHelp,
  FileText,
  Maximize2,
  Minus,
  Plus,
  Redo2,
  Save,
  Search,
  Settings,
  SlidersHorizontal,
  Undo2,
  X,
} from 'lucide-react';
import {
  clampRecoveryInterval,
  recoveryIntervalChoices,
  recoveryIntervalLabel,
  type FileDescriptor,
  type RecentFile,
  type RecoveryEntry,
} from '../shared/ipc';
import type { DocumentInfo, EngineOps, JournalState, OutlineItem } from '../shared/engine-api';
import { activeTab, useApp, type Tab } from './store';
import {
  actions,
  closeChoice,
  encryptionChoice,
  printChoice,
  engine,
  host,
  initializePlugins,
  toast,
  useUI,
} from './runtime';
import { shortcutForEvent } from './plugin-host/host';
import { stepZoom } from './zoom';
import appMark from '../../resources/icon.svg';
import appMarkSmall from '../../resources/icon-small.svg';
import { redactionPending, saveProtection, shell } from './actions';
import { Button, Dialog, EmptyState, IconButton, Tabs, Toast } from './ui';
import { jobFor, JOBS, type StartJob } from './layout';
import { NEEDS } from './names';
import { QuickButton, FindTool, JobBar, SideTabs, StartScreen, ViewMenu } from './shell/chrome';
import { firstMatchInView } from './viewer/find-view';
import { ToolRow } from './shell/ToolRow';
import { jobUnits } from './shell/rows';
import { SelectionBar } from './shell/SelectionBar';
import { SpellingSettings } from './spelling';
import { installShortcutHints, isMac, setPlatform } from './ui/platform';
import './ui/platform.css';
import { runMenuCommand } from './menu-commands';
import { Viewer } from './viewer/Viewer';
import { CSS_DPI } from './viewer/PageView';
import { cache } from './viewer/render-cache';
import { ThumbnailSidebar } from './plugins/organize/ThumbnailSidebar';
import { blockedPages, pageCountText } from './viewer/not-shown-store';
import { pageNotShown } from '../engine/guard';

/** Name, version, licence and links, at the foot of Settings. Links open in the browser only after a click. */
function About() {
  const [version, setVersion] = useState('');
  useEffect(() => {
    void window.garnet
      .appInfo()
      .then((info) => setVersion(info.version))
      .catch(() => undefined);
  }, []);
  const link = (label: string, url: string) => (
    <button
      type="button"
      className="link"
      onClick={() => void window.garnet.openExternal(url).catch(() => undefined)}
    >
      {label}
    </button>
  );
  return (
    <section className="about" aria-label="About Garnet PDF">
      <img src={appMark} alt="" />
      <div>
        <strong>Garnet PDF {version}</strong>
        <p>Free for everyone. Your files stay on your computer.</p>
        <p className="about-links">
          {link('garnetpdf.com', 'https://garnetpdf.com')}
          {link('Source code', 'https://garnetpdf.com/source')}
          {link('Licences', 'https://garnetpdf.com/licences')}
          <button
            type="button"
            className="link"
            onClick={() => void window.garnet.checkForUpdates().catch(() => undefined)}
          >
            Check for updates
          </button>
        </p>
        <p className="muted">
          Free software under the GNU Affero General Public License, version 3. Made by{' '}
          {link('Code2Box', 'https://code2box.com')}.
        </p>
      </div>
    </section>
  );
}
// The main process is told which files the tabs hold: no save, Save As or export ever replaces one of them.
let openInTabs = '';
useApp.subscribe((state) => {
  const handles = [...new Set(state.tabs.map((t) => t.file.handle).filter(Boolean))];
  if (handles.join() === openInTabs) return;
  openInTabs = handles.join();
  void window.garnet.setOpenFiles(handles).catch(() => undefined);
});
let started = false;
async function openFiles(files: FileDescriptor[]) {
  for (const file of files) {
    try {
      const existing = useApp.getState().tabs.find((t) => t.file.handle === file.handle);
      if (existing) {
        useApp.getState().set({ activeId: existing.info.docId });
        continue;
      }
      const bytes = await window.garnet.readFile(file.handle);
      let password: string | undefined, info: DocumentInfo;
      // The engine keeps no copy of the file: when a document needs a fresh worker it asks for the file
      // again, under whatever name the document has by then (it may have been saved under another).
      const opened: { docId?: string } = {};
      const source = () => {
        const tab = useApp.getState().tabs.find((t) => t.info.docId === opened.docId);
        return window.garnet.rereadFile((tab?.file ?? file).handle, opened.docId ?? '');
      };
      for (;;) {
        try {
          info = await engine.call('core.open', { bytes: bytes.slice(0), password, source });
          opened.docId = info.docId;
          break;
        } catch (e) {
          if (!String(e).includes('PASSWORD')) throw e;
          const result = await host.ctx.ui.prompt(
            password ? 'Incorrect password. Try again.' : 'Enter document password',
          );
          if (result === null) break;
          password = result;
        }
      }
      if (!info!) continue;
      const previous = (await window.garnet.recent.list()).find(
        (r) => r.handle === file.handle,
      )?.viewState;
      const s = useApp.getState(),
        defaultZoom = s.settings.defaultZoom;
      const zoom =
        typeof defaultZoom === 'number'
          ? defaultZoom
          : defaultZoom === 'actual'
            ? 1
            : Math.max(
                0.1,
                Math.min(
                  64,
                  (window.innerWidth - 300) / (info.pages[0].width * CSS_DPI),
                  defaultZoom === 'fit-page'
                    ? (window.innerHeight - 205) / (info.pages[0].height * CSS_DPI)
                    : 64,
                ),
              );
      s.set({
        tabs: [
          ...s.tabs,
          {
            info,
            file,
            page: previous ? Math.min(previous.page, info.pageCount - 1) : 0,
            zoom: previous?.zoom ?? zoom,
            fit: previous
              ? previous.fit
              : defaultZoom === 'fit-width'
                ? 'width'
                : defaultZoom === 'fit-page'
                  ? 'page'
                  : undefined,
            rotation: previous?.rotation ?? 0,
            layout: previous?.layout ?? 'continuous',
          },
        ],
        activeId: info.docId,
        hits: [],
        query: '',
      });
      host.emitDocument('opened', {
        docId: info.docId,
        name: file.name,
        pageId: info.pages[0].id,
        pageCount: info.pageCount,
      });
    } catch (e) {
      const text = String((e as Error)?.message ?? e);
      toast(
        text.includes('DAMAGED_FILE')
          ? `${file.name} is damaged and cannot be opened.`
          : text.includes('UNSUPPORTED_FILE')
            ? `${file.name} uses a newer kind of PDF that Garnet PDF cannot open yet.`
            : `Could not open ${file.name}: ${text}`,
      );
    }
  }
}
async function saveTab(tab: Tab, saveAs = false) {
  let encryption: EngineOps['core.save']['args']['encryption'] = saveProtection.get(tab.info.docId);
  let verificationPassword =
    encryption && encryption.mode !== 'remove' ? encryption.userPassword : undefined;
  if (tab.info.encrypted && !encryption) {
    const mode = await encryptionChoice(!!tab.recoverySourceId);
    if (mode === null) return false;
    if (mode === 'remove') encryption = { mode: 'remove' };
    else {
      const userPassword = await host.ctx.ui.prompt(
        mode === 'keep'
          ? 'Current password for opening the document'
          : 'New password for opening the saved copy',
      );
      if (userPassword === null) return false;
      const ownerPassword = await host.ctx.ui.prompt(
        mode === 'keep' ? 'Current owner password' : 'New owner password',
        mode === 'set' ? userPassword : '',
      );
      if (ownerPassword === null) return false;
      if (!ownerPassword) {
        toast('Enter an owner password or cancel the save.');
        return false;
      }
      encryption = { mode: mode === 'keep' ? 'keep' : 'set', userPassword, ownerPassword };
      verificationPassword = userPassword;
    }
  }
  const saved = await engine.call('core.save', { docId: tab.info.docId, encryption });
  const file = await window.garnet.saveFile({
    // New documents (combined, extracted, restored) have no file yet: an empty handle means Save As.
    handle: tab.file.handle || undefined,
    bytes: saved.bytes,
    expectedPageCount: saved.pageCount,
    saveAs:
      saveAs ||
      !tab.file.handle ||
      tab.info.hasSignatures ||
      !!tab.recoverySourceId ||
      tab.file.kind === 'image',
    suggestedName:
      tab.file.kind === 'image' ? tab.file.name.replace(/\.[^.]+$/, '.pdf') : tab.file.name,
    hasSignatures: tab.info.hasSignatures,
    recoveryId: tab.info.docId,
    savedRevision: saved.revision,
    verificationPassword,
    redactionApplied: redactionPending.has(tab.info.docId),
  });
  if (!file) return false;
  if (encryption) saveProtection.set(tab.info.docId, encryption);
  if (tab.recoverySourceId) await window.garnet.recovery.delete(tab.recoverySourceId);
  useApp.getState().updateTab(tab.info.docId, { file });
  await engine.call('core.markSaved', {
    docId: tab.info.docId,
    revision: saved.revision,
    encryption,
  });
  if (encryption)
    useApp.getState().updateInfo(tab.info.docId, { encrypted: encryption.mode !== 'remove' });
  const cleared = redactionPending.delete(tab.info.docId);
  if (cleared) await engine.call('core.clearHistory', { docId: tab.info.docId });
  host.emitDocument('saved', {
    docId: tab.info.docId,
    name: file.name,
    pageId: tab.info.pages[tab.page].id,
    pageCount: tab.info.pageCount,
  });
  toast(
    cleared
      ? `Saved ${file.name}. Undo history cleared so the removed content cannot be recovered.`
      : `Saved ${file.name}`,
  );
  return true;
}
async function closeTab(id: string) {
  const s = useApp.getState(),
    tab = s.tabs.find((t) => t.info.docId === id);
  if (!tab) return true;
  if (tab.info.dirty) {
    const choice = await closeChoice(tab.file.name);
    if (choice === null) return false;
    if (choice === 'save' && !(await saveTab(tab))) return false;
  }
  await engine.call('core.close', { docId: id });
  saveProtection.delete(id);
  await window.garnet.recovery.delete(id);
  const remaining = useApp.getState().tabs.filter((t) => t.info.docId !== id);
  useApp.getState().set({
    tabs: remaining,
    activeId: s.activeId === id ? remaining.at(-1)?.info.docId || null : s.activeId,
  });
  host.emitDocument('closed', {
    docId: id,
    name: tab.file.name,
    pageId: tab.info.pages[tab.page]?.id,
    pageCount: tab.info.pageCount,
  });
  cache.clear();
  return true;
}
async function restoreRecovery(entry: RecoveryEntry) {
  try {
    const bytes = await window.garnet.recovery.read(entry.id);
    const info = await engine.call('core.open', { bytes, unsaved: true });
    const file: FileDescriptor = {
      handle: entry.originalHandle || '',
      name: entry.name,
      kind: 'pdf',
      size: bytes.byteLength,
      lastModified: entry.createdAt,
    };
    const s = useApp.getState();
    s.set({
      tabs: [
        ...s.tabs,
        {
          recoverySourceId: entry.id,
          info: { ...info, dirty: true, encrypted: entry.encrypted },
          file,
          page: 0,
          zoom: 1,
          rotation: 0,
          layout: 'continuous',
        },
      ],
      activeId: info.docId,
    });
    toast(`Restored ${entry.name}. Save a copy to keep it.`);
  } catch (e) {
    toast(String(e));
  }
}
function setZoom(value: string) {
  const tab = activeTab();
  if (!tab) return;
  const viewer = document.querySelector('.viewer');
  const page = tab.info.pages[tab.page];
  let zoom = Number(value);
  if (value === 'fit-width') zoom = ((viewer?.clientWidth || 900) - 48) / (page.width * CSS_DPI);
  if (value === 'fit-page')
    zoom = Math.min(
      ((viewer?.clientWidth || 900) - 48) / (page.width * CSS_DPI),
      ((viewer?.clientHeight || 650) - 48) / (page.height * CSS_DPI),
    );
  useApp.getState().updateTab(tab.info.docId, {
    zoom: Math.max(0.1, Math.min(64, zoom)),
    fit: value === 'fit-width' ? 'width' : value === 'fit-page' ? 'page' : undefined,
  });
}
async function smoke(info: DocumentInfo) {
  const checks: Record<string, boolean> = {},
    timings: Record<string, number> = {};
  try {
    const docId = info.docId,
      first = info.pages[0];
    checks.open = info.pageCount > 0;
    const begin = performance.now();
    const render = await engine.call('core.render', { docId, pageId: first.id, scale: 1, dpr: 1 });
    timings.renderMs = performance.now() - begin;
    const canvas = document.createElement('canvas');
    canvas.width = render.width;
    canvas.height = render.height;
    if (render.bitmap) {
      canvas.getContext('2d')!.drawImage(render.bitmap, 0, 0);
      render.bitmap.close();
    }
    const pixels = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
    checks.render = pixels.some((n, i) => i % 4 !== 3 && n < 240);
    const rotated = await engine.call('example.rotate', { docId, pageId: first.id, degrees: 90 });
    checks.rotate = rotated.pages[0].rotation === (first.rotation + 90) % 360;
    const undone = await engine.call('core.undo', { docId });
    checks.undo = undone.pages[0].rotation === first.rotation;
    const redone = await engine.call('core.redo', { docId });
    checks.redo = redone.pages[0].rotation === rotated.pages[0].rotation;
    const saved = await engine.call('core.save', { docId });
    const file = await window.garnet.smoke.save(saved.bytes, saved.pageCount);
    checks.save = file.size > 0;
    const reopened = await engine.call('core.open', {
      bytes: await window.garnet.readFile(file.handle),
    });
    checks.reopen =
      reopened.pageCount === info.pageCount &&
      !reopened.repaired &&
      reopened.pages[0].rotation === rotated.pages[0].rotation;
    await engine.call('core.close', { docId: reopened.docId });
    await engine.call('core.markSaved', { docId, revision: saved.revision });
    const after = await engine.call('core.undo', { docId });
    checks.undoAfterSave = after.dirty && after.pages[0].rotation === first.rotation;
    let peakHeap = 0;
    for (let cycle = 0; cycle < 50; cycle++) {
      const before = (await engine.call('core.pageInfo', { docId }))[0].rotation;
      await engine.call('example.rotate', { docId, pageId: first.id, degrees: 90 });
      const bytes = await engine.call('core.save', { docId });
      const checked = await engine.call('core.open', { bytes: bytes.bytes });
      if (checked.repaired || checked.pageCount !== info.pageCount)
        throw new Error(`Cycle ${cycle} reopen failed`);
      await engine.call('core.close', { docId: checked.docId });
      await engine.call('core.markSaved', { docId, revision: bytes.revision });
      const undone = await engine.call('core.undo', { docId });
      if (!undone.dirty || undone.pages[0].rotation !== before)
        throw new Error(`Cycle ${cycle} undo failed`);
      const memory = await engine.call('core.memory', { docId });
      peakHeap = Math.max(peakHeap, memory.wasmHeapBytes || 0);
    }
    checks.fiftySaveUndoCycles = true;
    checks.workerMemory = peakHeap > 0 && peakHeap < 1.2 * 1024 ** 3;
    timings.peakWorkerWasmBytes = peakHeap;
    for (const scale of [1, 2]) {
      const samples: number[] = [];
      for (let i = 0; i < 10; i++) {
        const result = await engine.call('core.render', {
          docId,
          pageId: first.id,
          scale: scale * CSS_DPI,
          dpr: 1,
          cache: false,
        });
        samples.push(result.elapsedMs);
        result.bitmap?.close();
      }
      samples.sort((a, b) => a - b);
      timings[`render${scale * 100}p50Ms`] = samples[4];
      timings[`render${scale * 100}p95Ms`] = samples[9];
    }
    checks.offline = (await window.garnet.diagnostics.networkAttempts()).length === 0;
    if (Object.values(checks).some((value) => !value))
      throw new Error('One or more smoke assertions failed');
    await window.garnet.smoke.complete({ checks, timings });
  } catch (e) {
    await window.garnet.smoke.complete({ checks, error: String(e), timings });
  }
}

export function App() {
  const state = useApp(),
    tab = state.tabs.find((t) => t.info.docId === state.activeId),
    ui = useUI();
  useSyncExternalStore(host.subscribe, host.snapshot);
  const [recent, setRecent] = useState<RecentFile[]>([]),
    [settingsOpen, setSettingsOpen] = useState(false),
    [findTool, setFindTool] = useState(false),
    [recoveries, setRecoveries] = useState<RecoveryEntry[]>([]),
    [journal, setJournal] = useState<JournalState>({ position: 0, steps: [] }),
    [printing, setPrinting] = useState<{ page: number; total: number } | null>(null),
    [aboutOpen, setAboutOpen] = useState(false),
    [fullscreen, setFullscreen] = useState(false),
    // Pages the last search had to leave out (too complex to show, or text that cannot be read).
    [unsearched, setUnsearched] = useState(0);
  // Pages uses the whole desk. Keep the reading panel mounted so its state survives.
  const [pagesPanel, setPagesPanel] = useState('');
  const sidebarVisible = !!(state.mode === 'Organize' ? pagesPanel : state.sidebar);
  const readingPanel = useRef<HTMLDivElement>(null);
  const readingPlace = useRef(0);
  const wasPages = useRef(false);
  useEffect(
    () =>
      useApp.subscribe((next, previous) => {
        // Read the scroll before React hides the panel, not after display:none has removed its geometry.
        if (next.mode === 'Organize' && previous.mode !== 'Organize')
          readingPlace.current = readingPanel.current?.scrollTop ?? 0;
      }),
    [],
  );
  useLayoutEffect(() => {
    if (state.mode !== 'Organize' && wasPages.current) {
      setPagesPanel('');
      if (readingPanel.current) readingPanel.current.scrollTop = readingPlace.current;
    }
    wasPages.current = state.mode === 'Organize';
  }, [state.mode]);
  const pickPanel = (sidebar: string) => {
    if (state.mode === 'Organize') setPagesPanel(sidebar);
    else state.set({ sidebar });
  };
  const mac = state.platform === 'darwin';
  const printCancel = useRef(false),
    draggedTab = useRef<string | null>(null);
  const refreshRecent = () =>
    window.garnet.recent
      .list()
      .then(setRecent)
      .catch((e) => toast(String(e)));
  actions.open = async () => openFiles(await window.garnet.openDialog());
  shell.openBytes = async (bytes, name) => {
    const info = await engine.call('core.open', { bytes, unsaved: true });
    const file: FileDescriptor = {
      handle: '',
      name,
      kind: 'pdf',
      size: bytes.byteLength,
      lastModified: Date.now(),
    };
    const s = useApp.getState();
    s.set({
      tabs: [...s.tabs, { info, file, page: 0, zoom: 1, rotation: 0, layout: 'continuous' }],
      activeId: info.docId,
      hits: [],
      query: '',
    });
    host.emitDocument('opened', {
      docId: info.docId,
      name,
      pageId: info.pages[0].id,
      pageCount: info.pageCount,
    });
  };
  actions.save = async () => {
    const t = activeTab();
    if (t) await saveTab(t);
  };
  actions.saveAs = async () => {
    const t = activeTab();
    if (t) await saveTab(t, true);
  };
  actions.undo = async () => {
    if (await host.undoLocal()) return;
    const t = activeTab();
    if (t) await engine.call('core.undo', { docId: t.info.docId });
  };
  actions.redo = async () => {
    if (await host.redoLocal()) return;
    const t = activeTab();
    if (t) await engine.call('core.redo', { docId: t.info.docId });
  };
  actions.find = () => useApp.getState().set({ findOpen: true });
  actions.settings = () => setSettingsOpen(true);
  actions.zoomIn = () => setZoom(String(stepZoom(activeTab()?.zoom || 1, 1)));
  actions.zoomOut = () => setZoom(String(stepZoom(activeTab()?.zoom || 1, -1)));
  actions.rotateView = () => {
    const t = activeTab();
    if (t) useApp.getState().updateTab(t.info.docId, { rotation: (t.rotation + 90) % 360 });
  };
  actions.fullscreen = () => window.garnet.window.fullscreen(!fullscreen);
  actions.sidebar = () => pickPanel(sidebarVisible ? '' : state.sidebar || 'Thumbnails');
  actions.layout = () => {
    const t = activeTab();
    if (t) {
      const layouts = ['continuous', 'single', 'two-page', 'cover'] as const;
      useApp.getState().updateTab(t.info.docId, {
        layout: layouts[(layouts.indexOf(t.layout) + 1) % layouts.length],
      });
    }
  };
  actions.hand = () => useApp.getState().set({ hand: !useApp.getState().hand });
  actions.marquee = () => {
    const el = document.querySelector<HTMLElement>('.viewer');
    if (el) {
      el.dataset.marquee = 'true';
      toast('Drag a rectangle over the area to zoom.');
    }
  };
  actions.presentation = async () => {
    const t = activeTab();
    if (t) useApp.getState().updateTab(t.info.docId, { layout: 'single' });
    useApp.getState().set({ presentation: true });
    await window.garnet.window.fullscreen(true);
    setZoom('fit-page');
  };
  actions.print = async () => {
    const t = activeTab();
    if (!t) return;
    const choice = await printChoice(t.info.pageCount);
    if (choice === null) return;
    const { range, copies, grayscale, sizing } = JSON.parse(choice) as {
      range: string;
      copies: number;
      grayscale: boolean;
      sizing: 'fit' | 'actual';
    };
    const indices = new Set<number>();
    for (const part of range.split(',')) {
      const match = part.trim().match(/^(\d+)(?:-(\d+))?$/);
      if (!match) throw new Error('Enter a valid page range.');
      const from = Number(match[1]),
        to = Number(match[2] || match[1]);
      if (from < 1 || to > t.info.pageCount || to < from)
        throw new Error('Page range is outside this document.');
      for (let i = from; i <= to; i++) indices.add(i - 1);
    }
    printCancel.current = false;
    let completed = 0;
    // Pages that cannot be drawn (too complex to show, or content this version cannot decode) are left out
    // and the rest is printed; the user is told how many.
    let leftOut = 0;
    const printId = await window.garnet.printStream.begin({ copies, grayscale, sizing });
    try {
      for (const index of indices) {
        if (printCancel.current) return;
        setPrinting({ page: completed + leftOut + 1, total: indices.size });
        const p = t.info.pages[index];
        if (blockedPages(t.info.docId).includes(p.id)) {
          leftOut++;
          continue;
        }
        let r: EngineOps['core.render']['result'];
        try {
          r = await engine.call(
            'core.render',
            {
              docId: t.info.docId,
              pageId: p.id,
              scale: 300 / 72,
              dpr: 1,
              annots: true,
              forms: true,
            },
            { priority: 10 },
          );
        } catch (e) {
          if (!pageNotShown(e)) throw e;
          leftOut++;
          continue;
        }
        const canvas = document.createElement('canvas');
        canvas.width = r.width;
        canvas.height = r.height;
        canvas.getContext('2d')!.drawImage(r.bitmap!, 0, 0);
        r.bitmap!.close();
        const blob = await new Promise<Blob | null>((resolve) =>
          canvas.toBlob(resolve, 'image/png'),
        );
        if (!blob) throw new Error('Could not prepare print page');
        await window.garnet.printStream.addPage(printId, {
          png: await blob.arrayBuffer(),
          width: p.width,
          height: p.height,
        });
        completed++;
      }
      if (leftOut)
        toast(
          completed
            ? `${pageCountText(leftOut)} could not be drawn and ${leftOut === 1 ? 'was' : 'were'} left out of the print.`
            : 'Nothing was printed: the chosen pages could not be drawn.',
        );
      if (!printCancel.current && completed) await window.garnet.printStream.finish(printId);
    } finally {
      await window.garnet.printStream.cancel(printId);
      setPrinting(null);
    }
  };
  useEffect(() => {
    if (started) return;
    started = true;
    initializePlugins();
    void (async () => {
      const settings = await window.garnet.settings.get();
      useApp.getState().set({ settings });
      const startup = await window.garnet.startup();
      useApp.getState().set({ platform: startup.platform });
      setPlatform(startup.platform);
      installShortcutHints();
      await openFiles(startup.files);
      if (startup.smoke) {
        const t = activeTab();
        if (t) await smoke(t.info);
        else
          await window.garnet.smoke.complete({
            checks: { open: false },
            error: 'Could not open input',
          });
        return;
      }
      setRecoveries(await window.garnet.recovery.list());
      await refreshRecent();
    })().catch((e) => toast(String(e)));
    const off = window.garnet.onOpenFiles((files) => {
      void openFiles(files).then(refreshRecent);
    });
    const close = window.garnet.onCloseRequested(() => {
      void (async () => {
        // Cancel at a question ends it here: the window stays and a Quit that asked is over.
        for (const t of [...useApp.getState().tabs]) if (!(await closeTab(t.info.docId))) return;
        await window.garnet.window.answerClose();
      })();
    });
    // The menu bar of a Mac (and the hidden shortcut menu elsewhere) sends its commands here.
    const menu = window.garnet.menu.onCommand((command) => {
      void runMenuCommand(command, {
        dialogOpen: () => !!document.querySelector('[role=dialog]'),
        focused: () => document.activeElement,
        hasCommand: (id) => host.commands.has(id),
        execute: (id) => host.execute(id),
        textCommand: (name) => void document.execCommand(name),
        about: () => setAboutOpen(true),
        closeTab: async () => {
          const t = activeTab();
          if (t) await closeTab(t.info.docId);
          else await window.garnet.window.close();
        },
        setZoom,
        setMode: (mode) => {
          if (host.modes.has(mode)) useApp.getState().set({ mode });
        },
      }).catch((e) => toast(String(e)));
    });
    const full = window.garnet.window.onFullScreen(setFullscreen);
    return () => {
      off();
      close();
      menu();
      full();
    };
  }, []);
  useEffect(() => {
    // What the Mac menu bar greys out and ticks.
    if (!mac) return;
    void window.garnet.menu
      .setState({
        hasDocument: !!tab,
        mode: state.mode,
        // reading first, then the jobs in the order of their tabs
        modes: ['View', ...JOBS.map((j) => j.mode)].filter((mode) => host.modes.has(mode)),
      })
      .catch(() => undefined);
  }, [mac, !!tab, state.mode, host.modes.size]);
  useEffect(() => {
    if (!state.tabs.length) void refreshRecent();
  }, [state.tabs.length]);
  useEffect(() => {
    const theme = state.settings.theme;
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () =>
      (document.documentElement.dataset.theme =
        theme === 'system' ? (media.matches ? 'dark' : 'light') : theme);
    apply();
    media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, [state.settings.theme]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && useApp.getState().presentation) {
        useApp.getState().set({ presentation: false });
        void window.garnet.window.fullscreen(false);
        return;
      }
      // On a Mac shortcuts use Command. Control belongs to the system there: its text keys
      // (Control+A, Control+E) and Control+Command+F for full screen must not run app commands.
      if ((isMac() ? e.metaKey && !e.ctrlKey : e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setFindTool((v) => !v);
        return;
      }
      if (document.querySelector('[role=dialog]')) return;
      if (isMac() && e.ctrlKey) return;
      const typing =
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement ||
        (e.target as HTMLElement).isContentEditable;
      if (typing && !e.ctrlKey && !e.metaKey) return;
      const command = host.keybindings.get(shortcutForEvent(e));
      // In a text field on a Mac, Command+Z undoes the typing: the Edit menu passes it to the field.
      if (isMac() && typing && (command === 'view.undo' || command === 'view.redo')) return;
      if (command) {
        e.preventDefault();
        void host.execute(command).catch((e) => toast(String(e)));
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
  useEffect(() => {
    if (!tab) return;
    void engine
      .call('core.history', { docId: tab.info.docId })
      .then((r) => setJournal(r.journal))
      .catch(() => {});
  }, [tab?.info.docId, tab?.info.revision, host.snapshot()]);
  useEffect(() => {
    setUnsearched(0);
    if (!tab || !state.query) {
      state.set({ hits: [] });
      return;
    }
    state.set({ hits: [], hitIndex: -1 });
    const controller = new AbortController();
    const skipped = new Set<number>();
    const timer = setTimeout(() => {
      void engine
        .call(
          'core.search',
          {
            docId: tab.info.docId,
            query: state.query,
            caseSensitive: state.caseSensitive,
            wholeWord: state.wholeWord,
          },
          {
            signal: controller.signal,
            onProgress: (data) => {
              if (
                data &&
                typeof data === 'object' &&
                (data as { type?: string }).type === 'searchSkipped'
              ) {
                skipped.add((data as { pageId: number }).pageId);
                if (!controller.signal.aborted) setUnsearched(skipped.size);
                return;
              }
              if (!controller.signal.aborted && data && typeof data === 'object' && 'hit' in data)
                useApp.getState().set({
                  hits: [
                    ...useApp.getState().hits,
                    (data as { hit: (typeof state.hits)[number] }).hit,
                  ],
                });
            },
          },
        )
        .then((hits) => {
          if (controller.signal.aborted) return;
          const current = activeTab();
          if (!current || current.info.docId !== tab.info.docId) return;
          state.set({ hits, hitIndex: firstMatchInView(hits, current), findRequest: useApp.getState().findRequest + 1 });
        })
        .catch((e) => {
          if (!controller.signal.aborted) toast(String(e));
        });
    }, 160);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [tab?.info.docId, tab?.info.revision, state.query, state.caseSensitive, state.wholeWord]);
  useEffect(() => {
    const interval = setInterval(
      () => {
        void (async () => {
          for (const t of useApp.getState().tabs) {
            if (!t.info.dirty) continue;
            const snapshot = await engine.call('core.snapshot', { docId: t.info.docId });
            await window.garnet.recovery.write(
              t.info.docId,
              t.file.name,
              t.file.handle || undefined,
              snapshot.bytes,
              snapshot.revision,
              t.info.encrypted,
            );
          }
        })().catch((e) => toast(`Recovery snapshot: ${String(e)}`));
      },
      clampRecoveryInterval(state.settings.recoveryIntervalSeconds) * 1000,
    );
    return () => clearInterval(interval);
  }, [state.settings.recoveryIntervalSeconds]);
  useEffect(() => {
    if (!tab?.file.handle) return;
    const id = setTimeout(() => {
      void window.garnet.recent
        .setView(tab.file.handle, {
          page: tab.page,
          zoom: tab.zoom,
          fit: tab.fit,
          rotation: tab.rotation,
          layout: tab.layout,
        })
        .catch(() => {});
    }, 250);
    return () => clearTimeout(id);
  }, [tab?.file.handle, tab?.page, tab?.zoom, tab?.fit, tab?.rotation, tab?.layout]);
  // The panel of options belongs to the job it was opened in: another job starts without it.
  const modeBefore = useRef(state.mode);
  useEffect(() => {
    if (modeBefore.current !== state.mode && useApp.getState().inspector)
      useApp.getState().set({ inspector: false });
    modeBefore.current = state.mode;
  }, [state.mode]);
  // The tab of the document in front is always in sight: the strip scrolls when it is full. It is
  // brought back into sight when another document comes to the front, when one is opened or closed,
  // when the strip changes size (the window made narrower) and when the tab itself does (the dot of a
  // document with changes not saved yet makes it a little wider).
  useEffect(() => {
    const front = document.querySelector('.titlebar .document-tab.active');
    const show = () => front?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    show();
    const strip = document.querySelector('.titlebar .tabs');
    if (!strip || !front) return;
    const observer = new ResizeObserver(show);
    observer.observe(strip);
    observer.observe(front);
    return () => observer.disconnect();
  }, [state.activeId, state.tabs.length, state.platform]);
  const execute = (id: string) => {
    const command = host.commands.get(id);
    // A tool chosen before it can do anything says what it needs (it used to do nothing, silently).
    if (command?.enabled && !command.enabled()) {
      if (!activeTab()) toast('Open a PDF first, then choose this.');
      else toast(NEEDS[id] ?? 'This cannot be used just now.');
      return;
    }
    void host.execute(id).catch((e) => toast(String(e)));
  };
  const job = jobFor(state.mode);
  const selection = host.ctx.selection.get();
  const localHistory = host.getLocalHistory();
  const canUndo = !!tab && (journal.position > 0 || localHistory.position > 0);
  const canRedo =
    !!tab &&
    (journal.position < journal.steps.length || localHistory.position < localHistory.steps.length);
  // A start tile: the file first (when none is open), then the job and its tool.
  const startJob = async (start: StartJob) => {
    if (!start.standalone && !activeTab()) {
      await openFiles(await window.garnet.openDialog());
      if (!activeTab()) return;
    }
    if (start.mode && host.modes.has(start.mode)) useApp.getState().set({ mode: start.mode });
    if (start.command && host.commands.has(start.command)) execute(start.command);
  };
  const sidePanels = [
    { id: 'Thumbnails', title: 'Thumbnails' },
    { id: 'Bookmarks', title: 'Bookmarks' },
    ...[...host.panels.left.values()]
      .filter((p) => !['Bookmarks', 'Attachments', 'Layers'].includes(p.id))
      .map((p) => ({ id: p.id, title: p.title })),
    { id: 'Attachments', title: 'Attachments' },
    { id: 'Layers', title: 'Layers' },
    { id: 'Search results', title: 'Search results' },
    { id: 'History', title: 'History' },
  ];
  const row = tab && job ? jobUnits(job, host, execute, selection) : null;
  const hint = state.settings.showTips && !row?.editing ? job?.tip : undefined;
  // The panel at the right holds the options of what is selected (a picture, a comment) and of the
  // comment tool in use. Text has none there: its font and size are in the row of tools.
  const optionsFor = selection.filter(
    (item) =>
      host.inspectors.has(item.kind) && (state.mode !== 'Comment' || item.kind === 'annotation'),
  );
  // The button that opens it is there only when it has something to show.
  const hasOptions =
    (state.mode === 'Comment' &&
      (optionsFor.length > 0 ||
        [...host.commands.values()].some(
          (c) =>
            c.id.startsWith('comment.tool.') &&
            !['comment.tool.select', 'comment.tool.stamp'].includes(c.id) &&
            c.active?.(),
        ))) ||
    (['Edit', 'Fill & Sign'].includes(state.mode) && optionsFor.length > 0);
  useEffect(() => {
    if (!hasOptions && state.inspector) state.set({ inspector: false });
  }, [hasOptions, state.inspector]);
  // The reading panel keeps its own DOM and scroll even if another panel is opened during Pages.
  const renderSidebar = (shownPanel: string, visible: boolean) => {
    if (!tab) return null;
    return (
      <aside className={`sidebar-content${visible ? '' : ' away'}`} aria-label="Side panel">
        <SideTabs
          current={shownPanel}
          panels={sidePanels}
          onPick={pickPanel}
          onHide={() => pickPanel('')}
        />
        <div
          className="sidebar-scroll"
          data-panel={shownPanel}
          ref={shownPanel === state.sidebar ? readingPanel : undefined}
        >
          {shownPanel === 'Thumbnails' ? (
            <ThumbnailSidebar tab={tab} />
          ) : shownPanel === 'Bookmarks' && !host.panels.left.has('Bookmarks') ? (
            <Outline
              items={tab.info.outline}
              onPage={(page) => state.updateTab(tab.info.docId, { page })}
            />
          ) : shownPanel === 'History' ? (
            <>
              <button
                className="history-item"
                aria-current={journal.position === 0}
                onClick={() =>
                  void engine.call('core.gotoHistory', { docId: tab.info.docId, position: 0 })
                }
              >
                Opened document
              </button>
              {journal.steps.map((step, i) => (
                <button
                  className="history-item"
                  aria-current={journal.position === i + 1}
                  key={i}
                  onClick={() =>
                    void engine.call('core.gotoHistory', {
                      docId: tab.info.docId,
                      position: i + 1,
                    })
                  }
                >
                  {step}
                </button>
              ))}
              {host.getLocalHistory().steps.map((s, i) => (
                <div className="history-item" key={`local-${i}`}>
                  Demo: {s}
                </div>
              ))}
            </>
          ) : shownPanel === 'Search results' ? (
            state.hits.length ? (
              state.hits.map((hit, i) => (
                <button
                  key={i}
                  className="search-result"
                  onClick={() => {
                    state.set({ hitIndex: i, findRequest: state.findRequest + 1 });
                  }}
                >
                  Page {hit.pageIndex + 1}: {state.query}
                </button>
              ))
            ) : (
              <EmptyState>Find text with Ctrl+F.</EmptyState>
            )
          ) : host.panels.left.has(shownPanel) ? (
            (() => {
              const Component = host.panels.left.get(shownPanel)!.component;
              return <Component />;
            })()
          ) : (
            <EmptyState>Nothing to show here.</EmptyState>
          )}
        </div>
      </aside>
    );
  };
  return (
    <div
      className={`app ${state.presentation ? 'presentation' : ''}${mac ? ' mac' : ''}${fullscreen ? ' fullscreen' : ''}`}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) e.preventDefault();
      }}
      onDrop={(e) => {
        if (e.dataTransfer.files.length) {
          e.preventDefault();
          void Promise.all(
            Array.from(e.dataTransfer.files).map((f) => window.garnet.registerDroppedFile(f)),
          )
            .then(openFiles)
            .catch((e) => toast(String(e)));
        }
      }}
    >
      <header className="titlebar">
        <div className="brand">
          <img src={appMarkSmall} alt="" />
          {!tab && <span>Garnet PDF</span>}
        </div>
        {tab && (
          <div className="quick-actions" role="toolbar" aria-label="Quick actions">
            <QuickButton
              label="Save"
              shortcut="Ctrl+S"
              disabled={!tab}
              onClick={() => execute('view.save')}
            >
              <Save size={16} />
            </QuickButton>
            <QuickButton
              label="Undo"
              shortcut="Ctrl+Z"
              disabled={!canUndo}
              onClick={() => execute('view.undo')}
            >
              <Undo2 size={16} />
            </QuickButton>
            <QuickButton
              label="Redo"
              shortcut="Ctrl+Shift+Z"
              disabled={!canRedo}
              onClick={() => execute('view.redo')}
            >
              <Redo2 size={16} />
            </QuickButton>
          </div>
        )}
        <Tabs>
          {state.tabs.map((t) => (
            <div
              className={`document-tab ${t.info.docId === state.activeId ? 'active' : ''}`}
              key={t.info.docId}
              draggable
              onDragStart={() => (draggedTab.current = t.info.docId)}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                const from = state.tabs.findIndex((x) => x.info.docId === draggedTab.current),
                  to = state.tabs.indexOf(t);
                if (from >= 0) {
                  const tabs = [...state.tabs];
                  tabs.splice(to, 0, ...tabs.splice(from, 1));
                  state.set({ tabs });
                }
              }}
              onAuxClick={(e) => {
                if (e.button === 1) void closeTab(t.info.docId);
              }}
            >
              <button
                role="tab"
                aria-label={t.file.name}
                aria-description={t.info.dirty ? 'Not saved yet' : undefined}
                aria-selected={t.info.docId === state.activeId}
                title={t.file.name}
                onClick={() => {
                  state.set({ activeId: t.info.docId, hits: [], query: '' });
                  host.ctx.selection.set([]);
                }}
              >
                <FileText size={13} className="tab-file" />
                <span>{t.file.name}</span>
                {t.info.dirty && <i className="dirty-dot" aria-label="Unsaved changes" />}
              </button>
              <IconButton
                label={`Close ${t.file.name}`}
                onClick={() => void closeTab(t.info.docId).catch((e) => toast(String(e)))}
              >
                <X size={12} />
              </IconButton>
            </div>
          ))}
        </Tabs>
        {/*
          A place that is always empty, at every window width and with any number of tabs: taken hold of
          here, the window moves. The buttons of the file row fill what used to be the empty middle of
          the bar, and a bar with nothing to take hold of cannot be moved.
        */}
        <div className="titlebar-grip" data-testid="titlebar-grip" aria-hidden="true" />
        <QuickButton label="Settings" onClick={() => setSettingsOpen(true)}>
          <Settings size={16} />
        </QuickButton>
        <div
          className="window-controls"
          style={state.platform === 'win32' ? { visibility: 'hidden', width: 138 } : undefined}
        >
          <IconButton label="Minimize" onClick={() => void window.garnet.window.minimize()}>
            <Minus size={14} />
          </IconButton>
          <IconButton label="Maximize" onClick={() => void window.garnet.window.maximize()}>
            <Maximize2 size={12} />
          </IconButton>
          <IconButton
            label="Close window"
            onClick={async () => {
              for (const t of [...state.tabs]) if (!(await closeTab(t.info.docId))) return;
              await window.garnet.window.close();
            }}
          >
            <X size={15} />
          </IconButton>
        </div>
      </header>
      {tab && (
        <JobBar
          mode={state.mode}
          onMode={(mode) => state.set({ mode })}
          onFindTool={() => setFindTool(true)}
          host={host}
          run={execute}
        />
      )}
      {tab && job && row && (
        <div className="context-toolbar">
          <ToolRow
            label={`${job.label} tools`}
            units={row.units}
            more={row.more}
            hint={hint}
            trailing={
              hasOptions ? (
                <button
                  type="button"
                  className="tool options-toggle"
                  aria-label="Options"
                  aria-pressed={state.inspector}
                  title="Options for what is selected"
                  onClick={() => state.set({ inspector: !state.inspector })}
                >
                  <SlidersHorizontal size={16} />
                  <span>Options</span>
                </button>
              ) : null
            }
          />
        </div>
      )}
      {tab?.info.repaired && (
        <div className="notice" role="status">
          <CircleHelp size={15} />
          This file was repaired while opening. Save a copy before editing further.
          {tab.info.notices?.length ? ` ${tab.info.notices.join(' ')}` : ''}
        </div>
      )}
      {tab?.info.hasSignatures && (
        <div className="notice">Changes will invalidate the signature. Saving creates a copy.</div>
      )}
      {tab ? (
        <div className="workspace">
          {state.sidebar &&
            renderSidebar(
              state.sidebar,
              sidebarVisible && (state.mode !== 'Organize' || pagesPanel === state.sidebar),
            )}
          {state.mode === 'Organize' &&
            pagesPanel &&
            pagesPanel !== state.sidebar &&
            renderSidebar(pagesPanel, true)}
          <div className="viewer-container">
            <Viewer tab={tab} />
            <SelectionBar run={execute} />
            {state.findOpen && (
              <div className="findbar">
                <Search size={15} />
                <input
                  aria-label="Find text"
                  placeholder="Find a word"
                  autoFocus
                  value={state.query}
                  onChange={(e) => state.set({ query: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && state.hitIndex >= 0 && state.hits.length) {
                      e.preventDefault();
                      state.set({ hitIndex: firstMatchInView(state.hits, tab), findRequest: state.findRequest + 1 });
                    }
                  }}
                />
                <span className="muted">
                  {state.hits.length
                    ? `${state.hitIndex + 1} of ${state.hits.length}`
                    : '0 results'}
                </span>
                {unsearched > 0 && (
                  <span className="muted" data-testid="find-unsearched" role="status">
                    {pageCountText(unsearched)} could not be searched
                  </span>
                )}
                <label>
                  <input
                    type="checkbox"
                    checked={state.caseSensitive}
                    onChange={(e) => state.set({ caseSensitive: e.target.checked })}
                  />
                  Case
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={state.wholeWord}
                    onChange={(e) => state.set({ wholeWord: e.target.checked })}
                  />
                  Word
                </label>
                {[-1, 1].map((step) => (
                  <IconButton
                    key={step}
                    label={step < 0 ? 'Previous match' : 'Next match'}
                    disabled={state.hitIndex < 0 || !state.hits.length}
                    onClick={() => {
                      const hitIndex =
                        (state.hitIndex + step + state.hits.length) % state.hits.length;
                      state.set({ hitIndex, findRequest: state.findRequest + 1 });
                    }}
                  >
                    {step < 0 ? <ArrowUp size={14} /> : <ArrowDown size={14} />}
                  </IconButton>
                ))}
                <IconButton
                  label="Close find"
                  onClick={() => state.set({ findOpen: false, query: '', hits: [] })}
                >
                  <X size={14} />
                </IconButton>
              </div>
            )}
          </div>
          {state.inspector && hasOptions && (
            <aside className="inspector" aria-label="Options">
              <header className="inspector-head">
                <h2>Options</h2>
                <IconButton label="Close options" onClick={() => state.set({ inspector: false })}>
                  <X size={14} />
                </IconButton>
              </header>
              <div className="inspector-body">
                {optionsFor.map((item) => {
                  const Component = host.inspectors.get(item.kind)!;
                  return <Component key={item.id} selection={[item]} />;
                })}
                {[...host.panels.right.values()].map((p) => (
                  <p.component key={p.id} />
                ))}
                {/* shown only while nothing above has anything to show (layout.css) */}
                <EmptyState>
                  {state.mode === 'Comment'
                    ? 'Pick a tool, or click a comment, to see its options.'
                    : 'Click something on the page to see its options.'}
                </EmptyState>
              </div>
            </aside>
          )}
        </div>
      ) : (
        <StartScreen
          recent={recent}
          onOpen={() => execute('view.open')}
          onOpenRecent={(file) => void openFiles([file])}
          onPictures={() =>
            execute(host.commands.has('export.imagesToPdf') ? 'export.imagesToPdf' : 'view.open')
          }
          onJob={(start) => void startJob(start).catch((e) => toast(String(e)))}
        />
      )}
      {tab && (
        <footer className="statusbar">
          <div>
            <>
              <IconButton
                label="Previous page"
                disabled={tab.page === 0}
                onClick={() => state.updateTab(tab.info.docId, { page: tab.page - 1 })}
              >
                <ChevronLeft size={13} />
              </IconButton>
              <label>
                Page{' '}
                <input
                  aria-label="Page number"
                  type="number"
                  min={1}
                  max={tab.info.pageCount}
                  value={tab.page + 1}
                  onChange={(e) => {
                    const page = Number(e.target.value) - 1;
                    if (page >= 0 && page < tab.info.pageCount)
                      state.updateTab(tab.info.docId, { page });
                  }}
                />{' '}
                of {tab.info.pageCount}
              </label>
              <IconButton
                label="Next page"
                disabled={tab.page === tab.info.pageCount - 1}
                onClick={() => state.updateTab(tab.info.docId, { page: tab.page + 1 })}
              >
                <ChevronRight size={13} />
              </IconButton>
            </>
          </div>
          <div>
            {tab && (
              <>
                <span
                  className={`save-state ${tab.info.dirty ? 'unsaved' : ''}`}
                  title={`${tab.info.dirty ? 'Not saved yet.' : 'Saved on this computer.'} Nothing leaves this computer.`}
                >
                  {tab.info.dirty ? 'Not saved yet' : 'Saved'}
                </span>
                <span className="separator" />
              </>
            )}
            {tab && (
              <>
                <ViewMenu
                  tab={tab}
                  hand={state.hand}
                  sidebar={sidebarVisible}
                  onLayout={(layout) => state.updateTab(tab.info.docId, { layout })}
                  run={execute}
                />
                <div className="status-zoom" role="group" aria-label="Zoom controls">
                  <IconButton label="Zoom out" onClick={() => execute('view.zoomOut')}>
                    <Minus size={14} />
                  </IconButton>
                  <select
                    aria-label="Zoom"
                    className="zoom-select"
                    data-zoom={tab.zoom}
                    value={tab.fit ? `fit-${tab.fit}` : String(tab.zoom)}
                    onChange={(e) => setZoom(e.target.value)}
                  >
                    {!tab.fit &&
                      ![0.1, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 4, 8, 16, 32, 64].includes(
                        tab.zoom,
                      ) && <option value={tab.zoom}>{Math.round(tab.zoom * 100)}%</option>}
                    {[0.1, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 4, 8, 16, 32, 64].map((v) => (
                      <option key={v} value={v}>
                        {v * 100}%
                      </option>
                    ))}
                    <option value="fit-width">
                      Fit width{tab.fit === 'width' ? ` (${Math.round(tab.zoom * 100)}%)` : ''}
                    </option>
                    <option value="fit-page">
                      Fit page{tab.fit === 'page' ? ` (${Math.round(tab.zoom * 100)}%)` : ''}
                    </option>
                  </select>
                  <IconButton label="Zoom in" onClick={() => execute('view.zoomIn')}>
                    <Plus size={14} />
                  </IconButton>
                </div>
              </>
            )}
          </div>
        </footer>
      )}
      {settingsOpen && (
        <Dialog title="Settings" onClose={() => setSettingsOpen(false)}>
          <label className="field">
            Appearance
            <select
              aria-label="Theme"
              value={state.settings.theme}
              onChange={(e) =>
                void host.ctx.settings.set({ theme: e.target.value as typeof state.settings.theme })
              }
            >
              <option value="light">Light</option>
              <option value="dark">Dark</option>
              <option value="system">System</option>
            </select>
          </label>
          <label className="field">
            Default zoom
            <select
              value={state.settings.defaultZoom}
              onChange={(e) =>
                void host.ctx.settings.set({
                  defaultZoom: e.target.value as 'fit-width' | 'fit-page' | 'actual',
                })
              }
            >
              <option value="fit-width">Fit width</option>
              <option value="fit-page">Fit page</option>
              <option value="actual">Actual size</option>
            </select>
          </label>
          <label className="field">
            Author name
            <input
              value={state.settings.authorName}
              onChange={(e) => void host.ctx.settings.set({ authorName: e.target.value })}
            />
          </label>
          <label className="field">
            Save a recovery copy every
            <select
              aria-label="Recovery interval"
              value={clampRecoveryInterval(state.settings.recoveryIntervalSeconds)}
              onChange={(e) =>
                void host.ctx.settings.set({
                  recoveryIntervalSeconds: clampRecoveryInterval(Number(e.target.value)),
                })
              }
            >
              {recoveryIntervalChoices(state.settings.recoveryIntervalSeconds).map((seconds) => (
                <option key={seconds} value={seconds}>
                  {recoveryIntervalLabel(seconds)}
                </option>
              ))}
            </select>
          </label>
          <p className="settings-help">
            If Garnet PDF closes unexpectedly, it offers your unsaved work from the latest copy.
          </p>
          <label className="field">
            Enable PDF JavaScript
            <input
              type="checkbox"
              checked={state.settings.enableJavaScript}
              onChange={(e) => void host.ctx.settings.set({ enableJavaScript: e.target.checked })}
            />
          </label>
          <p className="settings-help">Scripts inside PDF files are switched off by default.</p>
          <label className="field">
            Show tips
            <input
              type="checkbox"
              aria-label="Show tips"
              checked={state.settings.showTips}
              onChange={(e) => void host.ctx.settings.set({ showTips: e.target.checked })}
            />
          </label>
          <p className="settings-help">A short hint beside the tools.</p>
          <SpellingSettings />
          <About />
        </Dialog>
      )}
      {aboutOpen && (
        <Dialog title="About Garnet PDF" onClose={() => setAboutOpen(false)}>
          <div className="about-only">
            <About />
          </div>
        </Dialog>
      )}
      {findTool && (
        <FindTool
          host={host}
          hasDocument={!!tab}
          onFindDocument={(query) => {
            const current = activeTab();
            state.set({ query, findOpen: true,
              ...(query === state.query && current && state.hitIndex >= 0 && state.hits.length
                ? { hitIndex: firstMatchInView(state.hits, current), findRequest: state.findRequest + 1 }
                : { hitIndex: -1 }),
            });
          }}
          onClose={() => setFindTool(false)}
          run={execute}
        />
      )}
      {recoveries.length > 0 && (
        <Dialog title="Restore recovered documents?" onClose={() => setRecoveries([])}>
          <p>These local snapshots contain changes from an earlier session.</p>
          {recoveries.map((entry) => (
            <div className="field" key={entry.id}>
              <span>{entry.name}</span>
              <Button
                onClick={() =>
                  void restoreRecovery(entry).then(() =>
                    setRecoveries((r) => r.filter((x) => x.id !== entry.id)),
                  )
                }
              >
                Restore
              </Button>
            </div>
          ))}
          <footer>
            <Button onClick={() => setRecoveries([])}>Later</Button>
          </footer>
        </Dialog>
      )}
      {printing && (
        <Dialog
          title="Preparing print"
          onClose={() => {
            printCancel.current = true;
            setPrinting(null);
          }}
        >
          <div className="print-progress">
            Page {printing.page} of {printing.total}
            <Button
              onClick={() => {
                printCancel.current = true;
                setPrinting(null);
              }}
            >
              Cancel
            </Button>
          </div>
        </Dialog>
      )}
      {ui.request && <RequestDialog key={ui.request.title} request={ui.request} />}
      {ui.toast && (
        <div className="toast-stack">
          <Toast>{ui.toast}</Toast>
        </div>
      )}
    </div>
  );
}
function Outline({ items, onPage }: { items: OutlineItem[]; onPage: (page: number) => void }) {
  if (!items.length) return <EmptyState>No bookmarks in this document.</EmptyState>;
  return (
    <>
      {items.map((item, i) => (
        <div key={i}>
          <button
            className="bookmark-item"
            onClick={() => {
              if (item.page !== undefined) onPage(Math.max(0, item.page));
              else if (item.uri) void window.garnet.openExternal(item.uri);
            }}
          >
            <Bookmark size={13} />
            {item.title}
          </button>
          {item.children && (
            <div style={{ paddingLeft: 12 }}>
              <Outline items={item.children} onPage={onPage} />
            </div>
          )}
        </div>
      ))}
    </>
  );
}
function RequestDialog({
  request,
}: {
  request: NonNullable<ReturnType<typeof useUI.getState>['request']>;
}) {
  const [value, setValue] = useState(request.initial || '');
  const finish = (v: string | null) => {
    useUI.getState().set({ request: null });
    request.resolve(v);
  };
  return (
    <Dialog title={request.title} onClose={() => finish(null)}>
      {request.kind === 'prompt' ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            finish(value);
          }}
        >
          <input
            style={{ width: '100%' }}
            aria-label={request.title}
            type={/password/i.test(request.title) ? 'password' : 'text'}
            autoFocus
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
          <footer>
            <Button type="button" onClick={() => finish(null)}>
              Cancel
            </Button>
            <Button className="primary" type="submit">
              Continue
            </Button>
          </footer>
        </form>
      ) : request.kind === 'print' ? (
        <PrintOptionsForm total={Number(request.initial)} finish={finish} />
      ) : request.kind === 'encryption' ? (
        <>
          <p>
            Choose how to protect the saved file. Keeping protection needs the existing passwords.
          </p>
          <footer>
            <Button onClick={() => finish(null)}>Cancel</Button>
            <Button onClick={() => finish('remove')}>Remove protection</Button>
            <Button onClick={() => finish('set')}>Set new password</Button>
            <Button
              className="primary"
              disabled={request.initial === 'recovery'}
              onClick={() => finish('keep')}
            >
              Keep protection
            </Button>
          </footer>
        </>
      ) : request.kind === 'close' ? (
        <>
          <p>Your changes have not been saved.</p>
          <footer>
            <Button onClick={() => finish(null)}>Cancel</Button>
            <Button onClick={() => finish('discard')}>Don't save</Button>
            <Button className="primary" onClick={() => finish('save')}>
              Save
            </Button>
          </footer>
        </>
      ) : request.kind === 'confirm' ? (
        <footer>
          <Button onClick={() => finish(null)}>Cancel</Button>
          <Button className="primary" onClick={() => finish('yes')}>
            Continue
          </Button>
        </footer>
      ) : (
        <>
          {request.content}
          <footer>
            <Button onClick={() => finish('yes')}>Close</Button>
          </footer>
        </>
      )}
    </Dialog>
  );
}

function PrintOptionsForm({
  total,
  finish,
}: {
  total: number;
  finish: (value: string | null) => void;
}) {
  const [range, setRange] = useState(`1-${total}`),
    [copies, setCopies] = useState(1),
    [grayscale, setGrayscale] = useState(false),
    [sizing, setSizing] = useState<'fit' | 'actual'>('fit');
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        finish(JSON.stringify({ range, copies, grayscale, sizing }));
      }}
    >
      <label className="field">
        Pages
        <input aria-label="Print pages" value={range} onChange={(e) => setRange(e.target.value)} />
      </label>
      <label className="field">
        Copies
        <input
          aria-label="Copies"
          type="number"
          min={1}
          max={999}
          value={copies}
          onChange={(e) => setCopies(Number(e.target.value))}
        />
      </label>
      <label className="field">
        Page sizing
        <select
          aria-label="Page sizing"
          value={sizing}
          onChange={(e) => setSizing(e.target.value as 'fit' | 'actual')}
        >
          <option value="fit">Fit to printer paper</option>
          <option value="actual">Actual size</option>
        </select>
      </label>
      <label className="field">
        Grayscale
        <input
          type="checkbox"
          checked={grayscale}
          onChange={(e) => setGrayscale(e.target.checked)}
        />
      </label>
      <p className="settings-help">
        Choose your printer, duplex and other options in the system print dialog.
      </p>
      <footer>
        <Button type="button" onClick={() => finish(null)}>
          Cancel
        </Button>
        <Button className="primary" type="submit">
          Continue to print
        </Button>
      </footer>
    </form>
  );
}
