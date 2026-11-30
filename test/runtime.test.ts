import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { NODE_FLOOR, unsupportedNodeMessage } from '../src/runtime.js';

describe('Node runtime floor', () => {
  // npm only warns about `engines`, so the start-up check in cli.ts is what
  // users on an old Node actually see. The two must never drift apart.
  it('matches engines.node in package.json', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    expect(pkg.engines.node).toBe(`>=${NODE_FLOOR}`);
  });

  it('allows the floor and newer', () => {
    expect(unsupportedNodeMessage(NODE_FLOOR)).toBeUndefined();
    expect(unsupportedNodeMessage('24.0.0')).toBeUndefined();
  });

  it('names the required and current versions when too old', () => {
    const msg = unsupportedNodeMessage('22.14.0');
    expect(msg).toContain(`Node ${NODE_FLOOR} or newer`);
    expect(msg).toContain('Node 22.14.0');
  });
});
