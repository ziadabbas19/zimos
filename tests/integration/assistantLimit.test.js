'use strict';

// The assistant's questions per store per day (assistantService.countQuestion):
// questions sent at the same moment cannot pass the limit together. The model
// is never reached: its client is a stand-in that fails.

jest.mock('@anthropic-ai/sdk', () => {
  class Anthropic {
    constructor() {
      this.beta = { messages: { create: () => Promise.reject(new Anthropic.AnthropicError('off')) } };
    }
  }
  Anthropic.AnthropicError = class AnthropicError extends Error {};
  return Anthropic;
});

const { setupWorkspaceWithProduct } = require('../helpers/factories');
const db = require('../../src/db/models');
const env = require('../../src/config/env');
const { ask, USAGE_TYPE } = require('../../src/modules/assistant/assistantService');

const before = env.assistant.dailyLimit;
afterEach(() => {
  env.assistant.dailyLimit = before;
});

it('lets through as many questions as the day has left, however many come at once', async () => {
  env.assistant.dailyLimit = 2;
  const { workspace } = await setupWorkspaceWithProduct();
  const req = { id: 'test', tenant: { workspaceId: workspace.id, role: { name: 'Owner' }, hasPermission: () => true } };
  const question = { question: 'How many orders today?', history: [], locale: 'en', page: '/', guides: [] };
  const answers = await Promise.allSettled(Array.from({ length: 6 }, () => ask(req, question)));
  const codes = answers.map((a) => a.reason.code).sort();
  expect(codes).toEqual([...Array(4).fill('ASSISTANT_LIMIT'), ...Array(2).fill('ASSISTANT_UNAVAILABLE')]);
  expect(await db.AiUsage.count({ where: { workspaceId: workspace.id, type: USAGE_TYPE } })).toBe(2);
});
