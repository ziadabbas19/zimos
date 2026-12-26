'use strict';

const fs = require('fs');
const path = require('path');
const Anthropic = require('@anthropic-ai/sdk');
const db = require('../../db/models');
const env = require('../../config/env');
const logger = require('../../core/utils/logger');
const { AppError } = require('../../core/errors/AppError');
const { toolsFor, describe } = require('./storeTools');

/**
 * The dashboard's assistant: a member's question, answered by Claude from the
 * written guides (guides.json), the short answers around them (answers.json)
 * and from the store itself, read through the
 * tools their permissions open (storeTools.js). It changes nothing, and
 * nothing of the conversation is stored: only that a question was asked and
 * what it cost (ai_usage).
 *
 * Both files are the dashboard's own help text, written out by
 * apps/merchant-dashboard/scripts/export-help-guides.mjs in the frontend
 * repository. Run it again when helpTopics.ts or helpReplies.ts changes.
 */

const { Op } = db.Sequelize;
const GUIDES = require('./guides.json');
const ANSWERS = require('./answers.json');
const RULES = fs.readFileSync(path.join(__dirname, 'prompt.md'), 'utf8').replace(/\r\n/g, '\n').trim();

const USAGE_TYPE = 'assistant';
const MAX_QUESTION = 1000;
const MAX_ANSWER = 4000;
const MAX_TURNS = 20;
// Times the model may go and look before it has to answer.
const MAX_ROUNDS = 6;
// One question from start to end; the member is watching.
const DEADLINE_MS = 75 * 1000;
const MAX_RESULT_CHARS = 40000;
const MAX_LINKS = 2;
const MAX_NEXT = 3;

const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const RECORD_PAGE = new RegExp(`^/(?:orders|catalog|funnels)/${UUID}$`, 'i');

let client = null;
/** The SDK's client, made at the first question: it reads the key from the environment. */
function anthropic() {
  if (!client) client = new Anthropic({ maxRetries: 1 });
  return client;
}

/** The rules, the guides and the short answers in the member's language: the same text for every store, so it is read from the cache. */
function systemText(locale, guides) {
  const written = guides.map((g) => `## ${g.id} (page ${g.to})\n${g.question[locale]}\n${g.steps[locale].map((s, i) => `${i + 1}. ${s}`).join('\n')}`);
  const short = ANSWERS.map((a) => `- ${a.question[locale]}\n${a.answer[locale]}`);
  return `${RULES}\n\n# Guides\n\n${written.join('\n\n')}\n\n# Short answers\n\n${short.join('\n')}`;
}

const answerSchema = (guides) => ({
  type: 'object',
  additionalProperties: false,
  required: ['text', 'guide', 'links', 'next', 'support'],
  properties: {
    text: { type: 'string', description: 'The answer, as the member reads it' },
    guide: { anyOf: [...(guides.length ? [{ type: 'string', enum: guides.map((g) => g.id) }] : []), { type: 'null' }], description: 'The guide shown under the answer, or null' },
    links: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['label', 'to'],
        properties: { label: { type: 'string', description: 'A few words, e.g. the order\'s number' }, to: { type: 'string', description: 'The page\'s path in the dashboard' } },
      },
    },
    next: { type: 'array', items: { type: 'string' } },
    support: { type: 'boolean', description: 'True when a person at Zimos has to answer this' },
  },
});

/** What the model wrote, held to what the dashboard can show: known guides, pages that exist, short lists. */
function clean(raw, guides) {
  const pages = new Set(guides.map((g) => g.to));
  const texts = (list) => (Array.isArray(list) ? list : []).filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim().slice(0, 200));
  return {
    text: String(raw.text || '').trim().slice(0, MAX_ANSWER),
    guide: guides.some((g) => g.id === raw.guide) ? raw.guide : null,
    links: (Array.isArray(raw.links) ? raw.links : [])
      .filter((l) => l && typeof l.label === 'string' && l.label.trim() && typeof l.to === 'string' && (pages.has(l.to) || RECORD_PAGE.test(l.to)))
      .slice(0, MAX_LINKS)
      .map((l) => ({ label: l.label.trim().slice(0, 80), to: l.to })),
    next: texts(raw.next).slice(0, MAX_NEXT),
    support: raw.support === true,
  };
}

/** One tool the model asked for. A refusal goes back to it in words, so it can say so or ask differently. */
async function runTool(call, tools, req) {
  const result = (value, isError = false) => {
    const text = JSON.stringify(value);
    return {
      type: 'tool_result',
      tool_use_id: call.id,
      content: text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}\n[cut here: ask for less at a time]` : text,
      ...(isError ? { is_error: true } : {}),
    };
  };
  const tool = tools.find((t) => t.name === call.name);
  if (!tool) return result({ error: 'NO_SUCH_TOOL' }, true);
  const { error, value } = tool.input.validate(call.input || {}, { abortEarly: false });
  if (error) return result({ error: 'VALIDATION_ERROR', details: error.details.map((d) => d.message) }, true);
  try {
    return result(await tool.run({ workspaceId: req.tenant.workspaceId, args: value, req }));
  } catch (err) {
    if (err instanceof AppError && err.statusCode < 500) return result({ error: err.code, message: err.message }, true);
    logger.error('[assistant] tool failed', { tool: tool.name, message: err.message, stack: err.stack, requestId: req.id });
    return result({ error: 'FAILED', message: 'This could not be read just now' }, true);
  }
}

const unavailable = () => new AppError('ASSISTANT_UNAVAILABLE', 'The assistant cannot answer right now. Try again in a moment.', 503);

/** The provider's failure, logged for us and said plainly to the member: its own words may name our account. */
function providerError(err, req) {
  if (err instanceof AppError) return err;
  const known = err instanceof Anthropic.AnthropicError;
  logger.error('[assistant] no answer from the model', { name: err.name, status: err.status, message: err.message, requestId: req.id, ...(known ? {} : { stack: err.stack }) });
  return unavailable();
}

/** Counts the question before it is asked, one of a store's at a time (the lock), so several at once cannot pass the limit together. */
async function countQuestion(workspaceId) {
  const now = new Date();
  const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const limit = env.assistant.dailyLimit;
  return db.sequelize.transaction(async (transaction) => {
    await db.sequelize.query('SELECT pg_advisory_xact_lock(hashtext(:key))', { replacements: { key: `assistant.limit:${workspaceId}` }, transaction });
    const used = await db.AiUsage.count({ where: { workspaceId, type: USAGE_TYPE, createdAt: { [Op.gte]: since } }, transaction });
    if (used >= limit) throw new AppError('ASSISTANT_LIMIT', 'Today\'s questions to the assistant are used up. Try again tomorrow.', 429, { limit, used });
    return db.AiUsage.create({ workspaceId, type: USAGE_TYPE, provider: 'claude' }, { transaction });
  });
}

async function converse({ system, tools, messages, schema, spent, signal }, req) {
  for (let round = 0; ; round += 1) {
    const response = await anthropic().beta.messages.create(
      {
        model: env.assistant.model,
        max_tokens: 16000,
        thinking: { type: 'adaptive' },
        output_config: { effort: 'medium', format: { type: 'json_schema', schema } },
        // A question a safety check turns away is answered by the model Anthropic routes it to.
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        cache_control: { type: 'ephemeral' },
        system,
        tools: tools.map(describe),
        // The last round answers with what it has.
        ...(round >= MAX_ROUNDS ? { tool_choice: { type: 'none' } } : {}),
        messages,
      },
      { signal }
    );
    const usage = response.usage || {};
    spent.tokensIn += (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
    spent.tokensOut += usage.output_tokens || 0;

    if (response.stop_reason === 'tool_use') {
      const calls = response.content.filter((b) => b.type === 'tool_use');
      // The model's turn goes back whole: its thinking belongs to it.
      messages.push({ role: 'assistant', content: response.content });
      messages.push({ role: 'user', content: await Promise.all(calls.map((call) => runTool(call, tools, req))) });
      continue;
    }
    if (response.stop_reason !== 'end_turn') {
      logger.warn('[assistant] the model stopped early', { reason: response.stop_reason, category: response.stop_details && response.stop_details.category, requestId: req.id });
      throw unavailable();
    }
    return response.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  }
}

/** The answer to one question: `{ text, guide, links, next, support }`. */
async function ask(req, { question, history, locale, page, guides: on }) {
  const { workspaceId } = req.tenant;
  const offered = new Set(on);
  const guides = GUIDES.filter((g) => offered.has(g.id));
  const row = await countQuestion(workspaceId);
  const spent = { tokensIn: 0, tokensOut: 0 };

  const workspace = await db.Workspace.findByPk(workspaceId, { attributes: ['name', 'timezone', 'defaultCurrency'] });
  const today = new Date().toLocaleDateString('en-CA', { timeZone: workspace.timezone || 'UTC', weekday: 'long', year: 'numeric', month: '2-digit', day: '2-digit' });
  const system = [
    { type: 'text', text: systemText(locale, guides), cache_control: { type: 'ephemeral' } },
    {
      type: 'text',
      text: `# Now\n\nThe store's name, as its owner wrote it: ${JSON.stringify(workspace.name)}. Its currency: ${workspace.defaultCurrency}. Today there: ${today}. The member's role: ${JSON.stringify(req.tenant.role.name)}. The dashboard is shown in ${locale === 'ar' ? 'Arabic' : 'English'}, and they are on the page ${page}.`,
    },
  ];
  // The conversation opens with the member; the chat's own greeting is not part of it.
  const said = history.slice(Math.max(0, history.findIndex((t) => t.from === 'me')));
  const messages = [...(said.length && said[0].from === 'me' ? said : []), { from: 'me', text: question }].map((t) => ({ role: t.from === 'me' ? 'user' : 'assistant', content: t.text }));

  try {
    const written = await converse({ system, tools: toolsFor(req.tenant), messages, schema: answerSchema(guides), spent, signal: AbortSignal.timeout(DEADLINE_MS) }, req);
    const answer = clean(JSON.parse(written), guides);
    if (!answer.text) throw unavailable();
    return answer;
  } catch (err) {
    throw providerError(err, req);
  } finally {
    await row.update(spent).catch((err) => logger.warn('[assistant] the question\'s cost was not written', { message: err.message }));
  }
}

module.exports = { ask, clean, systemText, MAX_TURNS, MAX_QUESTION, MAX_ANSWER, USAGE_TYPE };
