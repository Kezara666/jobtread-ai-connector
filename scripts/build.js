#!/usr/bin/env node
/**
 * Build step: introspect the Pave schema once, here, so the server never does it
 * at request time.
 *
 *   npm run build
 *
 * Emits into generated/:
 *   pave-schema.json   the raw graph  — powers pave_schema_expand
 *   pave-index.json    the kind index — powers the pre-flight validator
 *
 * Two passes, and the second is the interesting one. A connection's `nodes`
 * entry is a description string, not a type reference, so the first pass leaves
 * every connection opaque: `job.tasks` tells you nothing about `task`. Resolving
 * `<owner>.<field>.nodes` for all 163 connections is a few hundred extra calls —
 * precisely the sort of thing that belongs in a build step and not an agent loop.
 */
import 'dotenv/config';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PaveClient } from '../src/pave.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GRANT_KEY = process.env.PAVE_GRANT_KEY || process.env.JOBTREAD_GRANT_KEY;
const CONCURRENCY = Number(process.env.PAVE_BUILD_CONCURRENCY || 8);
const DEPTH = Number(process.env.PAVE_BUILD_DEPTH || 3);

const log = (m) => process.stderr.write(`${m}\n`);
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Scalar leaf types. Any other bare string is a lazy type reference. */
const PRIMITIVES = new Set([
  'string', 'boolean', 'number', 'int', 'integer', 'float', 'decimal',
  'id', 'jobtreadId', 'any', 'unknown', 'json', 'object', 'array',
  'date', 'dateTime', 'datetime', 'time', 'timestamp', 'url', 'email',
  'null', 'void', 'root',
]);

/** Keys whose string values are prose or literals, never type references. */
const NON_REF_KEYS = new Set([
  'description', 'defaultValue', 'path', 'name', 'label', 'deprecationReason', 'example', '_',
]);

const TYPE_NAME_RE = /^[A-Za-z][A-Za-z0-9_]*$/;
const isTypeName = (s) => TYPE_NAME_RE.test(s) && !PRIMITIVES.has(s);

/* -------------------------------------------------------------------------- */
/* Pass 1 — crawl                                                              */
/* -------------------------------------------------------------------------- */

/** Runs `task` over `items` with a bounded pool. */
async function pool(items, limit, task) {
  let cursor = 0, done = 0;
  const worker = async () => {
    while (cursor < items.length) {
      await task(items[cursor++]);
      done += 1;
      if (process.stderr.isTTY) process.stderr.write(`\r  ${done}/${items.length}`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (process.stderr.isTTY) process.stderr.write('\n');
}

/** Every bare-string type reference inside a node. */
function collectRefs(node, into = new Set()) {
  if (typeof node === 'string') {
    if (isTypeName(node)) into.add(node);
    return into;
  }
  if (!isObject(node)) return into;
  for (const [key, value] of Object.entries(node)) {
    if (NON_REF_KEYS.has(key)) continue;
    if (typeof value === 'string') {
      if (isTypeName(value)) into.add(value);
    } else if (Array.isArray(value)) {
      value.forEach((item) => collectRefs(item, into));
    } else if (isObject(value)) {
      collectRefs(value, into);
    }
  }
  return into;
}

function createCrawler(client) {
  const cache = new Map();

  /** One schema lookup, memoised. */
  const expand = (schemaPath) => {
    if (!cache.has(schemaPath)) {
      cache.set(
        schemaPath,
        client
          .query({ schema: { $: { path: schemaPath, expand: true } } }, { autoInjectIds: false })
          .then((r) => {
            if (r?.schema == null) throw new Error(`Schema path not found: ${schemaPath}`);
            return r.schema;
          }),
      );
    }
    return cache.get(schemaPath);
  };

  /** Follows every lazy type reference; `visited` terminates on cyclic types. */
  const resolveRefs = async (node, depth, types, visited) => {
    if (depth <= 0) return;
    for (const ref of collectRefs(node)) {
      if (visited.has(ref)) continue;
      visited.add(ref);
      try {
        const expanded = await expand(ref);
        types[ref] = expanded;
        await resolveRefs(expanded, depth - 1, types, visited);
      } catch {
        // A name that is not independently expandable (an inline-only type).
      }
    }
  };

  return { expand, resolveRefs };
}

/**
 * The root field index.
 *
 * `{ path: 'root' }` returns it wrapped in a node descriptor —
 * `{ description, defaultValue, input, type: { object: {...} } }` — so taking
 * the node verbatim yields four wrapper keys instead of 236 root fields.
 */
async function fetchRoot(client) {
  const r = await client.query({ schema: { $: { path: 'root' } } }, { autoInjectIds: false });
  const object = r?.schema?.type?.object ?? r?.schema?.object;
  if (!isObject(object)) throw new Error('Could not read the root field index.');
  return object;
}

/* -------------------------------------------------------------------------- */
/* Pass 2 — classify                                                           */
/* -------------------------------------------------------------------------- */

/** A `type.object` carrying `nodes`/`nextPage` is a connection, not an entity. */
const looksLikeConnection = (o) => isObject(o) && ('nodes' in o || 'nextPage' in o);

/** A `oneOf` whose variants are all empty objects is a string enum, i.e. scalar. */
const isStringEnum = (variants) => {
  const entries = Object.values(variants);
  return entries.length > 0 && entries.every((v) => isObject(v) && Object.keys(v).length === 0);
};

/**
 * Classifies one node into `{ kind, of?, list? }`, where kind is:
 *
 *   scalar      select with `{}`
 *   relation    an entity; needs a sub-selection
 *   connection  a plural wrapper; select `nodes` or an aggregate
 *   object      an inline (unnamed) object; needs a sub-selection
 *   unknown     not determinable — the validator stays silent on these
 *
 * Shapes seen in the live schema, all of which normalise here:
 *   "name": "string"                             bare primitive
 *   "closedOn": { type: { nullable: "date" } }   nullable primitive
 *   "areas": { type: { arrayOf: "string" } }     scalar list
 *   "location": { type: "location" }             relation by type name
 *   "tasks": { type: { object: { nodes, … } } }  connection
 *   "taskSummary": { object: { … } }             inline object
 */
function classify(node, graph, seen = new Set()) {
  if (node == null) return { kind: 'unknown' };

  if (typeof node === 'string') {
    if (PRIMITIVES.has(node)) return { kind: 'scalar' };
    // Not every bare string is a reference: the schema uses "" for
    // "unspecified" and plain prose for descriptions. Neither is classifiable.
    if (!TYPE_NAME_RE.test(node)) return { kind: 'unknown' };
    if (seen.has(node)) return { kind: 'relation', of: node };

    const target = graph.types?.[node];
    // A name we never resolved. Guessing "relation" would make the validator
    // demand a sub-selection for what may well be a scalar, so stay quiet.
    if (target === undefined) return { kind: 'unknown' };

    const resolved = classify(target, graph, new Set([...seen, node]));
    if (resolved.kind === 'scalar' || resolved.kind === 'connection' || resolved.kind === 'unknown') {
      return { kind: resolved.kind };
    }
    // Reached through a name, so it is a named entity, not an inline object.
    // Saying `relation` here stops the index synthesising a duplicate anonymous
    // type for every field that points at an existing one.
    return { kind: 'relation', of: node, ...(resolved.list && { list: true }) };
  }

  if (!isObject(node)) return { kind: 'unknown' };
  if ('type' in node) return classify(node.type, graph, seen);
  if ('nullable' in node) return classify(node.nullable, graph, seen);
  if ('arrayOf' in node) return { ...classify(node.arrayOf, graph, seen), list: true };
  if (isObject(node.oneOf)) {
    // A discriminated union of shapes is too variable to police; stay lenient.
    return isStringEnum(node.oneOf) ? { kind: 'scalar' } : { kind: 'unknown' };
  }
  if (isObject(node.object)) {
    if (looksLikeConnection(node.object)) return { kind: 'connection' };
    return Object.keys(node.object).length === 0 ? { kind: 'unknown' } : { kind: 'object' };
  }
  return { kind: 'unknown' };
}

/** The field map for an entity node, or null when it is not an entity. */
function fieldsOf(node, graph, seen = new Set()) {
  if (typeof node === 'string') {
    if (PRIMITIVES.has(node) || seen.has(node)) return null;
    const target = graph.types?.[node];
    return target === undefined ? null : fieldsOf(target, graph, new Set([...seen, node]));
  }
  if (!isObject(node)) return null;
  if ('type' in node) return fieldsOf(node.type, graph, seen);
  if ('nullable' in node) return fieldsOf(node.nullable, graph, seen);
  if ('arrayOf' in node) return fieldsOf(node.arrayOf, graph, seen);
  return isObject(node.object) && !looksLikeConnection(node.object) ? node.object : null;
}

/**
 * Builds the compact index the runtime uses.
 *
 * `connectionTargets` maps a path (`job.tasks`) to its element type (`task`).
 * The graph cannot supply that, so pass 2 resolves it and hands it in here.
 */
function buildIndex(graph, connectionTargets) {
  const types = {};
  const inline = {};

  const describe = (owner, fieldName, node) => {
    const info = classify(node, graph);
    const entry = { kind: info.kind };
    if (info.list) entry.list = true;

    if (info.kind === 'connection') {
      const target = connectionTargets[`${owner}.${fieldName}`];
      if (target) entry.of = target;
    } else if (info.of) {
      entry.of = info.of; // an existing named type — reuse, never clone
    } else if (info.kind === 'object') {
      // Genuinely anonymous: give it a synthetic name so it stays walkable.
      const object = fieldsOf(node, graph);
      if (object) {
        const synthetic = `${owner}.${fieldName}`;
        inline[synthetic] = object;
        entry.of = synthetic;
      }
    }
    if (isObject(node) && typeof node.description === 'string') entry.description = node.description;
    return entry;
  };

  // Named global types.
  for (const [typeName, node] of Object.entries(graph.types ?? {})) {
    const object = fieldsOf(node, graph);
    if (!object) continue;
    types[typeName] = {
      fields: Object.fromEntries(
        Object.entries(object).map(([f, n]) => [f, describe(typeName, f, n)]),
      ),
    };
  }

  // Synthetic types for the inline objects discovered above. Registration
  // happens during the loop, so drain until stable.
  const done = new Set();
  let pending = Object.entries(inline);
  while (pending.length > 0) {
    for (const [name, object] of pending) {
      done.add(name);
      types[name] = {
        fields: Object.fromEntries(Object.entries(object).map(([f, n]) => [f, describe(name, f, n)])),
      };
    }
    pending = Object.entries(inline).filter(([name]) => !done.has(name));
  }

  // Root fields.
  const root = {};
  for (const [fieldName, rootNode] of Object.entries(graph.root ?? {})) {
    const expanded = graph.fields?.[`root.${fieldName}`] ?? rootNode;
    const info = classify(expanded, graph);
    const entry = { kind: info.kind };

    if (info.kind === 'connection') {
      const target = connectionTargets[`root.${fieldName}`];
      if (target) entry.of = target;
    } else if (info.of) {
      entry.of = info.of;
    } else if (info.kind === 'object') {
      const object = fieldsOf(expanded, graph);
      if (object) {
        types[`root.${fieldName}`] = {
          fields: Object.fromEntries(
            Object.entries(object).map(([f, n]) => [f, describe(`root.${fieldName}`, f, n)]),
          ),
        };
        entry.of = `root.${fieldName}`;
      }
    }

    if (isObject(expanded) && expanded.isWrite === true) entry.isWrite = true;
    const description = typeof rootNode === 'string' ? rootNode : rootNode?.description;
    if (typeof description === 'string' && description) entry.description = description;
    root[fieldName] = entry;
  }

  return {
    version: 1,
    generatedAt: graph.generatedAt,
    stats: {
      rootFields: Object.keys(root).length,
      types: Object.keys(types).length,
      connections: Object.keys(connectionTargets).length,
    },
    root,
    types,
  };
}

/** Every `<owner>.<field>` path in the graph whose field is a connection. */
function findConnectionPaths(graph) {
  const paths = [];
  for (const [typeName, node] of Object.entries(graph.types ?? {})) {
    const object = fieldsOf(node, graph);
    if (!object) continue;
    for (const [fieldName, fieldNode] of Object.entries(object)) {
      if (classify(fieldNode, graph).kind === 'connection') paths.push(`${typeName}.${fieldName}`);
    }
  }
  for (const fieldName of Object.keys(graph.root ?? {})) {
    const expanded = graph.fields?.[`root.${fieldName}`];
    if (expanded && classify(expanded, graph).kind === 'connection') paths.push(`root.${fieldName}`);
  }
  return paths;
}

/* -------------------------------------------------------------------------- */

async function main() {
  if (!GRANT_KEY) {
    log('PAVE_GRANT_KEY (or JOBTREAD_GRANT_KEY) is not set. Add it to .env and retry.');
    process.exit(2);
  }

  const client = new PaveClient({ grantKey: GRANT_KEY, endpoint: process.env.PAVE_ENDPOINT, timeoutMs: 60_000 });
  const { expand, resolveRefs } = createCrawler(client);
  const startedAt = Date.now();

  log('Reading the root field index…');
  const root = await fetchRoot(client);
  log(`  ${Object.keys(root).length} root fields`);

  log(`Resolving each root field (concurrency ${CONCURRENCY}, depth ${DEPTH})…`);
  const fields = {}, types = {}, errors = {}, visited = new Set();
  await pool(Object.keys(root), CONCURRENCY, async (field) => {
    try {
      const node = await expand(`root.${field}`);
      fields[`root.${field}`] = node;
      await resolveRefs(node, DEPTH, types, visited);
    } catch (error) {
      errors[`root.${field}`] = error.message;
    }
  });

  const graph = { generatedAt: new Date().toISOString(), root, fields, types };
  if (Object.keys(errors).length) graph.errors = errors;
  log(`  ${Object.keys(fields).length} resolved, ${Object.keys(types).length} types`);
  if (graph.errors) log(`  ${Object.keys(graph.errors).length} field(s) failed`);

  const connectionPaths = findConnectionPaths(graph);
  log(`Resolving ${connectionPaths.length} connection target type(s)…`);
  const connectionTargets = {};
  await pool(connectionPaths, CONCURRENCY, async (p) => {
    try {
      // Expected shape: { description, type: { arrayOf: "<typeName>" } }
      const node = await expand(`${p}.nodes`);
      const arrayOf = node?.type?.arrayOf ?? node?.arrayOf;
      if (typeof arrayOf === 'string') connectionTargets[p] = arrayOf;
    } catch {
      // A connection whose element type is not independently expandable; the
      // validator simply stays lenient inside it.
    }
  });
  log(`  resolved ${Object.keys(connectionTargets).length}`);

  const index = buildIndex(graph, connectionTargets);
  await mkdir(path.join(ROOT, 'generated'), { recursive: true });
  await writeFile(path.join(ROOT, 'generated', 'pave-schema.json'), `${JSON.stringify(graph)}\n`);
  await writeFile(path.join(ROOT, 'generated', 'pave-index.json'), `${JSON.stringify(index, null, 2)}\n`);

  log('');
  log(`Wrote generated/ in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
  log(`  pave-schema.json  ${Object.keys(graph.fields).length} fields, ${Object.keys(graph.types).length} types`);
  log(`  pave-index.json   ${index.stats.rootFields} root fields, ${index.stats.types} types, ${index.stats.connections} connections`);
}

main().catch((error) => {
  log(`\nBuild failed: ${error.message}`);
  process.exit(1);
});
