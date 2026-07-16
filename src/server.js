import 'dotenv/config';
import crypto from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import express from 'express';
import Anthropic from '@anthropic-ai/sdk';
import { buildAuthorizeUrl, handleCallback, isConnected, getValidAccessToken } from './oauth.js';
import { renderLogPage } from './logView.js';

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const MODEL = process.env.ANTHROPIC_MODEL || 'claude-opus-4-8';
const JOBTREAD_MCP_URL = process.env.JOBTREAD_MCP_URL;

// Anthropic's MCP connector stops a turn early with stop_reason "pause_turn"
// once a single request has made a lot of server-side tool calls — the
// model isn't actually done, it just needs the client to continue the same
// turn (no new user message) so it can keep going. Cap how many times we'll
// do that per user message so a runaway tool loop can't run forever.
const MAX_TURN_ROUNDS = 99;

// Writes every request/response log line to both the console and a text
// file on disk (logs/requests.log), so a session's activity can be reviewed
// later without needing to keep the terminal open.
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOG_DIR = path.join(__dirname, '..', 'logs');
const LOG_FILE = path.join(LOG_DIR, 'requests.log');
if (!existsSync(LOG_DIR)) mkdirSync(LOG_DIR, { recursive: true });

function log(line) {
  const stamped = `[${new Date().toISOString()}] ${line}`;
  console.log(stamped);
  appendFileSync(LOG_FILE, stamped + '\n');
}

const app = express();
app.use(express.json());

// Give each browser its own anonymous session id so multiple people can use
// this server at once, each with their own JobTread connection.
app.use((req, res, next) => {
  const match = (req.headers.cookie || '').match(/(?:^|;\s*)sid=([^;]+)/);
  req.sessionId = match?.[1];
  if (!req.sessionId) {
    req.sessionId = crypto.randomUUID();
    res.setHeader('Set-Cookie', `sid=${req.sessionId}; HttpOnly; SameSite=Lax; Path=/`);
  }
  next();
});

// Logs every request/response with method, path, status and timing.
// Never logs cookies or tokens here; the /chat handler below logs its own
// message content separately.
app.use((req, res, next) => {
  const start = Date.now();
  const sid = req.sessionId ? req.sessionId.slice(0, 8) : '-';
  res.on('finish', () => {
    log(`sid=${sid} ${req.method} ${req.originalUrl} -> ${res.statusCode} (${Date.now() - start}ms)`);
  });
  next();
});

app.use(express.static('public'));

app.get('/status', (req, res) => {
  res.json({ connected: isConnected(req.sessionId) });
});

app.get('/logs', (req, res) => {
  res.send(renderLogPage(LOG_FILE));
});

app.get('/connect', async (req, res) => {
  try {
    const url = await buildAuthorizeUrl(req.sessionId);
    res.redirect(url);
  } catch (err) {
    res.status(500).send(`Failed to start JobTread connection: ${err.message}`);
  }
});

app.get('/oauth/callback', async (req, res) => {
  const { code, state, error, error_description } = req.query;
  if (error) {
    return res.status(400).send(`JobTread authorization failed: ${error} — ${error_description || ''}`);
  }
  try {
    await handleCallback(code, state);
    res.send('<h2>JobTread connected.</h2><p>You can close this tab and go back to the chat.</p>');
  } catch (err) {
    res.status(500).send(`Token exchange failed: ${err.message}`);
  }
});

app.post('/chat', async (req, res) => {
  if (!isConnected(req.sessionId)) {
    return res.status(400).json({ error: 'Not connected to JobTread yet. Visit /connect first.' });
  }

  const { messages } = req.body;
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: 'Body must include a non-empty "messages" array.' });
  }

  let accessToken;
  try {
    accessToken = await getValidAccessToken(req.sessionId);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  const chatStart = Date.now();
  const sid = req.sessionId.slice(0, 8);
  const lastUserMessage = [...messages].reverse().find((m) => m.role === 'user');
  const requestText = typeof lastUserMessage?.content === 'string'
    ? lastUserMessage.content
    : JSON.stringify(lastUserMessage?.content ?? null);
  log(`[chat:${sid}] REQUEST (${messages.length} message(s) total): ${requestText}`);

  // Stream the response as SSE so the client can show live progress
  // (which JobTread tool is being called) instead of a frozen spinner.
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const send = (event) => res.write(`data: ${JSON.stringify(event)}\n\n`);

  let aborted = false;
  req.on('close', () => { aborted = true; });

  const createParams = {
    model: MODEL,
    max_tokens: 4096,
    betas: ['mcp-client-2025-11-20'],
    mcp_servers: [
      {
        type: 'url',
        url: JOBTREAD_MCP_URL,
        name: 'jobtread',
        authorization_token: accessToken,
      },
    ],
    tools: [{ type: 'mcp_toolset', mcp_server_name: 'jobtread' }],
    system:
      'You are a helpful assistant with access to the user\'s JobTread account via the JobTread MCP server. ' +
      'Use the available tools to look up real data rather than guessing. Be concise.',
  };

  try {
    let turnMessages = messages;
    const textParts = [];
    const toolCalls = [];
    let finalMessage = null;

    for (let round = 1; round <= MAX_TURN_ROUNDS; round++) {
      const stream = anthropic.beta.messages.stream({ ...createParams, messages: turnMessages });
      if (aborted) stream.controller.abort();
      req.once('close', () => stream.controller.abort());

      stream.on('contentBlock', (block) => {
        if (block.type === 'mcp_tool_use') {
          log(`[chat:${sid}] tool_call ${block.name} input=${JSON.stringify(block.input)}`);
          toolCalls.push({ name: block.name, input: block.input });
          send({ type: 'tool_call', id: block.id, name: block.name, input: block.input ?? null });
        } else if (block.type === 'mcp_tool_result') {
          const resultText = typeof block.content === 'string'
            ? block.content
            : Array.isArray(block.content)
              ? block.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n')
              : null;
          log(`[chat:${sid}] tool_result isError=${Boolean(block.is_error)} content=${resultText}`);
          send({ type: 'tool_result', id: block.tool_use_id, isError: Boolean(block.is_error), content: resultText });
        }
      });

      finalMessage = await stream.finalMessage();

      const roundText = finalMessage.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\n');
      if (roundText) textParts.push(roundText);

      if (finalMessage.stop_reason !== 'pause_turn' || aborted) break;

      log(`[chat:${sid}] pause_turn — continuing turn (round ${round + 1}/${MAX_TURN_ROUNDS})`);
      turnMessages = [...turnMessages, { role: 'assistant', content: finalMessage.content }];
    }

    const text = textParts.join('\n');

    log(
      `[chat:${sid}] RESPONSE (stopReason=${finalMessage.stop_reason}, ` +
      `tools=[${toolCalls.map((t) => t.name).join(', ')}], ${Date.now() - chatStart}ms): ${text}`,
    );

    send({ type: 'done', text, toolCalls, stopReason: finalMessage.stop_reason });
  } catch (err) {
    log(`[chat:${sid}] ERROR: ${err.message} (${Date.now() - chatStart}ms)`);
    send({ type: 'error', message: err.message });
  } finally {
    res.end();
  }
});

const port = process.env.PORT || 8787;
app.listen(port, () => {
  log(`JobTread AI Connector running at http://localhost:${port}`);
  log(`Visit http://localhost:${port}/connect to authorize JobTread.`);
  log(`Logging requests/responses to ${LOG_FILE}`);
});
