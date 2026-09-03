import { PaveClient, SchemaExplorer, PaveError, isWriteSelection, pave } from 'pave-client';

const GRANT_KEY = process.env.PAVE_GRANT_KEY || process.env.JOBTREAD_GRANT_KEY;
const ALLOW_WRITES = process.env.PAVE_ALLOW_WRITES === 'true';

/**
 * Deletes are irreversible, so they need their own opt-in on top of writes.
 * `PAVE_ALLOW_WRITES=true` alone permits create and update only.
 */
const ALLOW_DELETES = ALLOW_WRITES && process.env.PAVE_ALLOW_DELETES === 'true';

/** Tool results are fed back into the model, so cap how much context they burn. */
const MAX_RESULT_CHARS = 20000;

const DELETE_PREFIX = /^(delete|remove|destroy|archive)[A-Z]/;

export const isConfigured = Boolean(GRANT_KEY);
export const allowWrites = ALLOW_WRITES;
export const allowDeletes = ALLOW_DELETES;

/** Root fields in a selection that look like deletions. */
function deleteFields(selection) {
  return Object.keys(selection).filter((key) => DELETE_PREFIX.test(key));
}

let client = null;
let explorer = null;

function getClient() {
  if (!GRANT_KEY) {
    throw new PaveError('No grant key. Set PAVE_GRANT_KEY (or JOBTREAD_GRANT_KEY) in .env.');
  }
  if (!client) {
    client = new PaveClient({
      grantKey: GRANT_KEY,
      endpoint: process.env.PAVE_ENDPOINT, // undefined -> the real API
      autoInjectIds: true,
      timeoutMs: 30000,
      timeZone: process.env.PAVE_TIME_ZONE,
    });
  }
  return client;
}

function getExplorer() {
  if (!explorer) {
    explorer = new SchemaExplorer(getClient(), { cacheFile: '.pave-schema-cache.json' });
    explorer.loadCache().catch(() => {});
  }
  return explorer;
}

/** The organization nearly every read hangs off. Resolved once, then reused. */
let cachedOrgId = null;
async function getOrganizationId() {
  if (cachedOrgId) return cachedOrgId;
  const result = await getClient().query({
    currentGrant: { organization: { id: {}, name: {} } },
  });
  const id = result?.currentGrant?.organization?.id;
  if (!id) throw new PaveError('Could not resolve an organization from this grant key.');
  cachedOrgId = id;
  return id;
}

/* -------------------------------------------------------------------------- */
/* Tool definitions (Anthropic native tools, no MCP server involved)           */
/* -------------------------------------------------------------------------- */

export const tools = [
  {
    name: 'pave_whoami',
    description:
      'Resolve the current grant key to its JobTread user and organization. Call this first when you need an organization id.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'pave_schema_search',
    description:
      'Search the Pave schema for root fields matching a keyword (e.g. "job", "budget", "task", "invoice"). Use this to discover what the API can do before writing a query.',
    input_schema: {
      type: 'object',
      properties: { keyword: { type: 'string', description: 'Keyword to search for' } },
      required: ['keyword'],
      additionalProperties: false,
    },
  },
  {
    name: 'pave_schema_expand',
    description:
      'Inspect the exact input/output shape of one schema path, e.g. "root.job", "root.createJob", or a global type name like "jobStatus". Set resolve=true to also follow lazy type references. Use this to learn which fields exist before selecting them.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'e.g. root.job, root.createJob, jobStatus' },
        resolve: { type: 'boolean', description: 'Recursively resolve named type references' },
        depth: { type: 'number', description: 'Resolution depth, default 2' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'pave_list_jobs',
    description:
      'List jobs for the organization, newest first. Convenience wrapper around the jobs connection. Use pave_query for anything more specific.',
    input_schema: {
      type: 'object',
      properties: {
        status: { type: 'string', description: 'Filter by status, e.g. created, pending, paid' },
        openOnly: { type: 'boolean', description: 'Only jobs that are not closed' },
        search: { type: 'string', description: 'Match job name, substring' },
        limit: { type: 'number', description: 'Max jobs to return, default 25' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'pave_query',
    description:
      'Execute a raw Pave selection against the JobTread API and return the result. ' +
      'This is a JSON graph API, not REST or GraphQL: select a scalar with an empty object ({}), ' +
      'nest objects to traverse relations, and pass arguments at any level under "$". ' +
      'Do NOT include grantKey; it is added automatically. Missing "id: {}" selections are added automatically. ' +
      'Prefer server-side count/sum/group over fetching rows and counting them yourself.',
    input_schema: {
      type: 'object',
      properties: {
        selection: {
          type: 'object',
          description:
            'The selection, e.g. {"organization":{"$":{"id":"<orgId>"},"id":{},"jobs":{"$":{"size":10},"nodes":{"id":{},"name":{}}}}}',
          additionalProperties: true,
        },
      },
      required: ['selection'],
      additionalProperties: false,
    },
  },
  {
    name: 'pave_tutorials',
    description:
      "Search JobTread's built-in API tutorials. Useful when you are unsure how to model a request.",
    input_schema: {
      type: 'object',
      properties: { search: { type: 'string' } },
      additionalProperties: false,
    },
  },
];

/* -------------------------------------------------------------------------- */
/* Execution                                                                   */
/* -------------------------------------------------------------------------- */

async function runTool(name, input) {
  switch (name) {
    case 'pave_whoami': {
      const result = await getClient().query({
        currentGrant: {
          organization: { id: {}, name: {} },
          user: { id: {}, name: {}, emailAddress: {} },
        },
      });
      cachedOrgId = result?.currentGrant?.organization?.id ?? cachedOrgId;
      return result;
    }

    case 'pave_schema_search':
      return getExplorer().search(String(input.keyword ?? ''));

    case 'pave_schema_expand': {
      const path = String(input.path ?? '');
      if (!input.resolve) return getExplorer().expand(path);
      const depth = Number.isFinite(input.depth) ? Number(input.depth) : 2;
      return getExplorer().resolve(path, depth);
    }

    case 'pave_list_jobs': {
      const orgId = await getOrganizationId();
      const limit = Number.isFinite(input.limit) ? Math.min(Number(input.limit), 100) : 25;

      const connection = pave
        .organization(orgId)
        .connection('jobs')
        .size(limit)
        .sortBy('createdAt', 'desc')
        .select('name', 'status', 'closedOn', 'createdAt');

      if (input.status) connection.where(['status', String(input.status)]);
      if (input.openOnly) connection.where(['closedOn', null]);
      if (input.search) connection.where(['name', 'like', `%${String(input.search)}%`]);

      const result = await connection.fetch(getClient());
      return { count: result.nodes?.length ?? 0, jobs: result.nodes ?? [] };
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

      const deletes = deleteFields(selection);
      if (deletes.length > 0 && !ALLOW_DELETES) {
        throw new Error(
          `Deletions are disabled (${deletes.join(', ')}). Creating and updating is allowed, but ` +
            'removing records requires PAVE_ALLOW_DELETES=true in .env. Tell the user this rather ' +
            'than trying to work around it with another field.',
        );
      }

      return getClient().query(selection);
    }

    case 'pave_tutorials':
      return getExplorer().tutorials(input.search ? String(input.search) : undefined);

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

/**
 * Runs one tool call and returns a result shaped for both the Anthropic
 * tool_result block and the browser UI. Never throws.
 */
export async function executeTool(name, input) {
  try {
    const value = await runTool(name, input ?? {});
    let text = JSON.stringify(value ?? null, null, 2);
    if (text.length > MAX_RESULT_CHARS) {
      text = `${text.slice(0, MAX_RESULT_CHARS)}\n... [truncated: result too large, narrow the selection or use count/sum/group]`;
    }
    return { isError: false, content: value ?? null, text };
  } catch (error) {
    // Pave errors carry actionable guidance (the id rule, auth, rate limits);
    // hand that to the model so it can correct itself on the next turn.
    const message =
      error instanceof PaveError
        ? `${error.name}: ${error.message}`
        : error instanceof Error
          ? error.message
          : String(error);
    return { isError: true, content: { error: message }, text: message };
  }
}

const READ_ONLY_GUIDANCE = `

This connector is READ-ONLY. If the user asks you to create, update, or delete anything, explain that writes are disabled.`;

const WRITE_GUIDANCE = `

WRITES ARE ENABLED. You can create and update real records in the user's live JobTread account via pave_query. Treat this seriously — these changes are visible to their team immediately.
${
  ALLOW_DELETES
    ? '- Deletions are also enabled. Always confirm the exact record with the user before deleting it.'
    : '- Deletions are DISABLED. If asked to delete something, say so plainly instead of trying to fake it by clearing fields.'
}
- Mutations are named <verb><Noun>: createJob, updateDocument, and so on. Arguments go under "$".
- Read a new record back through the sibling root field: {"createJob": {"$": {...}, "createdJob": {"id": {}, "name": {}}}}. Always do this so you can report the real id.
- For updates, pass only the fields that change.
- Creation order matters: an account must exist before a location, and a location before a job. A job REQUIRES a locationId. If the user has not said which location, look up their existing ones and ask rather than inventing or silently picking one.
- Before writing, confirm you have every required field. Use pave_schema_expand on the mutation (e.g. root.createJob) to check its inputs instead of guessing.
- Never invent ids. Resolve real ones by querying first.
- If the user's request is ambiguous about what to change, ask one clarifying question before writing.
- After a successful write, state exactly what you created or changed, including the id.`;

export const SYSTEM_PROMPT = `You are a helpful assistant with direct access to the user's JobTread account through the Pave API.

Use the tools to look up real data instead of guessing. Never invent ids, names, or numbers.

How the Pave API works:
- It is a JSON graph API. You describe the shape you want and the response mirrors it.
- Select a scalar with an empty object: {"name": {}}. Nest objects to traverse relations.
- Arguments go under "$" at any level: {"job": {"$": {"id": "..."}, "id": {}, "name": {}}}.
- Every entity you select fields from needs "id": {} in its own block. Missing ids are added for you automatically, so do not worry about it.
- Plural fields are connections taking $: {size, page, sortBy, where, group}. Select "nodes" for records and "nextPage" for the cursor.
- where clauses use array shorthand: ["status","created"], ["price",">",100], ["name","like","%pool%"], ["closedOn",null], [["customer","id"],"!=",null].
- For totals and counts, use server-side count/sum/min/max/avg or group. Never fetch all rows to count them yourself.

Workflow:
1. Call pave_whoami first if you need the organization id.
2. If you are unsure which fields exist, call pave_schema_search then pave_schema_expand before querying. Do not guess field names.
3. If a query errors, read the error, fix the selection, and retry.

Answer concisely in plain language. Summarize what you found rather than dumping raw JSON, and mention the concrete numbers and names you retrieved.${
  ALLOW_WRITES ? WRITE_GUIDANCE : READ_ONLY_GUIDANCE
}`;
