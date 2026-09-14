/**
 * HTTP surface and the agent loop.
 *
 *   GET  /status   what the connector can do right now
 *   POST /chat     one user message in, one answer out
 *   GET  /*        the chat UI from public/
 *
 * The browser only ever sends and receives plain text. Every tool call and
 * thinking block stays here and comes back as display metadata, so the client
 * never has to know how the loop works.
 */
import 'dotenv/config';
import path from 'node:path';
import { appendFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import Anthropic from '@anthropic-ai/sdk';
import express from 'express';

import {
  SYSTEM_PROMPT, accountContext, allowDeletes, allowWrites, executeTool, isConfigured,
  schemaStatus, tools, warmUp,
} from './tools.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5';
/** How many assistant -> tool -> assistant round trips to allow per message. */
const MAX_TURNS = Number(process.env.PAVE_MAX_TURNS || 70);
/** Thinking tokens count toward max_tokens, so leave room for both. */
const MAX_TOKENS = Number(process.env.ANTHROPIC_MAX_TOKENS || 16_000);
/** Set ANTHROPIC_THINKING=off to hide the reasoning and skip the extra tokens. */
const THINKING = process.env.ANTHROPIC_THINKING !== 'off';
/** Optional depth control: minimal | low | medium | high. */
const EFFORT = process.env.ANTHROPIC_EFFORT;

const WRAP_UP =
  'You have used all the tool calls available for this message, so do not request another one. ' +
  "Answer the user's question now using only what you have already gathered, and state briefly " +
  'what is still unknown or unverified.';

/* -------------------------------------------------------------------------- */
/* Telemetry                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * One run is one POST /chat. `tool_call_count` and `duration_ms` are the
 * headline numbers because tool-shape trial and error dominates the cost: a
 * single message used to burn five to fifteen failed calls rediscovering
 * shapes. Counting failures separately is what makes the schema artifact and
 * the pre-flight validator judgeable. Appends to metrics/runs.jsonl.
 */
function startRun({ label, model, prompt }) {
  const startedAt = Date.now();
  const byTool = {};
  let calls = 0, failed = 0, rejected = 0, turns = 0;

  return {
    recordTurn: () => (turns += 1),
    recordToolCall({ name, isError, durationMs = 0, rejectedLocally }) {
      calls += 1;
      if (isError) failed += 1;
      if (rejectedLocally) rejected += 1;
      const entry = (byTool[name] ??= { calls: 0, failed: 0, ms: 0 });
      entry.calls += 1;
      entry.ms += durationMs;
      if (isError) entry.failed += 1;
    },
    async finish({ stopReason, schemaFallbacks = 0, error = null }) {
      const record = {
        ts: new Date().toISOString(),
        label: label ?? null,
        model,
        ...(prompt && { prompt: prompt.slice(0, 200) }),
        tool_call_count: calls,
        failed_tool_calls: failed,
        duration_ms: Date.now() - startedAt,
        turns,
        stop_reason: stopReason,
        validator_rejections: rejected,
        schema_fallbacks: schemaFallbacks,
        by_tool: byTool,
        ...(error && { error }),
      };
      if (process.env.PAVE_METRICS !== 'off') {
        try {
          await mkdir(path.join(ROOT, 'metrics'), { recursive: true });
          await appendFile(path.join(ROOT, 'metrics', 'runs.jsonl'), `${JSON.stringify(record)}\n`);
        } catch {
          // Telemetry must never take the request down with it.
        }
      }
      return record;
    },
  };
}

/** The one-line server log for a finished run. */
function formatRun(r) {
  const parts = [
    r.label && `[${r.label}]`,
    `${r.tool_call_count} tool calls`,
    `${r.failed_tool_calls} failed`,
    `${(r.duration_ms / 1000).toFixed(1)}s`,
    `${r.turns} turns`,
    r.validator_rejections > 0 && `${r.validator_rejections} caught pre-flight`,
    r.schema_fallbacks > 0 && `${r.schema_fallbacks} schema fallbacks`,
  ];
  return parts.filter(Boolean).join(' · ');
}

/* -------------------------------------------------------------------------- */
/* Routes                                                                      */
/* -------------------------------------------------------------------------- */

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(ROOT, 'public')));

app.get('/status', (_req, res) => {
  res.json({
    connected: isConfigured,
    readOnly: !allowWrites,
    allowDeletes,
    thinking: THINKING,
    schema: {
      loaded: schemaStatus.loaded,
      validate: schemaStatus.validate && schemaStatus.loaded,
      ...(schemaStatus.stats ?? {}),
    },
  });
});

/**
 * The system prompt and tool definitions are identical on every turn and total
 * several thousand tokens, so they are resent 30-50 times on a heavy question.
 * A cache breakpoint on the system block covers everything before it — tools
 * included — turning that into a cache read.
 *
 * The date lives in its own uncached block on purpose. Folding it into the
 * cached text would invalidate the cache the moment it changed, and the model
 * genuinely needs it: without one it burns turns deriving "this week" from
 * whatever timestamps it happens to see.
 */
function systemBlocks() {
  const context = accountContext();
  return [
    { type: 'text', text: SYSTEM_PROMPT },
    // Account facts and the type map are constant once warmUp() has run, so the
    // cache breakpoint goes after them: everything above is written once and
    // read back on every later turn.
    { type: 'text', text: context || ' ', cache_control: { type: 'ephemeral' } },
    { type: 'text', text: `Today's date is ${new Date().toISOString().slice(0, 10)}.` },
  ];
}

function buildRequest(messages, withThinking, allowTools) {
  return {
    model: MODEL,
    max_tokens: MAX_TOKENS,
    system: systemBlocks(),
    tools,
    messages,
    // The wrap-up call keeps the tool definitions (the transcript references
    // them) but forbids another call, so the model has to answer.
    ...(allowTools ? {} : { tool_choice: { type: 'none' } }),
    // Adaptive is the current thinking mode; the older { type: 'enabled',
    // budget_tokens } form is rejected by Sonnet 5 and later. `display` defaults
    // to 'omitted' on these models, so opt in to get readable summaries.
    ...(withThinking && { thinking: { type: 'adaptive', display: 'summarized' } }),
    ...(EFFORT && { output_config: { effort: EFFORT } }),
  };
}

/**
 * How much replayed conversation to carry forward. Tool results are capped at
 * 20k characters each, so a long research thread would otherwise grow past the
 * point where resending it every turn is sensible.
 */
const TRANSCRIPT_MAX_CHARS = Number(process.env.PAVE_TRANSCRIPT_MAX_CHARS || 120_000);

/**
 * Bounds the transcript without corrupting it.
 *
 * A `tool_result` block must be preceded by the `tool_use` block it answers, and
 * thinking blocks have to travel with the tool_use blocks they accompanied — so
 * turns cannot be dropped individually. This drops whole exchanges from the
 * front instead: an exchange starts at a plain user message, and everything
 * after it belongs to that exchange until the next one begins.
 *
 * Losing the oldest exchange degrades gracefully; splitting a tool_use from its
 * tool_result does not — the API rejects the request outright.
 */
function trimTranscript(turns, maxChars = TRANSCRIPT_MAX_CHARS) {
  if (JSON.stringify(turns).length <= maxChars) return turns;
  const out = [...turns];
  const startsExchange = (t) => t.role === 'user' && typeof t.content === 'string';
  while (out.length > 2 && JSON.stringify(out).length > maxChars) {
    out.shift();
    while (out.length > 2 && !startsExchange(out[0])) out.shift();
  }
  return out;
}

app.post('/chat', async (req, res) => {
  if (!isConfigured) {
    return res.status(400).json({ error: 'PAVE_GRANT_KEY is not set. Add it to .env and restart.' });
  }
  const { messages, label } = req.body ?? {};
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: 'Body must include a non-empty "messages" array.' });
  }

  // `label` is optional and only set by the benchmark harness, so a run can be
  // matched to its baseline in metrics/runs.jsonl.
  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  const run = startRun({
    label: typeof label === 'string' ? label : null,
    model: MODEL,
    prompt: typeof lastUser?.content === 'string' ? lastUser.content : null,
  });
  const fallbacksBefore = schemaStatus.fallbacks;

  /**
   * Signatures of calls that have already failed, so an identical retry can be
   * named as such. In the checklist re-run the model re-sent the same malformed
   * `where` clause four turns running; nothing in the loop noticed, and each
   * attempt cost a full turn of inference. Repeating the API's error verbatim
   * clearly was not enough to break the cycle, so say what changed instead.
   */
  const failedBefore = new Map();

  try {
    // The conversation we extend locally as tools run. The browser only ever
    // sends plain user/assistant text; tool and thinking traffic stays here.
    const working = messages.map(({ role, content }) => ({ role, content }));
    const textParts = [];
    const thinking = [];
    const toolCalls = [];
    let stopReason = null;
    let useThinking = THINKING;

    /**
     * One call to the model, with two recoveries.
     *
     * Retrying is safe: tools run *after* this returns, so a failed send has no
     * side effects and `working` still holds every result gathered so far.
     * Without this a single dropped connection throws away the whole run — two
     * rows of a 69-row sweep died at turn 26 that way, each discarding ~6
     * minutes of work that was already paid for.
     *
     * The conversation grows by up to MAX_RESULT_CHARS per tool call, so late
     * turns post a large body; that is the point at which the connection tends
     * to drop.
     */
    const send = async (allowTools) => {
      for (let attempt = 0; ; attempt += 1) {
        try {
          return await anthropic.messages.create(buildRequest(working, useThinking, allowTools));
        } catch (err) {
          // This model does not support adaptive thinking — carry on without it.
          if (useThinking && err?.status === 400 && /thinking/i.test(err?.message ?? '')) {
            useThinking = false;
            continue;
          }
          const transient =
            err?.status === undefined || err.status === 429 || err.status >= 500;
          if (!transient || attempt >= 3) throw err;
          const backoff = Math.min(1000 * 2 ** attempt, 8000);
          console.log(`  retrying after ${err.message} (attempt ${attempt + 1}, ${backoff}ms)`);
          await new Promise((r) => setTimeout(r, backoff));
        }
      }
    };

    /**
     * Text from a turn that ends in a tool call is progress narration, not the
     * answer, so it joins the reasoning stream. Only the final turn's text is
     * presented as the reply.
     */
    const collect = (response, turn, isFinal) => {
      for (const block of response.content) {
        if (block.type === 'text' && block.text.trim()) {
          if (isFinal) textParts.push(block.text);
          else thinking.push({ turn, type: 'note', text: block.text });
        } else if (block.type === 'thinking' && block.thinking?.trim()) {
          thinking.push({ turn, type: 'thinking', text: block.thinking });
        } else if (block.type === 'redacted_thinking') {
          thinking.push({ turn, type: 'redacted', text: null });
        }
      }
    };

    for (let turn = 0; turn < MAX_TURNS; turn += 1) {
      const response = await send(true);
      run.recordTurn();
      stopReason = response.stop_reason;

      const toolUses = response.content.filter((b) => b.type === 'tool_use');
      const isFinal = response.stop_reason !== 'tool_use' || toolUses.length === 0;
      collect(response, turn + 1, isFinal);
      if (isFinal) {
        // The answering turn belongs in the transcript too, otherwise the next
        // question replays the tool results without the conclusion drawn from them.
        working.push({ role: 'assistant', content: response.content });
        break;
      }

      // Pushed whole and unmodified: thinking blocks must travel back alongside
      // the tool_use blocks they accompanied or the API rejects the turn.
      working.push({ role: 'assistant', content: response.content });

      const results = [];
      for (const toolUse of toolUses) {
        const result = await executeTool(toolUse.name, toolUse.input);
        run.recordToolCall({ name: toolUse.name, ...result });

        if (result.isError) {
          const signature = `${toolUse.name}:${JSON.stringify(toolUse.input ?? null)}`;
          const seen = (failedBefore.get(signature) ?? 0) + 1;
          failedBefore.set(signature, seen);
          if (seen > 1) {
            result.text +=
              `\n\nNote: this is attempt ${seen} with a byte-identical input, and it failed the same way ` +
              'each time. Repeating it will not work. Change the shape of the call — or if you are ' +
              'unsure what shape is correct, call pave_schema_expand on the path first, or answer ' +
              'with what you already have and say which part you could not retrieve.';
          }
        }
        toolCalls.push({
          id: toolUse.id,
          name: toolUse.name,
          serverName: 'pave',
          input: toolUse.input ?? null,
          result: { isError: result.isError, content: result.content },
        });
        results.push({
          type: 'tool_result',
          tool_use_id: toolUse.id,
          content: result.text,
          is_error: result.isError,
        });
      }

      const outOfBudget = turn === MAX_TURNS - 1;
      if (outOfBudget) {
        // Blocking tools alone makes the model return an empty turn — it needs
        // something to answer. tool_result blocks must lead the message, so the
        // instruction goes last.
        results.push({ type: 'text', text: WRAP_UP });
      }
      working.push({ role: 'user', content: results });

      if (outOfBudget) {
        collect(await send(false), turn + 2, true);
        textParts.push(`_(Reached the ${MAX_TURNS}-step limit, so this answer uses only what I gathered so far.)_`);
        stopReason = 'max_turns';
      }
    }

    const metrics = await run.finish({
      stopReason,
      schemaFallbacks: schemaStatus.fallbacks - fallbacksBefore,
    });
    console.log(formatRun(metrics));
    res.json({
      text: textParts.join('\n\n'),
      thinking,
      toolCalls,
      stopReason,
      metrics,
      transcript: trimTranscript(working),
    });
  } catch (err) {
    const metrics = await run.finish({
      stopReason: 'error',
      schemaFallbacks: schemaStatus.fallbacks - fallbacksBefore,
      error: err.message,
    });
    console.log(`${formatRun(metrics)} · failed: ${err.message}`);
    res.status(500).json({ error: err.message, metrics });
  }
});

const port = process.env.PORT || 8787;
// Resolve the grant's constant facts before serving, so the first question does
// not spend a turn asking for them.
await warmUp();
const server = app.listen(port, () => {
  const mode = allowWrites
    ? `read/write${allowDeletes ? ' + deletes' : ' (deletes blocked)'}`
    : 'read-only';
  console.log(`Jetcrew AI Connector (JobTread Pave API) running at http://localhost:${port}`);
  console.log(`  model:    ${MODEL}`);
  console.log(`  mode:     ${mode}`);
  console.log(`  thinking: ${THINKING ? `adaptive${EFFORT ? ` (effort: ${EFFORT})` : ''}` : 'off'}`);
  if (schemaStatus.loaded) {
    const { rootFields, types, connections, generatedAt } = schemaStatus.stats;
    console.log(`  schema:   ${rootFields} root fields, ${types} types, ${connections} connections (built ${generatedAt})`);
    console.log(`  preflight:${schemaStatus.validate ? ' on' : ' off (PAVE_VALIDATE=off)'}`);
  } else {
    console.log('  schema:   not built — run `npm run build`. Until then schema tools');
    console.log('            introspect live and pre-flight validation is off.');
  }
  if (!isConfigured) console.log('  Set PAVE_GRANT_KEY in .env to connect.');
});

/**
 * A single message can legitimately run for minutes — MAX_TURNS is 70, and the
 * heaviest checklist prompts have taken over seven. Node aborts any request
 * older than `requestTimeout` (300s by default), which killed those runs
 * mid-flight with no server-side error: the model kept working, the socket was
 * already gone. Disable it, and the header/keep-alive limits with it.
 */
server.requestTimeout = 0;
server.headersTimeout = 0;
server.keepAliveTimeout = 0;
server.timeout = 0;
