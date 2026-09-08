#!/usr/bin/env node
/**
 * Drives the real chat UI through the capability checklist and captures, per row,
 * a screenshot of the whole transcript plus the run's metrics.
 *
 *   npm start                       # in one terminal
 *   node scripts/sweep.js           # in another
 *   node scripts/sweep.js --resume  # skip rows already captured
 *   node scripts/sweep.js --only 68,70
 *   node scripts/sweep.js --reads   # R rows only, no writes
 *
 * Output is versioned by SWEEP_VERSION (default v2), so consecutive sweeps do
 * not overwrite each other and any two can be compared:
 *
 *   SWEEP_VERSION=v3 npm run sweep     -> screenshots-v3/, metrics/sweep-v3.json
 *
 * The original sweep in screenshots/ is never touched — it is the "before".
 * Results are written after every row, so an interruption loses at most the row
 * in flight.
 *
 * Metrics come from the /chat response rather than the DOM: the UI never renders
 * tool counts, and reading them off the wire is exact.
 */
import { chromium } from 'playwright';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CSV = path.join(ROOT, 'JobTread Tool Verification Checklist v2 (Capability Spec) - Sample Test - with-app-output.csv');
const VERSION = process.env.SWEEP_VERSION || 'v2';
const SHOTS = path.join(ROOT, `screenshots-${VERSION}`);
const OUT = path.join(ROOT, 'metrics', `sweep-${VERSION}.json`);
const BASE = `http://localhost:${process.env.PORT || 8787}`;

/** Row 71 posts messages to real customers, so it is excluded by default. */
const EXCLUDE = new Set((process.env.SWEEP_EXCLUDE ?? '71').split(',').map(Number));

/** A heavy analytical row ran to 426s in the original sweep. */
const ROW_TIMEOUT_MS = Number(process.env.SWEEP_TIMEOUT_MS || 900_000);

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const value = (name) => { const i = argv.indexOf(name); return i === -1 ? null : argv[i + 1]; };

/** Minimal RFC4180 CSV parser — the checklist has quoted newlines and commas. */
export function parseCsv(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quoted) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i += 1; } else quoted = false; }
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\r') continue;
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows;
}

/**
 * A filename for a row's screenshot.
 *
 * Tool IDs are not unique: the four analytical rows all carry `multiple`, so
 * naming by tool ID alone had them overwrite each other — one image survived
 * where there should have been four. `seen` disambiguates only the repeats, so
 * every other filename stays stable across sweeps and remains comparable.
 */
function slug(row, n, seen) {
  const id = (row[3] || '').trim().replace(/[^\w.-]+/g, '_');
  if (!id) return `row${n}`;
  return seen.has(id) ? `${id}-row${n}` : id;
}

async function main() {
  const rows = parseCsv(await readFile(CSV, 'utf8')).slice(1);
  const only = value('--only')?.split(',').map(Number);

  const targets = [];
  const seenIds = new Set();
  rows.forEach((r, i) => {
    const n = i + 2;
    const prompt = (r[19] || '').trim();
    if (!prompt) return;
    if (EXCLUDE.has(n)) return;
    if (only && !only.includes(n)) return;
    if (flag('--reads') && (r[2] || '').trim() !== 'R') return;
    targets.push({ n, prompt, toolId: (r[3] || '').trim(), rw: (r[2] || '').trim(), name: slug(r, n, seenIds) });
    seenIds.add((r[3] || '').trim().replace(/[^\w.-]+/g, '_'));
  });

  await mkdir(SHOTS, { recursive: true });
  await mkdir(path.dirname(OUT), { recursive: true });

  let results = [];
  if (flag('--resume') && existsSync(OUT)) {
    results = JSON.parse(await readFile(OUT, 'utf8'));
  }
  const done = new Set(results.map((r) => r.row));

  const status = await fetch(`${BASE}/status`).then((r) => r.json()).catch(() => null);
  if (!status) {
    process.stderr.write(`Cannot reach ${BASE}. Start the server with \`npm start\`.\n`);
    process.exit(2);
  }
  process.stderr.write(
    `Server ${BASE} | mode ${status.readOnly ? 'read-only' : 'read/write'} | ` +
    `schema ${status.schema?.loaded ? 'loaded' : 'NOT built'} | preflight ${status.schema?.validate ? 'on' : 'off'}\n` +
    `version ${VERSION} · ${targets.length} row(s) to run, ${done.size} already captured\n\n`,
  );

  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1100, height: 1400 }, deviceScaleFactor: 2 });

  for (const t of targets) {
    if (done.has(t.n)) { process.stderr.write(`[row ${t.n}] ${t.name} — skipped (captured)\n`); continue; }

    process.stderr.write(`[row ${t.n}] ${t.rw} ${t.name} — running…\n`);
    const shot = path.join(SHOTS, `${t.name}.png`);
    const startedAt = Date.now();

    let payload = null;
    const onResponse = async (res) => {
      if (!res.url().endsWith('/chat')) return;
      payload = await res.json().catch(() => null);
    };
    page.on('response', onResponse);

    let runStatus = 'OK';
    try {
      // A fresh load per row keeps each conversation isolated.
      await page.goto(BASE, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#send:not([disabled])', { timeout: 30_000 }).catch(() => {});
      await page.fill('#input', t.prompt);
      await page.click('#send');
      await page.waitForSelector('.msg.assistant, .msg.error', { timeout: ROW_TIMEOUT_MS });
      if (await page.locator('.msg.error').count()) runStatus = 'ERROR';
    } catch (error) {
      runStatus = /Timeout/i.test(error.message) ? 'TIMEOUT' : 'HARNESS ERROR';
      process.stderr.write(`          ${runStatus}: ${error.message.split('\n')[0]}\n`);
    }

    try {
      // Let the log grow to its full height so the capture is not a scroll window.
      await page.evaluate(() => {
        const log = document.getElementById('log');
        if (log) { log.style.overflow = 'visible'; log.style.maxHeight = 'none'; log.style.height = 'auto'; }
        document.querySelectorAll('.panel, .app').forEach((el) => {
          el.style.overflow = 'visible'; el.style.height = 'auto'; el.style.maxHeight = 'none';
        });
        document.querySelectorAll('details').forEach((d) => { d.open = true; });
      });
      await page.locator('#log').screenshot({ path: shot });
    } catch (error) {
      process.stderr.write(`          screenshot failed: ${error.message.split('\n')[0]}\n`);
    }
    page.off('response', onResponse);

    const m = payload?.metrics ?? {};
    const tools = (payload?.toolCalls ?? []).map((c) => c.name);
    const record = {
      row: t.n, toolId: t.toolId, rw: t.rw, name: t.name, status: runStatus,
      calls: m.tool_call_count ?? 0,
      failed: m.failed_tool_calls ?? 0,
      turns: m.turns ?? 0,
      seconds: +(((m.duration_ms ?? Date.now() - startedAt)) / 1000).toFixed(1),
      caught: m.validator_rejections ?? 0,
      fallbacks: m.schema_fallbacks ?? 0,
      tools: [...new Set(tools)].join(', '),
      toolSequence: tools.join(', '),
      answer: (payload?.text ?? '').slice(0, 1000),
      error: payload?.error ?? null,
      // The failing calls themselves, not just a count. Without these a
      // regression is only a number, and for a write row you cannot re-run to
      // investigate without writing again.
      failures: (payload?.toolCalls ?? [])
        .filter((c) => c.result?.isError)
        .map((c) => ({
          tool: c.name,
          input: JSON.stringify(c.input ?? null).slice(0, 900),
          error: JSON.stringify(c.result?.content ?? null).slice(0, 600),
        })),
      screenshot: path.relative(ROOT, shot),
    };
    results.push(record);
    await writeFile(OUT, JSON.stringify(results, null, 2));
    process.stderr.write(`          ${runStatus} · ${record.seconds}s · ${record.calls} calls · ${record.failed} failed · ${record.turns} turns\n`);
  }

  await browser.close();
  const ok = results.filter((r) => r.status === 'OK').length;
  process.stderr.write(`\nDone. ${ok}/${results.length} OK. Screenshots in screenshots-${VERSION}/, metrics in ${path.relative(ROOT, OUT)}\n`);
}

// Only sweep when run directly — report.js imports the CSV parser from here.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { process.stderr.write(`\nSweep failed: ${error.message}\n`); process.exit(1); });
}
