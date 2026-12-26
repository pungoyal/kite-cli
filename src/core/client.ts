import { Agent, type Dispatcher, fetch, interceptors } from 'undici';
import { z } from 'zod';
import type { Endpoints } from './config.js';
import { ExitCode, hintForApiError, KiteApiError, KiteCliError, NetworkError } from './errors.js';
import { type RateCategory, RateLimiter } from './ratelimit.js';
import { redact, redactString, registerSecret } from './redact.js';
import { EnvelopeSchema, ErrorEnvelopeSchema } from './schemas.js';

/**
 * HTTP client for the Kite Connect v3 API.
 *
 * Transport notes that shaped this file:
 *
 *  - Kite is form-encoded everywhere EXCEPT /margins/* and /charges/orders,
 *    which take JSON bodies. `json` vs `form` on RequestOptions selects.
 *  - `X-Kite-Version: 3` is mandatory on every request.
 *  - GTT passes JSON-encoded strings *inside form fields*, not a JSON body.
 */

export interface RequestOptions<S extends z.ZodType> {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  category?: RateCategory;
  query?: Record<string, string | number | boolean | undefined | string[]>;
  /**
   * Form fields. An array value is encoded as a REPEATED field
   * (`isin=A&isin=B`), which is how Kite expects multi-valued form input —
   * notably the holdings authorisation endpoint.
   */
  form?: Record<string, string | number | boolean | string[] | undefined>;
  json?: unknown;
  schema: S;
  signal?: AbortSignal | undefined;
  /** Per-request timeout override, milliseconds. */
  timeoutMs?: number;
}

export interface ClientOptions {
  apiKey: string;
  accessToken?: string | undefined;
  endpoints: Endpoints;
  limiter?: RateLimiter;
  /** Print redacted request/response diagnostics to stderr. */
  debug?: boolean;
  onDebug?: (message: string) => void;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;

/** The concrete Response type returned by undici's `fetch`. */
type FetchResponse = Awaited<ReturnType<typeof fetch>>;

/**
 * A shared dispatcher with sane timeouts.
 *
 * undici's defaults are far too permissive for a CLI: headersTimeout and
 * bodyTimeout both default to 300 seconds, which would leave a user staring at
 * a hung terminal.
 *
 * The retry policy is deliberately narrow. undici retries GET, HEAD, OPTIONS,
 * PUT, DELETE and TRACE by default — but in this API PUT is "modify order" and
 * DELETE is "cancel order". Kite caps modifications at 25 per order, and there
 * is no idempotency key anywhere in the API, so an automatic retry of a mutating
 * verb is a real-money bug. We retry reads only; every write is retried
 * deliberately by the caller, or not at all.
 *
 * `throwOnError: false` is load-bearing, not a stylistic choice. Under undici's
 * default (`true`), a response whose status is in `statusCodes` is converted to
 * a `RequestRetryError` and the body is never handed downstream. The retry
 * gating itself still works either way — the error takes a longer route, via
 * `onResponseEnd` rethrowing into `onResponseError`, which does consult
 * `methods` — but the terminal outcome is wrong: once retries are exhausted (or
 * refused, as for every write here), that error escapes to `fetch`, which
 * rewraps it as `TypeError: fetch failed`. We then classified it by exclusion as
 * a NetworkError: a 503 from Kite's OMS was reported as "Could not reach Kite.
 * Check your network connection.", with the status code discarded.
 *
 * With `false`, the response is passed downstream instead, so `handleResponse`
 * sees the real status AND Kite's own error envelope — a 503 surfaces as a
 * KiteApiError carrying Kite's message and error_type, not a synthesised one.
 */
const RETRY_OPTIONS: Parameters<typeof interceptors.retry>[0] = {
  maxRetries: 3,
  minTimeout: 300,
  maxTimeout: 5_000,
  timeoutFactor: 2,
  retryAfter: true,
  throwOnError: false,
  methods: ['GET', 'HEAD'],
  statusCodes: [429, 500, 502, 503, 504],
  errorCodes: ['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'ENETDOWN', 'ENETUNREACH', 'EPIPE'],
};

/**
 * Apply the retry policy to a dispatcher. Exported so tests can compose the
 * REAL policy onto a MockAgent — `setDispatcher` replaces the whole stack, so a
 * bare MockAgent exercises no retry behaviour at all.
 */
export function withRetryPolicy(base: Dispatcher): Dispatcher {
  return base.compose(interceptors.retry(RETRY_OPTIONS));
}

function createDispatcher(): Dispatcher {
  return withRetryPolicy(
    new Agent({
      connectTimeout: 5_000,
      headersTimeout: 15_000,
      bodyTimeout: 30_000,
      keepAliveTimeout: 10_000,
      connections: 8,
    }),
  );
}

let sharedDispatcher: Dispatcher | undefined;
function dispatcher(): Dispatcher {
  sharedDispatcher ??= createDispatcher();
  return sharedDispatcher;
}

/** Test hook: swap the dispatcher, e.g. for an undici MockAgent. */
export function setDispatcher(d: Dispatcher | undefined): void {
  sharedDispatcher = d;
}

/**
 * Find an undici `RequestRetryError` in a thrown error's `cause` chain.
 *
 * Duck-typed on `code` rather than `instanceof`: the error may originate from a
 * different copy of undici than the one we imported, and only the code and
 * `statusCode` are contractual for us.
 */
const UNDICI_TIMEOUT_CODES = new Set(['UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);

function isTimeoutError(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; current !== null && typeof current === 'object' && depth < 8; depth += 1) {
    const candidate = current as { name?: unknown; code?: unknown; cause?: unknown };
    if (candidate.name === 'TimeoutError') return true;
    if (typeof candidate.code === 'string' && UNDICI_TIMEOUT_CODES.has(candidate.code)) return true;
    current = candidate.cause;
  }
  return false;
}

function findRequestRetryError(err: unknown): { statusCode: number } | undefined {
  let current: unknown = err;
  // Bounded — a malformed cause chain must not hang error reporting.
  for (let depth = 0; current !== null && typeof current === 'object' && depth < 8; depth += 1) {
    const candidate = current as { code?: unknown; statusCode?: unknown; cause?: unknown };
    if (candidate.code === 'UND_ERR_REQ_RETRY' && typeof candidate.statusCode === 'number') {
      return { statusCode: candidate.statusCode };
    }
    current = candidate.cause;
  }
  return undefined;
}

export class KiteClient {
  readonly apiKey: string;
  readonly endpoints: Endpoints;
  readonly limiter: RateLimiter;
  private accessToken: string | undefined;
  private readonly debug: boolean;
  private readonly onDebug: (message: string) => void;
  private readonly timeoutMs: number;

  constructor(opts: ClientOptions) {
    this.apiKey = opts.apiKey;
    this.accessToken = opts.accessToken;
    this.endpoints = opts.endpoints;
    this.limiter = opts.limiter ?? new RateLimiter();
    this.debug = opts.debug ?? false;
    this.onDebug = opts.onDebug ?? ((m) => process.stderr.write(`${m}\n`));
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    // Register here rather than relying on the credential store to have done
    // it. A token can reach the client by other routes — a library consumer
    // constructing it directly, or a future code path — and an unregistered
    // token survives redaction if it turns up somewhere no pattern matches
    // (notably a Kite error message that echoes our input back).
    registerSecret(this.accessToken);
  }

  setAccessToken(token: string | undefined): void {
    this.accessToken = token;
    registerSecret(token);
  }

  hasSession(): boolean {
    return Boolean(this.accessToken);
  }

  private buildUrl(path: string, query: RequestOptions<z.ZodType>['query']): URL {
    const url = new URL(`${this.endpoints.api}${path}`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
          // Repeated params, e.g. ?i=NSE:INFY&i=NSE:TCS
          for (const item of value) url.searchParams.append(key, item);
        } else {
          url.searchParams.append(key, String(value));
        }
      }
    }
    return url;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {
      'X-Kite-Version': '3',
      Accept: 'application/json',
      'User-Agent': 'kite-cli',
      ...extra,
    };
    if (this.accessToken) {
      // NEVER log this header. It is `token <api_key>:<access_token>` and is
      // attached to every request, making it the single likeliest leak path.
      headers['Authorization'] = `token ${this.apiKey}:${this.accessToken}`;
    }
    return headers;
  }

  /** Perform a request and validate the `data` payload against `schema`. */
  async request<S extends z.ZodType>(opts: RequestOptions<S>): Promise<z.infer<S>> {
    const category = opts.category ?? 'default';
    await this.limiter.acquire(category, opts.signal);

    const url = this.buildUrl(opts.path, opts.query);

    let body: string | undefined;
    const extraHeaders: Record<string, string> = {};

    if (opts.json !== undefined) {
      body = JSON.stringify(opts.json);
      extraHeaders['Content-Type'] = 'application/json';
    } else if (opts.form) {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(opts.form)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
          for (const item of value) params.append(key, item);
        } else {
          params.append(key, String(value));
        }
      }
      body = params.toString();
      extraHeaders['Content-Type'] = 'application/x-www-form-urlencoded';
    }

    const timeout = AbortSignal.timeout(opts.timeoutMs ?? this.timeoutMs);
    // Compose the user's Ctrl-C signal with our deadline so both work.
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;

    if (this.debug) {
      this.onDebug(`→ ${opts.method} ${redactString(url.toString())}${body ? ` body=${redactString(body)}` : ''}`);
    }

    let response: FetchResponse;
    let text: string;
    try {
      // Use undici's own `fetch`, not the global one. The global fetch only
      // began honouring the per-request `dispatcher` option in recent Node
      // releases; on older supported versions it silently ignores it and uses
      // the default agent — which would drop our timeouts and retry policy at
      // runtime, and bypass MockAgent in tests. undici's fetch always honours
      // it, so behaviour is identical on every supported Node version.
      response = await fetch(url, {
        method: opts.method,
        headers: this.headers(extraHeaders),
        body,
        signal,
        dispatcher: dispatcher(),
      });
      // Read the body inside the same try/catch so a timeout or socket reset
      // mid-response still surfaces as NetworkError (and triggers order
      // reconciliation on ambiguous writes) instead of escaping raw.
      text = await response.text();
    } catch (err) {
      throw this.toNetworkError(err, opts.method, url);
    }

    if (this.debug) {
      this.onDebug(`← ${response.status} ${redactString(text.slice(0, 2000))}`);
    }

    return this.handleResponse(response, text, opts.schema, url);
  }

  private toNetworkError(err: unknown, method: string, url: URL): Error {
    const isWrite = method === 'POST' || method === 'PUT' || method === 'DELETE';
    const writeHint =
      'The request may still have been processed by Kite. Check your account state (e.g. `kite orders list`) before retrying.';
    if (isTimeoutError(err)) {
      return new NetworkError(
        `Request timed out: ${method} ${redactString(url.pathname)}`,
        isWrite ? writeHint : 'Check your connection and retry.',
      );
    }
    if (err instanceof Error && err.name === 'AbortError') {
      return new KiteCliError('Cancelled.', ExitCode.Aborted);
    }
    const retried = findRequestRetryError(err);
    if (retried) {
      // A RequestRetryError only exists because a response ARRIVED with a status
      // code — Kite answered, and answered badly. Reporting that as "could not
      // reach Kite" would send the user to debug their network, and would hide
      // the status from callers branching on `instanceof KiteApiError`.
      // `throwOnError: false` above should already keep us off this path; this
      // is the second line of defence if undici's internals shift again.
      return new KiteApiError({
        message: `Kite returned HTTP ${retried.statusCode} for ${method} ${redactString(url.pathname)}.`,
        status: retried.statusCode,
        errorType: 'GeneralException',
        hint: hintForApiError(retried.statusCode, 'GeneralException'),
      });
    }

    const message = err instanceof Error ? err.message : String(err);
    // undici's fetch wraps the actual failure (ECONNRESET, ENOTFOUND, a TLS
    // error, ...) in `cause` and sets `message` to the unhelpful constant
    // "fetch failed" — surface the cause too, or every transient network
    // problem looks identical and undebuggable.
    const cause = err instanceof Error ? err.cause : undefined;
    const causeMessage = cause instanceof Error ? cause.message : cause !== undefined ? String(cause) : undefined;
    const detail = causeMessage && causeMessage !== message ? `${message}: ${causeMessage}` : message;
    return new NetworkError(
      `Could not reach Kite: ${redactString(detail)}`,
      isWrite ? writeHint : 'Check your network connection.',
    );
  }

  private handleResponse<S extends z.ZodType>(response: FetchResponse, text: string, schema: S, url: URL): z.infer<S> {
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      // A non-JSON body means an infrastructure error page, not the API.
      if (!response.ok) {
        throw new KiteApiError({
          message: `Kite returned HTTP ${response.status} with a non-JSON body.`,
          status: response.status,
          errorType: 'GeneralException',
          hint: hintForApiError(response.status, 'GeneralException'),
        });
      }
      throw new KiteApiError({
        message: `Could not parse Kite's response for ${redactString(url.pathname)}.`,
        status: response.status,
        errorType: 'DataException',
      });
    }

    if (!response.ok) {
      const parsed = ErrorEnvelopeSchema.safeParse(payload);
      const message = parsed.success ? parsed.data.message : `HTTP ${response.status}`;
      const errorType = parsed.success ? parsed.data.error_type : 'GeneralException';
      throw new KiteApiError({
        message: redactString(message),
        status: response.status,
        errorType,
        hint: hintForApiError(response.status, errorType, message),
      });
    }

    const envelope = EnvelopeSchema.safeParse(payload);
    if (!envelope.success) {
      throw new KiteApiError({
        message: `Unexpected response shape from ${redactString(url.pathname)}.`,
        status: response.status,
        errorType: 'DataException',
      });
    }

    // Kite can return HTTP 200 with status:"error" in the envelope.
    if (envelope.data.status === 'error') {
      const errorType = envelope.data.error_type ?? 'GeneralException';
      throw new KiteApiError({
        message: redactString(envelope.data.message ?? 'Unknown error'),
        status: response.status,
        errorType,
        hint: hintForApiError(response.status, errorType, envelope.data.message),
      });
    }

    const result = schema.safeParse(envelope.data.data);
    if (!result.success) {
      throw new KiteApiError({
        message:
          `Kite's response did not match the expected shape for ${redactString(url.pathname)}.\n` +
          z.prettifyError(result.error),
        status: response.status,
        errorType: 'DataException',
        hint: 'This usually means the API changed. Please open an issue at https://github.com/pungoyal/kite-cli/issues',
      });
    }
    return result.data;
  }

  /**
   * Fetch a raw (non-JSON) body. Used only for the instrument dump, which is a
   * gzipped CSV rather than an API envelope.
   */
  async requestText(opts: { path: string; signal?: AbortSignal | undefined; timeoutMs?: number }): Promise<string> {
    await this.limiter.acquire('default', opts.signal);
    const url = this.buildUrl(opts.path, undefined);

    const timeout = AbortSignal.timeout(opts.timeoutMs ?? 120_000);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;

    let response: FetchResponse;
    let text: string;
    try {
      response = await fetch(url, {
        method: 'GET',
        headers: this.headers(),
        signal,
        // undici's fetch (see request()) so the dispatcher is always honoured.
        dispatcher: dispatcher(),
      });
      if (!response.ok) {
        throw new KiteApiError({
          message: `Could not download ${redactString(url.pathname)} (HTTP ${response.status}).`,
          status: response.status,
          errorType: 'GeneralException',
          hint: hintForApiError(response.status, 'GeneralException'),
        });
      }
      // fetch transparently decompresses gzip via Content-Encoding.
      text = await response.text();
    } catch (err) {
      if (err instanceof KiteCliError) throw err;
      throw this.toNetworkError(err, 'GET', url);
    }
    return text;
  }

  /** Redacted diagnostics for `--debug`. Never includes the Authorization header. */
  describe(): Record<string, unknown> {
    return redact({
      apiKey: this.apiKey,
      hasSession: this.hasSession(),
      endpoints: this.endpoints,
    }) as Record<string, unknown>;
  }
}
