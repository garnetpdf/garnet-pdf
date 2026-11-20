/** A small list that opens next to the button that owns it: More, Shapes, View, the other side panels. */
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ReactNode,
  type RefObject,
} from 'react';
import { ChevronDown } from 'lucide-react';

/**
 * The list itself. It sits under its button, or above it when there is no room below (the bottom bar),
 * and never leaves the window. Escape, a click elsewhere or a change of window size closes it; the arrow keys
 * walk its items.
 */
export function Popover({
  anchor,
  onClose,
  label,
  children,
  align = 'left',
  className = '',
}: {
  anchor: RefObject<HTMLElement | null>;
  onClose: () => void;
  label: string;
  children: ReactNode;
  align?: 'left' | 'right';
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ left: number; top: number; maxHeight: number } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current,
      owner = anchor.current;
    if (!el || !owner) return;
    const a = owner.getBoundingClientRect();
    const width = el.offsetWidth,
      height = el.scrollHeight;
    const below = window.innerHeight - a.bottom - 8,
      above = a.top - 8;
    const down = height <= below || below >= above;
    const maxHeight = Math.max(120, down ? below : above);
    const shown = Math.min(height, maxHeight);
    const left = align === 'right' ? a.right - width : a.left;
    setPlace({
      left: Math.max(6, Math.min(left, window.innerWidth - width - 6)),
      top: down ? a.bottom + 4 : a.top - 4 - shown,
      maxHeight,
    });
  }, [anchor, align, children]);
  useEffect(() => {
    const el = ref.current;
    const outside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!el?.contains(target) && !anchor.current?.contains(target)) onClose();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
        // The keyboard goes back to the text that is being changed, when one is open, so typing carries
        // on there (it went to the button, and the next letters were lost); otherwise to the button.
        (
          document.querySelector<HTMLElement>('.text-editor[contenteditable="true"]') ??
          anchor.current
        )?.focus();
        return;
      }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End')
        return;
      // The arrow keys belong to a field inside the list (a number, a font) while it has the keyboard.
      if ((e.target as HTMLElement).closest('input, select, textarea')) return;
      const items = Array.from(
        el?.querySelectorAll<HTMLElement>('[role^=menuitem]:not(:disabled)') ?? [],
      );
      if (!items.length) return;
      e.preventDefault();
      const at = items.indexOf(document.activeElement as HTMLElement);
      const next =
        e.key === 'Home'
          ? 0
          : e.key === 'End'
            ? items.length - 1
            : (at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items[next].focus();
    };
    document.addEventListener('mousedown', outside, true);
    document.addEventListener('keydown', key, true);
    window.addEventListener('resize', onClose);
    el?.querySelector<HTMLElement>('[role^=menuitem]:not(:disabled), input, select')?.focus();
    return () => {
      document.removeEventListener('mousedown', outside, true);
      document.removeEventListener('keydown', key, true);
      window.removeEventListener('resize', onClose);
    };
  }, [anchor, onClose]);
  return (
    <div
      ref={ref}
      role="menu"
      aria-label={label}
      className={`shell-menu ${className}`}
      style={
        place
          ? { left: place.left, top: place.top, maxHeight: place.maxHeight }
          : { left: 0, top: 0, visibility: 'hidden' }
      }
    >
      {children}
    </div>
  );
}

/** One line of a list. */
export function MenuItem({
  icon,
  children,
  checked,
  shortcut,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  icon?: ReactNode;
  checked?: boolean;
  shortcut?: string;
}) {
  return (
    <button
      type="button"
      role={checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
      aria-checked={checked}
      {...props}
    >
      {icon !== undefined && <span className="shell-menu-icon">{icon}</span>}
      <span className="shell-menu-text">{children}</span>
      {shortcut && <span className="shortcut">{shortcut}</span>}
    </button>
  );
}

/** A button with a word and a small arrow that opens a list. */
export function MenuButton({
  label,
  name,
  icon,
  children,
  className = '',
  pressed,
  align,
  menuClass,
  title,
  testId,
}: {
  /** The word on the button. */
  label: ReactNode;
  /** The name of the button for a screen reader and for tests (the word, when the word is plain text). */
  name: string;
  icon?: ReactNode;
  /** The items; given a function to close the list after one is chosen. */
  children: (close: () => void) => ReactNode;
  className?: string;
  pressed?: boolean;
  align?: 'left' | 'right';
  menuClass?: string;
  title?: string;
  testId?: string;
}) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const close = useRef(() => setOpen(false)).current;
  return (
    <>
      <button
        ref={button}
        type="button"
        className={`${className} has-menu${open ? ' open' : ''}`}
        aria-label={name}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-pressed={pressed}
        title={title ?? name}
        data-testid={testId}
        onClick={() => setOpen((v) => !v)}
      >
        {icon}
        <span>{label}</span>
        <ChevronDown size={12} className="caret" />
      </button>
      {open && (
        <Popover anchor={button} onClose={close} label={name} align={align} className={menuClass}>
          {children(close)}
        </Popover>
      )}
    </>
  );
}
