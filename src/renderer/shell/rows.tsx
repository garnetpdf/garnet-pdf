/** Turns the map of jobs (layout.ts) into the buttons of a row. */
import { useRef, useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import type { PluginHost } from '../plugin-host/host';
import type { Command, SelectionItem } from '../plugin-host/types';
import type { GroupEntry, Job, ToolEntry } from '../layout';
import { keys } from '../ui/platform';
import { MenuButton, Popover } from './menu';
import { ToolMenuItem, type RowUnit } from './ToolRow';

type Run = (id: string) => void;

const tip = (command: Command) =>
  command.shortcut ? `${command.title} (${keys(command.shortcut)})` : command.title;

/** One tool: a picture and its word. */
export function ToolButton({
  command,
  entry,
  run,
}: {
  command: Command;
  entry: ToolEntry;
  run: Run;
}) {
  const Icon = entry.icon ?? command.icon;
  return (
    <button
      type="button"
      className="tool"
      aria-label={command.title}
      aria-pressed={command.active ? command.active() : undefined}
      title={tip(command)}
      onClick={() => run(command.id)}
    >
      {Icon && <Icon size={16} />}
      <span>{command.title}</span>
    </button>
  );
}

function groupItems(host: PluginHost, group: GroupEntry, run: Run, close: () => void) {
  return group.items.map((item) => {
    const command = host.commands.get(item.command);
    if (!command) return null;
    return (
      <ToolMenuItem
        key={command.id}
        title={command.title}
        icon={item.icon ?? command.icon}
        pressed={command.active?.()}
        onClick={() => {
          close();
          run(command.id);
        }}
      />
    );
  });
}

/** A word with a list behind it. With `first`, the word itself starts the first tool of the list. */
function GroupButton({ host, group, run }: { host: PluginHost; group: GroupEntry; run: Run }) {
  const commands = group.items
    .map((item) => host.commands.get(item.command))
    .filter((c): c is Command => !!c);
  const active = commands.some((c) => c.active?.());
  const [open, setOpen] = useState(false);
  const caret = useRef<HTMLButtonElement>(null);
  const close = useRef(() => setOpen(false)).current;
  const Icon = group.icon;
  if (!group.first)
    return (
      <MenuButton
        className="tool"
        name={group.group}
        label={group.group}
        icon={<Icon size={16} />}
        pressed={active || undefined}
      >
        {(done) => groupItems(host, group, run, done)}
      </MenuButton>
    );
  // The word on the button is the tool it starts: the first of the list, or the one of the list that
  // is in hand (pressed again, that one is put down). It never says one tool while another is in use.
  const first = commands[0];
  const current = commands.find((c) => c.active?.()) ?? first;
  const CurrentIcon = current && current !== first ? (current.icon ?? Icon) : Icon;
  return (
    <span className="tool-split">
      <button
        type="button"
        className="tool"
        aria-label={current?.title ?? group.group}
        aria-pressed={current?.active ? current.active() : undefined}
        title={current ? tip(current) : group.group}
        onClick={() => current && run(current.id)}
      >
        <CurrentIcon size={16} />
        <span>{current?.title ?? group.group}</span>
      </button>
      <button
        ref={caret}
        type="button"
        className={`tool tool-caret has-menu${open ? ' open' : ''}`}
        aria-label={`More like ${group.group}`}
        aria-haspopup="menu"
        aria-expanded={open}
        title={`More like ${group.group}`}
        onClick={() => setOpen((v) => !v)}
      >
        <ChevronDown size={12} className="caret" />
      </button>
      {open && (
        <Popover anchor={caret} onClose={close} label={`More like ${group.group}`}>
          {groupItems(host, group, run, close)}
        </Popover>
      )}
    </span>
  );
}

const isGroup = (entry: ToolEntry | GroupEntry): entry is GroupEntry => 'group' in entry;

/** The units of a job's row, and what always lives under its More. */
export function jobUnits(
  job: Job,
  host: PluginHost,
  run: Run,
  selection: SelectionItem[],
): { units: RowUnit[]; more: ((close: () => void) => ReactNode)[]; editing: boolean } {
  const textFormat = host.formatBars.get('text');
  const textSelection = selection.filter((item) => item.kind === 'text');
  const editing =
    job.mode === 'Edit' &&
    textSelection.length > 0 &&
    !!textFormat &&
    (!textFormat.when || textFormat.when(textSelection));
  const units: RowUnit[] = [];
  let separators = 0;
  for (const entry of editing
    ? job.row.filter((e) => e !== 'separator' && 'command' in e && e.command === 'edit.text')
    : job.row) {
    if (entry === 'separator') {
      units.push({ id: `sep-${separators++}`, fold: 0, inline: null, separator: true });
      continue;
    }
    if (isGroup(entry)) {
      if (!entry.items.some((item) => host.commands.has(item.command))) continue;
      units.push({
        id: `group.${entry.group}`,
        fold: entry.fold ?? 0,
        inline: <GroupButton host={host} group={entry} run={run} />,
        inMenu: (close) => (
          <>
            <div className="shell-menu-head">{entry.group}</div>
            {groupItems(host, entry, run, close)}
          </>
        ),
      });
      continue;
    }
    const command = host.commands.get(entry.command);
    if (!command) continue;
    units.push({
      id: command.id,
      fold: entry.fold ?? 0,
      inline: <ToolButton command={command} entry={entry} run={run} />,
      inMenu: (close) => (
        <ToolMenuItem
          title={command.title}
          icon={entry.icon ?? command.icon}
          pressed={command.active?.()}
          shortcut={command.shortcut && keys(command.shortcut)}
          onClick={() => {
            close();
            run(command.id);
          }}
        />
      ),
    });
  }
  // Tools a part of the application adds for this job that the map does not know (a sample extension
  // while the application is run from source): they follow the row, and fold first.
  const known = new Set(
    [...job.row, ...(job.more ?? [])].flatMap((entry) =>
      entry === 'separator'
        ? []
        : isGroup(entry)
          ? entry.items.map((i) => i.command)
          : [entry.command],
    ),
  );
  for (const item of host.toolbar.get(job.mode) ?? []) {
    if (!item.command.startsWith('example.') || known.has(item.command)) continue;
    const command = host.commands.get(item.command);
    if (!command) continue;
    const shown = { ...command, title: item.label || command.title };
    units.push({
      id: command.id,
      fold: 3,
      inline: <ToolButton command={shown} entry={{ command: command.id }} run={run} />,
      inMenu: (close) => (
        <ToolMenuItem
          title={shown.title}
          icon={command.icon}
          onClick={() => {
            close();
            run(command.id);
          }}
        />
      ),
    });
  }
  // What shows by itself for the thing that is selected: font and size while text is being changed.
  // Only in the job the thing was selected in: its font and size have no place among the comment tools.
  const kinds = job.mode === 'Edit' ? [...new Set(selection.map((item) => item.kind))] : [];
  for (const kind of kinds) {
    const format = host.formatBars.get(kind);
    const own = selection.filter((item) => item.kind === kind);
    if (!format?.units.length || (format.when && !format.when(own))) continue;
    units.push({ id: `sep-format-${kind}`, fold: 0, inline: null, separator: true });
    for (const unit of format.units.filter((u) => !u.menuOnly))
      units.push({
        id: `format.${kind}.${unit.id}`,
        // what leaves a narrow row first is set by `fold` alone; among equals the rightmost goes first
        fold: unit.fold ?? 0,
        inline: <unit.render selection={own} />,
        inMenu: () => (
          <div className="more-field">
            <span>{unit.label}</span>
            <unit.render selection={own} inMenu />
          </div>
        ),
      });
  }
  const more: ((close: () => void) => ReactNode)[] = [];
  for (const kind of kinds) {
    const format = host.formatBars.get(kind);
    const own = selection.filter((item) => item.kind === kind);
    if (!format || (format.when && !format.when(own))) continue;
    for (const unit of format.units.filter((u) => u.menuOnly))
      more.push(() => (
        <div className="more-field">
          <span>{unit.label}</span>
          <unit.render selection={own} inMenu />
        </div>
      ));
  }
  for (const entry of editing ? [] : (job.more ?? [])) {
    if (entry === 'separator') {
      more.push(() => <div role="separator" className="shell-menu-sep" />);
      continue;
    }
    const command = host.commands.get(entry.command);
    if (!command) continue;
    more.push((close) => (
      <ToolMenuItem
        title={command.title}
        icon={entry.icon ?? command.icon}
        pressed={command.active?.()}
        onClick={() => {
          close();
          run(command.id);
        }}
      />
    ));
  }
  return { units, more, editing };
}
