/**
 * The tools Claude can call, and the rules about what they may do.
 *
 * Six tools, in two groups:
 *
 *   curated   pave_whoami, pave_list_jobs      hand-written, fixed shape
 *   general   pave_query                       any selection, guarded
 *   schema    pave_schema_search/_expand       answered from memory
 *             pave_tutorials
 *
 * Writes deliberately stay curated. A mutation carries financial logic, external
 * side-effects and domain quirks that a generated schema cannot express, so the
 * validator never polices one and the guards below gate them explicitly.
 */
import { PaveClient, PaveError, isWriteSelection } from './pave.js';
import * as schema from './schema.js';

const GRANT_KEY = process.env.PAVE_GRANT_KEY || process.env.JOBTREAD_GRANT_KEY;
const ALLOW_WRITES = process.env.PAVE_ALLOW_WRITES === 'true';

/** Deletes are irreversible, so they need their own opt-in on top of writes. */
const ALLOW_DELETES = ALLOW_WRITES && process.env.PAVE_ALLOW_DELETES === 'true';

/** Set PAVE_VALIDATE=off to send selections without the pre-flight check. */
const VALIDATE = process.env.PAVE_VALIDATE !== 'off';

/** Tool results are fed back to the model, so cap the context they can burn. */
const MAX_RESULT_CHARS = 20_000;

export const isConfigured = Boolean(GRANT_KEY);
export const allowWrites = ALLOW_WRITES;
export const allowDeletes = ALLOW_DELETES;

/** Boot-time schema state, surfaced on /status. */
export const schemaStatus = {
  get loaded() { return schema.isLoaded; },
  get stats() { return schema.stats; },
  get fallbacks() { return schema.fallbacks(); },
  validate: VALIDATE,
};

/** Thrown when the pre-flight validator refuses a selection. */
class ValidationRejection extends Error {
  constructor(message) {
    super(message);
    this.rejectedLocally = true;
  }
}

let client = null;
function getClient() {
  if (!GRANT_KEY) throw new PaveError('No grant key. Set PAVE_GRANT_KEY in .env.');
  client ??= new PaveClient({
    grantKey: GRANT_KEY,
    endpoint: process.env.PAVE_ENDPOINT, // undefined -> the real API
    timeZone: process.env.PAVE_TIME_ZONE,
    // Opt-in, never opt-out: PAVE_NOTIFY=true is the only way a write reaches a
    // subcontractor's inbox. The API's own default is true.
    notify: process.env.PAVE_NOTIFY === 'true',
    // With the artifact loaded, id injection consults the schema instead of
    // guessing from shape. Cold, this falls through to the heuristic default.
    ...(schema.isLoaded && { prepare: schema.injectIdsUsingSchema }),
  });
  return client;
}

/** The organization nearly every read hangs off. Resolved once, then reused. */
let orgId = null;
async function organizationId() {
  if (orgId) return orgId;
  const result = await getClient().query({ currentGrant: { organization: { id: {}, name: {} } } });
  orgId = result?.currentGrant?.organization?.id;
  if (!orgId) throw new PaveError('Could not resolve an organization from this grant key.');
  return orgId;
}

/** Live introspection — only reached when generated/ is missing. */
function introspect(args) {
  schema.noteFallback();
  return getClient().query({ schema: { $: args } }, { autoInjectIds: false })
    .then((r) => r?.schema ?? null);
}

/* -------------------------------------------------------------------------- */
/* Definitions                                                                 */
/* -------------------------------------------------------------------------- */

const object = (properties, required) => ({
  type: 'object',
  properties,
  ...(required && { required }),
  additionalProperties: false,
});

export const tools = [
  {
    name: 'pave_whoami',
    description: 'Resolve the current grant key to its JobTread user and organization. Call this first when you need an organization id.',
    input_schema: object({}),
  },
  {
    name: 'pave_schema_search',
    description: 'Search the Pave schema for root fields matching a keyword (e.g. "job", "budget", "task", "invoice"). Use this to discover what the API can do before writing a query.',
    input_schema: object({ keyword: { type: 'string', description: 'Keyword to search for' } }, ['keyword']),
  },
  {
    name: 'pave_schema_expand',
    description: 'Inspect the exact input/output shape of one schema path, e.g. "root.job", "root.createJob", or a global type name like "jobStatus". Use this to learn which fields exist before selecting them.',
    input_schema: object({
      path: { type: 'string', description: 'e.g. root.job, root.createJob, jobStatus' },
    }, ['path']),
  },
  {
    name: 'pave_list_jobs',
    description: 'List jobs for the organization, newest first. Convenience wrapper around the jobs connection. Use pave_query for anything more specific.',
    input_schema: object({
      status: { type: 'string', description: 'Filter by status, e.g. created, pending, paid' },
      openOnly: { type: 'boolean', description: 'Only jobs that are not closed' },
      search: { type: 'string', description: 'Match job name, substring' },
      limit: { type: 'number', description: 'Max jobs to return, default 25' },
    }),
  },
  {
    name: 'pave_query',
    description:
      'Execute a raw Pave selection against the JobTread API and return the result. ' +
      'This is a JSON graph API, not REST or GraphQL: select a scalar with an empty object ({}), ' +
      'nest objects to traverse relations, and pass arguments at any level under "$". ' +
      'Do NOT include grantKey; it is added automatically. Missing "id: {}" selections are added automatically. ' +
      'Prefer server-side count/sum/group over fetching rows and counting them yourself.',
    input_schema: object({
      selection: {
        type: 'object',
        description: 'e.g. {"organization":{"$":{"id":"<orgId>"},"id":{},"jobs":{"$":{"size":10},"nodes":{"id":{},"name":{}}}}}',
        additionalProperties: true,
      },
    }, ['selection']),
  },
  {
    name: 'pave_tutorials',
    description: "Search JobTread's built-in API tutorials. Useful when you are unsure how to model a request.",
    input_schema: object({ search: { type: 'string' } }),
  },
];

/* -------------------------------------------------------------------------- */
/* Execution                                                                   */
/* -------------------------------------------------------------------------- */

const DELETE_PREFIX = /^(delete|remove|destroy|archive)[A-Z]/;

async function runTool(name, input) {
  switch (name) {
    case 'pave_whoami': {
      const result = await getClient().query({
        currentGrant: {
          organization: { id: {}, name: {} },
          user: { id: {}, name: {}, emailAddress: {} },
        },
      });
      orgId = result?.currentGrant?.organization?.id ?? orgId;
      return result;
    }

    case 'pave_schema_search': {
      const keyword = String(input.keyword ?? '');
      return schema.search(keyword) ?? introspect({ path: 'root', search: keyword });
    }

    case 'pave_schema_expand': {
      const schemaPath = String(input.path ?? '');
      // The artifact covers `root.<field>` and named types; anything deeper (or
      // a cold store) falls back to a live call.
      return schema.expand(schemaPath) ?? introspect({ path: schemaPath, expand: true });
    }

    case 'pave_list_jobs': {
      const limit = Number.isFinite(input.limit) ? Math.min(Number(input.limit), 100) : 25;
      const clauses = [
        input.status && ['status', String(input.status)],
        input.openOnly && ['closedOn', null],
        input.search && ['name', 'like', `%${String(input.search)}%`],
      ].filter(Boolean);

      const result = await getClient().query({
        organization: {
          $: { id: await organizationId() },
          id: {},
          jobs: {
            $: {
              size: limit,
              sortBy: [{ field: 'createdAt', order: 'desc' }],
              // One clause goes in bare; several are combined with `and`.
              ...(clauses.length && { where: clauses.length === 1 ? clauses[0] : { and: clauses } }),
            },
            nodes: { id: {}, name: {}, status: {}, closedOn: {}, createdAt: {} },
          },
        },
      });

      const jobs = result?.organization?.jobs?.nodes ?? [];
      return { count: jobs.length, jobs };
    }

    case 'pave_query': {
      const selection =
        typeof input.selection === 'string' ? JSON.parse(input.selection) : input.selection;
      if (!selection || typeof selection !== 'object') {
        throw new Error('`selection` must be a JSON object.');
      }

      if (!ALLOW_WRITES && isWriteSelection(selection)) {
        throw new Error(
          'This connector is read-only. Mutations (create*/update*/delete*) are refused. ' +
            'Set PAVE_ALLOW_WRITES=true in .env to enable them.',
        );
      }

      const deletes = Object.keys(selection).filter((k) => DELETE_PREFIX.test(k));
      if (deletes.length > 0 && !ALLOW_DELETES) {
        throw new Error(
          `Deletions are disabled (${deletes.join(', ')}). Creating and updating is allowed, but ` +
            'removing records requires PAVE_ALLOW_DELETES=true in .env. Tell the user this rather ' +
            'than trying to work around it with another field.',
        );
      }

      // Pre-flight: catch unknown fields and scalar/relation mix-ups locally,
      // before spending a network round trip discovering them.
      if (VALIDATE && schema.isLoaded) {
        const { errors } = schema.validateSelection(selection);
        if (errors.length > 0) throw new ValidationRejection(schema.formatValidationErrors(errors));
      }

      return getClient().query(selection);
    }

    case 'pave_tutorials':
      return getClient().query({
        tutorials: { $: input.search ? { search: String(input.search) } : {}, id: {}, description: {} },
      });

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

/**
 * The notice appended to a cut-off result.
 *
 * The old wording ("result too large, narrow the selection") told the model to
 * act but not what it was missing, so a truncated payload read like a complete
 * one and got summarised, counted and totalled as if it were whole. That is the
 * same failure as having no data at all: the model fills a gap it cannot see.
 *
 * Saying how much is missing, and naming the operations that are now invalid,
 * is what stops a partial page being reported as the full set.
 */
function truncationNotice(full, value) {
  const shown = Math.round((MAX_RESULT_CHARS / full.length) * 100);
  const counted = countRows(value);
  const rows = counted === null ? '' : ` The portion shown holds ${counted} rows, and there are more beyond it.`;
  return (
    `... [TRUNCATED \u2014 this result is INCOMPLETE. You are seeing roughly ${shown}% of it ` +
    `(${MAX_RESULT_CHARS.toLocaleString()} of ${full.length.toLocaleString()} characters).${rows}\n` +
    'Do NOT count, total, or summarise from what is shown \u2014 the numbers would be wrong and any list ' +
    'you produce would be missing rows. Re-run with server-side aggregation instead: ' +
    '{"$": {"group": {"by": [["<field>"]], "aggs": {"n": {"count": "id"}, "total": {"sum": "<field>"}}}}} ' +
    'makes the API compute the answer and returns a fraction of the size. Or narrow it with `where` and a smaller `size`.]'
  );
}

/** Largest `nodes` array in a result, so the notice can say how many rows are shown. */
function countRows(value, depth = 0) {
  if (depth > 6 || !value || typeof value !== 'object') return null;
  let best = null;
  for (const [key, child] of Object.entries(value)) {
    if (key === 'nodes' && Array.isArray(child)) best = Math.max(best ?? 0, child.length);
    else if (child && typeof child === 'object') {
      const found = countRows(child, depth + 1);
      if (found !== null) best = Math.max(best ?? 0, found);
    }
  }
  return best;
}

/**
 * Runs one tool call. Never throws: an error is returned as a tool result so the
 * model reads it and corrects itself on the next turn, which is the whole reason
 * Pave's messages (the id rule, auth, rate limits) are worth preserving.
 */
export async function executeTool(name, input) {
  const startedAt = Date.now();
  try {
    const value = await runTool(name, input ?? {});
    const full = JSON.stringify(value ?? null, null, 2);
    const truncated = full.length > MAX_RESULT_CHARS;
    const text = truncated ? `${full.slice(0, MAX_RESULT_CHARS)}\n${truncationNotice(full, value)}` : full;
    return {
      isError: false,
      content: value ?? null,
      text,
      truncated,
      durationMs: Date.now() - startedAt,
      rejectedLocally: false,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      isError: true,
      content: { error: message },
      text: message,
      durationMs: Date.now() - startedAt,
      rejectedLocally: error?.rejectedLocally === true,
    };
  }
}

/* -------------------------------------------------------------------------- */
/* Account context — resolved once, then constant                              */
/* -------------------------------------------------------------------------- */

/**
 * Entities that read questions actually traverse, measured over a full
 * checklist sweep. A map of their relations and connections is what the model
 * otherwise buys with `pave_schema_search` -> `pave_schema_expand` round trips,
 * which were half of all read tool calls.
 */
const MAPPED_TYPES = [
  'job', 'task', 'document', 'account', 'location', 'contact', 'costItem',
  'costGroup', 'payment', 'dailyLog', 'timeEntry', 'user', 'organization',
];

/**
 * A compact traversal map: which fields on each common type are relations or
 * connections, and what they point at. Scalar *names* are deliberately omitted
 * — there are hundreds, and the model needs `pave_schema_expand` for those
 * anyway. What it repeatedly could not answer without a call is "can I get from
 * job to tasks, and what is a task called?", which is exactly this.
 */
function buildTypeMap() {
  if (!schema.isLoaded) return '';
  const lines = [];
  for (const type of MAPPED_TYPES) {
    const fields = schema.schemaIndex.types?.[type]?.fields;
    if (!fields) continue;
    const rel = [], conn = [];
    for (const [name, entry] of Object.entries(fields)) {
      if (entry.kind === 'relation' && entry.of) rel.push(`${name}->${entry.of}`);
      else if (entry.kind === 'connection') conn.push(entry.of ? `${name}[]->${entry.of}` : `${name}[]`);
    }
    const scalars = Object.values(fields).filter((f) => f.kind === 'scalar').length;
    lines.push(`${type} (${scalars} scalars): ${[...rel, ...conn].join(' ')}`);
  }
  return lines.join('\n');
}

const TYPE_MAP = buildTypeMap();

/** Filled by warmUp(); constant for the life of the process once set. */
let accountFacts = '';

/**
 * Resolves the facts that never change for a grant key, so the model is told
 * them instead of spending a turn asking. Ten rows of a sweep opened with a
 * `pave_whoami` call purely to learn an organization id that was already
 * cached server-side.
 *
 * Safe to fail: without it the model simply falls back to calling pave_whoami.
 */
export async function warmUp() {
  if (!isConfigured) return;
  try {
    const result = await getClient().query({
      currentGrant: { organization: { id: {}, name: {} }, user: { id: {}, name: {} } },
    });
    const org = result?.currentGrant?.organization;
    const user = result?.currentGrant?.user;
    if (org?.id) {
      orgId = org.id;
      accountFacts =
        `You are working in the JobTread organization "${org.name}" (organizationId: ${org.id})` +
        `${user?.name ? `, as ${user.name}` : ''}. Use that organizationId directly — do not call pave_whoami for it.`;
    }
  } catch {
    // Leave it unset; pave_whoami still works.
  }
}

/**
 * The static half of the per-request context: account facts and the type map.
 * Constant after warmUp(), so it sits inside the cached prompt prefix.
 */
export function accountContext() {
  const parts = [accountFacts, TYPE_MAP && `Common entity traversals (-> relation, [] connection):\n${TYPE_MAP}`];
  return parts.filter(Boolean).join('\n\n');
}

/* -------------------------------------------------------------------------- */
/* System prompt                                                               */
/* -------------------------------------------------------------------------- */

const WRITE_GUIDANCE = `

WRITES ARE ENABLED. You can create and update real records in the user's live JobTread account via pave_query. Treat this seriously — these changes are visible to their team immediately.
${ALLOW_DELETES
  ? '- Deletions are also enabled. Always confirm the exact record with the user before deleting it.'
  : '- Deletions are DISABLED. If asked to delete something, say so plainly instead of trying to fake it by clearing fields.'}
- Mutations are named <verb><Noun>: createJob, updateDocument, and so on. Arguments go under "$".
- Read a new record back through the sibling root field: {"createJob": {"$": {...}, "createdJob": {"id": {}, "name": {}}}}. Always do this so you can report the real id.
- For updates, pass only the fields that change.
- Creation order matters: an account must exist before a location, and a location before a job. A job REQUIRES a locationId. If the user has not said which location, look up their existing ones and ask rather than inventing or silently picking one.
- Before writing, confirm you have every required field. Use pave_schema_expand on the mutation (e.g. root.createJob) to check its inputs instead of guessing.
- Never invent ids. Resolve real ones by querying first.
- If the user's request is ambiguous about what to change, ask one clarifying question before writing.
- After a successful write, state exactly what you created or changed, including the id.

Documents (proposals, change orders, invoices, vendor bills, vendor orders) are all createDocument. They share one shape, and every part of it has been verified:
- "type" is one of bidRequest, customerInvoice, customerOrder, vendorBill, vendorOrder. "name" MUST match the type: customerOrder takes "Proposal", "Selections" or "Change Order"; vendorBill takes "Bill" or "Expense". A change order is type customerOrder with name "Change Order".
- Line items are a FLAT object with "_type": "costItem" — not {"newCostItem": {...}}, and not "_type": "newCostItem". The schema variant is called newCostItem but the constant it requires is "costItem". Use "_type": "costGroup" for a group. Add an "id" to reference an existing item instead of creating one.
- A new cost item needs both costCodeId and costTypeId.
- "taxRate" is required and must be non-null. It is a RATE between 0 and 1, not a percentage.
- Provide either "dueDate" or "dueDays", never both — supplying both is rejected.
- "jobLocationName" (or jobLocationAddress) and "fromName" are required.
- "status" is only settable on updateDocument; createDocument rejects it.
- Read the result back through "createdDocument". The money fields are "price" and "cost" — there is no "totalCost". There is no "updatedDocument": after updateDocument, re-query {"document":{"$":{"id":"..."}}}.
A complete create is one call, e.g. {"createDocument":{"$":{"jobId":"...","accountId":"...","type":"customerOrder","name":"Change Order","taxRate":0,"dueDays":30,"fromName":"...","toName":"...","jobLocationName":"...","lineItems":[{"_type":"costItem","name":"...","quantity":1,"unitPrice":2400,"unitCost":2000,"costCodeId":"...","costTypeId":"..."}]},"createdDocument":{"id":{},"name":{},"price":{}}}}`;

const READ_ONLY_GUIDANCE = `

This connector is READ-ONLY. If the user asks you to create, update, or delete anything, explain that writes are disabled.`;

export const SYSTEM_PROMPT = `You are a helpful assistant with direct access to the user's JobTread account through the Pave API.

Use the tools to look up real data instead of guessing. Never invent ids, names, or numbers.

How the Pave API works:
- It is a JSON graph API. You describe the shape you want and the response mirrors it.
- Select a scalar with an empty object: {"name": {}}. Nest objects to traverse relations.
- Arguments go under "$" at any level: {"job": {"$": {"id": "..."}, "id": {}, "name": {}}}.
- Every entity you select fields from needs "id": {} in its own block. Missing ids are added for you automatically, so do not worry about it.
- Plural fields are connections taking $: {size, page, sortBy, where, group}. Select "nodes" for records and "nextPage" for the cursor.
- sortBy is [{"field": "createdAt", "order": "desc"}]. The order is lower-case — "DESC" is rejected. Valid values: "asc", "desc", "asc nulls first", "desc nulls last".
- To count without fetching rows, select the aggregate alone: {"tasks": {"count": {}}}. That is a complete, valid selection.
- Aggregates take the field as an ARGUMENT, not a sub-selection: {"documents": {"sum": {"$": ["price"]}}}. Writing {"sum": {"price": {}}} fails — sum/avg/min/max/values all work this way, and count takes no argument.
- where clauses use array shorthand: ["status","created"], ["price",">",100], ["name","like","%pool%"], ["closedOn",null], [["customer","id"],"!=",null].
- ONE clause goes in bare. SEVERAL must be wrapped in an object: {"and": [["type","=","customerOrder"], ["status","=","pending"]]}. Writing ["and", clause, clause] does NOT work — the "and" is read as a field name. Neither does a bare list of clauses.
- Relative dates are ISO8601 durations: {"datetime": {"fromNow": "-P5D"}} for five days ago, "-P1M" for a month. "-5 days" is rejected.
- size is capped at 100. For more, page with "page" and read "nextPage".
- For totals and counts, use server-side count/sum/min/max/avg or group. Never fetch all rows to count them yourself.
- When asked for records "under" or "across" a parent (all contacts under our accounts, every task on our jobs), query the ORGANIZATION-level collection and select the parent as a field — {"organization":{"contacts":{"nodes":{"name":{},"account":{"name":{},"type":{}}}}}}. Do not iterate the parents and query each one: 190 contacts across 549 accounts is 2 paged calls that way and 13+ the other.

Workflow:
1. Call pave_whoami first if you need the organization id.
2. If you are unsure which fields exist, call pave_schema_search then pave_schema_expand before querying. Do not guess field names.
3. If a query errors, read the error, fix the selection, and retry.

Two things worth knowing about this connector:
- The schema is held in memory, so pave_schema_search and pave_schema_expand answer instantly and cost nothing. Look a field up rather than guessing at it; guessing is the slower path here.
- Every selection is checked against that schema before it is sent. A reply beginning "Selection rejected by local schema validation" means nothing reached the API: it lists the exact field and what is wrong with it. Fix precisely what it names and resend.

Answer concisely in plain language. Summarize what you found rather than dumping raw JSON, and mention the concrete numbers and names you retrieved.${
  ALLOW_WRITES ? WRITE_GUIDANCE : READ_ONLY_GUIDANCE
}`;
