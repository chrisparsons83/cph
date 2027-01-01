# Mark store damage instead of truncating it

When the machine goes down mid-write, `events.jsonl` can end in NUL bytes or half a line. We leave those bytes where they are. The next append puts a `store.damaged` event after them, and a reader accepts a line that isn't valid JSON only when it is the final line or a `store.damaged` event directly follows it. Any other bad line still stops the read, since it means something other than a crash went wrong.

## Considered Options

- **Truncate the damage**, keeping the bytes in a side file. Rejected: it rewrites an append-only log, and several cph processes append at once, so what looks like damage may be an event another process is still writing.
- **Only add a newline before the next event.** Rejected: the damage would then sit mid-file with nothing to tell it from real corruption.

## Consequences

- The log can hold lines that are not JSON, so anything that reads it directly must apply the same rule.
- A marker shows roughly when events were lost, but not which ones.
- A marker can follow a valid line, when a process mistook another's unfinished write for damage. It means nothing there.
