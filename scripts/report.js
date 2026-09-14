#!/usr/bin/env node
/**
 * Merges the sweep results into the checklist as new columns and prints the
 * before/after comparison.
 *
 *   node scripts/report.js
 *
 * Writes two files beside the original, which is never modified:
 *   checklist-v2.csv   the sheet plus ten (v2) columns
 *   report-v2.html     before/after screenshots and metrics, side by side
 *
 * The original run's columns (Tools Called, Duration, Screenshot) stay as the
 * "before"; everything added carries a (v2) suffix.
 */
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseCsv } from './sweep.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CSV_IN = path.join(ROOT, 'JobTread Tool Verification Checklist v2 (Capability Spec) - Sample Test - with-app-output.csv');
const VERSION = process.env.SWEEP_VERSION || 'v2';
/** Optional earlier sweep to compare against, e.g. PREV_VERSION=v2. */
const PREV = process.env.PREV_VERSION || null;
const CSV_OUT = path.join(ROOT, `checklist-${VERSION}.csv`);
const HTML_OUT = path.join(ROOT, `report-${VERSION}.html`);
const METRICS = path.join(ROOT, 'metrics', `sweep-${VERSION}.json`);
const PREV_METRICS = PREV ? path.join(ROOT, 'metrics', `sweep-${PREV}.json`) : null;

const NEW_COLUMNS = [
  `Run Status (${VERSION})`, `Tools Called (${VERSION})`, `Tool Calls (${VERSION})`,
  `Failed Calls (${VERSION})`, `Turns (${VERSION})`, `Duration ${VERSION} (s)`,
  `Caught Pre-flight (${VERSION})`, `Schema Fallbacks (${VERSION})`,
  `Screenshot (${VERSION})`, 'Duration Delta (s)',
];

/** RFC4180 quoting: wrap when the value holds a comma, quote or newline. */
const quote = (v) => {
  const s = String(v ?? '');
  return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
};
const toCsv = (rows) => rows.map((r) => r.map(quote).join(',')).join('\n') + '\n';

const pad = (v, w) => String(v ?? '').padEnd(w);

/* ------------------------------------------------------------------------ */
/* HTML report                                                              */
/* ------------------------------------------------------------------------ */

const esc = (v) => String(v ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/**
 * The sheet records before-images as `checklist-results/screenshots/<name>.png`,
 * a layout this repo does not use — the files sit in `screenshots/`. Try the
 * stored path first, then fall back to the basename, so both work.
 */
function resolveShot(stored) {
  if (!stored) return null;
  for (const candidate of [stored, path.join('screenshots', path.basename(stored))]) {
    if (existsSync(path.join(ROOT, candidate))) return candidate;
  }
  return null;
}

/**
 * Builds the before/after report.
 *
 * Only five rows ever recorded a baseline duration, so the comparison column is
 * explicit about which rows can actually be compared rather than implying a
 * delta everywhere. Every row does have a before *screenshot*, so both
 * transcripts sit side by side regardless.
 */
function buildHtml(body, results, totals, previous = new Map()) {
  const rows = body.map((row, i) => {
    const n = i + 2;
    const r = results.get(n);
    const beforeShot = resolveShot(row[24]);
    const beforeSecs = parseFloat(row[23]);
    const beforeTools = (row[21] || '').split(',').filter((t) => t.trim()).length;
    const hasBaseline = Number.isFinite(beforeSecs);
    const prev = previous.get(n) ?? null;

    const metric = (label, value, cls = '') => `<div class="m ${cls}"><span>${label}</span><b>${value}</b></div>`;

    let compare = '<div class="nobase">not re-run</div>';
    if (r) {
      const delta = hasBaseline ? r.seconds - beforeSecs : null;
      const dCls = delta === null ? '' : delta < 0 ? 'good' : 'bad';
      compare = [
        `<div class="grp"><div class="lbl">after</div>`,
        metric('tool calls', r.calls),
        metric('failed', r.failed, r.failed > 0 ? 'bad' : 'good'),
        metric('turns', r.turns),
        metric('time', `${r.seconds}s`),
        r.caught > 0 ? metric('caught local', r.caught, 'good') : '',
        `</div>`,
        prev
          ? (() => {
              const d = r.seconds - prev.seconds;
              const cls = d < 0 ? 'good' : 'bad';
              return `<div class="grp"><div class="lbl">previous sweep (${PREV})</div>` +
                metric('tool calls', prev.calls) + metric('failed', prev.failed) +
                metric('turns', prev.turns) + metric('time', `${prev.seconds}s`) +
                `<div class="delta ${cls}">${d < 0 ? '' : '+'}${d.toFixed(1)}s (${((d / prev.seconds) * 100).toFixed(0)}%)</div></div>`;
            })()
          : '',
        hasBaseline
          ? `<div class="grp"><div class="lbl">sheet baseline</div>${metric('tool calls', beforeTools || '—')}${metric('time', `${beforeSecs}s`)}` +
            `<div class="delta ${dCls}">${delta < 0 ? '' : '+'}${delta.toFixed(1)}s (${((delta / beforeSecs) * 100).toFixed(0)}%)</div></div>`
          : (prev ? '' : `<div class="nobase">no baseline recorded<br><span>only 5 rows captured one</span></div>`),
      ].join('');
    }

    const shot = (src, missing) =>
      src ? `<a href="${esc(src)}" target="_blank"><img src="${esc(src)}" loading="lazy" alt=""></a>` : `<div class="none">${missing}</div>`;

    const status = r ? r.status : '—';
    return `<tr>
  <td class="meta">
    <div class="id">${esc(row[3] || `row ${n}`)}</div>
    <div class="tag">${esc(row[1])}${row[2] ? ` · ${esc(row[2])}` : ''}</div>
    <div class="status ${status === 'OK' ? 'ok' : status === '—' ? 'skip' : 'bad'}">${esc(status)}</div>
  </td>
  <td class="prompt">${esc(row[19])}${r?.tools ? `<div class="tools">${esc(r.tools)}</div>` : ''}</td>
  <td class="cmp">${compare}</td>
  <td class="shot">${shot(beforeShot, 'no before image')}</td>
  <td class="shot">${shot(r?.screenshot, 'not re-run')}</td>
</tr>`;
  }).join('\n');

  const card = (label, value, sub = '') =>
    `<div class="card"><div class="v">${value}</div><div class="k">${label}</div>${sub ? `<div class="s">${sub}</div>` : ''}</div>`;

  return `<!doctype html>
<meta charset="utf-8">
<title>JobTread checklist — ${VERSION}</title>
<style>
  body { font: 14px/1.5 -apple-system, system-ui, sans-serif; margin: 32px; color: #16233a; background: #f6f8fb; }
  h1 { font-size: 20px; margin-bottom: 4px; }
  .sub { color: #6b7f96; margin: 0 0 20px; }
  .cards { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 24px; }
  .card { background: #fff; border: 1px solid #dbe3ee; border-radius: 10px; padding: 12px 16px; min-width: 120px; }
  .card .v { font-size: 22px; font-weight: 700; letter-spacing: -0.02em; }
  .card .k { font-size: 11px; text-transform: uppercase; letter-spacing: .04em; color: #6b7f96; margin-top: 2px; }
  .card .s { font-size: 11px; color: #8a93a5; margin-top: 4px; }
  table { border-collapse: collapse; width: 100%; background: #fff; }
  th, td { border: 1px solid #dbe3ee; padding: 10px; vertical-align: top; text-align: left; }
  th { background: #eef3fa; font-size: 12px; text-transform: uppercase; letter-spacing: .04em; position: sticky; top: 0; }
  .meta { width: 165px; }
  .id { font-family: ui-monospace, Menlo, monospace; font-size: 12px; font-weight: 700; word-break: break-all; }
  .tag { color: #6b7f96; font-size: 12px; margin-top: 4px; }
  .status { margin-top: 8px; font-size: 11px; font-weight: 700; display: inline-block; padding: 2px 8px; border-radius: 999px; }
  .status.ok { background: #e3f2e8; color: #1f6b3a; }
  .status.bad { background: #fbe6ea; color: #8a3a4a; }
  .status.skip { background: #eef1f6; color: #6b7f96; }
  .prompt { width: 260px; font-size: 13px; }
  .tools { margin-top: 8px; font-family: ui-monospace, Menlo, monospace; font-size: 11px; color: #6b7f96; word-break: break-word; }
  .cmp { width: 165px; }
  .grp { margin-bottom: 10px; }
  .lbl { font-size: 10px; text-transform: uppercase; letter-spacing: .05em; color: #8a93a5; font-weight: 700; margin-bottom: 3px; }
  .m { display: flex; justify-content: space-between; gap: 8px; font-size: 12px; padding: 1px 0; }
  .m span { color: #6b7f96; }
  .m b { font-variant-numeric: tabular-nums; }
  .m.good b { color: #1f6b3a; }
  .m.bad b { color: #8a3a4a; }
  .delta { margin-top: 4px; font-size: 12px; font-weight: 700; }
  .delta.good { color: #1f6b3a; }
  .delta.bad { color: #8a3a4a; }
  .nobase { font-size: 11px; color: #8a93a5; font-style: italic; }
  .nobase span { font-size: 10px; }
  .shot { width: 30%; }
  .shot img { width: 100%; border: 1px solid #dbe3ee; border-radius: 6px; display: block; }
  .shot a { display: block; max-height: 620px; overflow-y: auto; border-radius: 6px; }
  .none { color: #8a93a5; font-size: 12px; font-style: italic; }
</style>
<h1>JobTread Tool Verification — ${VERSION}${PREV ? ` vs ${PREV}` : ''}</h1>
<p class="sub">${totals.ran} row(s) re-run · generated ${new Date().toISOString()}</p>
<div class="cards">
  ${card('rows re-run', totals.ran, `${totals.ok} OK`)}
  ${card('tool calls', totals.calls)}
  ${card('failed calls', totals.failed, `${totals.failRate}% of calls`)}
  ${card('turns', totals.turns, `${totals.turnsAvg} avg/row`)}
  ${card('total time', `${totals.mins}m`, `${totals.secsAvg}s avg/row`)}
  ${card('caught locally', totals.caught, 'rejected pre-flight')}
  ${card('schema fallbacks', totals.fallbacks, totals.fallbacks === 0 ? 'artifact served all' : 'expected 0')}
</div>
<table>
  <tr><th>Tool</th><th>Prompt</th><th>Metrics</th><th>Original</th><th>${VERSION}</th></tr>
${rows}
</table>
`;
}


async function main() {
  const rows = parseCsv(await readFile(CSV_IN, 'utf8'));
  const header = rows[0];
  const body = rows.slice(1);
  const results = new Map(
    JSON.parse(await readFile(METRICS, 'utf8')).map((r) => [r.row, r]),
  );
  /**
   * The previous sweep, when one is named. This is the comparison that actually
   * isolates a change: both sweeps drive the same UI over the same prompts, so
   * the only difference is the code between them. The sheet's own baseline
   * columns exist for just five rows.
   */
  const previous = PREV_METRICS
    ? new Map(JSON.parse(await readFile(PREV_METRICS, 'utf8')).map((r) => [r.row, r]))
    : new Map();

  const outHeader = [...header, ...NEW_COLUMNS];
  const outRows = body.map((row, i) => {
    const n = i + 2;
    const r = results.get(n);
    if (!r) return [...row, ...NEW_COLUMNS.map(() => '')];
    // Column 23 held the original duration for the five rows that recorded one.
    const before = parseFloat(row[23]);
    const delta = Number.isFinite(before) ? (r.seconds - before).toFixed(1) : '';
    return [...row, r.status, r.tools, r.calls, r.failed, r.turns, r.seconds, r.caught, r.fallbacks, r.screenshot, delta];
  });

  await writeFile(CSV_OUT, toCsv([outHeader, ...outRows]), 'utf8');

  /* ----------------------------- the report ----------------------------- */
  const ran = [...results.values()];
  const byStatus = ran.reduce((a, r) => ((a[r.status] = (a[r.status] ?? 0) + 1), a), {});
  const sum = (k) => ran.reduce((s, r) => s + (r[k] ?? 0), 0);
  const line = '─'.repeat(78);

  console.log(line);
  console.log(`CHECKLIST SWEEP — ${ran.length} rows run`);
  console.log(line);
  console.log(`  status        ${Object.entries(byStatus).map(([k, v]) => `${k} ${v}`).join(' · ')}`);
  // Absolute failures lead. The rate is a ratio of two moving numbers: when
  // total calls fall faster than failures, the percentage rises even though
  // fewer things broke. Reporting the rate alone invites exactly that misread.
  console.log(`  tool calls    ${sum('calls')} total`);
  console.log(`  failed        ${sum('failed')}  (${(sum('failed') / Math.max(sum('calls'), 1) * 100).toFixed(1)}% of calls)`);
  console.log(`  turns         ${sum('turns')} total, ${(sum('turns') / ran.length).toFixed(1)} avg/row`);
  console.log(`  duration      ${(sum('seconds') / 60).toFixed(1)} min total, ${(sum('seconds') / ran.length).toFixed(1)}s avg/row`);
  console.log(`  caught local  ${sum('caught')} selections rejected before the network`);
  console.log(`  fallbacks     ${sum('fallbacks')} live schema calls (0 = artifact served everything)`);

  const withBefore = body
    .map((row, i) => ({ before: parseFloat(row[23]), r: results.get(i + 2), id: row[3] }))
    .filter((x) => Number.isFinite(x.before) && x.r);

  if (withBefore.length) {
    console.log(`\n${line}\nROWS WITH A RECORDED BASELINE\n${line}`);
    console.log(`  ${pad('row', 34)}${pad('before', 16)}${pad('after', 16)}delta`);
    let b = 0, a = 0;
    for (const { before, r, id } of withBefore) {
      b += before; a += r.seconds;
      console.log(`  ${pad(id || `row${r.row}`, 34)}${pad(`${before}s`, 16)}${pad(`${r.seconds}s`, 16)}${(r.seconds - before > 0 ? '+' : '')}${(r.seconds - before).toFixed(1)}s`);
    }
    console.log(`  ${pad('TOTAL', 34)}${pad(`${b.toFixed(0)}s`, 16)}${pad(`${a.toFixed(0)}s`, 16)}${((a - b) / b * 100).toFixed(0)}%`);
  }

  const failures = ran.filter((r) => r.status !== 'OK');
  if (failures.length) {
    console.log(`\n${line}\nNOT OK (${failures.length})\n${line}`);
    for (const f of failures) console.log(`  ${pad(f.status, 16)}${pad(f.toolId || `row${f.row}`, 36)}${(f.error ?? '').slice(0, 60)}`);
  }

  const worst = [...ran].sort((x, y) => y.failed - x.failed).slice(0, 8).filter((r) => r.failed > 0);
  if (worst.length) {
    console.log(`\n${line}\nMOST FAILED TOOL CALLS\n${line}`);
    for (const r of worst) console.log(`  ${pad(r.toolId || `row${r.row}`, 36)}${pad(`${r.failed}/${r.calls} failed`, 18)}${r.turns} turns · ${r.seconds}s`);
  }

  const totals = {
    ran: ran.length, ok: byStatus.OK ?? 0,
    calls: sum('calls'), failed: sum('failed'),
    failRate: (sum('failed') / Math.max(sum('calls'), 1) * 100).toFixed(1),
    turns: sum('turns'), turnsAvg: (sum('turns') / ran.length).toFixed(1),
    mins: (sum('seconds') / 60).toFixed(0), secsAvg: (sum('seconds') / ran.length).toFixed(0),
    caught: sum('caught'), fallbacks: sum('fallbacks'),
  };
  await writeFile(HTML_OUT, buildHtml(body, results, totals, previous), 'utf8');

  console.log(`\n${line}`);
  console.log(`Wrote ${path.relative(ROOT, CSV_OUT)} (${NEW_COLUMNS.length} new columns)`);
  console.log(`Wrote ${path.relative(ROOT, HTML_OUT)} (before/after screenshots + metrics)`);
  console.log(line);
}

main().catch((e) => { process.stderr.write(`report failed: ${e.message}\n`); process.exit(1); });
