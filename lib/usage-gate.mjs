// [fork] Usage polling gate (2026-12-06). Pure function, no I/O.
// Each poll spawns the member CLIs (lib/usage.mjs), so skip it while the room is
// off and no browser is watching. A browser that connects to stale data, or the
// room turning on, makes the next check poll again.
export function usagePollDue({ now, running, viewers, polling, lastPoll, pollSec, idleSec }) {
  if (polling) return false;
  if (!running && viewers === 0) return false;
  return now - lastPoll >= (running ? pollSec : idleSec) * 1000;
}
