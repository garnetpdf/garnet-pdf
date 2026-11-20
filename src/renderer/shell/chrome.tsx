/**
 * The parts of the window around the page: the row of jobs, the one-line tip, "Find a tool", the View
 * list next to zoom, the names of the side panels and the start screen.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  Check,
  ChevronRight,
  Eye,
  FileText,
  FolderOpen,
  Images,
  Info,
  Lightbulb,
  ListFilter,
  ShieldCheck,
  X,
} from 'lucide-react';
import type { RecentFile } from '../../shared/ipc';
import type { PluginHost } from '../plugin-host/host';
import type { Mode } from '../plugin-host/types';
import type { Tab } from '../store';
import { JOBS, START_JOBS, type StartJob } from '../layout';
import { NAMES, toolMatch } from '../names';
import { Dialog } from '../ui';
import { keys } from '../ui/platform';
import { MenuButton, MenuItem } from './menu';
import appMark from '../../../resources/icon.svg';

/** The six jobs. Picking one shows its tools; picking it again puts them away. */
export function JobBar({
  mode,
  onMode,
  onFindTool,
}: {
  mode: Mode;
  onMode: (mode: Mode) => void;
  onFindTool: () => void;
}) {
  return (
    <div className="jobbar">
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
              <job.icon size={18} />
              <span className="job-name">
                {job.label}
                <small>{job.inside}</small>
              </span>
            </button>
          );
        })}
      </div>
      <FindToolBox onClick={onFindTool} />
    </div>
  );
}

/** The box that opens "Find a tool": type what you want to do. */
export function FindToolBox({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      className="find-tool"
      aria-label="Find a tool"
      title={`Find a tool (${keys('Ctrl+K')})`}
      onClick={onClick}
    >
      <Lightbulb size={16} />
      <span className="find-tool-long">
        Find a tool, like <b>password</b>
      </span>
      <span className="find-tool-short">Find a tool</span>
      <kbd className="shortcut">{keys('Ctrl+K')}</kbd>
    </button>
  );
}

/** One line that says what to do next. */
export function Tip({ text, onHide }: { text: [string, string]; onHide: () => void }) {
  return (
    <div className="tip" role="note" data-testid="tip">
      <Info size={14} />
      <span className="tip-text">
        <b>{text[0]}</b> {text[1]}
      </span>
      <button type="button" className="tip-hide" onClick={onHide}>
        Hide tips
      </button>
    </div>
  );
}

/**
 * "Find a tool": every tool by its name. It also answers to the other words people use for a tool
 * (merge, compress, redact, extract).
 */
export function FindTool({
  host,
  hasDocument,
  onClose,
  run,
}: {
  host: PluginHost;
  hasDocument: boolean;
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
  return (
    <Dialog title="Find a tool" onClose={onClose}>
      <input
        className="palette-input"
        aria-label="What do you want to do?"
        placeholder="What do you want to do? Try password, merge or smaller"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && found.length) {
            e.preventDefault();
            onClose();
            run(found[0].id);
          }
        }}
      />
      <div className="palette-results" data-testid="tool-results">
        {found.map((c) => (
          <button
            key={c.id}
            type="button"
            onClick={() => {
              onClose();
              run(c.id);
            }}
          >
            {c.icon ? <c.icon size={16} /> : <ListFilter size={16} />}
            <span>{c.title}</span>
            <span className="shortcut">{c.shortcut && keys(c.shortcut)}</span>
          </button>
        ))}
        {!found.length && (
          <p className="muted palette-empty">
            No tool by that name. Try another word, like sign, merge or password.
          </p>
        )}
        {!hasDocument && found.length > 0 && (
          <p className="muted palette-empty">Most tools need a PDF open first.</p>
        )}
      </div>
    </Dialog>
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

/** The names of the side panels: the two most used, and the rest under More. */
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
  // The panel is narrower in a window up to 1100 pixels wide: one name has room beside More there.
  const narrow = useMedia('(max-width: 1100px)');
  // How many names stand beside More: two; one while a panel from under More is in front (its name is
  // then on More, and needs the room) or the window is narrow; none while both are so. Every name can
  // be read whole at every size.
  const other = panels.findIndex((p) => p.id === current) >= 2;
  const beside = narrow ? (current === panels[0].id || !current ? 1 : 0) : other ? 1 : 2;
  const front = panels.slice(0, beside),
    rest = panels.slice(beside);
  const inRest = rest.find((p) => p.id === current);
  const tab = (p: { id: string; title: string }, extra = '') => (
    <button
      key={p.id}
      type="button"
      className={`side-tab${extra}`}
      aria-label={p.title}
      aria-pressed={current === p.id}
      onClick={() => onPick(p.id)}
    >
      {p.title}
    </button>
  );
  return (
    <div className="side-tabs" role="group" aria-label="Side panels">
      {front.map((p) => tab(p))}
      {rest.length > 0 && (
        <MenuButton
          className="side-tab side-more"
          name="More panels"
          label={inRest ? inRest.title : 'More'}
          pressed={!!inRest}
          title="More panels"
        >
          {(close) => (
            <>
              {rest.map((p) => (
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
              ))}
            </>
          )}
        </MenuButton>
      )}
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

/** True while the window answers to a media rule (its width, mostly). */
function useMedia(rule: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(rule).matches);
  useEffect(() => {
    const media = window.matchMedia(rule);
    const update = () => setMatches(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, [rule]);
  return matches;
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
            <p>Open a PDF and click what you want to change. Everything stays on your computer.</p>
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

/** A button of the file row: a picture and its word. */
export function FileButton({
  label,
  word,
  shortcut,
  small,
  children,
  ...props
}: {
  /** Its name for a screen reader and in the tooltip. */
  label: string;
  /** The word on it (the name, unless the name is longer). */
  word?: string;
  shortcut?: string;
  /** May fall back to its picture alone in a narrow window. */
  small?: boolean;
  children: ReactNode;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={`file-button${small ? ' file-button-small' : ''}`}
      aria-label={label}
      title={shortcut ? `${label} (${keys(shortcut)})` : label}
      {...props}
    >
      {children}
      <span>{word ?? label}</span>
    </button>
  );
}
