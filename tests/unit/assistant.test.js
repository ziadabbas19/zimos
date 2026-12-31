'use strict';

// The dashboard's assistant (modules/assistant): what a member's question
// sends to Claude, which tools it may use, and what comes back. Claude is a
// small server here that says what each test tells it; no database is asked.

const http = require('http');

const db = require('../../src/db/models');
const env = require('../../src/config/env');
const logger = require('../../src/core/utils/logger');
const { ALL_PERMISSIONS, PERMISSIONS: P } = require('../../src/core/security/permissions');
const GUIDES = require('../../src/modules/assistant/guides.json');
const { ALL, toolsFor, describe: described } = require('../../src/modules/assistant/storeTools');
const { ask, clean, systemText } = require('../../src/modules/assistant/assistantService');

const ANSWER = { text: 'عندك مسارين.', guide: null, links: [], next: [], support: false };
const says = (answer, extra = {}) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(answer) }], ...extra });
const uses = (...calls) => ({
  stop_reason: 'tool_use',
  content: [{ type: 'thinking', thinking: '', signature: 'sig' }, ...calls.map(([name, input], i) => ({ type: 'tool_use', id: `t${i}`, name, input }))],
});

let server;
let script;
let asked;
let row;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      asked.push({ headers: req.headers, body: JSON.parse(body) });
      const next = script.shift() || { status: 400, error: { type: 'invalid_request_error', message: 'nothing more to say about account acme' } };
      res.writeHead(next.status || 200, { 'Content-Type': 'application/json' });
      if (next.error) return res.end(JSON.stringify({ type: 'error', error: next.error }));
      return res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 5 }, ...next }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.ANTHROPIC_API_KEY = 'test-key';
});
afterAll(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => {
  asked = [];
  script = [];
  row = { update: jest.fn().mockResolvedValue() };
  jest.spyOn(db.AiUsage, 'count').mockResolvedValue(0);
  jest.spyOn(db.AiUsage, 'create').mockResolvedValue(row);
  jest.spyOn(db.Workspace, 'findByPk').mockResolvedValue({ name: 'Nile', timezone: 'Africa/Cairo', defaultCurrency: 'EGP' });
  jest.spyOn(db.Funnel, 'findAll').mockResolvedValue([{ id: 'f1', name: 'Ramadan', subdomain: 'ramadan', status: 'published', createdAt: new Date(0) }]);
  jest.spyOn(logger, 'error').mockImplementation(() => logger);
  jest.spyOn(logger, 'warn').mockImplementation(() => logger);
});
afterEach(() => jest.restoreAllMocks());

const member = (permissions) => ({
  id: 'r1',
  user: { id: 'u1' },
  tenant: { workspaceId: 'w1', role: { name: 'Staff' }, hasPermission: (p) => permissions.includes(p) },
});
const question = (over = {}) => ({ question: 'عندي كام مسار بيع؟', history: [], locale: 'ar', page: '/orders', guides: GUIDES.map((g) => g.id), ...over });

describe('the assistant', () => {
  it('reads the store with the member\'s tools, answers from what they said, and writes what it cost', async () => {
    script = [uses(['list_funnels', {}]), says({ ...ANSWER, guide: 'add-product', next: ['وأنهي أحسن؟'] })];
    const answer = await ask(member([P.FUNNELS_MANAGE]), question());

    expect(answer).toEqual({ text: 'عندك مسارين.', guide: 'add-product', links: [], next: ['وأنهي أحسن؟'], support: false });
    const [first, second] = asked.map((a) => a.body);
    expect(first.model).toBe(env.assistant.model);
    expect(first.system[0].text).toContain('اضغط «منتج جديد».');
    expect(first.system[1].text).toContain('/orders');
    // The model's own turn goes back whole, then the tool's answer.
    expect(second.messages[1].content[0]).toEqual({ type: 'thinking', thinking: '', signature: 'sig' });
    expect(second.messages[2].content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 't0' });
    expect(second.messages[2].content[0].content).toContain('Ramadan');
    expect(db.Funnel.findAll.mock.calls[0][0].where).toEqual({ workspaceId: 'w1' });
    expect(row.update).toHaveBeenCalledWith({ tokensIn: 200, tokensOut: 10 });
  });

  it('is offered no tool the member\'s role does not open, and is refused one it names anyway', async () => {
    script = [uses(['get_plan', {}]), says(ANSWER)];
    await ask(member([P.ORDERS_VIEW]), question());
    const names = asked[0].body.tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['get_store', 'get_setup_status', 'find_order', 'list_orders']));
    for (const name of ['get_plan', 'get_sales_summary', 'list_products', 'get_shipping', 'list_funnels']) expect(names).not.toContain(name);
    expect(asked[1].body.messages[2].content[0]).toMatchObject({ is_error: true, content: expect.stringContaining('NO_SUCH_TOOL') });
  });

  it('has only tools that read, each with a schema and a description', () => {
    const mine = new Set(['get_setup_status', 'list_funnels', 'get_payment_methods', 'get_plan']);
    for (const tool of ALL) {
      expect(tool.readOnly || mine.has(tool.name)).toBeTruthy();
      expect(described(tool)).toMatchObject({ name: tool.name, description: expect.any(String), input_schema: { type: 'object' } });
    }
    // The board's own tools come with the board.
    const everyone = toolsFor(member(ALL_PERMISSIONS).tenant).map((tool) => tool.name);
    expect(ALL.map((tool) => tool.name).filter((name) => !everyone.includes(name))).toEqual(['get_sales_breakdown', 'list_reports', 'get_report']);
  });

  it('remembers the conversation from the member\'s first line', async () => {
    script = [says(ANSWER)];
    await ask(member([]), question({ history: [{ from: 'bot', text: 'أهلاً' }, { from: 'me', text: 'بعت كام؟' }, { from: 'bot', text: '١٢ أوردر' }], question: 'والشهر اللي فات؟' }));
    expect(asked[0].body.messages).toEqual([
      { role: 'user', content: 'بعت كام؟' },
      { role: 'assistant', content: '١٢ أوردر' },
      { role: 'user', content: 'والشهر اللي فات؟' },
    ]);
  });

  it('knows the short answers in the member\'s language, and how to be spoken to', () => {
    const answer = require('../../src/modules/assistant/answers.json').find((a) => a.id === 'delivery-rate');
    expect(systemText('ar', [])).toContain(answer.answer.ar);
    expect(systemText('ar', [])).not.toContain(answer.answer.en);
    expect(systemText('en', [])).toContain(answer.answer.en);
    expect(systemText('en', [])).toContain('مساء النور');
  });

  it('stops at the store\'s questions for the day without asking anyone', async () => {
    db.AiUsage.count.mockResolvedValue(env.assistant.dailyLimit);
    await expect(ask(member([]), question())).rejects.toMatchObject({ code: 'ASSISTANT_LIMIT', statusCode: 429 });
    expect(asked).toHaveLength(0);
  });

  it('says it cannot answer when the model fails or refuses, never in the provider\'s words', async () => {
    script = [];
    await expect(ask(member([]), question())).rejects.toMatchObject({ code: 'ASSISTANT_UNAVAILABLE', message: expect.not.stringContaining('acme') });
    script = [{ stop_reason: 'refusal', content: [] }];
    await expect(ask(member([]), question())).rejects.toMatchObject({ code: 'ASSISTANT_UNAVAILABLE' });
  });

  it('opens only pages of the dashboard, and offers no guide whose page is off', () => {
    const order = '/orders/0b9f8a52-3c0e-4a55-9b1b-0d8f3a1c2e4d';
    const links = [{ label: 'x', to: 'https://evil.test' }, { label: 'x', to: '//evil.test' }, { label: 'x', to: '/nowhere' }, { label: 'الأوردر', to: order }];
    const on = GUIDES.filter((g) => g.id !== 'pos');
    expect(clean({ ...ANSWER, guide: 'pos', links }, on)).toMatchObject({ guide: null, links: [{ label: 'الأوردر', to: order }] });
  });
});
