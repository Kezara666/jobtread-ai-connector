import 'dotenv/config';
import express from 'express';
import Anthropic from '@anthropic-ai/sdk';
import {
  SYSTEM_PROMPT,
  allowDeletes,
  allowWrites,
  executeTool,
  isConfigured,
  tools,
} from './pave-tools.js';

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5';

/** How many assistant -> tool -> assistant round trips to allow per message. */
const MAX_TURNS = Number(process.env.PAVE_MAX_TURNS || 70);

/** Thinking tokens count toward max_tokens, so leave room for both. */
const MAX_TOKENS = Number(process.env.ANTHROPIC_MAX_TOKENS || 16000);

/** Set ANTHROPIC_THINKING=off to hide the reasoning and skip the extra tokens. */
const THINKING_ENABLED = process.env.ANTHROPIC_THINKING !== 'off';

/** Optional depth control: minimal | low | medium | high. */
const EFFORT = process.env.ANTHROPIC_EFFORT;

const WRAP_UP_INSTRUCTION =
  'You have used all the tool calls available for this message, so do not request another one. ' +
  "Answer the user's question now using only what you have already gathered, and state briefly " +
  'what is still unknown or unverified.';

const app = express();
app.use(express.json());
app.use(express.static('public'));

app.get('/status', (_req, res) => {
  res.json({
    connected: isConfigured,
    readOnly: !allowWrites,
    allowDeletes,
    thinking: THINKING_ENABLED,
  });
});

function buildRequest(messages, withThinking, { allowTools = true } = {}) {
  const request = {
    model: MODEL,
    max_tokens: MAX_TOKENS,
    system: SYSTEM_PROMPT,
    tools,
    messages,
  };
  // Used for the wrap-up call: keep the tool definitions (the transcript
  // references them) but forbid another call so the model has to answer.
  if (!allowTools) request.tool_choice = { type: 'none' };
  if (withThinking) {
    // Adaptive is the current thinking mode; the older { type: 'enabled',
    // budget_tokens } form is rejected by Sonnet 5 and later. `display` defaults
    // to 'omitted' on these models, so opt in to get readable summaries.
    request.thinking = { type: 'adaptive', display: 'summarized' };
  }
  if (EFFORT) request.output_config = { effort: EFFORT };
  return request;
}

/** True when the model rejected the thinking config rather than the request. */
function isThinkingRejected(error) {
  return error?.status === 400 && /thinking/i.test(error?.message ?? '');
}

app.post('/chat', async (req, res) => {
  if (!isConfigured) {
    return res.status(400).json({
      error: 'PAVE_GRANT_KEY is not set. Add it to your .env file and restart the server.',
    });
  }

  const { messages } = req.body;
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: 'Body must include a non-empty "messages" array.' });
  }

  try {
    // The conversation we extend locally as tools run. The browser only ever
    // sends plain user/assistant text; tool and thinking traffic stays here.
    const working = messages.map((message) => ({
      role: message.role,
      content: message.content,
    }));

    const textParts = [];
    const thinking = [];
    const toolCalls = [];
    let stopReason = null;
    let useThinking = THINKING_ENABLED;

    const send = async (options) => {
      try {
        return await anthropic.messages.create(buildRequest(working, useThinking, options));
      } catch (err) {
        if (!useThinking || !isThinkingRejected(err)) throw err;
        // This model does not support adaptive thinking — carry on without it.
        useThinking = false;
        return anthropic.messages.create(buildRequest(working, false, options));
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
      const response = await send({ allowTools: true });
      stopReason = response.stop_reason;

      const toolUses = response.content.filter((block) => block.type === 'tool_use');
      const isFinal = response.stop_reason !== 'tool_use' || toolUses.length === 0;
      collect(response, turn + 1, isFinal);
      if (isFinal) break;

      // Pushed whole and unmodified: thinking blocks must travel back alongside
      // the tool_use blocks they accompanied or the API rejects the turn.
      working.push({ role: 'assistant', content: response.content });

      const results = [];
      for (const toolUse of toolUses) {
        const result = await executeTool(toolUse.name, toolUse.input);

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
        results.push({ type: 'text', text: WRAP_UP_INSTRUCTION });
      }

      working.push({ role: 'user', content: results });

      if (outOfBudget) {
        const wrapUp = await send({ allowTools: false });
        collect(wrapUp, turn + 2, true);
        textParts.push(
          `_(Reached the ${MAX_TURNS}-step limit, so this answer uses only what I gathered so far.)_`,
        );
        stopReason = 'max_turns';
      }
    }

    res.json({ text: textParts.join('\n\n'), thinking, toolCalls, stopReason });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const port = process.env.PORT || 8787;
app.listen(port, () => {
  console.log(`Jetcrew AI Connector (JobTread Pave API) running at http://localhost:${port}`);
  console.log(`  model:    ${MODEL}`);
  console.log(
    `  mode:     ${allowWrites ? `read/write${allowDeletes ? ' + deletes' : ' (deletes blocked)'}` : 'read-only'}`,
  );
  console.log(`  thinking: ${THINKING_ENABLED ? `adaptive${EFFORT ? ` (effort: ${EFFORT})` : ''}` : 'off'}`);
  if (!isConfigured) {
    console.log('  Set PAVE_GRANT_KEY (or JOBTREAD_GRANT_KEY) in your .env file to connect.');
  }
});
