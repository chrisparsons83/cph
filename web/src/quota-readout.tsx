import { useQuery } from '@tanstack/react-query';

import { quotaQuery, type HeadroomLevel, type WindowReadout } from './api.ts';
import { duration, relativeTime } from './display.ts';
import { cn } from './lib/utils.ts';

/** Each level's text and meter fill. */
const LEVEL_CLASS: Record<HeadroomLevel, { text: string; fill: string }> = {
  critical: { text: 'text-destructive', fill: 'bg-destructive' },
  behind: { text: 'text-warning', fill: 'bg-warning' },
  ahead: { text: 'text-highlight', fill: 'bg-highlight' },
  onPace: { text: '', fill: 'bg-muted-foreground' },
};

/**
 * The Claude quota between the nav and the project picker: each window's Headroom, as the status
 * bar would show it, against its Pace, and when it resets. Hidden with no window to show, or when
 * the read fails.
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
  const pace = `pace: ${Math.round(view.pacePct)}% left`;
  const aheadTip = view.willGoUnused
    ? `${label} Headroom will go unused before it resets - consider a Claude Tier`
    : `room to spare: ${Math.round(view.headroomPct - view.pacePct)} points over pace`;
  return (
    <div data-window={label} className={cn('flex items-center gap-2', LEVEL_CLASS[view.level].text)}>
      <span className="w-5 font-medium">{label}</span>
      <span className="relative flex">
        <span
          role="meter"
          aria-label={`${label} Headroom`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={view.headroomPct}
          // A meter's children are hidden from assistive tech, so its value text carries the Pace.
          aria-valuetext={`${left}% left, ${pace}`}
          className="h-1.5 w-24 overflow-hidden rounded-full bg-muted"
        >
          <span className={cn('block h-full', LEVEL_CLASS[view.level].fill)} style={{ width: `${view.headroomPct}%` }} />
        </span>
        {/* Wider than the line it draws, so it can be hovered. The line's ring sets it off from a fill of its own colour. */}
        <span
          data-pace
          aria-hidden="true"
          title={pace}
          className="absolute -inset-y-0.5 flex w-2 -translate-x-1/2 justify-center"
          style={{ left: `${view.pacePct}%` }}
        >
          <span className="w-0.5 bg-foreground ring-1 ring-background" />
        </span>
      </span>{' '}
      <span data-headroom title={view.level === 'ahead' ? aheadTip : undefined}>
        {left}% left
      </span>{' '}
      <span data-reset className="muted" title={resetsAt}>
        resets in {duration(Date.parse(view.resetsAt) - now)}
      </span>
    </div>
  );
}
