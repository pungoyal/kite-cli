import { open, readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { Context } from '../context.js';
import { getSecret, keyringAvailable } from '../core/credentials.js';
import { ExitCode } from '../core/errors.js';
import { isStale } from '../core/instruments.js';
import { configFile, credentialsFile, instrumentsCacheFile, sessionFile } from '../core/paths.js';
import { isExpired, timeUntilExpiry } from '../core/session.js';
import { renderKeyValue } from '../output/table.js';
import { meetsFloor, NODE_FLOOR } from '../runtime.js';
import { examples } from './examples.js';
import type { CommandFactory } from './types.js';

/**
 * `kite doctor` — an offline health check.
 *
 * Everything here is local: file permissions, keyring reachability, stored
 * credentials, cached session expiry, callback-port availability, and the Node
 * version. It deliberately makes no network call — that keeps it fast and
 * deterministic, and avoids spending a quote or (paid, tightly rate-limited)
 * historical unit just to answer "is my setup sane". Whether the session is
 * actually still alive on Kite's side can only be known by making a request, so
 * that check is delegated to `kite whoami`, which this points at.
 *
 * Exit code: non-zero only on a hard failure (a `fail` check). Warnings —
 * no session, no keyring, a busy port — are advisory and keep a zero exit, so
 * `doctor` reports health without doubling as an auth gate.
 */

type Status = 'ok' | 'warn' | 'fail';

interface Check {
  name: string;
  status: Status;
  detail: string;
  hint?: string;
}

export const doctorCommands: CommandFactory = (program, run) => {
  program
    .command('doctor')
    .description('Run offline health checks on your configuration, credentials, and session')
    .addHelpText(
      'after',
      examples([
        ['kite doctor', 'Check config, credentials, session and caches'],
        ['kite doctor --json', 'Machine-readable checks, for a health probe'],
        ['kite --profile huf doctor', 'Check another account'],
      ]),
    )
    .action(run(doctor));
};

async function doctor(ctx: Context): Promise<void> {
  const checks: Check[] = [
    checkNode(),
    await checkConfigFile(),
    await checkStatePermissions(ctx),
    await checkKeyring(),
    await checkCredentials(ctx),
    checkSession(ctx),
    await checkInstrumentCache(),
    await checkCallbackPort(ctx),
  ];

  const worst = checks.some((c) => c.status === 'fail')
    ? 'fail'
    : checks.some((c) => c.status === 'warn')
      ? 'warn'
      : 'ok';

  if (ctx.io.json) {
    ctx.io.writeJson({
      ok: worst !== 'fail',
      profile: ctx.profile.name,
      checks: checks.map((c) => ({
        name: c.name,
        status: c.status,
        detail: c.detail,
        ...(c.hint ? { hint: c.hint } : {}),
      })),
    });
    if (worst === 'fail') process.exitCode = ExitCode.Failure;
    return;
  }

  const { io } = ctx;
  const rows: [string, string][] = [];
  for (const check of checks) {
    rows.push([`${icon(io, check.status)} ${check.name}`, check.detail]);
    if (check.hint) rows.push(['', io.dim(check.hint)]);
  }
  io.line(renderKeyValue(io, rows));

  io.note('');
  if (worst === 'fail') {
    io.error('Some checks failed. See the hints above.');
    process.exitCode = ExitCode.Failure;
  } else if (worst === 'warn') {
    io.warn('All essential checks passed, with warnings.');
    io.info('Run `kite whoami` to confirm the session is live on Kite (doctor is offline).');
  } else {
    io.success('Everything looks healthy.');
    io.info('Run `kite whoami` to confirm the session against Kite (doctor is offline).');
  }
}

// --- individual checks -----------------------------------------------------

/** Node must meet the floor declared in package.json `engines`. */
function checkNode(): Check {
  const current = process.versions.node;
  const floor = NODE_FLOOR;
  return meetsFloor(current, floor)
    ? { name: 'Node runtime', status: 'ok', detail: `v${current}` }
    : {
        name: 'Node runtime',
        status: 'fail',
        detail: `v${current} is below the required v${floor}`,
        hint: `Upgrade to Node ${floor} or newer.`,
      };
}

async function checkConfigFile(): Promise<Check> {
  const path = configFile();
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(path, 'r');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      // No file is fine — defaults apply until the first `config set`.
      return { name: 'Config file', status: 'ok', detail: 'none yet (using built-in defaults)' };
    }
    return { name: 'Config file', status: 'fail', detail: `cannot read ${path}`, hint: (err as Error).message };
  }

  try {
    const info = await handle.stat();
    const looseMode =
      process.platform !== 'win32' && (info.mode & 0o077) !== 0
        ? (info.mode & 0o777).toString(8).padStart(3, '0')
        : null;

    // Zerodha's official `zerodha/kite-cli` also defaults to ~/.config/kite/config.json
    // on Linux and rewrites it on login/logout. Check this before returning on loose
    // permissions so a 0644 official config file still surfaces the collision warning.
    try {
      const raw = JSON.parse(await handle.readFile('utf8')) as Record<string, unknown>;
      if (typeof raw === 'object' && raw !== null && ('access_token' in raw || 'app_uuid' in raw)) {
        const permNote = looseMode ? ` (and is mode ${looseMode})` : '';
        return {
          name: 'Config file',
          status: 'warn',
          detail: `${path} appears to be shared with Zerodha's official kite-cli${permNote}`,
          hint: 'Set KITE_CONFIG_DIR (e.g. ~/.config/kite-connect) so the two CLIs do not overwrite each other.',
        };
      }
    } catch {
      // JSON validity is already enforced when loadConfig() runs before doctor().
    }

    // Windows models permissions through ACLs, not the POSIX mode bits, so the
    // 0600 assertion only makes sense off Windows.
    if (looseMode) {
      return {
        name: 'Config file',
        status: 'warn',
        detail: `${path} is mode ${looseMode} (world- or group-readable)`,
        hint: `Tighten it: chmod 600 ${path}`,
      };
    }

    return { name: 'Config file', status: 'ok', detail: path };
  } catch (err) {
    return { name: 'Config file', status: 'fail', detail: `cannot read ${path}`, hint: (err as Error).message };
  } finally {
    await handle.close();
  }
}

async function checkStatePermissions(ctx: Context): Promise<Check> {
  if (process.platform === 'win32') {
    return { name: 'State file permissions', status: 'ok', detail: 'managed by Windows ACLs' };
  }
  const files = [credentialsFile(), sessionFile(ctx.profile.name)];
  const loose: string[] = [];
  const unreadable: string[] = [];
  for (const path of files) {
    try {
      const info = await stat(path);
      if ((info.mode & 0o077) !== 0) {
        const mode = (info.mode & 0o777).toString(8).padStart(3, '0');
        loose.push(`${path} (${mode})`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        unreadable.push(path);
      }
    }
  }
  if (loose.length > 0 || unreadable.length > 0) {
    const parts: string[] = [];
    if (loose.length > 0) parts.push(`world- or group-readable: ${loose.join(', ')}`);
    if (unreadable.length > 0) parts.push(`cannot stat: ${unreadable.join(', ')}`);
    return {
      name: 'State file permissions',
      status: 'warn',
      detail: parts.join('; '),
      hint: loose.length > 0 ? 'Tighten permissions with `chmod 600` on the listed file(s).' : undefined,
    };
  }
  return { name: 'State file permissions', status: 'ok', detail: 'private (0600 or absent)' };
}

async function checkInstrumentCache(): Promise<Check> {
  const path = instrumentsCacheFile();
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { name: 'Instrument cache', status: 'ok', detail: 'not cached yet (downloads on first use)' };
    }
    return { name: 'Instrument cache', status: 'warn', detail: `cannot read ${path}` };
  }
  try {
    const parsed = JSON.parse(raw) as { fetchedAt?: unknown; instruments?: unknown };
    if (typeof parsed.fetchedAt !== 'string' || !Array.isArray(parsed.instruments)) {
      return {
        name: 'Instrument cache',
        status: 'warn',
        detail: 'corrupt cache file',
        hint: 'Run `kite instruments refresh` to rebuild it.',
      };
    }
    if (isStale(parsed.fetchedAt)) {
      return {
        name: 'Instrument cache',
        status: 'warn',
        detail: `stale (${parsed.instruments.length.toLocaleString('en-IN')} instruments)`,
        hint: 'Run `kite instruments refresh` for today’s contract list.',
      };
    }
    return {
      name: 'Instrument cache',
      status: 'ok',
      detail: `${parsed.instruments.length.toLocaleString('en-IN')} instruments (fresh)`,
    };
  } catch {
    return {
      name: 'Instrument cache',
      status: 'warn',
      detail: 'corrupt cache file',
      hint: 'Run `kite instruments refresh` to rebuild it.',
    };
  }
}

async function checkKeyring(): Promise<Check> {
  return (await keyringAvailable())
    ? { name: 'Credential store', status: 'ok', detail: 'OS keyring available' }
    : {
        name: 'Credential store',
        status: 'warn',
        detail: 'no OS keyring — falling back to an encrypted file',
        hint: 'Set KITE_CREDENTIALS_PASSPHRASE to enable the encrypted file store on this machine.',
      };
}

async function checkCredentials(ctx: Context): Promise<Check> {
  const secret = await getSecret('api_secret', { scope: ctx.credentialScope });
  return secret
    ? { name: 'API secret', status: 'ok', detail: `stored (${secret.backend})` }
    : {
        name: 'API secret',
        status: 'warn',
        detail: 'not stored',
        hint: 'Run `kite login` (or set KITE_API_SECRET) so re-login and signing work.',
      };
}

/** Cached session metadata only — liveness against Kite is `kite whoami`'s job. */
function checkSession(ctx: Context): Check {
  const loginHint =
    ctx.profile.name === 'default' ? 'Run `kite login`.' : `Run \`kite --profile ${ctx.profile.name} login\`.`;

  if (!ctx.session) {
    return { name: 'Session', status: 'warn', detail: 'not logged in', hint: loginHint };
  }
  if (isExpired(ctx.session)) {
    return {
      name: 'Session',
      status: 'warn',
      detail: 'expired (Kite invalidates tokens at 06:00 IST daily)',
      hint: loginHint,
    };
  }
  const who = ctx.session.userName ?? ctx.session.userId;
  return { name: 'Session', status: 'ok', detail: `${who}, expires in ${timeUntilExpiry(ctx.session)}` };
}

async function checkCallbackPort(ctx: Context): Promise<Check> {
  const port = ctx.config.redirectPort;
  const free = await portIsFree(port);
  return free
    ? { name: 'Login callback port', status: 'ok', detail: `127.0.0.1:${port} is free` }
    : {
        name: 'Login callback port',
        status: 'warn',
        detail: `127.0.0.1:${port} is in use`,
        hint: 'Another process holds the callback port; `kite login` may fail until it frees, or change redirectPort.',
      };
}

// --- helpers ---------------------------------------------------------------

function icon(io: Context['io'], status: Status): string {
  switch (status) {
    case 'ok':
      return io.green('✓');
    case 'warn':
      return io.yellow('!');
    case 'fail':
      return io.red('✗');
  }
}

/** Bind-and-release probe: can `kite login` open its loopback callback server? */
function portIsFree(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => server.close(() => resolve(true)));
    server.listen(port, host);
  });
}
