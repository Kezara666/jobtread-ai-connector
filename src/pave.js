/**
 * The JobTread Pave API client.
 *
 * Pave is a JSON graph API, not REST or GraphQL. One endpoint, one POST, and the
 * response mirrors the shape you asked for:
 *
 *   request   { query: { $: { grantKey }, currentGrant: { id: {} } } }
 *   response  { currentGrant: { id: "22P..." } }
 *
 * This file owns four things: wrapping a selection in that envelope, the `id`
 * rule, turning failures into messages the model can act on, and retrying the
 * ones worth retrying.
 */

const ENDPOINT = 'https://api.jobtread.com/pave';
const MAX_BACKOFF_MS = 20_000;

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* -------------------------------------------------------------------------- */
/* Errors                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * One error class, not a hierarchy. Callers only ever need two things from a
 * failure: a message to show the model, and whether retrying could help.
 */
export class PaveError extends Error {
  constructor(message, { status, raw, retryable = false, grantKey } = {}) {
    super(redact(message, grantKey));
    this.name = 'PaveError';
    this.status = status;
    this.retryable = retryable;
    this.raw = raw === undefined ? undefined : redact(JSON.stringify(raw), grantKey);
  }
}

/** The grant key must never reach a log, an error string, or the browser. */
function redact(text, grantKey) {
  if (typeof text !== 'string') return text;
  return grantKey ? text.replaceAll(grantKey, '«grant key»') : text;
}

/* -------------------------------------------------------------------------- */
/* The id rule                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Fields that only exist on a connection wrapper, never on an entity. A block
 * containing any of these must NOT get an `id`.
 *
 * The aggregates matter as much as `nodes`. An aggregate-only selection is legal
 * and common — `{ tasks: { count: {} } }` counts without fetching rows — and
 * leaving them out here made such a block look like an entity, earning it an
 * `id` the API then rejected:
 *
 *   The field "id" does not exist at "organization"."jobs"."nodes"."tasks".
 *
 * The model cannot recover from that, because its selection was already correct.
 */
export const CONNECTION_FIELDS = new Set([
  'nodes', 'nextPage', 'previousPage', 'withValues', 'values',
  'count', 'sum', 'avg', 'min', 'max',
]);

/**
 * Keys that are never entities, so the block under one must not receive an `id`:
 * the reserved root fields, plus every connection aggregate and cursor.
 *
 * `nodes` is deliberately absent. A `nodes` block holds entity fields and does
 * need its own `id` — it is the one connection field that is an entity.
 *
 * Checking the *key* matters as much as checking the children. A block like
 * `{ documents: { sum: { price: {} } } }` has `documents` correctly skipped (its
 * child `sum` is a connection field), but `sum` itself then has one child and
 * looks like an entity, earning it an `id` the API rejects with:
 *
 *   The field "id" is not expected at "…"."documents"."sum".
 */
const NON_ENTITY_KEYS = new Set([
  'schema', 'tutorial', 'tutorials', 'currentGrant',
  'count', 'sum', 'avg', 'min', 'max', 'values',
  'nextPage', 'previousPage', 'withValues',
]);

/**
 * Adds `id: {}` to every entity block that lacks one, because Pave rejects an
 * entity selection without it. Purely structural — the client has no schema at
 * request time — so it leans on four signals:
 *
 *   no children      a scalar (`{}`) or an args-only mutation block
 *   carries `_`      an alias or aggregate, e.g. `{ _: 'sum', $: 'price' }`
 *   connection field a wrapper; the `id` belongs on its `nodes` instead
 *   already has `id` nothing to do
 *
 * Returns a new tree; the input is never mutated.
 */
export function injectIds(selection) {
  const walk = (block, key) => {
    const out = {};
    for (const [k, v] of Object.entries(block)) {
      out[k] = k === '$' || k === '_' || !isObject(v) ? v : walk(v, k);
    }
    const children = Object.keys(block).filter((k) => k !== '$' && k !== '_');
    const needsId =
      key !== null &&                                   // the query root is not an entity
      !NON_ENTITY_KEYS.has(key) &&
      !('_' in block) &&
      children.length > 0 &&
      !children.includes('id') &&
      !children.some((c) => CONNECTION_FIELDS.has(c));
    return needsId ? { id: {}, ...out } : out;
  };
  return walk(selection, null);
}

/* -------------------------------------------------------------------------- */
/* Write detection                                                             */
/* -------------------------------------------------------------------------- */

/** Pave names every mutation `<verb><Noun>`, so the verb list identifies them. */
const MUTATION_VERBS = [
  'create', 'update', 'delete', 'add', 'remove', 'set', 'send', 'archive',
  'restore', 'move', 'copy', 'duplicate', 'import', 'invite', 'apply', 'assign',
  'unassign', 'approve', 'reject', 'complete', 'cancel', 'convert', 'merge',
  'publish', 'upload', 'sync', 'generate',
];

/** True when any root field of the selection is a mutation. */
export function isWriteSelection(selection) {
  return Object.keys(selection).some((key) => {
    if (key === '$' || key === '_') return false;
    return MUTATION_VERBS.some(
      (verb) =>
        key.startsWith(verb) &&
        key.length > verb.length &&
        key[verb.length] === key[verb.length].toUpperCase(),
    );
  });
}

/* -------------------------------------------------------------------------- */
/* Client                                                                      */
/* -------------------------------------------------------------------------- */

export class PaveClient {
  /**
   * `prepare` is the id-injection step. It defaults to the structural heuristic
   * below, but the caller can pass a schema-aware one — this module stays free
   * of any schema dependency, so the knowledge is injected rather than imported.
   */
  constructor({
    grantKey, endpoint = ENDPOINT, timeZone, timeoutMs = 30_000, maxRetries = 3,
    prepare = injectIds, notify = false,
  }) {
    if (!grantKey) throw new PaveError('A grant key is required.');
    Object.assign(this, { grantKey, endpoint, timeZone, timeoutMs, maxRetries, prepare, notify });
  }

  /**
   * Runs a selection and returns the result. Reads are retried with exponential
   * backoff; writes never are, because a retried create makes a second record.
   */
  async query(selection, { autoInjectIds = true } = {}) {
    const prepared = autoInjectIds ? this.prepare(selection) : selection;
    const { $: callerArgs, ...fields } = prepared;
    const envelope = {
      query: {
        $: {
          grantKey: this.grantKey,
          ...(this.timeZone && { timeZone: this.timeZone }),
          ...callerArgs,
          // Last, so it cannot be overridden from a selection. `notify` defaults
          // to TRUE at the API, and a write to a task emails the assigned
          // subcontractor — so a missing or model-supplied value must never be
          // what decides whether a real person gets paged. Only the operator,
          // via PAVE_NOTIFY, turns this on.
          //
          // It sits at the envelope level deliberately: just 7 of 127 mutations
          // declare their own `notify` field, and createDocument, createComment
          // and createJob are among those that do not. Per-mutation injection
          // would leave exactly the customer-visible ones uncovered.
          notify: this.notify,
        },
        ...fields,
      },
    };
    const idempotent = !isWriteSelection(prepared);

    for (let attempt = 0; ; attempt += 1) {
      let body, status;
      try {
        ({ body, status } = await this.#send(envelope));
      } catch (cause) {
        const error = new PaveError(`Network request to ${this.endpoint} failed: ${cause.message}`, {
          retryable: true, grantKey: this.grantKey,
        });
        if (!idempotent || attempt >= this.maxRetries) throw error;
        await this.#backoff(attempt);
        continue;
      }

      const error = this.#classify(body, status);
      if (!error) return isObject(body) && 'query' in body ? body.query : body;
      if (!error.retryable || !idempotent || attempt >= this.maxRetries) throw error;
      await this.#backoff(attempt);
    }
  }

  async #send(envelope) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await fetch(this.endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(envelope),
        signal: controller.signal,
      });
      const text = await response.text();
      try {
        return { body: text.trim() === '' ? undefined : JSON.parse(text), status: response.status };
      } catch {
        // Some failures come back as plain text, e.g. a 400 whose entire body is
        // "Supplied key is invalid or expired". Treat it as the message so it
        // still classifies as auth rather than as a transport fault.
        return { body: { error: text.trim().slice(0, 2000) }, status: response.status };
      }
    } catch (cause) {
      throw controller.signal.aborted
        ? new Error(`request timed out after ${this.timeoutMs}ms`)
        : cause;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Maps a response to an error, or undefined when it succeeded. */
  #classify(body, status) {
    const fail = (message, retryable = false) =>
      new PaveError(message, { status, raw: body, retryable, grantKey: this.grantKey });

    const message = messageOf(body);
    if (message) {
      // The id rule is the single most common failure, and the raw message does
      // not say how to fix it — so say it here, where the model will read it.
      const field = /field "id" does not exist at "?([\w.]*)"?/i.exec(message)?.[1];
      if (field !== undefined) {
        return fail(
          `${message}\n\nHint: every entity you select fields from needs its own \`id: {}\`. ` +
            `Add it to the \`${field || 'offending'}\` selection.`,
        );
      }
      if (status === 401 || status === 403 || /invalid or expired|unauthor/i.test(message)) {
        return fail(message);
      }
      return fail(message, status === 429 || status >= 500);
    }

    if (status === 401 || status === 403) {
      return fail(`Pave rejected the grant key (HTTP ${status}). Check it is current.`);
    }
    if (status === 429) return fail('Rate limited by Pave (HTTP 429).', true);
    if (status >= 500) return fail(`Pave server error (HTTP ${status}).`, true);
    if (status >= 400) return fail(`Pave rejected the request (HTTP ${status}).`);

    // A null currentGrant means the key was not accepted — not "no data".
    const query = isObject(body) && 'query' in body ? body.query : body;
    if (isObject(query) && query.currentGrant === null) {
      return fail('currentGrant came back null, so Pave did not accept the grant key.');
    }
    return undefined;
  }

  async #backoff(attempt) {
    const ceiling = Math.min(250 * 2 ** attempt, MAX_BACKOFF_MS);
    await sleep(Math.round(ceiling / 2 + (Math.random() * ceiling) / 2));
  }
}

/** Digs a human-readable message out of whatever shape the error arrived in. */
function messageOf(body) {
  if (typeof body === 'string') return body.trim() || undefined;
  if (!isObject(body)) return undefined;
  const direct = body.error ?? body.message ?? body.errorMessage;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  if (isObject(direct) && typeof direct.message === 'string') return direct.message.trim();
  if (Array.isArray(body.errors)) {
    const messages = body.errors
      .map((e) => (typeof e === 'string' ? e : e?.message))
      .filter((e) => typeof e === 'string' && e.trim());
    if (messages.length) return messages.join('; ');
  }
  return undefined;
}

/**
 * Applies the structural heuristic to one keyed subtree, id decision included.
 * The schema-aware injector defers to this wherever the index has nothing to say.
 */
export function injectIdsForKey(key, value) {
  return injectIds({ [key]: value })[key];
}
