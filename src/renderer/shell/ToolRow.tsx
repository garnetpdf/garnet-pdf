/**
 * The row of tools under the jobs. Every tool keeps its word at every window size: what does not fit
 * moves under More at the end of the row, the least used first, and comes back when there is room.
 * Nothing is cut and nothing is pushed off the window.
 */
import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from 'react';
import { ChevronDown, Ellipsis } from 'lucide-react';
import { MenuItem, Popover } from './menu';

export interface RowUnit {
  id: string;
  /** 3 leaves the row first, then 2, then 1; 0 stays longest. */
  fold: number;
  /** As it shows in the row. */
  inline: ReactNode;
  /** As it shows under More; given a function that closes the list. */
  inMenu?: (close: () => void) => ReactNode;
  separator?: boolean;
}

const GAP = 2;

/** Which units leave the row so that the rest, and More, fit in `room`. */
export function foldUnits(
  units: { id: string; fold: number; separator?: boolean }[],
  widths: Map<string, number>,
  room: number,
  moreWidth: number,
  alwaysMore: boolean,
): Set<string> {
  const hidden = new Set<string>();
  const width = (id: string) => widths.get(id) ?? 0;
  const used = () => {
    let total = 0,
      count = 0;
    for (const unit of shownUnits(units, hidden)) {
      total += width(unit.id);
      count++;
    }
    const more = alwaysMore || hidden.size > 0;
    return total + Math.max(0, count - 1) * GAP + (more ? moreWidth + GAP : 0);
  };
  while (used() > room) {
    // the least used go first; among equals, the one furthest right
    let pick: { id: string; fold: number } | undefined;
    for (const unit of units) {
      if (unit.separator || hidden.has(unit.id)) continue;
      if (!pick || unit.fold >= pick.fold) pick = unit;
    }
    if (!pick) break;
    hidden.add(pick.id);
  }
  return hidden;
}

/** The units still in the row: a separator stays only between two things that show. */
export function shownUnits<T extends { id: string; separator?: boolean }>(
  units: T[],
  hidden: Set<string>,
): T[] {
  const out: T[] = [];
  for (const unit of units) {
    if (hidden.has(unit.id)) continue;
    if (unit.separator && (!out.length || out.at(-1)!.separator)) continue;
    out.push(unit);
  }
  while (out.length && out.at(-1)!.separator) out.pop();
  return out;
}

export function ToolRow({
  label,
  units,
  more = [],
  moreLabel = 'More',
  trailing,
  hint,
}: {
  label: string;
  hint?: string;
  units: RowUnit[];
  /** What always lives under More. */
  more?: ((close: () => void) => ReactNode)[];
  moreLabel?: string;
  /** Pinned at the right end of the row; never folds. */
  trailing?: ReactNode;
}) {
  const row = useRef<HTMLDivElement>(null);
  const hintNode = useRef<HTMLSpanElement>(null);
  const [hintShown, setHintShown] = useState(false);
  const moreButton = useRef<HTMLButtonElement>(null);
  const widths = useRef(new Map<string, number>());
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState(false);
  const [, setTick] = useState(0);
  const close = useCallback(() => setOpen(false), []);
  const ids = units.map((u) => u.id).join('|');

  useLayoutEffect(() => {
    const el = row.current;
    if (!el) return;
    // What is in the row is measured; what is under More keeps the width it had when it last showed.
    for (const node of el.querySelectorAll<HTMLElement>(':scope > [data-unit]')) {
      const width = node.getBoundingClientRect().width;
      if (width) widths.current.set(node.dataset.unit!, Math.ceil(width));
    }
    const known = new Set(units.map((u) => u.id));
    // A unit never seen (it has just appeared) shows once, so that it can be measured.
    const unseen = units.filter((u) => !widths.current.has(u.id)).map((u) => u.id);
    const moreWidth = moreButton.current
      ? Math.ceil(moreButton.current.getBoundingClientRect().width)
      : 40 + moreLabel.length * 7;
    const next = foldUnits(
      units.filter((u) => !unseen.includes(u.id)),
      widths.current,
      el.clientWidth,
      moreWidth,
      more.length > 0,
    );
    for (const id of [...next]) if (!known.has(id)) next.delete(id);
    const allWidth =
      units.reduce((sum, u) => sum + (widths.current.get(u.id) ?? 0), 0) +
      Math.max(0, units.length - 1) * GAP +
      (more.length ? moreWidth + GAP : 0);
    const showHint =
      !!hint &&
      next.size === 0 &&
      unseen.length === 0 &&
      allWidth + (hintNode.current?.getBoundingClientRect().width ?? 0) + 24 <= el.clientWidth;
    if (showHint !== hintShown) setHintShown(showHint);
    if (next.size !== hidden.size || [...next].some((id) => !hidden.has(id))) setHidden(next);
  });
  useLayoutEffect(() => {
    const el = row.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setTick((n) => n + 1));
    observer.observe(el);
    // The width of a word changes when the application's own font arrives.
    void document.fonts?.ready.then(() => {
      widths.current.clear();
      setHidden(new Set());
      setTick((n) => n + 1);
    });
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (open && !hidden.size && !more.length) setOpen(false);
  }, [open, hidden.size, more.length]);
  // Another job: its row is measured afresh.
  useLayoutEffect(() => setOpen(false), [ids]);

  const inRow = shownUnits(units, hidden);
  const folded = units.filter((u) => hidden.has(u.id) && u.inMenu);
  const hasMore = folded.length > 0 || more.length > 0;
  return (
    <div className="tool-row-wrap">
      <div ref={row} role="toolbar" aria-label={label} className="toolbar tool-row">
        {inRow.map((unit) => (
          <span
            key={unit.id}
            data-unit={unit.id}
            className={unit.separator ? 'tool-sep' : 'tool-unit'}
          >
            {unit.separator ? null : unit.inline}
          </span>
        ))}
        {hasMore && (
          <button
            ref={moreButton}
            type="button"
            className={`tool has-menu${open ? ' open' : ''}`}
            aria-label={moreLabel}
            aria-haspopup="menu"
            aria-expanded={open}
            title={moreLabel}
            onClick={() => setOpen((v) => !v)}
          >
            <Ellipsis size={16} />
            <span>{moreLabel}</span>
            <ChevronDown size={12} className="caret" />
          </button>
        )}
        {hint && (
          <span
            ref={hintNode}
            className="job-hint"
            style={{ visibility: hintShown ? 'visible' : 'hidden' }}
          >
            {hint}
          </span>
        )}
      </div>
      {trailing && <div className="tool-row-trailing">{trailing}</div>}
      {open && hasMore && (
        <Popover anchor={moreButton} onClose={close} label={moreLabel} className="more-menu">
          {folded.map((unit) => (
            <div key={unit.id} className="more-part">
              {unit.inMenu!(close)}
            </div>
          ))}
          {folded.length > 0 && more.length > 0 && <div className="shell-menu-sep" />}
          {more.map((item, i) => (
            <div key={i} className="more-part">
              {item(close)}
            </div>
          ))}
        </Popover>
      )}
    </div>
  );
}

/** A tool as one line of a list. */
export function ToolMenuItem({
  title,
  icon: Icon,
  pressed,
  shortcut,
  onClick,
}: {
  title: string;
  icon?: ComponentType<{ size?: number }>;
  pressed?: boolean;
  shortcut?: string;
  onClick: () => void;
}) {
  return (
    <MenuItem
      aria-label={title}
      icon={Icon ? <Icon size={16} /> : null}
      shortcut={shortcut}
      aria-pressed={pressed}
      onClick={onClick}
    >
      {title}
    </MenuItem>
  );
}
