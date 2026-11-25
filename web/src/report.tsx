import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';

import { DOLLARS_NOTE, graderText, notional, planningText, quotaCell as quota, usd } from '../../src/report-format.ts';
import { plural } from '../../src/text.ts';
import { Button } from './components/ui/button.tsx';
import { NativeSelect } from './components/ui/native-select.tsx';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from './components/ui/table.tsx';
import { reportQuery, type Cost, type ReportModel, type TicketCostRow, type TierRow } from './api.ts';

/** The windows offered, in days; any other `?days=` is offered too while it is current. */
const WINDOWS = [7, 14, 30, 90];

/** The Tier table's columns after the counts: one per cost part. */
const COST_COLUMNS = ['7d quota', 'DeepSeek $', '~notional $'];

const COUNT_COLUMNS: ReadonlyArray<[keyof TierRow, string]> = [
  ['attempts', 'Attempts'],
  ['viaEscalation', 'via Esc'],
  ['clean', 'clean'],
  ['assisted', 'assisted'],
  ['failed', 'failed'],
  ['done', 'done'],
  ['escalated', 'escalated'],
  ['abandoned', 'abandoned'],
  ['open', 'open'],
  ['unmarked', 'unmarked'],
  ['overrides', 'Override'],
];

/**
 * The Report view: the report model `cph report` prints, with Needs you linked to each fix and the
 * Tickets list filterable by Tier.
 */
export function ReportView({
  days,
  tier,
  onDays,
  onTier,
}: {
  days: number;
  tier: string | null;
  onDays: (days: number) => void;
  onTier: (tier: string | null) => void;
}) {
  const { data, error } = useQuery(reportQuery(days));
  if (error) return <p className="blocked">{error.message}</p>;
  if (data === undefined) return <p className="muted">Collecting…</p>;

  const windows = WINDOWS.includes(days) ? WINDOWS : [...WINDOWS, days].sort((a, b) => a - b);
  return (
    <div className="space-y-6">
      <h2 className="flex flex-wrap items-center gap-x-2 gap-y-1 text-lg">
        <span>
          Report: last {data.window.days} days ({day(data.window.from)} to {day(data.window.to)}) · Ladder v{data.ladderVersion}
        </span>{' '}
        <NativeSelect aria-label="Window" value={days} onChange={(event) => onDays(Number(event.target.value))}>
          {windows.map((option) => (
            <option key={option} value={option}>
              {option} days
            </option>
          ))}
        </NativeSelect>
      </h2>
      <NeedsYou report={data} />
      <TierTable report={data} onTier={onTier} />
      <div className="space-y-1 text-sm">
        <p className="muted">{DOLLARS_NOTE}</p>
        <p>{graderText(data.grader, data.priceTable)}</p>
        <p>{planningText(data.planning)}</p>
      </div>
      <Tickets tickets={data.tickets} tier={tier} onTier={onTier} />
    </div>
  );
}

function NeedsYou({ report }: { report: ReportModel }) {
  const { needsYou, disagreements, retroCandidates, ungraded } = report;
  if (needsYou.length === 0 && disagreements.length === 0 && retroCandidates.length === 0 && ungraded === 0) {
    return (
      <section className="space-y-2">
        <h2 className="text-base font-semibold">Needs you</h2>
        <p className="muted">Nothing.</p>
      </section>
    );
  }
  const where = (item: { attempt: string; ticket: string; tier: string | null }) => `${item.ticket} · ${item.tier ?? 'Off-Ladder'}`;
  return (
    <section className="needs-you space-y-2">
      <h2 className="text-base font-semibold">Needs you</h2>
      <ul className="space-y-1.5 text-sm">
        {needsYou.map((item) => (
          <li
            key={`${item.reason}-${item.attempt}`}
            data-needs={item.attempt}
            className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-border bg-card px-2.5 py-1.5"
          >
            {where(item)}{' '}
            {item.reason === 'unmarked' ? (
              <>
                <span className="muted text-xs">
                  {item.closedTab ? 'tab closed' : 'end menu skipped'} {day(item.endedAt)}
                </span>{' '}
                <Link to="/report" search={true} hash={`mark-${item.attempt}`}>
                  Mark
                </Link>
              </>
            ) : (
              <>
                <span className="muted text-xs">done {day(item.endedAt)}, no Review yet</span>{' '}
                <Link to="/report" search={true} hash={`review-${item.attempt}`}>
                  Review
                </Link>
              </>
            )}
          </li>
        ))}
        {disagreements.map((item) => (
          <li key={`disagree-${item.attempt}`} data-needs={item.attempt} className="rounded-md border border-border bg-card px-2.5 py-1.5">
            <details>
              <summary>
                {where(item)} · Grade v1 {item.grade}, grader {item.graderGrade}
              </summary>
              <p className="muted mt-1 text-xs">{item.graderReason}</p>
            </details>
          </li>
        ))}
        {retroCandidates.map((item) => (
          <li key={`retro-${item.attempt}`} data-needs={item.attempt} className="rounded-md border border-border bg-card px-2.5 py-1.5">
            {where(item)}{' '}
            <span className="muted">retro candidate, environment Blame {item.inferred ? '(inferred)' : '(mine)'}</span>
            {item.graderReason !== null && <>: {item.graderReason}</>}
            <ul className="mt-1 space-y-1">
              {item.transcripts.map((path) => (
                <li key={path} className="flex flex-wrap items-center gap-2">
                  <code>{path}</code>{' '}
                  <Button type="button" variant="link" size="sm" aria-label={`Copy ${path}`} onClick={() => void navigator.clipboard?.writeText(path)}>
                    Copy
                  </Button>
                </li>
              ))}
            </ul>
          </li>
        ))}
        {ungraded > 0 && (
          <li className="rounded-md border border-border bg-card px-2.5 py-1.5">
            {plural(ungraded, 'Attempt')} ungraded; run <code>cph grade</code>
          </li>
        )}
      </ul>
    </section>
  );
}

function TierTable({ report, onTier }: { report: ReportModel; onTier: (tier: string) => void }) {
  const columns = 2 + COUNT_COLUMNS.length + COST_COLUMNS.length;
  const row = (tier: TierRow) => (
    <TableRow key={`${tier.name} ${tier.model ?? ''}`}>
      <TableCell>
        <Button type="button" variant="link" size="sm" className="h-auto p-0" onClick={() => onTier(tier.name)}>
          {tier.name}
        </Button>
      </TableCell>
      <TableCell className="muted whitespace-nowrap">{tier.model ?? '-'}</TableCell>
      {COUNT_COLUMNS.map(([key]) => (
        <TableCell key={key} className="whitespace-nowrap">
          {String(tier[key])}
        </TableCell>
      ))}
      <TableCell className="whitespace-nowrap">{quota(tier.sevenDayPct)}</TableCell>
      <TableCell className="whitespace-nowrap">{usd(tier.deepseekUSD)}</TableCell>
      <TableCell className="whitespace-nowrap">{notional(tier.notionalCostUSD)}</TableCell>
    </TableRow>
  );
  return (
    <Table className="tiers">
      <TableHeader>
        <TableRow>
          <TableHead>Tier</TableHead>
          <TableHead>Model</TableHead>
          {COUNT_COLUMNS.map(([key, label]) => (
            <TableHead key={key}>{label}</TableHead>
          ))}
          {COST_COLUMNS.map((label) => (
            <TableHead key={label}>{label}</TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>{report.tiers.map(row)}</TableBody>
      {report.offLadder.length > 0 && (
        <TableBody className="off-ladder">
          <TableRow>
            <TableCell colSpan={columns} className="muted">
              Off-Ladder
            </TableCell>
          </TableRow>
          {report.offLadder.map(row)}
        </TableBody>
      )}
    </Table>
  );
}

/** Each Ticket's score, its way through the Tiers, and each cost part with the winner's in brackets. */
function Tickets({ tickets, tier, onTier }: { tickets: TicketCostRow[]; tier: string | null; onTier: (tier: string | null) => void }) {
  const shown = tier === null ? tickets : tickets.filter((ticket) => ticket.path.some((step) => step.rowName === tier));
  return (
    <section className="space-y-2">
      <h2 className="flex flex-wrap items-center gap-2 text-base font-semibold">
        {tier === null ? 'Tickets' : `Tickets through ${tier}`}{' '}
        {tier !== null && (
          <Button type="button" variant="link" size="sm" onClick={() => onTier(null)}>
            Show all
          </Button>
        )}
      </h2>
      {shown.length === 0 ? (
        <p className="muted">No Tickets.</p>
      ) : (
        <Table className="tickets">
          <TableHeader>
            <TableRow>
              <TableHead>Ticket</TableHead>
              <TableHead>Score</TableHead>
              <TableHead>Tiers</TableHead>
              <TableHead>7d quota</TableHead>
              <TableHead>DeepSeek $</TableHead>
              <TableHead>~notional $</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {shown.map((ticket) => (
              <TableRow key={ticket.ticket}>
                <TableCell className="whitespace-nowrap">{ticket.ticket}</TableCell>
                <TableCell>
                  {ticket.score.unscored ? (
                    <span className="muted">unscored</span>
                  ) : (
                    `${ticket.score.size} · ${ticket.score.verifiable ? 'verifiable' : 'not verifiable'}`
                  )}
                </TableCell>
                <TableCell className="path">
                  {ticket.path.map((step, index) => (
                    <span key={step.attempt}>
                      {index > 0 && ' → '}
                      <Button type="button" variant="link" size="sm" className="h-auto p-0" onClick={() => onTier(step.rowName)}>
                        {step.rowName}
                      </Button>
                      {step.grade !== null && <span className="muted"> {step.grade}</span>}
                    </span>
                  ))}
                </TableCell>
                <TableCell className="whitespace-nowrap">{withWinner(ticket, (cost) => quota(cost.sevenDayPct))}</TableCell>
                <TableCell className="whitespace-nowrap">{withWinner(ticket, (cost) => usd(cost.deepseekUSD))}</TableCell>
                <TableCell className="whitespace-nowrap">{withWinner(ticket, (cost) => notional(cost.notionalCostUSD))}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </section>
  );
}

/** The Ticket's total, then the winning Attempt's part in brackets once one has won. */
function withWinner(ticket: TicketCostRow, part: (cost: Cost) => string): string {
  return ticket.winning === null ? part(ticket.cost) : `${part(ticket.cost)} (${part(ticket.winning.cost)})`;
}

function day(iso: string): string {
  return iso.slice(0, 10);
}
