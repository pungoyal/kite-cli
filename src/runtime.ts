/**
 * The minimum supported Node version, mirrored from `engines` in package.json
 * (a test keeps the two in step).
 *
 * `cli.ts` checks it before loading anything else. Below the floor a
 * dependency can throw while modules are still loading (undici 8.12+ does on
 * Node < 22.15), so the user would get a stack trace instead of a reason, and
 * `kite doctor` would never get the chance to run. npm only warns about
 * `engines`, so an install on an old Node succeeds and fails here.
 *
 * Keep this module free of imports: it must load on any Node version.
 */
export const NODE_FLOOR = '22.19.0';

/** True when `current` is at or above `floor`. Both are plain `x.y.z` strings. */
export function meetsFloor(current: string, floor: string): boolean {
  const c = current.split('.').map((n) => Number.parseInt(n, 10));
  const f = floor.split('.').map((n) => Number.parseInt(n, 10));
  for (let i = 0; i < 3; i++) {
    const a = c[i] ?? 0;
    const b = f[i] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

/** The message to show when `current` is below the floor, or undefined when it is fine. */
export function unsupportedNodeMessage(current: string): string | undefined {
  if (meetsFloor(current, NODE_FLOOR)) return undefined;
  return (
    `kite needs Node ${NODE_FLOOR} or newer, but this is Node ${current}.\n` +
    'Upgrade Node (https://nodejs.org/en/download), then run the command again.'
  );
}
