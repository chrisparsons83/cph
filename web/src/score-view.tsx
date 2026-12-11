import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';

import { scoreTicket, type BoardTicket, type Size } from './api.ts';
import { Button } from './components/ui/button.tsx';
import { NativeSelect } from './components/ui/native-select.tsx';
import { useInvalidateAfterAction } from './invalidate.ts';

export function SizeSelect({ value, onChange }: { value: Size | null; onChange: (value: Size | null) => void }) {
  return (
    <NativeSelect aria-label="Size" value={value?.toLowerCase() ?? ''} onChange={(event) => onChange((event.target.value.toUpperCase() || null) as Size | null)}>
      <option value="">Size?</option>
      <option value="s">S</option>
      <option value="m">M</option>
      <option value="l">L</option>
    </NativeSelect>
  );
}

export function VerifiableSelect({ value, onChange }: { value: boolean | null; onChange: (value: boolean | null) => void }) {
  return (
    <NativeSelect
      aria-label="Verifiable"
      value={value === null ? '' : value ? 'yes' : 'no'}
      onChange={(event) => onChange(event.target.value === '' ? null : event.target.value === 'yes')}
    >
      <option value="">Verifiable?</option>
      <option value="yes">verifiable</option>
      <option value="no">not verifiable</option>
    </NativeSelect>
  );
}

/**
 * Scores an Unscored merged Ticket by writing its issue's labels, starting from whichever it
 * already has. What its Attempts ran on is not touched.
 */
export function ScoreView({
  ticket,
  onCancel,
  onScored,
}: {
  ticket: Pick<BoardTicket, 'repo' | 'issue' | 'score'>;
  onCancel: () => void;
  onScored: () => void;
}) {
  const invalidate = useInvalidateAfterAction();
  const [size, setSize] = useState(ticket.score.size);
  const [verifiable, setVerifiable] = useState(ticket.score.verifiable);
  const save = useMutation({
    mutationFn: scoreTicket,
    onSuccess: () => {
      invalidate(ticket);
      onScored();
    },
  });
  return (
    <form
      className="panel"
      onSubmit={(event) => {
        event.preventDefault();
        if (size !== null && verifiable !== null) save.mutate({ repo: ticket.repo, issue: ticket.issue, size, verifiable });
      }}
    >
      <strong>Score #{ticket.issue}</strong>
      <SizeSelect value={size} onChange={setSize} />
      <VerifiableSelect value={verifiable} onChange={setVerifiable} />
      <Button type="submit" size="sm" aria-label="Save score" disabled={save.isPending || size === null || verifiable === null}>
        Save
      </Button>
      <Button type="button" variant="link" size="sm" onClick={onCancel}>
        Cancel
      </Button>
      {save.error && <span className="danger text-xs">{save.error.message}</span>}
    </form>
  );
}
