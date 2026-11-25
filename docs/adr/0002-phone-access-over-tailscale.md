# Phone access over Tailscale

`cph ui` binds `127.0.0.1` and refuses any other `Host`, so the Project board cannot be reached from a phone. We add an opt-in `--host` (loopback stays the default) that binds the server to a Tailscale address and widens the `Host` allowlist to the machine's tailnet name or `100.x` address; there is no app-level login, so the tailnet is the boundary.

## Considered Options

- **SSH tunnel** (`ssh -L`): no server change, but the phone needs an SSH client and a persistent tunnel, so it is not something to nudge work from on a walk.
- **LAN bind plus a token or basic auth**: exposes the server to whatever else shares the network and adds a credential to build and store. Rejected in favour of the tailnet as the boundary.
- **`tailscale serve` alone**: forwards the tailnet hostname as `Host`, which the current check rejects, so it still needs the allowlist widened.

## Consequences

- Any device on the tailnet can read every Project and perform every action: launch, end, escalate, mark and review. That is the same authority the human has, bounded by the tailnet's own access control.
- Loopback remains the default; opening the server is deliberate.
- POST actions are still refused unless they are JSON and their `Origin` matches `Host`, so a foreign page cannot drive the board through a tailnet browser.
- The allowlist needs the exact name the phone uses; a MagicDNS name and a raw `100.x` address both count.
