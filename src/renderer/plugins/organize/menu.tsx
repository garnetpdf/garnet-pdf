/** Arrow keys inside a page menu: Up and Down move through the items, Home and End jump to the ends. */
import type { KeyboardEvent, ReactNode } from 'react';

/**
 * Keeps Space inside a dialog, so it presses the focused button or ticks the focused box. Without
 * this the viewer, which listens for Space on the whole window for its hand tool, cancels the press.
 */
export function SpaceStaysHere({ children }: { children: ReactNode }) {
  return (
    <div
      role="none"
      className="organize-menu-keys"
      onKeyDown={(e) => {
        if (e.key === ' ') e.stopPropagation();
      }}
    >
      {children}
    </div>
  );
}

export function MenuKeys({ children }: { children: ReactNode }) {
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // Space presses the focused item. (The viewer listens for Space on the whole window, for its hand
    // tool, and would cancel the press; the key stops here.)
    if (e.key === ' ') {
      e.stopPropagation();
      return;
    }
    const items = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
    if (!items.length) return;
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    let next: number;
    if (e.key === 'ArrowDown') next = (at + 1) % items.length;
    else if (e.key === 'ArrowUp') next = (at - 1 + items.length) % items.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = items.length - 1;
    else return;
    e.preventDefault();
    e.stopPropagation();
    items[next].focus();
  };
  return (
    <div role="none" className="organize-menu-keys" onKeyDown={onKeyDown}>
      {children}
    </div>
  );
}
