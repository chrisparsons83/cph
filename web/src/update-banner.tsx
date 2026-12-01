import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';

import { versionQuery } from './api.ts';

const short = (sha: string): string => sha.slice(0, 7);

/**
 * Keeps an open page on the build `cph ui` is serving: once the server restarts on a new commit,
 * the page reloads itself. While an update is failing to build, one line says so.
 */
export function UpdateBanner({ reload = () => window.location.reload() }: { reload?: () => void }) {
  const { data } = useQuery(versionQuery);
  const loaded = useRef<string | null>(null);
  const version = data?.version ?? null;

  useEffect(() => {
    if (version === null) return;
    if (loaded.current === null) {
      loaded.current = version;
    } else if (loaded.current !== version) {
      reload();
    }
  }, [version]);

  const failed = data?.failedUpdate ?? null;
  if (failed === null) return null;
  return (
    <p role="status" className="danger text-sm">
      Update to <code>{short(failed.to)}</code> failed to build — still running <code>{short(failed.running)}</code>
    </p>
  );
}
