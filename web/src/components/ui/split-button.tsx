import { cn } from '@/lib/utils.ts';

import { buttonVariants } from './button.tsx';
import { DropdownMenu, DropdownMenuItem } from './dropdown-menu.tsx';

/** One thing a split button's dropdown does. A disabled one keeps its reason as its title. */
export interface MenuAction {
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  title?: string;
  destructive?: boolean;
}

/** The left part: an action, or a link opened in a new tab. */
export type MainAction = { label: string } & (
  | { onSelect: () => void; disabled?: boolean; title?: string }
  | { href: string }
);

const MAIN = buttonVariants({ variant: 'outline', size: 'sm' });

/**
 * One main action and, behind a chevron, the rest: the shadcn Button Group "with dropdown menu"
 * pattern. With nothing else to offer it is a plain button with no chevron. `blocked` disables
 * both parts and says why.
 */
export function SplitButton({
  issue,
  main,
  more = [],
  blocked,
}: {
  issue: number;
  main: MainAction;
  more?: MenuAction[];
  blocked?: string;
}) {
  const split = more.length > 0;
  const className = cn(
    MAIN,
    split && 'rounded-r-none',
    // Pointer events stay on while disabled, so the title that says why can still be hovered.
    'disabled:pointer-events-auto disabled:cursor-not-allowed disabled:hover:bg-background',
  );
  const name = `${main.label} #${issue}`;
  return (
    <div role="group" aria-label={`Actions for #${issue}`} className="inline-flex shrink-0">
      {'href' in main ? (
        <a
          data-main-action
          href={main.href}
          target="_blank"
          rel="noreferrer"
          aria-label={name}
          // Utilities, so the button's look beats the base link colour and underline.
          className={cn(className, 'text-foreground no-underline hover:no-underline')}
        >
          {main.label}
        </a>
      ) : (
        <button
          data-main-action
          type="button"
          aria-label={name}
          title={blocked ?? main.title}
          disabled={blocked !== undefined || main.disabled}
          onClick={main.onSelect}
          className={className}
        >
          {main.label}
        </button>
      )}
      {split && (
        <DropdownMenu
          label={`More actions for #${issue}`}
          title={blocked ?? 'More actions'}
          disabled={blocked !== undefined}
          triggerClassName={cn(MAIN, 'w-8 rounded-l-none border-l-0 px-0 aria-expanded:bg-muted')}
          icon={<ChevronDownIcon />}
        >
          {more.map(({ label, ...action }) => (
            <DropdownMenuItem key={label} {...action}>
              {label}
            </DropdownMenuItem>
          ))}
        </DropdownMenu>
      )}
    </div>
  );
}

function ChevronDownIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}
