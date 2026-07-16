import { existsSync, readFileSync } from 'node:fs';

// The logger writes one `[timestamp] message` line per call, but a chat
// response's text can itself contain newlines — those show up as bare
// continuation lines with no `[timestamp]` prefix. Fold them back into the
// entry they belong to before classifying anything.
function readEntries(logFile) {
  if (!existsSync(logFile)) return [];
  const lines = readFileSync(logFile, 'utf8').split('\n');
  const entries = [];
  const lineStart = /^\[([^\]]+)\]\s(.*)$/;
  for (const line of lines) {
    if (line === '') continue;
    const match = line.match(lineStart);
    if (match) {
      entries.push({ timestamp: match[1], text: match[2] });
    } else if (entries.length) {
      entries[entries.length - 1].text += '\n' + line;
    }
  }
  return entries;
}

function classify({ timestamp, text }) {
  let m;
  if ((m = text.match(/^sid=(\S+) (\S+) (\S+) -> (\d+) \((\d+)ms\)$/))) {
    return { timestamp, type: 'http', sid: m[1], method: m[2], route: m[3], status: Number(m[4]), ms: Number(m[5]) };
  }
  if ((m = text.match(/^\[chat:(\S+)\] REQUEST \((\d+) message\(s\) total\): ([\s\S]*)$/))) {
    return { timestamp, type: 'chat_request', sid: m[1], count: Number(m[2]), content: m[3] };
  }
  if ((m = text.match(/^\[chat:(\S+)\] RESPONSE \(stopReason=([^,]+), tools=\[([^\]]*)\], (\d+)ms\): ([\s\S]*)$/))) {
    return { timestamp, type: 'chat_response', sid: m[1], stopReason: m[2], tools: m[3], ms: Number(m[4]), content: m[5] };
  }
  if ((m = text.match(/^\[chat:(\S+)\] tool_call (\S+) input=([\s\S]*)$/))) {
    return { timestamp, type: 'tool_call', sid: m[1], name: m[2], input: m[3] };
  }
  if ((m = text.match(/^\[chat:(\S+)\] tool_result isError=(true|false)$/))) {
    return { timestamp, type: 'tool_result', sid: m[1], isError: m[2] === 'true' };
  }
  if ((m = text.match(/^\[chat:(\S+)\] ERROR: ([\s\S]*)$/))) {
    return { timestamp, type: 'chat_error', sid: m[1], content: m[2] };
  }
  return { timestamp, type: 'info', content: text };
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatInput(raw) {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

function renderSession(sid, entries) {
  const requestCount = entries.filter((e) => e.type === 'chat_request').length;
  const toolCallCount = entries.filter((e) => e.type === 'tool_call').length;
  const errorCount = entries.filter((e) => e.type === 'chat_error' || (e.type === 'tool_result' && e.isError)).length;
  const last = entries[entries.length - 1];

  const rows = entries.map((e) => {
    const time = new Date(e.timestamp).toLocaleTimeString();
    switch (e.type) {
      case 'chat_request':
        return `<div class="row row-request">
          <div class="row-meta">${time} · you</div>
          <div class="row-body">${escapeHtml(e.content)}</div>
        </div>`;
      case 'tool_call':
        return `<div class="row row-tool">
          <div class="row-meta">${time} · <span class="badge badge-tool">tool_call</span> ${escapeHtml(e.name)}</div>
          <details><summary>input</summary><pre>${escapeHtml(formatInput(e.input))}</pre></details>
        </div>`;
      case 'tool_result':
        return `<div class="row row-tool">
          <div class="row-meta">${time} · <span class="badge ${e.isError ? 'badge-error' : 'badge-ok'}">${e.isError ? 'tool_result (error)' : 'tool_result'}</span></div>
        </div>`;
      case 'chat_response':
        return `<div class="row row-response">
          <div class="row-meta">${time} · claude · ${escapeHtml(e.stopReason)} · ${e.ms}ms${e.tools ? ` · tools: ${escapeHtml(e.tools)}` : ''}</div>
          <div class="row-body">${escapeHtml(e.content)}</div>
        </div>`;
      case 'chat_error':
        return `<div class="row row-error">
          <div class="row-meta">${time} · <span class="badge badge-error">error</span></div>
          <div class="row-body">${escapeHtml(e.content)}</div>
        </div>`;
      default:
        return '';
    }
  }).join('\n');

  return `<details class="session">
    <summary>
      <span class="sid">${escapeHtml(sid)}</span>
      <span class="stats">${requestCount} request(s) · ${toolCallCount} tool call(s)${errorCount ? ` · ${errorCount} error(s)` : ''}</span>
      <span class="last">last activity ${new Date(last.timestamp).toLocaleString()}</span>
    </summary>
    <div class="session-body">${rows}</div>
  </details>`;
}

export function renderLogPage(logFile) {
  const entries = readEntries(logFile).map(classify);

  const sessions = new Map();
  const http = [];
  const info = [];

  for (const entry of entries) {
    if (entry.type === 'http') {
      http.push(entry);
    } else if (entry.type === 'info') {
      info.push(entry);
    } else {
      if (!sessions.has(entry.sid)) sessions.set(entry.sid, []);
      sessions.get(entry.sid).push(entry);
    }
  }

  const sessionBlocks = [...sessions.entries()]
    .sort(([, a], [, b]) => new Date(b.at(-1).timestamp) - new Date(a.at(-1).timestamp))
    .map(([sid, sessionEntries]) => renderSession(sid, sessionEntries))
    .join('\n');

  const httpRows = http
    .slice()
    .reverse()
    .map((e) => `<div class="row row-http">
      <div class="row-meta">${new Date(e.timestamp).toLocaleTimeString()} · sid=${escapeHtml(e.sid)} · ${escapeHtml(e.method)} ${escapeHtml(e.route)} → ${e.status} (${e.ms}ms)</div>
    </div>`)
    .join('\n');

  const infoRows = info
    .slice()
    .reverse()
    .map((e) => `<div class="row row-info">
      <div class="row-meta">${new Date(e.timestamp).toLocaleTimeString()}</div>
      <div class="row-body">${escapeHtml(e.content)}</div>
    </div>`)
    .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta http-equiv="refresh" content="15" />
<title>Request/Response Log</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 900px; margin: 24px auto; padding: 0 16px; color: #1a1a1a; }
  h1 { font-size: 1.3rem; }
  h2 { font-size: 1rem; color: #444; margin-top: 28px; }
  .session { border: 1px solid #ddd; border-radius: 8px; margin-bottom: 10px; }
  .session summary { cursor: pointer; padding: 10px 12px; display: flex; gap: 12px; align-items: baseline; flex-wrap: wrap; }
  .session .sid { font-family: ui-monospace, monospace; font-weight: 700; }
  .session .stats { color: #666; font-size: 0.85rem; }
  .session .last { color: #999; font-size: 0.8rem; margin-left: auto; }
  .session-body { border-top: 1px solid #eee; padding: 8px 12px; }
  .row { padding: 8px 0; border-bottom: 1px solid #f0f0f0; }
  .row:last-child { border-bottom: none; }
  .row-meta { font-size: 0.78rem; color: #777; margin-bottom: 4px; }
  .row-body { white-space: pre-wrap; word-break: break-word; }
  .row-request .row-body { font-weight: 600; }
  .row-error .row-body { color: #b71c1c; }
  .badge { display: inline-block; padding: 1px 7px; border-radius: 999px; font-size: 0.72rem; font-weight: 700; }
  .badge-tool { background: #e8eef7; color: #2f4b7c; }
  .badge-ok { background: #e6f4ea; color: #1e7e34; }
  .badge-error { background: #fdecea; color: #b71c1c; }
  details pre { background: #fafafa; border: 1px solid #eee; border-radius: 6px; padding: 8px; font-size: 0.78rem; overflow-x: auto; }
  .empty { color: #888; font-style: italic; }
</style>
</head>
<body>
  <h1>Request/Response Log</h1>
  <p class="empty">Auto-refreshes every 15s. Newest sessions first.</p>

  <h2>Chat sessions</h2>
  ${sessionBlocks || '<p class="empty">No chat activity logged yet.</p>'}

  <h2>HTTP access log</h2>
  <details>
    <summary>${http.length} request(s)</summary>
    <div class="session-body">${httpRows || '<p class="empty">None yet.</p>'}</div>
  </details>

  <h2>Server events</h2>
  <details>
    <summary>${info.length} event(s)</summary>
    <div class="session-body">${infoRows || '<p class="empty">None yet.</p>'}</div>
  </details>
</body>
</html>`;
}
