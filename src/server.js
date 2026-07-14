import 'dotenv/config';
import crypto from 'node:crypto';
import express from 'express';
import Anthropic from '@anthropic-ai/sdk';
import { buildAuthorizeUrl, handleCallback, isConnected, getValidAccessToken } from './oauth.js';

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const MODEL = process.env.ANTHROPIC_MODEL || 'claude-opus-4-8';
const JOBTREAD_MCP_URL = process.env.JOBTREAD_MCP_URL;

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

app.use(express.static('public'));

app.get('/status', (req, res) => {
  res.json({ connected: isConnected(req.sessionId) });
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

  try {
    const accessToken = await getValidAccessToken(req.sessionId);

    const response = await anthropic.beta.messages.create({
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
      messages,
    });

    const text = response.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n');

    const toolCalls = response.content
      .filter((block) => block.type === 'mcp_tool_use')
      .map((block) => ({ name: block.name, input: block.input }));

    res.json({ text, toolCalls, stopReason: response.stop_reason });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const port = process.env.PORT || 8787;
app.listen(port, () => {
  console.log(`JobTread AI Connector running at http://localhost:${port}`);
  console.log(`Visit http://localhost:${port}/connect to authorize JobTread.`);
});
