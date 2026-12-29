# 0006: Change a limit through the stream

Status: accepted, 2026-12-29

## Context

A provider raises a rate, a build server gets slower, or a limit was set too low. Restarting every worker with another number takes a while, and in that time some would work with the old number and some with the new one.

## Decision

1. **One call writes the new size to the `limits` stream.** Every worker reads the change at the same place between the same lines, so all still agree on who is next.
2. **The change stays until the next one.** The numbers given to `createSwarm()` count only for a limit that nobody has used before. A worker that starts with another number says so.
3. **Whatever has a place keeps it.** After a limit was lowered, nobody gets a place until enough of them are free.
4. **Calls that wait for their start get a new one.** Otherwise a rate that was far too low would hold them up for a long time after it was corrected.
5. **A limit for tasks stays one for tasks.** The same holds for calls. A mix could block all workers (0005).

## Alternatives

- **The newest worker's numbers count.** During an update, old and new workers would then change the limit back and forth each time one restarts.
- **Reading the limits from a place of the application's own.** Workers would see a change at different times, and would disagree about who is next.

## Consequences

- To change a number for good, change it in the code and call `setLimits()` once. Without the call the new number has no effect, and without the new number each worker that starts reports the difference.
- A lower limit does not stop work that has begun.
