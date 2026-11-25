import type { ComponentProps } from 'react';

import { cn } from '@/lib/utils.ts';

export function Badge({ className, ...props }: ComponentProps<'span'>) {
  return (
    <span
      data-slot="badge"
      className={cn('inline-flex items-center rounded-full border border-border bg-muted px-2 py-0.5 text-xs font-medium', className)}
      {...props}
    />
  );
}
