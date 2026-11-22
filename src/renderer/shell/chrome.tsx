/**
 * The parts of the window around the page: the row of jobs, Find, the View
 * list next to zoom, the names of the side panels and the start screen.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Check,
  ChevronRight,
  Eye,
  FileText,
  FolderOpen,
  Images,
  Search,
  ListFilter,
  ShieldCheck,
  X,
} from 'lucide-react';
import type { RecentFile } from '../../shared/ipc';
import type { PluginHost } from '../plugin-host/host';
import type { Mode } from '../plugin-host/types';
import type { Tab } from '../store';
import { FILE_MENU, JOBS, START_JOBS, type StartJob } from '../layout';
import { NAMES, toolMatch } from '../names';
import { keys } from '../ui/platform';
import { MenuButton, MenuItem } from './menu';
import appMark from '../../../resources/icon.svg';

/** The six jobs. Picking one shows its tools; picking it again puts them away. */
export function JobBar({
  mode,
  onMode,
  onFindTool,
  host,
  run,
}: {
  mode: Mode;
  onMode: (mode: Mode) => void;
  onFindTool: () => void;
  host: PluginHost;
  run: (id: string) => void;
}) {
  return (
    <div className="jobbar">
      <MenuButton className="file-menu-button" name="File" label="File">
        {(close) =>
          FILE_MENU.map((id, i) => {
            if (id === 'separator')
              return <div key={i} role="separator" className="shell-menu-sep" />;
            const command = host.commands.get(id);
            if (!command) return null;
            const Icon = command.icon;
            return (
              <MenuItem
                key={id}
                aria-label={command.title}
                icon={Icon ? <Icon size={16} /> : <FileText size={16} />}
                shortcut={
                  command.shortcut
                    ? keys(command.shortcut)
                    : id === 'docPanels.properties'
                      ? keys('Alt+Enter')
                      : undefined
                }
                disabled={command.enabled ? !command.enabled() : false}
                onClick={() => {
                  close();
                  run(id);
                }}
              >
                {command.title}
              </MenuItem>
            );
          })
        }
      </MenuButton>
      <span className="separator" />
      <div role="group" aria-label="Jobs" className="jobs">
        {JOBS.map((job) => {
          const on = mode === job.mode;
          return (
            <button
              key={job.mode}
              type="button"
              className="job"
              aria-label={job.label}
              aria-pressed={on}
              title={`${job.label}: ${job.inside}`}
              onClick={() => onMode(on ? 'View' : job.mode)}
            >
              <span className="job-name">{job.label}</span>
            </button>
          );
        })}
      </div>
      <FindToolBox onClick={onFindTool} />
    </div>
  );
}

/** One entry point for words in the file and tools. */
export function FindToolBox({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      className="find-tool"
      aria-label="Find a word or a tool"
      title={`Find a word or a tool (${keys('Ctrl+K')})`}
      onClick={onClick}
    >
      <Search size={16} />
      <span>Find a word or a tool</span>
    </button>
  );
}

/**
 * Find: words in the document first, then every tool by its name. It also answers to the other words people use for a tool
 * (merge, compress, redact, extract).
 */
export function FindTool({
  host,
  hasDocument,
  onFindDocument,
  onClose,
  run,
}: {
  host: PluginHost;
  hasDocument: boolean;
  onFindDocument: (query: string) => void;
  onClose: () => void;
  run: (id: string) => void;
}) {
  const [query, setQuery] = useState('');
  const found = useMemo(() => {
    const order = new Map(Object.keys(NAMES).map((id, i) => [id, i]));
    return [...host.commands.values()]
      .filter((c) => !NAMES[c.id]?.hidden)
      .map((c) => ({ c, score: toolMatch(query, c.title, c.keywords) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || (order.get(a.c.id) ?? 999) - (order.get(b.c.id) ?? 999))
      .map((x) => x.c);
    // the list of tools does not change while the box is open
  }, [query, host]);
  const documentQuery = hasDocument && query.trim() ? query.trim() : '';
  const [selected, setSelected] = useState(-1);
  const input = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const rows = [
    ...(documentQuery
      ? [
          {
            id: 'document',
            title: `Find "${documentQuery}" in this document`,
            icon: Search,
            shortcut: '',
          },
        ]
      : []),
    ...found,
  ];
  const panel = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const [place, setPlace] = useState({ top: 40, right: 12, height: 30 });
  useLayoutEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const position = () => {
      const anchor = document.querySelector('.find-tool')?.getBoundingClientRect();
      setPlace({
        top: anchor?.top ?? 44,
        right: anchor ? window.innerWidth - anchor.right : 12,
        height: anchor?.height ?? 30,
      });
    };
    position();
    input.current?.focus();
    const outside = (e: PointerEvent) => {
      if (!panel.current?.contains(e.target as Node)) {
        // Closing Find must not also edit or select the page underneath the click.
        e.preventDefault();
        e.stopPropagation();
      }
    };
    const outsideClick = (e: MouseEvent) => {
      if (!panel.current?.contains(e.target as Node)) {
        e.preventDefault();
        e.stopPropagation();
        close.current();
      }
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close.current();
      }
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('click', outsideClick, true);
    document.addEventListener('keydown', key, true);
    window.addEventListener('resize', position);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('click', outsideClick, true);
      document.removeEventListener('keydown', key, true);
      window.removeEventListener('resize', position);
      previous?.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => {
    results.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [selected, query]);
  const choose = (index: number) => {
    const row = rows[index];
    if (!row) return;
    onClose();
    if (row.id === 'document') onFindDocument(documentQuery);
    else run(row.id);
  };
  return (
    <div
      ref={panel}
      role="dialog"
      aria-label="Find"
      className="find-panel"
      style={{ top: place.top, right: place.right }}
    >
      <input
        ref={input}
        className="palette-input"
        style={{ height: place.height }}
        aria-label="What do you want to do?"
        aria-controls="find-results"
        aria-activedescendant={rows[selected] ? `find-result-${selected}` : undefined}
        placeholder="Type a word, or what you want to do"
        value={query}
        onChange={(e) => {
          const value = e.target.value;
          setQuery(value);
          setSelected(value.trim() ? 0 : -1);
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && rows.length) {
            e.preventDefault();
            setSelected(
              (at) =>
                at < 0
                  ? e.key === 'ArrowDown'
                    ? 0
                    : rows.length - 1
                  : (at + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length,
            );
          } else if (e.key === 'Enter') {
            e.preventDefault();
            if (selected >= 0) choose(selected);
          }
        }}
      />
      <div className="palette-results" data-testid="tool-results" ref={results}>
        <div id="find-results" role="listbox" aria-label="Find results">
          {rows.map((row, index) => (
            <div key={row.id} role="presentation">
              {found.length > 0 && index === (documentQuery ? 1 : 0) && (
                <div className="palette-heading" role="presentation">
                  Tools
                </div>
              )}
              <button
                id={`find-result-${index}`}
                type="button"
                role="option"
                tabIndex={-1}
                aria-selected={selected === index}
                data-testid={row.id === 'document' ? 'find-in-document' : undefined}
                onMouseMove={() => setSelected(index)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => choose(index)}
              >
                {row.icon ? <row.icon size={16} /> : <ListFilter size={16} />}
                <span>{row.title}</span>
                <span className="shortcut">{row.shortcut && keys(row.shortcut)}</span>
              </button>
            </div>
          ))}
        </div>
        {!rows.length && (
          <p className="muted palette-empty">
            Nothing by that name. Try another word, like sign, merge or password.
          </p>
        )}
        {!hasDocument && found.length > 0 && (
          <p className="muted palette-empty">Most tools need a PDF open first.</p>
        )}
      </div>
    </div>
  );
}

const LAYOUTS: [Tab['layout'], string][] = [
  ['continuous', 'Scrolling'],
  ['single', 'One page at a time'],
  ['two-page', 'Two pages side by side'],
  ['cover', 'Two pages, cover on its own'],
];

/** The view commands under one word, next to zoom. */
export function ViewMenu({
  tab,
  hand,
  sidebar,
  onLayout,
  run,
}: {
  tab: Tab;
  hand: boolean;
  sidebar: boolean;
  onLayout: (layout: Tab['layout']) => void;
  run: (id: string) => void;
}) {
  const item = (id: string, label: string, close: () => void, checked?: boolean) => (
    <MenuItem
      key={id}
      icon={checked ? <Check size={14} /> : null}
      checked={checked}
      onClick={() => {
        close();
        run(id);
      }}
    >
      {label}
    </MenuItem>
  );
  return (
    <MenuButton
      className="status-button"
      name="View"
      label="View"
      icon={<Eye size={13} />}
      align="right"
      title="View: page layout, full screen, slide show"
    >
      {(close) => (
        <>
          {LAYOUTS.map(([layout, label]) => (
            <MenuItem
              key={layout}
              icon={tab.layout === layout ? <Check size={14} /> : null}
              checked={tab.layout === layout}
              onClick={() => {
                close();
                onLayout(layout);
              }}
            >
              {label}
            </MenuItem>
          ))}
          <div className="shell-menu-sep" />
          {item('view.rotateView', 'Rotate on screen', close)}
          {item('view.fullscreen', 'Full screen', close)}
          {item('view.presentation', 'Slide show', close)}
          {item('view.hand', 'Drag to move', close, hand)}
          {item('view.marquee', 'Zoom into an area', close)}
          <div className="shell-menu-sep" />
          {item('view.sidebar', sidebar ? 'Hide the side panel' : 'Show the side panel', close)}
        </>
      )}
    </MenuButton>
  );
}

/** One picker with the name of the current side panel. */
export function SideTabs({
  current,
  panels,
  onPick,
  onHide,
}: {
  current: string;
  panels: { id: string; title: string }[];
  onPick: (id: string) => void;
  onHide: () => void;
}) {
  const front = panels.find((p) => p.id === current) ?? panels[0];
  return (
    <div className="side-tabs" role="group" aria-label="Side panels">
      <MenuButton className="panel-picker" name={front.title} label={front.title}>
        {(close) =>
          panels.map((p) => (
            <MenuItem
              key={p.id}
              icon={current === p.id ? <Check size={14} /> : null}
              checked={current === p.id}
              onClick={() => {
                close();
                onPick(p.id);
              }}
            >
              {p.title}
            </MenuItem>
          ))
        }
      </MenuButton>
      <button
        type="button"
        className="icon-button side-close"
        aria-label="Hide the side panel"
        title={`Hide the side panel (${keys('Ctrl+B')})`}
        onClick={onHide}
      >
        <X size={13} />
      </button>
    </div>
  );
}

/** The first screen: the hello, Open, the recent files, and eight jobs by name. */
export function StartScreen({
  recent,
  onOpen,
  onOpenRecent,
  onPictures,
  onJob,
}: {
  recent: RecentFile[];
  onOpen: () => void;
  onOpenRecent: (file: RecentFile) => void;
  onPictures: () => void;
  onJob: (job: StartJob) => void;
}) {
  return (
    <main className="start" data-testid="start-screen">
      <div className="start-inner">
        <div className="start-top">
          <section className="start-intro">
            <img className="start-mark" src={appMark} alt="" />
            <h1>
              Your documents.
              <br />
              <span className="start-accent">Your workspace.</span>
            </h1>
            <p>
              Open a PDF, choose Edit, then click what you want to change. Everything stays on your
              computer.
            </p>
            <div className="start-open">
              <button type="button" className="primary open-primary" onClick={onOpen}>
                <FolderOpen size={18} />
                Open a PDF
              </button>
              <button type="button" className="open-second" onClick={onPictures}>
                <Images size={17} />
                Make a PDF from pictures
              </button>
            </div>
            <div className="start-drop">or drop a file anywhere in this window</div>
          </section>
          <section className="recent-section" aria-label="Recent documents">
            <div className="recent-heading">
              <h2>Recent documents</h2>
              <span>On this computer</span>
            </div>
            {!recent.length && <p className="muted recent-none">No recent documents yet.</p>}
            {recent.slice(0, 4).map((file) => (
              <button className="recent-file" key={file.handle} onClick={() => onOpenRecent(file)}>
                {file.thumbnail ? <img src={file.thumbnail} alt="" /> : <FileText size={25} />}
                <div>
                  <span>{file.name}</span>
                  <small>
                    {new Date(file.lastOpened).toLocaleDateString()} ·{' '}
                    {Math.max(1, Math.round(file.size / 1024))} KB
                  </small>
                </div>
                <ChevronRight size={15} />
              </button>
            ))}
          </section>
        </div>
        <section className="start-jobs" aria-label="What do you want to do?">
          <h2>What do you want to do?</h2>
          <div className="start-tiles">
            {START_JOBS.map((job) => (
              <button
                key={job.title}
                type="button"
                className="start-tile"
                aria-label={job.title}
                onClick={() => onJob(job)}
              >
                <span className="start-tile-icon">
                  <job.icon size={20} />
                </span>
                <span className="start-tile-text">
                  <b>{job.title}</b>
                  <small>{job.about}</small>
                </span>
              </button>
            ))}
          </div>
        </section>
        <div className="start-footer">
          <ShieldCheck size={15} />
          Works offline. No account needed.
        </div>
      </div>
    </main>
  );
}

/** An accessible picture button in the title bar. */
export function QuickButton({
  label,
  shortcut,
  children,
  ...props
}: {
  label: string;
  shortcut?: string;
  children: ReactNode;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className="quick-button"
      aria-label={label}
      title={shortcut ? `${label} (${keys(shortcut)})` : label}
      {...props}
    >
      {children}
    </button>
  );
}
