#!/usr/bin/env node
import module from 'node:module';
import { unsupportedNodeMessage } from './runtime.js';

// Node's on-disk compile cache. Cheap to enable and a measurable win on
// startup, which matters for a CLI people run in loops and shell prompts.
module.enableCompileCache?.();

// Checked before run.js loads, because loading it on an unsupported Node can
// throw from inside a dependency (see runtime.ts).
const unsupported = unsupportedNodeMessage(process.versions.node);
if (unsupported) {
  process.stderr.write(`${unsupported}\n`);
  process.exitCode = 1;
} else {
  const { run } = await import('./run.js');
  process.exitCode = await run();
}
