/**
 * Pre-flight validator tests. Run with `npm test`.
 *
 * These run against the real generated index, so they double as a check that
 * `npm run build:schema` produced something usable. If generated/ is missing the
 * suite skips rather than fails — a fresh checkout has not built yet.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { validateSelection, injectIdsUsingSchema } from '../src/schema.js';
import { injectIds } from '../src/pave.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let index = null;
try {
  index = JSON.parse(readFileSync(path.join(ROOT, 'generated/pave-index.json'), 'utf8'));
} catch {
  index = null;
}

const cases = [
  // [name, selection, expected error count]
  ['accepts a valid nested connection',
    { organization: { $: { id: 'x' }, id: {}, jobs: { $: { size: 10 }, nodes: { id: {}, name: {} }, count: {} } } }, 0],
  ['accepts a deeply nested valid selection',
    { organization: { $: { id: 'x' }, jobs: { nodes: { id: {}, location: { id: {}, name: {} }, tasks: { nodes: { id: {}, name: {} } } } } } }, 0],
  ['rejects an unknown field on a known type',
    { job: { $: { id: 'x' }, titel: {} } }, 1],
  ['rejects an unknown root field',
    { jobss: { id: {} } }, 1],
  ['rejects a scalar given a sub-selection',
    { job: { $: { id: 'x' }, name: { first: {} } } }, 1],
  ['rejects a relation selected as a scalar',
    { job: { $: { id: 'x' }, location: {} } }, 1],
  ['rejects a connection selected as a scalar',
    { job: { $: { id: 'x' }, tasks: {} } }, 1],
  ['rejects an entity field placed directly on a connection',
    { job: { $: { id: 'x' }, tasks: { name: {} } } }, 1],
  ['walks inline objects',
    { job: { $: { id: 'x' }, taskSummary: { completed: {}, bogus: {} } } }, 1],
  ['reports every problem in one pass',
    { job: { $: { id: 'x' }, titel: {}, location: {}, name: { x: {} } } }, 3],

  // Leniency: these must never be rejected.
  ['skips mutations entirely (writes stay curated)',
    { createJob: { $: { name: 'x' }, createdJob: { id: {}, bogusField: {} } } }, 0],
  ['skips reserved root fields',
    { currentGrant: { organization: { id: {} } } }, 0],
  ['allows an aliased aggregate',
    { job: { $: { id: 'x' }, documents: { priceSum: { _: 'sum', $: 'price' } } } }, 0],
  ['allows an aliased connection',
    { organization: { $: { id: 'x' }, scheduledTasks: { _: 'tasks', $: { where: ['isToDo', false] }, count: {} } } }, 0],
];

describe('validateSelection', { skip: index === null ? 'generated/pave-index.json missing — run npm run build:schema' : false }, () => {
  for (const [name, selection, expected] of cases) {
    it(name, () => {
      const { errors } = validateSelection(selection, index);
      assert.equal(
        errors.length,
        expected,
        `expected ${expected} error(s), got ${errors.length}:\n${errors.map((e) => `  ${e.path}: ${e.message}`).join('\n')}`,
      );
    });
  }

  it('stays silent when the index is missing', () => {
    const { errors, skipped } = validateSelection({ anything: {} }, null);
    assert.equal(errors.length, 0);
    assert.equal(skipped, 'no-index');
  });

  it('suggests a close match for a misspelt field', () => {
    const { errors } = validateSelection({ job: { $: { id: 'x' }, nam: {} } }, index);
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /Did you mean/);
    assert.match(errors[0].message, /name/);
  });
});

/**
 * Id-injection regression tests.
 *
 * Pave rejects an entity selection missing `id: {}`, and equally rejects an
 * `id` on something that is not an entity. The second case is the dangerous
 * one: the model's selection is already correct, so it cannot recover from the
 * error and simply retries until the turn budget runs out. Both directions are
 * pinned here because a consolidation pass already silently broke one of them.
 */
describe('injectIds', () => {
  const idIn = (selection, pick) => 'id' in pick(injectIds(selection));

  it('adds id to a plain entity block', () => {
    assert.equal(idIn({ job: { name: {} } }, (x) => x.job), true);
  });

  it('adds id to a connection nodes block', () => {
    assert.equal(idIn({ org: { jobs: { nodes: { name: {} } } } }, (x) => x.org.jobs.nodes), true);
  });

  it('leaves a connection wrapper alone', () => {
    assert.equal(idIn({ org: { jobs: { nodes: { id: {} } } } }, (x) => x.org.jobs), false);
  });

  it('never adds id inside an aggregate, even with nested fields', () => {
    for (const agg of ['sum', 'count', 'avg', 'min', 'max', 'values']) {
      assert.equal(
        idIn({ org: { documents: { [agg]: { price: {} } } } }, (x) => x.org.documents[agg]),
        false,
        `${agg} must not receive an id`,
      );
    }
  });

  it('never adds id to a cursor field', () => {
    for (const cursor of ['nextPage', 'previousPage', 'withValues']) {
      assert.equal(
        idIn({ org: { jobs: { [cursor]: { x: {} } } } }, (x) => x.org.jobs[cursor]),
        false,
        `${cursor} must not receive an id`,
      );
    }
  });

  it('leaves an aliased block alone', () => {
    assert.equal(idIn({ org: { total: { _: 'sum', $: 'price' } } }, (x) => x.org.total), false);
  });

  it('does not mutate the input', () => {
    const input = { job: { name: {} } };
    injectIds(input);
    assert.deepEqual(input, { job: { name: {} } });
  });
});

/**
 * Schema-aware id injection.
 *
 * Shape alone cannot tell an entity from an inline object, which is why the
 * structural heuristic put an `id` on `job.taskSummary` and the model could not
 * recover. These pin the cases the checklist re-run actually hit.
 */
describe('injectIdsUsingSchema', () => {
  const idAt = (selection, pick) => index && 'id' in pick(injectIdsUsingSchema(selection, index));
  const skip = { skip: index ? false : 'generated/pave-index.json missing' };

  it('does not add id to an inline object', skip, () => {
    assert.equal(idAt({ organization: { $: { id: 'x' }, jobs: { nodes: { taskSummary: { total: {} } } } } },
      (o) => o.organization.jobs.nodes.taskSummary), false);
  });

  it('does not add id to an aggregate', skip, () => {
    assert.equal(idAt({ organization: { $: { id: 'x' }, documents: { sum: { price: {} } } } },
      (o) => o.organization.documents.sum), false);
  });

  it('still adds id to a connection nodes block', skip, () => {
    assert.equal(idAt({ organization: { $: { id: 'x' }, jobs: { nodes: { name: {} } } } },
      (o) => o.organization.jobs.nodes), true);
  });

  it('still adds id to a relation', skip, () => {
    assert.equal(idAt({ organization: { $: { id: 'x' }, jobs: { nodes: { location: { name: {} } } } } },
      (o) => o.organization.jobs.nodes.location), true);
  });

  it('falls back to the heuristic with no index', () => {
    const out = injectIdsUsingSchema({ job: { name: {} } }, null);
    assert.equal('id' in out.job, true);
  });
});

/**
 * `$` argument validation. Every rejection here maps to an error the live API
 * returned during the checklist re-run.
 */
describe('validateSelection: $ arguments', () => {
  const docs = (args) => ({ organization: { $: { id: 'x' }, id: {}, documents: { $: args, nodes: { id: {}, type: {} } } } });
  const errs = (args) => validateSelection(docs(args), index).errors.length;
  const skip = { skip: index ? false : 'generated/pave-index.json missing' };

  it('rejects ["and", …] array form', skip, () => {
    assert.ok(errs({ where: ['and', ['type', '=', 'x'], ['status', '=', 'y']] }) > 0);
  });

  it('rejects a bare list of clauses', skip, () => {
    assert.ok(errs({ where: [['type', '=', 'x'], ['status', '=', 'y']] }) > 0);
  });

  it('rejects a non-ISO8601 fromNow', skip, () => {
    assert.ok(errs({ where: { '<=': [{ field: 'createdAt' }, { datetime: { fromNow: '-5 days' } }] } }) > 0);
  });

  it('rejects size over 100', skip, () => assert.ok(errs({ size: 200 }) > 0));
  it('rejects an upper-case sort order', skip, () =>
    assert.ok(errs({ sortBy: [{ field: 'createdAt', order: 'DESC' }] }) > 0));

  it('accepts the valid forms', skip, () => {
    assert.equal(errs({ where: ['status', 'pending'] }), 0);
    assert.equal(errs({ where: ['price', '>', 100] }), 0);
    assert.equal(errs({ where: { and: [['type', '=', 'x'], ['status', '=', 'y']] } }), 0);
    assert.equal(errs({ where: { '<=': [{ field: 'createdAt' }, { datetime: { fromNow: '-P5D' } }] } }), 0);
    assert.equal(errs({ size: 100, sortBy: [{ field: 'createdAt', order: 'desc' }] }), 0);
  });
});

/**
 * Mutations must never receive an `id`.
 *
 * `{ createDocument: { $: {...}, createdDocument: {...} } }` — the mutation is
 * an operation, not a record, and the API rejects an id on it with
 * `The field "id" does not exist at "createDocument"`. The read-back child is a
 * real entity and does need one.
 *
 * This was the single largest failure class in the write rows of a full sweep,
 * caused by falling back to the structural heuristic for anything isWrite.
 */
describe('injectIdsUsingSchema: mutations', () => {
  const skip = { skip: index ? false : 'generated/pave-index.json missing' };
  const shape = (m, readBack) => ({ [m]: { $: { name: 'x' }, [readBack]: { name: {} } } });

  it('does not add id to the mutation block', skip, () => {
    for (const [m, rb] of [['createDocument', 'createdDocument'], ['createCostItem', 'createdCostItem'], ['createJob', 'createdJob']]) {
      const out = injectIdsUsingSchema(shape(m, rb), index);
      assert.equal('id' in out[m], false, `${m} must not receive an id`);
    }
  });

  it('does add id to the read-back entity', skip, () => {
    for (const [m, rb] of [['createDocument', 'createdDocument'], ['createCostItem', 'createdCostItem'], ['createJob', 'createdJob']]) {
      const out = injectIdsUsingSchema(shape(m, rb), index);
      assert.equal('id' in out[m][rb], true, `${rb} must receive an id`);
    }
  });

  it('preserves mutation arguments untouched', skip, () => {
    const out = injectIdsUsingSchema({ createJob: { $: { name: 'Heritage', locationId: '22P' } } }, index);
    assert.deepEqual(out.createJob.$, { name: 'Heritage', locationId: '22P' });
    assert.equal('id' in out.createJob, false);
  });
});
