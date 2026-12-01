/**
 * What a supervised `cph ui` server knows about updates: the commit it was built from, and the
 * newer commit its supervisor last failed to build. The page polls it, reloading when the
 * version changes and showing a banner while an update is failing.
 */

/** Set by the supervisor on the server it runs; a `cph ui` that sees it serves instead of supervising. */
export const SUPERVISED_ENV = 'CPH_UI_SUPERVISED';
/** The commit the supervised server was built from. */
export const VERSION_ENV = 'CPH_UI_VERSION';

export interface FailedUpdate {
  /** The commit that failed to build or install. */
  to: string;
  /** The commit still being served. */
  running: string;
  message: string;
}

/** `GET /api/version` */
export interface VersionStatus {
  /** Null when no supervisor watches the checkout (`--dev`, a detached HEAD, not a git checkout). */
  version: string | null;
  failedUpdate: FailedUpdate | null;
}

/** What the supervisor and its server say to each other over the IPC channel. */
export type SupervisorMessage = { type: 'update-failed'; failed: FailedUpdate };
export type ServerMessage = { type: 'listening'; port: number; localUrl: string };

let status: VersionStatus = { version: null, failedUpdate: null };

/** `GET /api/version` */
export function versionStatus(): VersionStatus {
  return status;
}

/**
 * Takes the server's version from the supervisor's environment, then removes the markers so
 * nothing this server spawns (`cph grade`, launches) mistakes itself for a supervised server.
 */
export function adoptSupervision(env: NodeJS.ProcessEnv): boolean {
  const supervised = env[SUPERVISED_ENV] === '1';
  status = { version: supervised ? (env[VERSION_ENV] ?? null) : null, failedUpdate: null };
  delete env[SUPERVISED_ENV];
  delete env[VERSION_ENV];
  if (supervised) {
    process.on('message', (message: SupervisorMessage) => {
      if (message.type === 'update-failed') {
        status = { ...status, failedUpdate: message.failed };
      }
    });
    // The channel alone mustn't keep the server alive once it has closed.
    process.channel?.unref();
  }
  return supervised;
}

/** Tells the supervisor, if there is one, where the server is listening. */
export function reportListening(port: number, localUrl: string): void {
  const message: ServerMessage = { type: 'listening', port, localUrl };
  process.send?.(message);
}
