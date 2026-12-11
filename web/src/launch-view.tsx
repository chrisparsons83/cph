import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';

import {
  launch,
  pickQuery,
  type Harness,
  type PageLaunchResult,
  type RouteChoice,
  type Size,
} from './api.ts';
import { Button } from './components/ui/button.tsx';
import { Input } from './components/ui/input.tsx';
import { NativeSelect } from './components/ui/native-select.tsx';
import { useInvalidateAfterAction } from './invalidate.ts';
import { SizeSelect, VerifiableSelect } from './score-view.tsx';

const OFF_LADDER = 'off-ladder';

/**
 * Before an Implement launch: asks for any missing score, shows the Router's pick and takes an
 * Override, either another Tier or an Off-Ladder Route.
 */
export function LaunchView({
  repo,
  issue,
  onCancel,
  onLaunched,
}: {
  repo: string;
  issue: number;
  onCancel: () => void;
  onLaunched: (result: PageLaunchResult) => void;
}) {
  const invalidate = useInvalidateAfterAction();
  const [size, setSize] = useState<Size | null>(null);
  const [verifiable, setVerifiable] = useState<boolean | null>(null);
  /** null follows the Router's pick as it changes. */
  const [overrideTier, setOverrideTier] = useState<string | null>(null);
  const [offLadderRoute, setOffLadderRoute] = useState<RouteChoice | null>(null);
  const { data, error } = useQuery({ ...pickQuery(repo, issue, size, verifiable), placeholderData: keepPreviousData });
  const start = useMutation({
    mutationFn: launch,
    onSuccess: (result) => {
      invalidate({ repo, issue });
      onLaunched(result);
    },
  });

  if (error) return <p className="danger">{error.message}</p>;
  if (data === undefined) return <p className="muted">Asking the Router…</p>;

  const selected = overrideTier ?? data.defaultTier.name;
  const route = offLadderRoute ?? data.defaultTier.route;
  return (
    <form
      className="panel"
      onSubmit={(event) => {
        event.preventDefault();
        start.mutate({
          repo,
          issue,
          kind: 'implement',
          size,
          verifiable,
          tier: selected === OFF_LADDER || selected === data.defaultTier.name ? null : selected,
          route: selected === OFF_LADDER ? route : null,
        });
      }}
    >
      <strong>
        Implement #{issue}
      </strong>
      {data.missing.size && <SizeSelect value={size} onChange={setSize} />}
      {data.missing.verifiable && <VerifiableSelect value={verifiable} onChange={setVerifiable} />}
      <span>
        Starts on {data.defaultTier.name}
        {data.score.unscored && <span className="muted"> (unscored)</span>}
      </span>
      {data.headroom && (
        <span className={data.headroom.hint ? undefined : 'muted'}>
          {data.headroom.hint ? <strong>{data.headroom.summary}</strong> : data.headroom.summary}
        </span>
      )}
      <NativeSelect
        aria-label="Route"
        value={selected}
        onChange={(event) => {
          const value = event.target.value;
          setOverrideTier(value === data.defaultTier.name ? null : value);
          if (value === OFF_LADDER && offLadderRoute === null) setOffLadderRoute(data.defaultTier.route);
        }}
      >
        {data.ladder.map((tier) => (
          <option key={tier.name} value={tier.name}>
            {tier.name}
          </option>
        ))}
        <option value={OFF_LADDER}>Off-Ladder…</option>
      </NativeSelect>
      {selected === OFF_LADDER && (
        <>
          <NativeSelect
            aria-label="Harness"
            value={route.harness}
            onChange={(event) => {
              const harness = event.target.value as Harness;
              const efforts = data.efforts[harness];
              const effort = efforts.includes(route.effort) ? route.effort : (efforts[0] ?? route.effort);
              setOffLadderRoute({ ...route, harness, effort });
            }}
          >
            {Object.keys(data.efforts).map((harness) => (
              <option key={harness} value={harness}>
                {harness}
              </option>
            ))}
          </NativeSelect>
          <Input aria-label="Model" value={route.model} onChange={(event) => setOffLadderRoute({ ...route, model: event.target.value })} />
          <NativeSelect
            aria-label="Effort"
            value={route.effort}
            onChange={(event) => setOffLadderRoute({ ...route, effort: event.target.value as RouteChoice['effort'] })}
          >
            {data.efforts[route.harness].map((effort) => (
              <option key={effort} value={effort}>
                {effort}
              </option>
            ))}
          </NativeSelect>
        </>
      )}
      <Button type="submit" size="sm" aria-label="Launch" disabled={start.isPending}>
        {start.isPending ? 'Launching…' : 'Launch'}
      </Button>
      <Button type="button" variant="link" size="sm" onClick={onCancel}>
        Cancel
      </Button>
      {start.error && <span className="danger text-xs">{start.error.message}</span>}
    </form>
  );
}
