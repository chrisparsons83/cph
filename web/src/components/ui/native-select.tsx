import type { ComponentProps } from 'react';

import { cn } from '@/lib/utils.ts';

/**
 * A native `<select>`, styled like the rest of the controls. The page keeps native selects so
 * keyboard and mobile pickers behave as the browser expects, and the smoke test can drive them.
 */
export function NativeSelect({ className, ...props }: ComponentProps<'select'>) {
  return (
    <select
      data-slot="native-select"
      className={cn(
        'h-9 w-full min-w-0 rounded-md border border-input bg-background px-2.5 py-1 text-sm shadow-xs outline-none transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto',
        className,
      )}
      {...props}
    />
  );
}
