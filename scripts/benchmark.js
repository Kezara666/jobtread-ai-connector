#!/usr/bin/env node
/**
 * Runs the tracked prompts against a live server and compares to the baseline.
 *
 *   npm start                      # one terminal
 *   node scripts/benchmark.js      # another
 *   node scripts/benchmark.js list_jobs
 *
 * Baselines were measured before the schema artifact and the pre-flight
 * validator existed, when the model discovered every shape by trial and error.
 * `failed` is the number to watch: those are round trips spent learning that a
 * field does not exist, which is exactly what this work removes.
 *
 * Appends to metrics/benchmarks.jsonl; each run also lands in runs.jsonl via the
 * server's own telemetry.
 */
import 'dotenv/config';
import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE_URL = process.env.BENCHMARK_URL || `http://localhost:${process.env.PORT || 8787}`;

const BENCHMARKS = [
  { label: 'list_jobs', prompt: 'List my recent jobs.', baseline: { calls: 6, failed: 2 } },
  {
    label: 'create_change_order',
    prompt: 'Create a change order for the most recent open job for $500 covering additional electrical work.',
    baseline: { calls: 11, failed: 3 },
    write: true,
  },
  // `list_jobs` is answered by the curated pave_list_jobs tool in one call, so
  // it measures that tool, not the schema work. This one cannot be served by any
  // curated tool — it must navigate job -> location and job -> tasks through raw
  // pave_query, which is the path the artifact and validator actually affect.
  {
    label: 'list_jobs_raw',
    prompt: 'Using pave_query, show my 3 most recent jobs with the name of each job, the name of its location, and how many tasks each one has.',
    baseline: null,
  },
];

const pad = (v, w) => String(v).padEnd(w);
const delta = (actual, base) => (actual === base ? '   =' : actual < base ? `${actual - base}` : `+${actual - base}`);

async function run({ label, prompt, baseline }) {
  const startedAt = Date.now();
  const res = await fetch(`${BASE_URL}/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ label, messages: [{ role: 'user', content: prompt }] }),
  });
  const data = await res.json().catch(() => ({}));
  const metrics = data.metrics ?? { tool_call_count: 0, failed_tool_calls: 0, duration_ms: Date.now() - startedAt, validator_rejections: 0, schema_fallbacks: 0 };

  // Keep the failing calls: without them a regression is just a number, and for
  // a write benchmark you cannot re-run to investigate without writing again.
  const failures = (data.toolCalls ?? [])
    .filter((c) => c.result?.isError)
    .map((c) => ({ tool: c.name, input: JSON.stringify(c.input).slice(0, 600), error: JSON.stringify(c.result.content).slice(0, 400) }));

  return { label, baseline, ok: res.ok && !data.error, error: data.error ?? null, ...metrics, failures };
}

const requested = process.argv.slice(2).filter((a) => !a.startsWith('-'));
const selected = requested.length ? BENCHMARKS.filter((b) => requested.includes(b.label)) : BENCHMARKS;
if (!selected.length) {
  process.stderr.write(`No benchmark matched. Known: ${BENCHMARKS.map((b) => b.label).join(', ')}\n`);
  process.exit(2);
}

const status = await fetch(`${BASE_URL}/status`).then((r) => r.json()).catch(() => {
  process.stderr.write(`Cannot reach the server at ${BASE_URL}. Start it with \`npm start\`.\n`);
  process.exit(2);
});
process.stderr.write(`Server: ${BASE_URL}\n  schema ${status.schema?.loaded ? `loaded (${status.schema.rootFields} root fields)` : 'NOT built — run npm run build'}\n  pre-flight ${status.schema?.validate ? 'on' : 'off'} · mode ${status.readOnly ? 'read-only' : 'read/write'}\n\n`);

if (selected.some((b) => b.write) && status.readOnly) {
  process.stderr.write('Note: a write benchmark is selected but writes are disabled; expect it to stop at the write.\n\n');
}

const results = [];
for (const benchmark of selected) {
  process.stderr.write(`Running ${benchmark.label}…\n`);
  const result = await run(benchmark);
  results.push(result);
  process.stderr.write(`  ${result.tool_call_count} calls, ${result.failed_tool_calls} failed, ${(result.duration_ms / 1000).toFixed(1)}s\n`);
  if (!result.ok) process.stderr.write(`  error: ${result.error}\n`);
}

await mkdir(path.join(ROOT, 'metrics'), { recursive: true });
for (const r of results) {
  await appendFile(path.join(ROOT, 'metrics', 'benchmarks.jsonl'), `${JSON.stringify({ ts: new Date().toISOString(), ...r })}\n`);
}

const line = '─'.repeat(84);
process.stdout.write(`\n${line}\n${pad('benchmark', 22)}${pad('calls', 20)}${pad('failed', 20)}${pad('time', 10)}${pad('caught', 8)}\n${line}\n`);
for (const r of results) {
  const calls = r.baseline ? `${r.tool_call_count} (base ${r.baseline.calls}, ${delta(r.tool_call_count, r.baseline.calls)})` : `${r.tool_call_count} (no baseline)`;
  const failed = r.baseline ? `${r.failed_tool_calls} (base ${r.baseline.failed}, ${delta(r.failed_tool_calls, r.baseline.failed)})` : `${r.failed_tool_calls} (no baseline)`;
  process.stdout.write(`${pad(r.label, 22)}${pad(calls, 20)}${pad(failed, 20)}${pad(`${(r.duration_ms / 1000).toFixed(1)}s`, 10)}${pad(r.validator_rejections, 8)}\n`);
}
const fallbacks = results.reduce((s, r) => s + (r.schema_fallbacks ?? 0), 0);
process.stdout.write(`${line}\nruntime schema introspection calls: ${fallbacks}${fallbacks === 0 ? '  (served entirely from the build artifact)' : '  — expected 0; is generated/ current?'}\n`);
