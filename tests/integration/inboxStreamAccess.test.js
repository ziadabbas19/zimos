'use strict';

// The WhatsApp inbox's live stream ends with the teammate's place in the store.

const { EventEmitter } = require('events');
const inboxEvents = require('../../src/modules/whatsapp/inboxEvents');
const { setupWorkspaceWithProduct } = require('../helpers/factories');

afterEach(() => jest.restoreAllMocks());

it('closes at its next look once the teammate may no longer listen', async () => {
  const { workspace } = await setupWorkspaceWithProduct();
  const ticks = [];
  jest.spyOn(global, 'setInterval').mockImplementation((fn) => ticks.push(fn));
  jest.spyOn(global, 'clearInterval').mockImplementation(() => {});
  const req = new EventEmitter();
  const written = [];
  const res = { status: () => res, set: () => res, flushHeaders: () => {}, write: (text) => written.push(text), end: jest.fn() };
  let member = true;
  await inboxEvents.stream(workspace.id, req, res, { allowed: async () => member });

  await ticks[0]();
  inboxEvents.publish(workspace.id, { conversationId: 'a' });
  expect(res.end).not.toHaveBeenCalled();
  expect(written.filter((t) => t.includes('"change"'))).toHaveLength(1);

  member = false;
  await ticks[0]();
  expect(res.end).toHaveBeenCalled();
  inboxEvents.publish(workspace.id, { conversationId: 'b' });
  expect(written.filter((t) => t.includes('"change"'))).toHaveLength(1);
});
