import 'dotenv/config';
import express from 'express';
import Anthropic from '@anthropic-ai/sdk';

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const MODEL = process.env.ANTHROPIC_MODEL || 'claude-opus-4-8';
const JOBTREAD_MCP_URL = process.env.JOBTREAD_MCP_URL;
const JOBTREAD_GRANT_KEY = process.env.JOBTREAD_GRANT_KEY;

const app = express();
app.use(express.json());
app.use(express.static('public'));

app.get('/status', (_req, res) => {
  res.json({ connected: !!JOBTREAD_GRANT_KEY });
});

app.post('/chat', async (req, res) => {
  if (!JOBTREAD_GRANT_KEY) {
    return res.status(400).json({ error: 'JOBTREAD_GRANT_KEY is not set. Add it to your .env file and restart the server.' });
  }

  const { messages } = req.body;
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: 'Body must include a non-empty "messages" array.' });
  }

  try {
    const response = await anthropic.beta.messages.create({
      model: MODEL,
      max_tokens: 10000,
      betas: ['mcp-client-2025-11-20'],
      mcp_servers: [
        {
          type: 'url',
          url: JOBTREAD_MCP_URL,
          name: 'jobtread',
          authorization_token: JOBTREAD_GRANT_KEY,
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

    const toolResultsById = new Map(
      response.content
        .filter((block) => block.type === 'mcp_tool_result')
        .map((block) => [block.tool_use_id, block]),
    );

    const toolCalls = response.content
      .filter((block) => block.type === 'mcp_tool_use')
      .map((block) => {
        const result = toolResultsById.get(block.id);
        return {
          id: block.id,
          name: block.name,
          serverName: block.server_name,
          input: block.input ?? null,
          result: result
            ? {
                isError: Boolean(result.is_error),
                content: result.content ?? null,
              }
            : null,
        };
      });

    res.json({ text, toolCalls, stopReason: response.stop_reason });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const port = process.env.PORT || 8787;
app.listen(port, () => {
  console.log(`Jetcrew AI Connector (JobTread) running at http://localhost:${port}`);
  if (!JOBTREAD_GRANT_KEY) {
    console.log('Set JOBTREAD_GRANT_KEY in your .env file to connect to JobTread.');
  }
});
