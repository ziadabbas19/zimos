'use strict';

// "My notifications" in the dashboard draws one column per entry of
// `channels` (notifications/merchantNotificationService.getPreferences).
// Nothing sends `push` yet, so it is not offered; a choice saved for it
// before is kept, read and still saved.

const { app, request, registerAndActivate, createWorkspace } = require('../helpers/factories');
const db = require('../../src/db/models');

async function owner() {
  const auth = await registerAndActivate();
  const workspace = await createWorkspace(auth.accessToken);
  return {
    auth,
    workspace,
    H: { Authorization: `Bearer ${auth.accessToken}` },
    url: `/api/v1/workspaces/${workspace.id}/notifications/preferences`,
  };
}

const stored = async (workspaceId, userId) => (await db.NotificationPreference.findOne({ where: { workspaceId, userId } })).channels;
const row = (body, type) => body.types.find((t) => t.type === type);

describe('notification preferences: the channels offered', () => {
  it('offers the bell, email and WhatsApp, not push', async () => {
    const { H, url } = await owner();
    const res = await request(app).get(url).set(H);
    expect(res.status).toBe(200);
    expect(res.body.channels).toEqual(['inApp', 'email', 'whatsapp']);
  });

  it('offers the bell alone for Zimos announcements: nothing sends them anywhere else', async () => {
    const { auth, workspace, H, url } = await owner();
    expect(row((await request(app).get(url).set(H)).body, 'announcement')).toMatchObject({ only: ['inApp'], inApp: true, email: false, whatsapp: false });

    const put = await request(app).put(url).set(H).send({ types: [{ type: 'announcement', inApp: false, email: true }] });
    expect(put.status).toBe(200);
    expect(row(put.body, 'announcement')).toMatchObject({ inApp: false, email: false });
    expect((await stored(workspace.id, auth.userId)).announcement).toEqual({ inApp: false });
    // The others keep every channel.
    expect(row(put.body, 'order.new')).not.toHaveProperty('only');
  });

  it('keeps a push choice saved before, through later saves of the other channels', async () => {
    const { auth, workspace, H, url } = await owner();
    // A tab opened before the column went away may still send it.
    const put = await request(app).put(url).set(H).send({ types: [{ type: 'order.new', push: false }] });
    expect(put.status).toBe(200);
    expect(put.body.channels).not.toContain('push');
    expect(row(put.body, 'order.new').push).toBe(false);
    expect((await stored(workspace.id, auth.userId))['order.new']).toEqual({ push: false });

    const again = await request(app).put(url).set(H).send({ types: [{ type: 'order.new', inApp: false }] });
    expect(again.status).toBe(200);
    expect((await stored(workspace.id, auth.userId))['order.new']).toEqual({ push: false, inApp: false });
    expect(row((await request(app).get(url).set(H)).body, 'order.new')).toMatchObject({ inApp: false, push: false });
  });
});

describe('one alert a day', () => {
  it('is one email and one WhatsApp for a teammate with the bell off, as for one with it on', async () => {
    const notify = require('../../src/modules/notifications/notify');
    const service = require('../../src/modules/notifications/merchantNotificationService');
    const { auth, workspace, H, url } = await owner();
    await db.User.update({ phone: '+201001234567', phoneVerifiedAt: new Date() }, { where: { id: auth.userId } });
    const sent = [];
    jest.spyOn(notify, 'email').mockImplementation(async () => { sent.push('email'); return { status: 'sent' }; });
    jest.spyOn(notify, 'whatsapp').mockImplementation(async () => { sent.push('whatsapp'); return { status: 'sent' }; });
    const alert = (dedupeKey) => service.create(workspace.id, { type: 'stock.low', title: 'Low stock', dedupeKey });
    try {
      for (const inApp of [false, true]) {
        await request(app).put(url).set(H).send({ types: [{ type: 'stock.low', inApp, email: true, whatsapp: true }] }).expect(200);
        await alert(`stock.low:v:${inApp}:monday`);
        await alert(`stock.low:v:${inApp}:monday`);
        expect(sent.splice(0)).toEqual(['email', 'whatsapp']);
        await alert(`stock.low:v:${inApp}:tuesday`);
        expect(sent.splice(0)).toEqual(['email', 'whatsapp']);
      }
      expect(await db.MerchantNotification.count({ where: { workspaceId: workspace.id, type: 'stock.low' } })).toBe(2);
    } finally {
      jest.restoreAllMocks();
    }
  });

  it('leaves no bell row behind when the email with it could not be queued, so the next run tells them', async () => {
    const notify = require('../../src/modules/notifications/notify');
    const queue = require('../../src/core/queue');
    const service = require('../../src/modules/notifications/merchantNotificationService');
    const { workspace, H, url } = await owner();
    await request(app).put(url).set(H).send({ types: [{ type: 'stock.low', email: true }] }).expect(200);
    const email = jest.spyOn(notify, 'email').mockResolvedValue({ status: 'sent' });
    const rows = () => db.MerchantNotification.count({ where: { workspaceId: workspace.id, type: 'stock.low' } });
    const alert = () => service.create(workspace.id, { type: 'stock.low', title: 'Low stock', dedupeKey: 'stock.low:v:monday' });
    try {
      jest.spyOn(queue, 'add').mockRejectedValueOnce(new Error('the server stopped here'));
      await alert();
      expect(await rows()).toBe(0);
      expect(await alert()).toMatchObject({ created: 1, emailed: 1 });
      expect(await alert()).toMatchObject({ created: 0, emailed: 0 });
      expect(await rows()).toBe(1);
      expect(email).toHaveBeenCalledTimes(1);
    } finally {
      jest.restoreAllMocks();
    }
  });

  it('a send that failed for now is tried again by the queue; one refused for good is not', async () => {
    const notify = require('../../src/modules/notifications/notify');
    const service = require('../../src/modules/notifications/merchantNotificationService');
    const { auth, workspace } = await owner();
    const send = () => service.sendQueued(workspace.id, { channel: 'email', userId: auth.userId, title: 'Low stock', body: null, link: null });
    const email = jest.spyOn(notify, 'email');
    try {
      email.mockResolvedValueOnce({ status: 'failed', error: 'status 503' });
      await expect(send()).rejects.toThrow('status 503');
      email.mockResolvedValueOnce({ status: 'failed', error: 'status 400', permanent: true });
      expect(await send()).toEqual({ status: 'failed' });
    } finally {
      jest.restoreAllMocks();
    }
  });
});
