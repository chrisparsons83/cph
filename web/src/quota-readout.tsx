import { useQuery } from '@tanstack/react-query';

import { quotaQuery, type QuotaLevel, type WindowReadout } from './api.ts';
import { duration, relativeTime } from './display.ts';
import { cn } from './lib/utils.ts';

/** Each level's text and meter fill. */
const LEVEL_TEXT: Record<Exclude<QuotaLevel, 'stale'>, string> = {
  critical: 'text-destructive',
  low: 'text-warning',
  waste: 'text-highlight',
  ok: '',
};
const LEVEL_FILL: Record<Exclude<QuotaLevel, 'stale'>, string> = {
  critical: 'bg-destructive',
  low: 'bg-warning',
  waste: 'bg-highlight',
  ok: 'bg-muted-foreground',
};

/**
 * The Claude quota between the nav and the project picker: each window's Headroom, as the status
 * bar would show it, and when it resets. Hidden with no quota samples, or when the read fails.
 */
export function QuotaReadout() {
  // `dataUpdatedAt` moves on every poll, so the relative times rerender with it.
  const { data, dataUpdatedAt } = useQuery(quotaQuery);
  const readout = data?.readout ?? null;
  if (readout === null) return null;
  const now = dataUpdatedAt;
  return (
    <div aria-label="Claude quota" role="group" className="flex flex-col gap-0.5 text-xs tabular-nums">
      {readout.fiveHour !== null && <WindowRow label="5h" view={readout.fiveHour} now={now} />}
      {readout.sevenDay !== null && <WindowRow label="7d" view={readout.sevenDay} now={now} />}
      {readout.outdated && (
        <span className="muted" title={new Date(readout.sampledAt).toLocaleString()}>
          as of {relativeTime(readout.sampledAt, now)}
        </span>
      )}
    </div>
  );
}

function WindowRow({ label, view, now }: { label: string; view: WindowReadout; now: number }) {
  const resetsAt = new Date(view.resetsAt).toLocaleString();
  if (view.level === 'stale') {
    return (
      <div data-window={label} className="muted flex items-center gap-2">
        <span className="w-5 font-medium">{label}</span>
        <span aria-hidden="true" className="h-1.5 w-24 rounded-full bg-muted" />{' '}
        <span title={resetsAt}>
          reset {relativeTime(view.resetsAt, now)}, no reading since
        </span>
      </div>
    );
  }
  const left = view.estimate ? `~${view.headroomPct.toFixed(1)}` : String(view.headroomPct);
  return (
    <div data-window={label} className={cn('flex items-center gap-2', LEVEL_TEXT[view.level])}>
      <span className="w-5 font-medium">{label}</span>
      <span
        role="meter"
        aria-label={`${label} Headroom`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={view.headroomPct}
        className="h-1.5 w-24 overflow-hidden rounded-full bg-muted"
      >
        <span className={cn('block h-full', LEVEL_FILL[view.level])} style={{ width: `${view.headroomPct}%` }} />
      </span>{' '}
      <span
        data-headroom
        title={view.level === 'waste' ? `${label} Headroom will go unused before it resets - consider a Claude Tier` : undefined}
      >
        {left}% left
      </span>{' '}
      <span data-reset className="muted" title={resetsAt}>
        resets in {duration(Date.parse(view.resetsAt) - now)}
      </span>
    </div>
  );
}
