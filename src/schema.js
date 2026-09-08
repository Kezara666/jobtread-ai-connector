/**
 * The schema: loaded once at boot, and used to reject bad selections locally.
 *
 * `npm run build` writes generated/ by introspecting the live API. This module
 * reads those files synchronously at import, which buys two things:
 *
 *   1. `pave_schema_search` / `pave_schema_expand` answer from memory. Schema
 *      introspection at request time drops to zero.
 *   2. A selection can be checked against real field names and kinds *before*
 *      it is sent, so a typo costs no network round trip.
 *
 * With generated/ missing the store reports `isLoaded === false` and callers
 * fall back to live introspection — a fresh checkout still works, just slower.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CONNECTION_FIELDS, injectIds, injectIdsForKey } from './pave.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Aggregates inside a connection: they take `$` and return a scalar. */
export const CONNECTION_AGGREGATES = new Set(['count', 'sum', 'avg', 'min', 'max', 'values']);

/* -------------------------------------------------------------------------- */
/* The store                                                                   */
/* -------------------------------------------------------------------------- */

function read(file) {
  try {
    return JSON.parse(readFileSync(path.join(ROOT, 'generated', file), 'utf8'));
  } catch {
    return null;
  }
}

const index = read('pave-index.json');
const graph = read('pave-schema.json');

export const isLoaded = Boolean(index?.root && graph?.fields);
export const schemaIndex = index;
export const stats = isLoaded ? { generatedAt: index.generatedAt, ...index.stats } : null;

/** Counts how often we had to go to the network anyway. Should stay at 0. */
let fallbackCount = 0;
export const noteFallback = () => (fallbackCount += 1);
export const fallbacks = () => fallbackCount;

/** Beyond this many matches, field lists would bury the answer. */
const FIELDS_WHEN_MATCHES_UNDER = 12;

/** Field names of a type, grouped so the shape is readable at a glance. */
function summariseType(typeName) {
  const fields = index.types?.[typeName]?.fields;
  if (!isObject(fields)) return null;
  const scalars = [], relations = [], connections = [];
  for (const [name, entry] of Object.entries(fields)) {
    if (entry.kind === 'connection') connections.push(entry.of ? `${name}[]->${entry.of}` : `${name}[]`);
    else if (entry.kind === 'relation' && entry.of) relations.push(`${name}->${entry.of}`);
    else if (entry.kind === 'scalar') scalars.push(name);
  }
  return {
    ...(scalars.length && { scalars }),
    ...(relations.length && { relations }),
    ...(connections.length && { connections }),
  };
}

/**
 * Root fields matching a keyword, from memory. `null` means the store is cold.
 *
 * Matches carry their target type's field list when the result set is small
 * enough for that to stay readable. Without it the model has to follow every
 * search with `pave_schema_expand` to learn what it just found — a two-call,
 * two-turn pattern that was 17% and 31% of read tool calls respectively. Both
 * are served from memory, so the extra content costs nothing but tokens.
 */
export function search(keyword) {
  if (!isLoaded) return null;
  const needle = String(keyword ?? '').toLowerCase();
  const matches = {};
  for (const [field, entry] of Object.entries(index.root)) {
    const description = entry.description ?? '';
    if (
      needle === '' ||
      field.toLowerCase().includes(needle) ||
      description.toLowerCase().includes(needle)
    ) {
      matches[field] = {
        description,
        kind: entry.kind,
        ...(entry.of && { returns: entry.of }),
        ...(entry.isWrite && { isWrite: true }),
      };
    }
  }

  const names = Object.keys(matches);
  if (names.length > 0 && names.length < FIELDS_WHEN_MATCHES_UNDER) {
    for (const name of names) {
      const target = matches[name].returns;
      // Writes are curated; their input shape is not this tool's business.
      if (!target || matches[name].isWrite) continue;
      const summary = summariseType(target);
      if (summary) matches[name].fields = summary;
    }
  }
  return matches;
}

/**
 * The stored node for a schema path. `root.<field>` and bare type names are in
 * the artifact; anything deeper returns `null` so the caller falls back.
 */
export function expand(schemaPath) {
  if (!isLoaded) return null;
  const key = String(schemaPath ?? '');
  if (Object.hasOwn(graph.fields, key)) return graph.fields[key];
  if (Object.hasOwn(graph.types ?? {}, key)) return graph.types[key];

  // `root.job` is also stored under `job`, which is usually what was wanted.
  const target = index.root[key.replace(/^root\./, '')]?.of;
  return target && Object.hasOwn(graph.types ?? {}, target) ? graph.types[target] : null;
}

/* -------------------------------------------------------------------------- */
/* Schema-aware id injection                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Adds `id: {}` using the schema instead of guessing from shape.
 *
 * The structural heuristic in pave.js exists because the client has no schema at
 * request time. Once the artifact is loaded that is no longer true, and the
 * difference matters: shape alone cannot tell an entity from an inline object.
 * `{ job: { taskSummary: { total: {} } } }` looks exactly like an entity and is
 * not one, so the heuristic gave it an `id` the API rejected — and the model
 * could not recover, because its selection was already correct.
 *
 * The test used here is the direct one: does this type actually have an `id`
 * field? Entities do, inline objects and aggregates do not. Anywhere the index
 * has nothing to say, this defers to the heuristic rather than inventing an
 * answer.
 */
export function injectIdsUsingSchema(selection, kindIndex = index) {
  if (!isObject(kindIndex?.root) || !isObject(selection)) return injectIds(selection);

  /** undefined means "the index does not know" — the caller falls back. */
  const typeHasId = (typeName) => {
    const fields = kindIndex.types?.[typeName]?.fields;
    return isObject(fields) ? fields.id !== undefined : undefined;
  };

  const keysOf = (block) => Object.keys(block).filter((k) => k !== '$' && k !== '_');
  const copyArgs = (block, out) => {
    if ('$' in block) out.$ = block.$;
    if ('_' in block) out._ = block._;
    return out;
  };

  /** A block whose fields belong to `typeName`. */
  const walkEntity = (block, typeName) => {
    const fields = kindIndex.types?.[typeName]?.fields;
    if (!isObject(fields)) return null; // unknown type -> caller falls back
    const out = copyArgs(block, {});
    for (const key of keysOf(block)) {
      const value = block[key];
      if (!isObject(value) || '_' in value) { out[key] = value; continue; }
      out[key] = walkField(key, fields[key], value) ?? injectIdsForKey(key, value);
    }
    return typeHasId(typeName) && !('id' in out) ? { id: {}, ...out } : out;
  };

  /** A connection wrapper: `nodes` holds the entity, aggregates hold scalars. */
  const walkConnection = (block, targetType) => {
    const out = copyArgs(block, {});
    for (const key of keysOf(block)) {
      const value = block[key];
      if (!isObject(value) || '_' in value) { out[key] = value; continue; }
      // Aggregates and cursors never take an id, whatever shape they carry.
      out[key] = key === 'nodes' && targetType
        ? (walkEntity(value, targetType) ?? injectIdsForKey(key, value))
        : value;
    }
    return out; // the wrapper itself is never an entity
  };

  /** Returns null when the index cannot classify this field. */
  const walkField = (key, entry, value) => {
    if (!isObject(entry)) return null;
    if (entry.kind === 'connection') return walkConnection(value, entry.of);
    if (entry.kind === 'relation' && entry.of) return walkEntity(value, entry.of);
    if (entry.kind === 'object' && entry.of) return walkEntity(value, entry.of);
    if (entry.kind === 'scalar') return value; // no sub-selection to descend into
    return null;
  };

  /**
   * A mutation block: `{ createDocument: { $: {...}, createdDocument: {...} } }`.
   *
   * The mutation itself is an operation, not a record, so it takes no `id` —
   * the API rejects one with `The field "id" does not exist at "createDocument"`.
   * Its children are the read-back fields, which are themselves root entries
   * (`createdDocument` is a `document`), so they resolve against `index.root`
   * and do get ids.
   *
   * The structural heuristic cannot see any of this: it sees a block with
   * children and adds an `id`, which is what made writes fail. Five of the
   * thirteen failures across the two worst write rows were exactly that.
   */
  const walkMutation = (block) => {
    const out = copyArgs(block, {});
    for (const key of keysOf(block)) {
      const value = block[key];
      if (!isObject(value) || '_' in value) { out[key] = value; continue; }
      out[key] = walkField(key, kindIndex.root[key], value) ?? injectIdsForKey(key, value);
    }
    return out;
  };

  const out = copyArgs(selection, {});
  for (const key of keysOf(selection)) {
    const value = selection[key];
    if (!isObject(value) || '_' in value) { out[key] = value; continue; }
    const entry = kindIndex.root[key];
    out[key] = entry?.isWrite
      ? walkMutation(value)
      : (walkField(key, entry, value) ?? injectIdsForKey(key, value));
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* Pre-flight validation                                                       */
/* -------------------------------------------------------------------------- */

/** Valid `sortBy` orders. The API rejects "DESC" — the case is significant. */
const SORT_ORDERS = new Set(['asc', 'desc', 'asc nulls first', 'desc nulls last']);

/** ISO8601 duration, which is what `datetime.fromNow` requires. */
const ISO_DURATION = /^-?P(?=\d|T\d)(\d+Y)?(\d+M)?(\d+W)?(\d+D)?(T(\d+H)?(\d+M)?(\d+(\.\d+)?S)?)?$/;

/**
 * Checks the `$` argument block.
 *
 * The selection walker deliberately skips `$`, which left a real gap: in the
 * checklist re-run, argument-shape mistakes were a quarter of all failed calls
 * and the validator was silent through every one. Each rule below corresponds
 * to an error the API actually returned, so none of them is speculative.
 */
function validateArgs(args, p, push) {
  if (!isObject(args)) return;

  // "Expected size of 200 to be no more than 100"
  if (typeof args.size === 'number' && args.size > 100) {
    push(`${p}.$.size`, `\`size\` is capped at 100 (got ${args.size}). Fetch further pages with "page" and "nextPage" instead.`);
  }

  if (Array.isArray(args.sortBy)) {
    for (const [i, rule] of args.sortBy.entries()) {
      if (isObject(rule) && typeof rule.order === 'string' && !SORT_ORDERS.has(rule.order)) {
        push(`${p}.$.sortBy[${i}].order`, `\`${rule.order}\` is not a valid order. Use one of: ${[...SORT_ORDERS].join(', ')} (lower-case).`);
      }
    }
  }

  if ('where' in args) validateWhere(args.where, `${p}.$.where`, push);
  findBadDurations(args, `${p}.$`, push);
}

/**
 * `where` accepts one clause bare, but several must be wrapped in an object:
 * `{"and": [clause, clause]}`. Both of the wrong forms below were produced
 * repeatedly during the re-run, costing a turn each time.
 */
function validateWhere(where, p, push) {
  if (Array.isArray(where)) {
    const [first] = where;
    // ["and", c1, c2] — the leading string is read as a field path.
    if (typeof first === 'string' && (first === 'and' || first === 'or')) {
      push(p, `Combine clauses with an object, not an array: {"${first}": [ … ]}. Written as ["${first}", …] the "${first}" is read as a field name.`);
      return;
    }
    // [c1, c2] — a bare list of clauses is parsed as one malformed clause.
    if (where.length > 1 && where.every((c) => Array.isArray(c))) {
      push(p, `Multiple where clauses must be wrapped: {"and": [${where.map((c) => JSON.stringify(c)).join(', ')}]}. A bare array of clauses is read as a single clause.`);
    }
    return;
  }
  if (isObject(where)) {
    for (const key of ['and', 'or']) {
      if (!(key in where)) continue;
      if (!Array.isArray(where[key])) {
        push(`${p}.${key}`, `\`${key}\` takes an array of clauses.`);
      } else {
        where[key].forEach((c, i) => validateWhere(c, `${p}.${key}[${i}]`, push));
      }
    }
  }
}

/** "Expected … datetime.fromNow to be an ISO8601 duration but found '-5 days'" */
function findBadDurations(node, p, push) {
  if (!isObject(node)) return;
  for (const [key, value] of Object.entries(node)) {
    if (key === 'fromNow' && typeof value === 'string' && !ISO_DURATION.test(value)) {
      push(`${p}.${key}`, `\`${value}\` is not an ISO8601 duration. Use e.g. "-P5D" for five days ago, "-P1M" for one month.`);
    } else if (isObject(value)) {
      findBadDurations(value, `${p}.${key}`, push);
    } else if (Array.isArray(value)) {
      value.forEach((v, i) => findBadDurations(v, `${p}.${key}[${i}]`, push));
    }
  }
}

/**
 * Checks a selection against the kind index before it is sent, catching the two
 * failures the model makes most:
 *
 *   unknown field  {"job": {"titel": {}}}         -> `titel` is not on `job`
 *   kind mismatch  {"job": {"name": {"first":{}}}} -> `name` is a scalar
 *                  {"job": {"location": {}}}      -> `location` needs fields
 *
 * Biased hard towards silence. A false rejection blocks a query the API would
 * have accepted, which is worse than missing one it would have refused — so
 * anything ambiguous (unknown types, `oneOf` unions, aliases, mutations) passes
 * without comment.
 *
 * @returns {{errors: Array<{path:string,message:string}>, checked:number, skipped?:string}}
 */
export function validateSelection(selection, kindIndex = index) {
  const errors = [];
  let checked = 0;

  if (!isObject(kindIndex?.root)) return { errors, checked, skipped: 'no-index' };
  if (!isObject(selection)) return { errors, checked, skipped: 'not-an-object' };

  const push = (p, message) => errors.length < 25 && errors.push({ path: p, message });
  const keysOf = (block) => Object.keys(block).filter((k) => k !== '$' && k !== '_');

  /** `_` retypes a block, so its key is free-form and cannot be checked. */
  const aliased = (v) => isObject(v) && '_' in v;

  /** A field whose kind is known: enforce scalar-vs-relation, then descend. */
  const checkField = (name, entry, value, p) => {
    checked += 1;
    if (!isObject(value) || '_' in value) return;
    // `$` is checked for every block: an entity's args carry none of these keys,
    // so the connection rules simply no-op there.
    if (isObject(value.$)) validateArgs(value.$, p, push);
    const children = keysOf(value);

    if (entry.kind === 'scalar') {
      if (children.length > 0) {
        push(p, `\`${name}\` is a scalar${entry.list ? ' list' : ''}, so select it with an empty object: "${name}": {}. Remove the nested fields (${children.slice(0, 4).join(', ')}).`);
      }
    } else if (entry.kind === 'relation' || entry.kind === 'object') {
      if (children.length === 0) {
        push(p, `\`${name}\` is a relation${entry.of ? ` to \`${entry.of}\`` : ''}, not a scalar, so "${name}": {} selects nothing. Nest the fields you want, e.g. "${name}": { "id": {}, "name": {} }.`);
      } else {
        walkEntity(value, entry.of, p);
      }
    } else if (entry.kind === 'connection') {
      if (children.length === 0) {
        push(p, `\`${name}\` is a connection, so "${name}": {} selects nothing. Select "nodes" for records, or an aggregate such as "count".`);
      } else {
        walkConnection(value, entry.of, p);
      }
    }
    // kind === 'unknown' — the schema was ambiguous, so say nothing.
  };

  /** Inside a connection wrapper only connection fields are valid. */
  const walkConnection = (block, targetType, p) => {
    for (const key of keysOf(block)) {
      const value = block[key];
      if (aliased(value)) continue; // `{ priceSum: { _: 'sum', $: 'price' } }`
      if (!CONNECTION_FIELDS.has(key)) {
        push(`${p}.${key}`, hint(`\`${key}\` is not a field on a connection. Entity fields belong under "nodes".`, key, [...CONNECTION_FIELDS]));
      } else if (key === 'nodes' && isObject(value)) {
        walkEntity(value, targetType, `${p}.nodes`);
      } else if (CONNECTION_AGGREGATES.has(key) && isObject(value)) {
        // The schema declares these as `input: { arrayOf: string }` returning a
        // scalar, so the field being aggregated travels in `$` — never as a
        // sub-selection. `{ sum: { price: {} } }` is the shape the model reaches
        // for, and it fails with "the field price is not expected at ...sum".
        const nested = keysOf(value);
        if (nested.length > 0) {
          push(`${p}.${key}`, `\`${key}\` takes the field to aggregate as an argument, not a sub-selection. Write "${key}": { "$": ${JSON.stringify([nested[0]])} }${key === 'count' ? ' — or just "count": {} to count rows' : ''}.`);
        }
      }
    }
  };

  /** Inside an entity every key must be a field on `typeName`. */
  const walkEntity = (block, typeName, p) => {
    const fields = kindIndex.types?.[typeName]?.fields;
    if (!isObject(fields)) return; // unknown type -> stay lenient
    for (const key of keysOf(block)) {
      if (aliased(block[key])) continue;
      const entry = fields[key];
      if (entry === undefined) {
        push(`${p}.${key}`, hint(`\`${key}\` is not a field on \`${typeName}\`.`, key, Object.keys(fields)));
      } else {
        checkField(key, entry, block[key], `${p}.${key}`);
      }
    }
  };

  for (const key of keysOf(selection)) {
    // `schema`/`tutorials` have bespoke shapes, `currentGrant` is grant context.
    if (['schema', 'tutorial', 'tutorials', 'currentGrant'].includes(key)) continue;
    const entry = kindIndex.root[key];
    if (entry === undefined) {
      push(key, hint(`\`${key}\` is not a root field.`, key, Object.keys(kindIndex.root)));
    } else if (!entry.isWrite) {
      // Writes stay curated: a mutation's argument shape is not something this
      // validator is allowed to have an opinion about.
      checkField(key, entry, selection[key], key);
    }
  }

  return { errors, checked };
}

/** Renders errors into the tool result the model reads. */
export function formatValidationErrors(errors) {
  return [
    `Selection rejected by local schema validation (${errors.length} problem${errors.length === 1 ? '' : 's'}); it was not sent to the API.`,
    ...errors.map(({ path: p, message }) => `  - at \`${p}\`: ${message}`),
    'Fix the selection and try again. Use pave_schema_expand to confirm a field before selecting it.',
  ].join('\n');
}

/** Appends "Did you mean: …?" when a near-miss field name exists. */
function hint(message, name, candidates) {
  const lower = name.toLowerCase();
  const scored = [];
  for (const candidate of candidates) {
    const c = candidate.toLowerCase();
    let score;
    if (c === lower) score = 0;
    else if (c.startsWith(lower) || lower.startsWith(c)) score = 1;
    else if (c.includes(lower)) score = 2;
    else score = editDistance(lower, c);
    if (score <= 3) scored.push([score, candidate]);
  }
  const best = scored.sort((a, b) => a[0] - b[0] || a[1].localeCompare(b[1])).slice(0, 3);
  return best.length ? `${message} Did you mean: ${best.map(([, c]) => c).join(', ')}?` : message;
}

/** Levenshtein distance, short-circuited on hopeless length gaps. */
function editDistance(a, b) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > 4) return 99;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) {
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = row;
  }
  return prev[b.length];
}
