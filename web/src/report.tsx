import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';

import { reportQuery, type Cost, type ReportModel, type TicketCostRow, type TierRow } from './api.ts';

/** The windows offered, in days; any other `?days=` is offered too while it is current. */
const WINDOWS = [7, 14, 30, 90];

const PLANNING_KINDS = ['grill', 'triage'] as const;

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
    <>
      <h2>
        Report: last {data.window.days} days ({day(data.window.from)} to {day(data.window.to)}) · Ladder v{data.ladderVersion}{' '}
        <select aria-label="Window" value={days} onChange={(event) => onDays(Number(event.target.value))}>
          {windows.map((option) => (
            <option key={option} value={option}>
              {option} days
            </option>
          ))}
        </select>
      </h2>
      <NeedsYou report={data} />
      <TierTable report={data} onTier={onTier} />
      <p className="muted">
        DeepSeek $ is money, priced at peak and off-peak rates; ~notional $ is Claude's own estimate, not money, and is never added to it.
      </p>
      <p>{graderLine(data)}</p>
      <p>{planningLine(data)}</p>
      <Tickets tickets={data.tickets} tier={tier} onTier={onTier} />
    </>
  );
}

function NeedsYou({ report }: { report: ReportModel }) {
  const { needsYou, disagreements, retroCandidates, ungraded } = report;
  if (needsYou.length === 0 && disagreements.length === 0 && retroCandidates.length === 0 && ungraded === 0) {
    return (
      <section>
        <h2>Needs you</h2>
        <p className="muted">Nothing.</p>
      </section>
    );
  }
  const where = (item: { attempt: string; ticket: string; tier: string | null }) => `${item.ticket} · ${item.tier ?? 'Off-Ladder'}`;
  return (
    <section className="needs-you">
      <h2>Needs you</h2>
      <ul>
        {needsYou.map((item) => (
          <li key={`${item.reason}-${item.attempt}`} data-needs={item.attempt}>
            {where(item)}{' '}
            {item.reason === 'unmarked' ? (
              <>
                <span className="muted">
                  {item.closedTab ? 'tab closed' : 'end menu skipped'} {day(item.endedAt)}
                </span>{' '}
                <Link to="/report" search={true} hash={`mark-${item.attempt}`}>
                  Mark
                </Link>
              </>
            ) : (
              <>
                <span className="muted">done {day(item.endedAt)}, no Review yet</span>{' '}
                <Link to="/report" search={true} hash={`review-${item.attempt}`}>
                  Review
                </Link>
              </>
            )}
          </li>
        ))}
        {disagreements.map((item) => (
          <li key={`disagree-${item.attempt}`} data-needs={item.attempt}>
            <details>
              <summary>
                {where(item)} · Grade v1 {item.grade}, grader {item.graderGrade}
              </summary>
              {item.graderReason}
            </details>
          </li>
        ))}
        {retroCandidates.map((item) => (
          <li key={`retro-${item.attempt}`} data-needs={item.attempt}>
            {where(item)} <span className="muted">retro candidate, environment Blame {item.inferred ? '(inferred)' : '(mine)'}</span>
            {item.graderReason !== null && <>: {item.graderReason}</>}
            <ul>
              {item.transcripts.map((path) => (
                <li key={path}>
                  <code>{path}</code>{' '}
                  <button type="button" className="link" aria-label={`Copy ${path}`} onClick={() => void navigator.clipboard?.writeText(path)}>
                    Copy
                  </button>
                </li>
              ))}
            </ul>
          </li>
        ))}
        {ungraded > 0 && (
          <li>
            {plural(ungraded, 'Attempt')} ungraded; run <code>cph grade</code>
          </li>
        )}
      </ul>
    </section>
  );
}

function TierTable({ report, onTier }: { report: ReportModel; onTier: (tier: string) => void }) {
  const columns = COUNT_COLUMNS.length + 5;
  const row = (tier: TierRow) => (
    <tr key={`${tier.name} ${tier.model ?? ''}`}>
      <td>
        <button type="button" className="link" onClick={() => onTier(tier.name)}>
          {tier.name}
        </button>
      </td>
      <td className="muted">{tier.model ?? '-'}</td>
      {COUNT_COLUMNS.map(([key]) => (
        <td key={key}>{String(tier[key])}</td>
      ))}
      <td>{quota(tier.sevenDayPct)}</td>
      <td>{usd(tier.deepseekUSD)}</td>
      <td>{notional(tier.notionalCostUSD)}</td>
    </tr>
  );
  return (
    <table className="tiers">
      <thead>
        <tr>
          <th>Tier</th>
          <th>Model</th>
          {COUNT_COLUMNS.map(([key, label]) => (
            <th key={key}>{label}</th>
          ))}
          <th>7d quota</th>
          <th>DeepSeek $</th>
          <th>~notional $</th>
        </tr>
      </thead>
      <tbody>{report.tiers.map(row)}</tbody>
      {report.offLadder.length > 0 && (
        <tbody className="off-ladder">
          <tr>
            <td colSpan={columns} className="muted">
              Off-Ladder
            </td>
          </tr>
          {report.offLadder.map(row)}
        </tbody>
      )}
    </table>
  );
}

/** Each Ticket's score, its way through the Tiers, and each cost part with the winner's in brackets. */
function Tickets({ tickets, tier, onTier }: { tickets: TicketCostRow[]; tier: string | null; onTier: (tier: string | null) => void }) {
  const shown = tier === null ? tickets : tickets.filter((ticket) => ticket.path.some((step) => step.tier === tier));
  return (
    <section>
      <h2>
        {tier === null ? 'Tickets' : `Tickets through ${tier}`}{' '}
        {tier !== null && (
          <button type="button" className="link" onClick={() => onTier(null)}>
            Show all
          </button>
        )}
      </h2>
      {shown.length === 0 ? (
        <p className="muted">No Tickets.</p>
      ) : (
        <table className="tickets">
          <thead>
            <tr>
              <th>Ticket</th>
              <th>Score</th>
              <th>Tiers</th>
              <th>7d quota</th>
              <th>DeepSeek $</th>
              <th>~notional $</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((ticket) => (
              <tr key={ticket.ticket}>
                <td>{ticket.ticket}</td>
                <td>
                  {ticket.score.unscored ? (
                    <span className="muted">unscored</span>
                  ) : (
                    `${ticket.score.size} · ${ticket.score.verifiable ? 'verifiable' : 'not verifiable'}`
                  )}
                </td>
                <td className="path">
                  {ticket.path.map((step, index) => (
                    <span key={step.attempt}>
                      {index > 0 && ' → '}
                      <button type="button" className="link" onClick={() => onTier(step.tier)}>
                        {step.tier}
                      </button>
                      {step.grade !== null && <span className="muted"> {step.grade}</span>}
                    </span>
                  ))}
                </td>
                <td>{withWinner(ticket, (cost) => quota(cost.sevenDayPct))}</td>
                <td>{withWinner(ticket, (cost) => usd(cost.deepseekUSD))}</td>
                <td>{withWinner(ticket, (cost) => notional(cost.notionalCostUSD))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

/** The Ticket's total, then the winning Attempt's part in brackets once one has won. */
function withWinner(ticket: TicketCostRow, part: (cost: Cost) => string): string {
  return ticket.winning === null ? part(ticket.cost) : `${part(ticket.cost)} (${part(ticket.winning.cost)})`;
}

function graderLine({ grader, priceTable }: ReportModel): string {
  const agreement =
    grader.agreementRate === null
      ? 'nothing to compare yet'
      : `agreed on ${grader.agreed} of ${grader.compared} (${Math.round(grader.agreementRate * 100)}%)`;
  return `Grader: ${agreement} · ${plural(grader.runs, 'run')} · 7d quota ${quota(grader.sevenDayPct)} · ${notional(grader.notionalCostUSD)} notional · price table v${priceTable.version} (checked ${priceTable.checkedOn})`;
}

function planningLine({ planning }: ReportModel): string {
  const kinds = PLANNING_KINDS.map((kind) => `${planning.byKind[kind]} ${kind}`).join(', ');
  return `Planning: ${plural(planning.sessions, 'session')} (${kinds}) · ${planning.tokens.toLocaleString('en-US')} tokens · 7d quota ${quota(planning.sevenDayPct)} · ${notional(planning.notionalCostUSD)} notional`;
}

const usd = (value: number): string => `$${value.toFixed(2)}`;
const notional = (value: number): string => `~$${value.toFixed(2)}`;
const quota = (pct: number | null): string => (pct === null ? '-' : `${pct.toFixed(1)}%`);

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function day(iso: string): string {
  return iso.slice(0, 10);
}
