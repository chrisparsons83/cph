import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';

import {
  endAttempt,
  escalateAttempt,
  launchReview,
  markAttempt,
  resumeWork,
  reviewPickQuery,
  type AttemptRow,
  type Blame,
  type EndReason,
  type PageResumeRequest,
  type PageReviewResult,
} from './api.ts';
import { Button } from './components/ui/button.tsx';
import { Input } from './components/ui/input.tsx';
import { NativeSelect } from './components/ui/native-select.tsx';
import type { MenuAction } from './components/ui/split-button.tsx';
import { useInvalidateAfterAction, type TouchedTicket } from './invalidate.ts';

/** The action whose form is open under an Attempt. */
export type Panel = 'review' | 'abandon' | 'escalate' | 'mark';

/**
 * Which of an Attempt's forms is open, in a list row or on a board card, and the two actions that
 * need no form: Done, which ends the Attempt at once, and Resume. Opening or closing a form, or
 * choosing one of those, replaces the page's message about the last action.
 */
export function useAttemptPanel(onMessage: (message: string | null) => void, initial: Panel | null = null) {
  const invalidate = useInvalidateAfterAction();
  const [panel, setPanel] = useState<Panel | null>(initial);
  const end = useMutation({ mutationFn: endAttempt, onSuccess: () => invalidate() });
  const reopen = useMutation({
    mutationFn: resumeWork,
    onSuccess: (result) => {
      invalidate();
      onMessage(`Resuming ${result.id}. Opening in Orca…`);
    },
  });
  return {
    panel,
    setPanel,
    /** Why the last Done or Resume failed, shown where the Attempt's forms open. */
    actionError: end.error ?? reopen.error,
    done(attempt: string) {
      onMessage(null);
      reopen.reset();
      setPanel(null);
      end.mutate({ attempt, reason: 'done' });
    },
    resume(request: PageResumeRequest) {
      onMessage(null);
      end.reset();
      setPanel(null);
      reopen.mutate(request);
    },
    open(next: Panel) {
      onMessage(null);
      end.reset();
      reopen.reset();
      setPanel(panel === next ? null : next);
    },
    close(message: string | null = null) {
      setPanel(null);
      onMessage(message);
    },
  };
}

/** The Review action on an Attempt, disabled with the reason while it can't be reviewed. */
export function reviewAction({ available, reason }: AttemptRow['review'], open: (panel: Panel) => void): MenuAction {
  return { label: 'Review', onSelect: () => open('review'), disabled: !available, title: reason ?? undefined };
}

/** Resume for an Attempt or a Review, or null while it can't be resumed. */
export function resumeAction(
  family: PageResumeRequest['family'],
  work: { id: string | null; resume: AttemptRow['resume'] | null } | null,
  resume: (request: PageResumeRequest) => void,
  label = 'Resume',
): Pick<MenuAction, 'label' | 'onSelect'> | null {
  const id = work?.id ?? null;
  return id !== null && work?.resume?.available === true ? { label, onSelect: () => resume({ family, id }) } : null;
}

/** Done, Escalate (disabled with the refusal when it can't) and Abandon: how an in-flight Attempt ends. */
export function endActions(
  { id, escalation }: Pick<AttemptRow, 'id' | 'escalation'>,
  open: (panel: Panel) => void,
  done: (attempt: string) => void,
): MenuAction[] {
  const refused = escalation?.refused ?? null;
  return [
    { label: 'Done', onSelect: () => done(id) },
    { label: 'Escalate', onSelect: () => open('escalate'), disabled: refused !== null, title: refused ?? undefined },
    { label: 'Abandon', onSelect: () => open('abandon'), destructive: true },
  ];
}

/** The open form for an Attempt, if any, or why Done or Resume failed: the same wherever the Attempt is acted on. */
export function AttemptPanel({
  attempt,
  panel,
  onClose,
  actionError = null,
}: {
  attempt: AttemptRow;
  panel: Panel | null;
  onClose: (message?: string) => void;
  actionError?: Error | null;
}) {
  switch (panel) {
    case null:
      return actionError === null ? null : <p className="danger text-xs">{actionError.message}</p>;
    case 'review':
      return <ReviewView attempt={attempt} onCancel={() => onClose()} onLaunched={(result) => onClose(`Review of ${result.attempt} on ${result.tier}. Opening in Orca…`)} />;
    case 'abandon':
      return <AbandonView attempt={attempt} onCancel={() => onClose()} onEnded={() => onClose()} />;
    case 'escalate':
      return <EscalateView attempt={attempt} onCancel={() => onClose()} onEscalated={(toTier) => onClose(`Escalated to ${toTier}. Opening in Orca…`)} />;
    case 'mark':
      return <MarkView attempt={attempt} onCancel={() => onClose()} onMarked={() => onClose()} />;
  }
}

const BLAMES: Blame[] = ['route', 'spec', 'environment'];
const END_REASONS: EndReason[] = ['done', 'escalated', 'abandoned'];

function BlameSelect({ value, onChange }: { value: Blame | null; onChange: (value: Blame | null) => void }) {
  return (
    <NativeSelect aria-label="Blame" value={value ?? ''} onChange={(event) => onChange((event.target.value || null) as Blame | null)}>
      <option value="">Blame?</option>
      {BLAMES.map((blame) => (
        <option key={blame} value={blame}>
          {blame}
        </option>
      ))}
    </NativeSelect>
  );
}

/** The Ticket an Attempt belongs to, as far as its row knows it. */
function touchedBy(attempt: { ticket: string; issue: number | null }): TouchedTicket {
  // `ticket` is `owner/repo#N`.
  return { repo: attempt.ticket.replace(/#\d+$/, ''), issue: attempt.issue };
}

/** Abandon, with the optional Blame the end menu asks. */
function AbandonView({ attempt, onCancel, onEnded }: { attempt: AttemptRow; onCancel: () => void; onEnded: () => void }) {
  const invalidate = useInvalidateAfterAction();
  const [blame, setBlame] = useState<Blame | null>(null);
  const end = useMutation({
    mutationFn: endAttempt,
    onSuccess: () => {
      invalidate(touchedBy(attempt));
      onEnded();
    },
  });
  return (
    <form
      className="panel"
      onSubmit={(event) => {
        event.preventDefault();
        end.mutate({ attempt: attempt.id, reason: 'abandoned', blame });
      }}
    >
      <BlameSelect value={blame} onChange={setBlame} />
      <Button type="submit" size="sm" aria-label="End as abandoned" disabled={end.isPending}>
        Abandon
      </Button>
      <Button type="button" variant="link" size="sm" onClick={onCancel}>
        Cancel
      </Button>
      {end.error && <span className="danger text-xs">{end.error.message}</span>}
    </form>
  );
}

/** Escalate to the next rung or a chosen higher Tier, with an optional note; the refusal if there is none. */
function EscalateView({ attempt, onCancel, onEscalated }: { attempt: AttemptRow; onCancel: () => void; onEscalated: (toTier: string) => void }) {
  const invalidate = useInvalidateAfterAction();
  const tiers = attempt.escalation?.tiers ?? [];
  const [to, setTo] = useState(tiers[0] ?? '');
  const [note, setNote] = useState('');
  const escalate = useMutation({
    mutationFn: escalateAttempt,
    onSuccess: (result) => {
      invalidate(touchedBy(attempt));
      onEscalated(result.toTier);
    },
  });
  const refused = attempt.escalation?.refused ?? (tiers.length === 0 ? 'there is no higher Tier to escalate to' : null);
  if (refused !== null) {
    return (
      <p className="panel">
        <span className="danger text-xs">{refused}</span>
        <Button type="button" variant="link" size="sm" onClick={onCancel}>
          Close
        </Button>
      </p>
    );
  }
  return (
    <form
      className="panel"
      onSubmit={(event) => {
        event.preventDefault();
        escalate.mutate({ attempt: attempt.id, to: to === tiers[0] ? null : to, note: note.trim() === '' ? null : note });
      }}
    >
      <NativeSelect aria-label="Escalate to" value={to} onChange={(event) => setTo(event.target.value)}>
        {tiers.map((tier) => (
          <option key={tier} value={tier}>
            {tier}
          </option>
        ))}
      </NativeSelect>
      <Input aria-label="Note for the next Attempt" placeholder="Note (optional)" value={note} onChange={(event) => setNote(event.target.value)} />
      <Button type="submit" size="sm" aria-label="Escalate now" disabled={escalate.isPending}>
        {escalate.isPending ? 'Launching…' : 'Escalate'}
      </Button>
      <Button type="button" variant="link" size="sm" onClick={onCancel}>
        Cancel
      </Button>
      {escalate.error && <span className="danger text-xs">{escalate.error.message}</span>}
    </form>
  );
}

/** Corrects an Attempt's end. Starts from what is recorded and sends only the fields changed. */
function MarkView({ attempt, onCancel, onMarked }: { attempt: AttemptRow; onCancel: () => void; onMarked: () => void }) {
  const invalidate = useInvalidateAfterAction();
  const [endReason, setEndReason] = useState<EndReason | null>(attempt.endReason);
  const [blame, setBlame] = useState<Blame | null>(attempt.blame);
  const [note, setNote] = useState(attempt.note ?? '');
  const mark = useMutation({
    mutationFn: markAttempt,
    onSuccess: () => {
      invalidate(touchedBy(attempt));
      onMarked();
    },
  });
  const changes = {
    ...(endReason !== attempt.endReason && endReason !== null ? { endReason } : {}),
    ...(blame !== attempt.blame && blame !== null ? { blame } : {}),
    ...(note.trim() !== (attempt.note ?? '') && note.trim() !== '' ? { note: note.trim() } : {}),
  };
  return (
    <form
      className="panel"
      onSubmit={(event) => {
        event.preventDefault();
        mark.mutate({ attempt: attempt.id, ...changes });
      }}
    >
      <NativeSelect aria-label="End reason" value={endReason ?? ''} onChange={(event) => setEndReason((event.target.value || null) as EndReason | null)}>
        <option value="">End reason?</option>
        {END_REASONS.map((reason) => (
          <option key={reason} value={reason}>
            {reason}
          </option>
        ))}
      </NativeSelect>
      <BlameSelect value={blame} onChange={setBlame} />
      <Input aria-label="Note" placeholder="Note" value={note} onChange={(event) => setNote(event.target.value)} />
      <Button type="submit" size="sm" aria-label="Save mark" disabled={mark.isPending || Object.keys(changes).length === 0}>
        Save
      </Button>
      <Button type="button" variant="link" size="sm" onClick={onCancel}>
        Cancel
      </Button>
      {mark.error && <span className="danger text-xs">{mark.error.message}</span>}
    </form>
  );
}

/** What a Review needs from its Attempt: it names the Attempt and the Ticket the Review opens on. */
export interface ReviewTarget {
  id: string;
  ticket: string;
  issue: number | null;
  /** A Review on an Attempt still in flight ends that Attempt as done first. */
  inFlight?: boolean;
}

/** Before a Review launch: shows the Router's Review pick and takes an Override Tier. */
export function ReviewView({
  attempt,
  onCancel,
  onLaunched,
}: {
  attempt: ReviewTarget;
  onCancel: () => void;
  onLaunched: (result: PageReviewResult) => void;
}) {
  const invalidate = useInvalidateAfterAction();
  const [overrideTier, setOverrideTier] = useState<string | null>(null);
  const { data, error } = useQuery(reviewPickQuery(attempt.id));
  const start = useMutation({
    mutationFn: launchReview,
    onSuccess: (result) => {
      invalidate(touchedBy(attempt));
      onLaunched(result);
    },
  });

  if (error) return <p className="danger">{error.message}</p>;
  if (data === undefined) return <p className="muted">Asking the Router…</p>;

  const selected = overrideTier ?? data.pick.name;
  return (
    <form
      className="panel"
      onSubmit={(event) => {
        event.preventDefault();
        start.mutate({ attempt: attempt.id, tier: selected === data.pick.name ? null : selected });
      }}
    >
      <strong>Review {attempt.issue === null ? attempt.ticket : `#${attempt.issue}`}</strong>
      {attempt.inFlight === true && <span className="muted text-xs">Ends Attempt {attempt.id} as done</span>}
      <span>
        Router picks {data.pick.name}
        {data.score.unscored && <span className="muted"> (unscored)</span>}
      </span>
      <NativeSelect aria-label="Review Tier" value={selected} onChange={(event) => setOverrideTier(event.target.value === data.pick.name ? null : event.target.value)}>
        {data.ladder.map((tier) => (
          <option key={tier.name} value={tier.name}>
            {tier.name}
          </option>
        ))}
      </NativeSelect>
      <Button type="submit" size="sm" aria-label="Launch Review" disabled={start.isPending}>
        {start.isPending ? 'Launching…' : 'Launch'}
      </Button>
      <Button type="button" variant="link" size="sm" onClick={onCancel}>
        Cancel
      </Button>
      {start.error && <span className="danger text-xs">{start.error.message}</span>}
    </form>
  );
}

