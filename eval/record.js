'use strict';
// Records the triage of eval/cases.js by a real model, to be replayed by run.js (in CI, with no model).
// It sends the invented emails, in the batches aiTriage makes, and saves every prompt and answer to
// eval/recordings/<model>.json. Nothing else is sent.
//
//   cd eval && npm install && node record.js --model claude-haiku-5-5
//
// The model is reached through the Claude Agent SDK, which uses the login of Claude Code on this
// machine; no API key is read. The request has no tools and one turn, and its answer is held to the
// triage's JSON schema, as the README's ask does with the API. The settings are saved with the answers.

const fs = require('fs');
const path = require('path');
const { aiTriage } = require('../src/triage');
const { subscribers, emails } = require('./cases');
const { fixedIds, normalize, promptHash } = require('./run');

/** Runs the triage with `ask` and returns the recording: every prompt with its answer or error. */
async function record({ ask, model, settings = {}, batchSize = 25, date = new Date().toISOString().slice(0, 10) }) {
  const calls = [];
  const logged = async (system, prompt, opts) => {
    try {
      const got = await ask(system, prompt, opts);
      const text = typeof got === 'string' ? got : got.text;
      calls.push({ prompt: normalize(prompt), text });
      return got;
    } catch (e) {
      calls.push({ prompt: normalize(prompt), error: String((e && e.message) || e) });
      throw e;
    }
  };
  await aiTriage({ ask: logged, batchSize, ids: fixedIds })(emails, subscribers);
  return { model, date, promptHash: promptHash(), batchSize, settings, calls };
}

/**
 * One request through the Claude Agent SDK: no tools, no settings, one turn, the answer held to the
 * triage's JSON schema (structured output). Returns the text, as the API would.
 */
function agentSdkAsk(sdk, model) {
  return async (system, prompt, { schema, signal } = {}) => {
    const abortController = new AbortController();
    if (signal) signal.addEventListener('abort', () => abortController.abort(signal.reason), { once: true });
    let result = null;
    for await (const message of sdk.query({
      prompt,
      options: {
        model,
        systemPrompt: system,
        tools: [],
        allowedTools: [],
        permissionMode: 'dontAsk',
        mcpServers: {},
        strictMcpConfig: true,
        settingSources: [],
        maxTurns: 1,
        abortController,
        ...(schema ? { outputFormat: { type: 'json_schema', schema } } : {}),
      },
    })) {
      if (message.type === 'result') result = message;
    }
    if (!result || result.subtype !== 'success' || result.is_error) throw new Error(`the model call failed (${result ? result.subtype : 'no result'})`);
    if (result.structured_output !== undefined && result.structured_output !== null) return JSON.stringify(result.structured_output);
    return String(result.result || '');
  };
}

async function main(argv) {
  const i = argv.indexOf('--model');
  const model = i >= 0 ? argv[i + 1] : null;
  if (!model) { console.error('usage: node record.js --model <model id>'); return 2; }
  const sdk = await import('@anthropic-ai/claude-agent-sdk');
  const rec = await record({ ask: agentSdkAsk(sdk, model), model, settings: { through: 'claude-agent-sdk', output: 'json_schema' } });
  const dir = path.join(__dirname, 'recordings');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${model}.json`);
  fs.writeFileSync(file, `${JSON.stringify(rec, null, 2)}\n`);
  const failed = rec.calls.filter((c) => c.error).length;
  console.log(`recorded ${rec.calls.length} call(s)${failed ? `, ${failed} failed` : ''} to ${path.relative(process.cwd(), file)}; now: node run.js`);
  return 0;
}

module.exports = { record };

if (require.main === module) main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => { console.error(e); process.exitCode = 1; });
