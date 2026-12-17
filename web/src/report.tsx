import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState, type ReactNode } from 'react';

import { DOLLARS_NOTE, graderText, notional, planningText, QUOTA_LABEL, quotaCell as quota, retrosText, usd, walkthroughsText } from '../../src/report-format.ts';
import { plural } from '../../src/text.ts';
import { ReviewView } from './attempt-forms.tsx';
import { Button, buttonVariants } from './components/ui/button.tsx';
import { InfoTip } from './components/ui/info-tip.tsx';
import { NativeSelect } from './components/ui/native-select.tsx';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from './components/ui/table.tsx';
import { DisagreementLine, GradeLine, NeedLine, RetroLine, useGrading } from './needs-lines.tsx';
import { GRADE_TEXT, GradeText } from './ticket-parts.tsx';
import { reportQuery, type Cost, type MapCostRow, type ReportModel, type TicketCostRow, type TierRow } from './api.ts';

/** A Grade column's header, in the Grade's own colour; the other columns keep theirs. */
function gradeHeader(key: keyof TierRow): string | undefined {
  return key === 'clean' || key === 'assisted' || key === 'failed' ? GRADE_TEXT[key] : undefined;
}

/** The windows offered, in days; any other `?days=` is offered too while it is current. */
const WINDOWS = [7, 14, 30, 90];

/** The Tier table's columns after the counts: one per cost part. */
const COST_COLUMNS = [QUOTA_LABEL, 'DeepSeek $', '~notional $'];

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
  if (error) return <p className="danger">{error.message}</p>;
  if (data === undefined) return <p className="muted">Collecting…</p>;

  const windows = WINDOWS.includes(days) ? WINDOWS : [...WINDOWS, days].sort((a, b) => a - b);
  const quotaMeasured = [...data.tiers, ...data.offLadder].reduce((sum, row) => sum + row.sevenDayMeasured, 0);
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
        {quotaMeasured === 0 && (
          <p className="muted">
            No quota figure could be made for this window&rsquo;s Attempts, so <strong>{QUOTA_LABEL}</strong> is blank. Set{' '}
            <code>cph statusline</code> as Claude Code&rsquo;s status-line command to record the samples it needs.
          </p>
        )}
        <p>{graderText(data.grader, data.priceTable)}</p>
        <p>{planningText(data.planning)}</p>
        <p>{retrosText(data.retros)}</p>
        <p>{walkthroughsText(data.walkthroughs)}</p>
      </div>
      <Tickets tickets={data.tickets} tier={tier} onTier={onTier} />
      <Maps maps={data.maps} />
    </div>
  );
}

/** One Attempt's card in Needs you: a line for each thing it needs. */
interface NeedsCard {
  attempt: string;
  ticket: string;
  tier: string | null;
  lines: ReactNode[];
}

/** The report's Needs you lists, gathered by Attempt in the order each Attempt first appears. */
function needsCards({ needsYou, disagreements, retroCandidates }: ReportModel): NeedsCard[] {
  const cards = new Map<string, NeedsCard>();
  const add = ({ attempt, ticket, tier }: Omit<NeedsCard, 'lines'>, line: ReactNode) => {
    const card = cards.get(attempt) ?? { attempt, ticket, tier, lines: [] };
    card.lines.push(line);
    cards.set(attempt, card);
  };
  for (const item of needsYou) {
    add(
      item,
      item.reason === 'unmarked' ? (
        <NeedLine
          key={item.reason}
          reason={item.reason}
          text={
            <span className="muted">
              {item.closedTab ? 'tab closed' : 'end menu skipped'} {day(item.endedAt)}
            </span>
          }
        >
          <Link to="/recent" hash={`mark-${item.attempt}`} className={buttonVariants({ size: 'sm' })}>
            Mark
          </Link>
        </NeedLine>
      ) : (
        <ReviewLine key={item.reason} attempt={item.attempt} ticket={item.ticket} endedAt={item.endedAt} />
      ),
    );
  }
  for (const item of disagreements) {
    add(item, <DisagreementLine key={`disagreement-${item.run}`} attempt={item.attempt} disagreement={item} />);
  }
  for (const item of retroCandidates) {
    add(item, <RetroLine key="retro" attempt={item.attempt} retro={item} />);
  }
  return [...cards.values()];
}

function NeedsYou({ report }: { report: ReportModel }) {
  const grading = useGrading();
  const cards = needsCards(report);
  const { ungraded } = report;
  // A run still going keeps its row, even once nothing is left waiting for it.
  const showGrading = ungraded > 0 || grading.running !== null;
  if (cards.length === 0 && !showGrading) {
    return (
      <section className="space-y-2">
        <h2>Needs you</h2>
        <p className="muted">Nothing.</p>
      </section>
    );
  }
  return (
    <section className="needs-you space-y-2">
      <h2>Needs you</h2>
      <ul className="space-y-1.5 text-sm">
        {cards.map((card) => (
          <li key={card.attempt} data-needs={card.attempt} className="card-row space-y-2">
            <div className="flex flex-wrap items-center gap-x-3">
              <span className="font-medium">
                {card.ticket} · {card.tier ?? 'Off-Ladder'}
              </span>{' '}
              <TicketLink ticket={card.ticket} />
            </div>
            {card.lines}
          </li>
        ))}
        {showGrading && (
          <li className="card-row">
            <GradeLine grading={grading} text={`${plural(ungraded, 'Attempt')} ungraded`} />
          </li>
        )}
      </ul>
    </section>
  );
}

/**
 * Starts this Attempt's Review from the report itself: the same form Recent opens, without
 * leaving the page that said the Review was needed.
 */
function ReviewLine({ attempt, ticket, endedAt }: { attempt: string; ticket: string; endedAt: string }) {
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  return (
    <NeedLine reason="review" text={<span className="muted">done {day(endedAt)}, no Review yet</span>}>
      {!open && (
        <Button
          type="button"
          size="sm"
          onClick={() => {
            setMessage(null);
            setOpen(true);
          }}
        >
          Review
        </Button>
      )}
      {open && (
        <ReviewView
          attempt={{ id: attempt, ticket, issue: issueOf(ticket) }}
          onCancel={() => setOpen(false)}
          onLaunched={(result) => {
            setOpen(false);
            setMessage(`Review on ${result.tier}. Opening in Orca…`);
          }}
        />
      )}
      {message !== null && <span className="muted text-xs">{message}</span>}
    </NeedLine>
  );
}

/** A plain link to the Ticket's detail page, where every action on its history lives. */
function TicketLink({ ticket }: { ticket: string }) {
  const target = /^([^/]+)\/([^#]+)#(\d+)$/.exec(ticket);
  if (target === null) {
    return null;
  }
  return (
    <Link to="/projects/$owner/$repo/tickets/$number" params={{ owner: target[1]!, repo: target[2]!, number: target[3]! }} className="text-xs">
      Open ticket
    </Link>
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
      <TableCell className="muted">{tier.model ?? '-'}</TableCell>
      {COUNT_COLUMNS.map(([key]) => (
        <TableCell key={key}>
          {String(tier[key])}
        </TableCell>
      ))}
      <TableCell>{quota(tier.sevenDayPct)}</TableCell>
      <TableCell>{usd(tier.deepseekUSD)}</TableCell>
      <TableCell>{notional(tier.notionalCostUSD)}</TableCell>
    </TableRow>
  );
  return (
    <Table className="tiers">
      <TableHeader>
        <TableRow>
          <TableHead>Tier</TableHead>
          <TableHead>Model</TableHead>
          {COUNT_COLUMNS.map(([key, label]) => (
            <TableHead key={key} className={gradeHeader(key)}>
              {label}
            </TableHead>
          ))}
          {COST_COLUMNS.map((label) => (
            <TableHead key={label}>
              {label === '~notional $' ? (
                <span className="inline-flex items-center gap-1">
                  {label}
                  <NotionalInfo />
                </span>
              ) : label === QUOTA_LABEL ? (
                <span className="inline-flex items-center gap-1">
                  {label}
                  <QuotaInfo />
                </span>
              ) : (
                label
              )}
            </TableHead>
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

/**
 * Each Ticket's score, its way through the Tiers, and its total cost with the same figures part by
 * part. The winning Attempt is kept beside them, still Attempt-only.
 */
function Tickets({ tickets, tier, onTier }: { tickets: TicketCostRow[]; tier: string | null; onTier: (tier: string | null) => void }) {
  const shown = tier === null ? tickets : tickets.filter((ticket) => ticket.path.some((step) => step.rowName === tier));
  return (
    <section className="space-y-2">
      <h2 className="flex flex-wrap items-center gap-2">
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
              <TableHead>
                <span className="inline-flex items-center gap-1">
                  {QUOTA_LABEL}
                  <QuotaInfo />
                </span>
              </TableHead>
              <TableHead>DeepSeek $</TableHead>
              <TableHead>
                <span className="inline-flex items-center gap-1">
                  ~notional $
                  <NotionalInfo />
                </span>
              </TableHead>
              <TableHead>Planning</TableHead>
              <TableHead>Attempts</TableHead>
              <TableHead>Reviews</TableHead>
              <TableHead>Winner</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {shown.map((ticket) => (
              <TableRow key={ticket.ticket}>
                <TableCell className="min-w-52 max-w-80 whitespace-normal">
                  <span className="block font-medium">{ticket.ticket}</span>
                  {ticket.title !== null && (
                    <span className="muted block text-xs" title={ticket.title}>
                      {ticket.title}
                    </span>
                  )}
                </TableCell>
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
                      {step.grade !== null && (
                        <>
                          {' '}
                          <GradeText grade={step.grade} />
                        </>
                      )}
                    </span>
                  ))}
                </TableCell>
                <TableCell
                  title={
                    ticket.cost.sevenDayMeasured === 0
                      ? 'No quota figure could be made for this Ticket’s parts, so the dash is missing data, not zero.'
                      : undefined
                  }
                >
                  {quota(ticket.cost.sevenDayPct)}
                </TableCell>
                <TableCell>{usd(ticket.cost.deepseekUSD)}</TableCell>
                <TableCell>{notional(ticket.cost.notionalCostUSD)}</TableCell>
                <TableCell>{costText(ticket.parts.planning)}</TableCell>
                <TableCell>{costText(ticket.parts.attempts)}</TableCell>
                <TableCell>{costText(ticket.parts.reviews)}</TableCell>
                <TableCell>
                  {ticket.winning === null ? (
                    <span className="muted">-</span>
                  ) : (
                    <>
                      <span>{ticket.winning.rowName}</span>
                      <span className="muted block text-xs">{costText(ticket.winning.cost)}</span>
                    </>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </section>
  );
}

/** Each Wayfinder map's Planning cost, one row per map with a session in the window. */
function Maps({ maps }: { maps: MapCostRow[] }) {
  if (maps.length === 0) return null;
  return (
    <section className="space-y-2">
      <h2>Map cost</h2>
      <p className="muted text-sm">
        Each Wayfinder map with a Planning session in the window, over all its Planning sessions. It is never part of a
        Ticket&rsquo;s cost.
      </p>
      <Table className="maps">
        <TableHeader>
          <TableRow>
            <TableHead>Map</TableHead>
            <TableHead>Title</TableHead>
            <TableHead>Sessions</TableHead>
            <TableHead>
              <span className="inline-flex items-center gap-1">
                {QUOTA_LABEL}
                <QuotaInfo />
              </span>
            </TableHead>
            <TableHead>DeepSeek $</TableHead>
            <TableHead>
              <span className="inline-flex items-center gap-1">
                ~notional $
                <NotionalInfo />
              </span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {maps.map((row) => (
            <TableRow key={row.map}>
              <TableCell className="font-medium">{row.map}</TableCell>
              <TableCell className="min-w-40 max-w-80 whitespace-normal">{row.title ?? '-'}</TableCell>
              <TableCell>{row.sessions}</TableCell>
              <TableCell>{quota(row.cost.sevenDayPct)}</TableCell>
              <TableCell>{usd(row.cost.deepseekUSD)}</TableCell>
              <TableCell>{notional(row.cost.notionalCostUSD)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </section>
  );
}

/** One cost's three parts, in the order the columns give them. */
function costText(cost: Cost): string {
  return `${quota(cost.sevenDayPct)} · ${usd(cost.deepseekUSD)} · ${notional(cost.notionalCostUSD)}`;
}

/** What the quota column holds, and what a dash in it means: no quota figure could be made. */
function QuotaInfo() {
  return (
    <InfoTip label={`About ${QUOTA_LABEL}`}>
      <strong className="block">{QUOTA_LABEL}</strong>
      <span className="muted">
        Quota points of Claude&rsquo;s 7-day subscription quota the work used, estimated from its notional cost and{' '}
        <code>cph statusline</code> samples, or measured in whole points where no estimate can be made. A dash means no
        quota figure could be made: the data is missing, not zero.
      </span>
    </InfoTip>
  );
}

/** What the notional column means, beside its heading in both cost tables. */
function NotionalInfo() {
  return (
    <InfoTip label="About ~notional $">
      <strong className="block">~notional $</strong>
      <span className="muted">
        Claude Code&rsquo;s own estimate of what this usage would cost at API prices. It is a size measure, not money, and is
        never added to DeepSeek $.
      </span>
    </InfoTip>
  );
}

function day(iso: string): string {
  return iso.slice(0, 10);
}

/** The issue number a Ticket key ends with, or null when the key is not `owner/repo#N`. */
function issueOf(ticket: string): number | null {
  const match = /#(\d+)$/.exec(ticket);
  return match === null ? null : Number(match[1]);
}
