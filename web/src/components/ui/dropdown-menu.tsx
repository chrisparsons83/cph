import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';

import { cn } from '@/lib/utils.ts';

/** Closes the menu an item lives in; null outside a menu, so an item can still be clicked directly. */
const CloseMenu = createContext<(() => void) | null>(null);

/** A bare "more" button, the trigger a menu has unless it is given another. */
const OVERFLOW_TRIGGER =
  'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 aria-expanded:bg-muted aria-expanded:text-foreground';

/**
 * A small dropdown menu in the shadcn/ui idiom. It stays a plain button and a popover rather than
 * a portal, so it works in the page's one document and keeps the card's DOM position.
 */
export function DropdownMenu({
  label,
  children,
  disabled = false,
  title,
  triggerClassName = OVERFLOW_TRIGGER,
  icon = <MoreHorizontalIcon />,
}: {
  label: string;
  children: ReactNode;
  disabled?: boolean;
  title?: string;
  triggerClassName?: string;
  icon?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  /** Which side of the trigger the menu opens toward, so it stays on screen. */
  const [side, setSide] = useState<'start' | 'end'>('end');
  const [vertical, setVertical] = useState<'down' | 'up'>('down');
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const content = useRef<HTMLDivElement>(null);

  const close = () => setOpen(false);

  useEffect(() => {
    if (!open) return;
    const outside = (event: MouseEvent) => {
      if (root.current !== null && !root.current.contains(event.target as Node)) close();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        close();
        trigger.current?.focus();
      }
    };
    document.addEventListener('mousedown', outside);
    document.addEventListener('keydown', escape);
    // Keep the menu inside the viewport: open away from the nearest edge, and upward near the bottom.
    const rect = trigger.current?.getBoundingClientRect();
    if (rect !== undefined) {
      setSide(rect.left < window.innerWidth / 2 ? 'start' : 'end');
      setVertical(rect.bottom + 160 > window.innerHeight ? 'up' : 'down');
    }
    // Put the keyboard into the menu at its first enabled item.
    content.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus();
    return () => {
      document.removeEventListener('mousedown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  const step = (direction: 1 | -1) => {
    const items = [...(content.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [])];
    if (items.length === 0) return;
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = at === -1 ? (direction === 1 ? 0 : items.length - 1) : (at + direction + items.length) % items.length;
    items[next]?.focus();
  };

  return (
    <div ref={root} className="relative">
      <button
        ref={trigger}
        type="button"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        title={title}
        disabled={disabled}
        onClick={() => setOpen((was) => !was)}
        className={triggerClassName}
      >
        {icon}
      </button>
      {open && (
        <div
          ref={content}
          role="menu"
          aria-label={label}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              step(1);
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              step(-1);
            } else if (event.key === 'Tab') {
              close();
            }
          }}
          className={cn(
            'absolute z-50 min-w-44 rounded-md border border-border bg-card p-1 text-sm shadow-md',
            vertical === 'down' ? 'top-full mt-1' : 'bottom-full mb-1',
            side === 'start' ? 'left-0' : 'right-0',
          )}
        >
          <CloseMenu.Provider value={close}>{children}</CloseMenu.Provider>
        </div>
      )}
    </div>
  );
}

/** One action in a dropdown menu. Selecting it runs `onSelect`, then closes the menu. */
export function DropdownMenuItem({
  children,
  onSelect,
  disabled = false,
  destructive = false,
  label,
  title,
}: {
  children: ReactNode;
  onSelect: () => void;
  disabled?: boolean;
  destructive?: boolean;
  label?: string;
  title?: string;
}) {
  const close = useContext(CloseMenu);
  return (
    <button
      type="button"
      role="menuitem"
      aria-label={label}
      title={title}
      disabled={disabled}
      onClick={() => {
        onSelect();
        close?.();
      }}
      className={cn(
        'flex w-full items-center rounded-sm px-2 py-1.5 text-left outline-none transition-colors hover:bg-muted focus:bg-muted disabled:pointer-events-none disabled:opacity-50',
        destructive ? 'text-destructive' : 'text-foreground',
      )}
    >
      {children}
    </button>
  );
}

function MoreHorizontalIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="size-4">
      <circle cx="12" cy="12" r="1" />
      <circle cx="19" cy="12" r="1" />
      <circle cx="5" cy="12" r="1" />
    </svg>
  );
}
