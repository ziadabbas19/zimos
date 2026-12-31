'use strict';

const { app, request, setupWorkspaceWithProduct } = require('../helpers/factories');
const db = require('../../src/db/models');
const orderLock = require('../../src/modules/orders/orderLock');
const { idempotent } = require('../../src/core/middleware/idempotency');

describe('Idempotent order creation', () => {
  it('requires an Idempotency-Key header', async () => {
    const { auth, workspace, variant } = await setupWorkspaceWithProduct({ stock: 10 });
    const res = await request(app)
      .post(`/api/v1/workspaces/${workspace.id}/orders`)
      .set('Authorization', `Bearer ${auth.accessToken}`)
      .send({
        items: [{ variantId: variant.id, quantity: 1 }],
        contact: { fullName: 'No Key Customer', phone: '01099998888' },
        paymentMethod: 'cod',
      });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });

  it('a sequential retry with the same key and body returns the same order, not a duplicate', async () => {
    const { auth, workspace, variant } = await setupWorkspaceWithProduct({ stock: 10 });
    const payload = {
      items: [{ variantId: variant.id, quantity: 2 }],
      contact: { fullName: 'Retry Customer', phone: '01055556666' },
      paymentMethod: 'cod',
    };

    const first = await request(app)
      .post(`/api/v1/workspaces/${workspace.id}/orders`)
      .set('Authorization', `Bearer ${auth.accessToken}`)
      .set('Idempotency-Key', 'retry-key-1')
      .send(payload);
    expect(first.status).toBe(201);

    const second = await request(app)
      .post(`/api/v1/workspaces/${workspace.id}/orders`)
      .set('Authorization', `Bearer ${auth.accessToken}`)
      .set('Idempotency-Key', 'retry-key-1')
      .send(payload);
    expect(second.status).toBe(201);
    expect(second.body.order.id).toBe(first.body.order.id);

    const count = await db.Order.count({ where: { workspaceId: workspace.id } });
    expect(count).toBe(1);
  });

  it('N concurrent requests with the same key produce exactly ONE order (double-click / retry storm)', async () => {
    const { auth, workspace, variant } = await setupWorkspaceWithProduct({ stock: 10 });
    const payload = {
      items: [{ variantId: variant.id, quantity: 1 }],
      contact: { fullName: 'Double Click Customer', phone: '01077778888' },
      paymentMethod: 'cod',
    };

    const attempts = Array.from({ length: 6 }, () =>
      request(app)
        .post(`/api/v1/workspaces/${workspace.id}/orders`)
        .set('Authorization', `Bearer ${auth.accessToken}`)
        .set('Idempotency-Key', 'double-click-key')
        .send(payload)
    );
    const results = await Promise.all(attempts);

    // Every response should succeed (either the winner or a replay), and every
    // one should carry the SAME order id.
    const orderIds = new Set(results.map((r) => r.body.order && r.body.order.id).filter(Boolean));
    expect(orderIds.size).toBe(1);

    const count = await db.Order.count({ where: { workspaceId: workspace.id } });
    expect(count).toBe(1);

    // Inventory should reflect exactly one reservation of 1 unit, not six.
    const v = await db.ProductVariant.findByPk(variant.id);
    expect(v.reservedStock).toBe(1);
  });

  it('keeps a refusal, but runs again after a failure of ours, a phone code asked for, or a process that died', async () => {
    const { workspace } = await setupWorkspaceWithProduct({ stock: 10 });
    const { AppError } = require('../../src/core/errors/AppError');
    const { errorHandler } = require('../../src/core/middleware/errorHandler');
    let runs = 0;
    let act;
    const express = require('express');
    const small = express();
    small.use(express.json(), (req, res, next) => {
      req.tenant = { workspaceId: workspace.id };
      next();
    });
    small.post('/', idempotent('test')(async (req, res) => {
      runs += 1;
      await act(res);
    }));
    small.use(errorHandler);
    const send = async (key) => {
      const res = await request(small).post('/').set('Idempotency-Key', key).send({ a: 1 });
      // The answer is stored just after it is sent.
      await new Promise((resolve) => setTimeout(resolve, 100));
      return [res.status, runs];
    };
    const ok = (res) => res.status(201).json({ ok: true });
    const fails = (error) => () => {
      throw error;
    };

    act = fails(new AppError('NO', 'no', 409));
    expect(await send('refused')).toEqual([409, 1]);
    act = ok;
    expect(await send('refused')).toEqual([409, 1]);

    runs = 0;
    act = fails(new Error('database gone'));
    expect(await send('failed')).toEqual([500, 1]);
    act = fails(new AppError('OTP_REQUIRED', 'code', 428));
    expect(await send('failed')).toEqual([428, 2]);
    act = ok;
    expect(await send('failed')).toEqual([201, 3]);
    expect(await send('failed')).toEqual([201, 3]);

    // Left "processing": still running a moment ago, dead long ago. Two asking at once: one runs.
    runs = 0;
    act = async (res) => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      ok(res);
    };
    const row = await db.IdempotencyKey.findOne({ where: { key: 'failed' } });
    await row.update({ status: 'processing' });
    expect(await send('failed')).toEqual([409, 0]);
    await db.sequelize.query("UPDATE idempotency_keys SET updated_at = date_trunc('milliseconds', now()) - interval '10 minutes' WHERE id = :id", { replacements: { id: row.id } });
    await Promise.all([send('failed'), send('failed')]);
    expect(runs).toBe(1);
  });

  it('reusing the same key with a DIFFERENT payload is rejected rather than silently replayed', async () => {
    const { auth, workspace, variant } = await setupWorkspaceWithProduct({ stock: 10 });

    const first = await request(app)
      .post(`/api/v1/workspaces/${workspace.id}/orders`)
      .set('Authorization', `Bearer ${auth.accessToken}`)
      .set('Idempotency-Key', 'mismatched-key')
      .send({
        items: [{ variantId: variant.id, quantity: 1 }],
        contact: { fullName: 'Customer A', phone: '01011112222' },
        paymentMethod: 'cod',
      });
    expect(first.status).toBe(201);

    const second = await request(app)
      .post(`/api/v1/workspaces/${workspace.id}/orders`)
      .set('Authorization', `Bearer ${auth.accessToken}`)
      .set('Idempotency-Key', 'mismatched-key')
      .send({
        items: [{ variantId: variant.id, quantity: 5 }], // different quantity — different intent
        contact: { fullName: 'Customer A', phone: '01011112222' },
        paymentMethod: 'cod',
      });
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
  });

  it('different keys for otherwise-identical requests create separate orders', async () => {
    const { auth, workspace, variant } = await setupWorkspaceWithProduct({ stock: 10 });
    const payload = {
      items: [{ variantId: variant.id, quantity: 1 }],
      contact: { fullName: 'Repeat Customer', phone: '01033334444' },
      paymentMethod: 'cod',
    };

    const first = await request(app)
      .post(`/api/v1/workspaces/${workspace.id}/orders`)
      .set('Authorization', `Bearer ${auth.accessToken}`)
      .set('Idempotency-Key', 'key-A')
      .send(payload);
    const second = await request(app)
      .post(`/api/v1/workspaces/${workspace.id}/orders`)
      .set('Authorization', `Bearer ${auth.accessToken}`)
      .set('Idempotency-Key', 'key-B')
      .send(payload);

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(first.body.order.id).not.toBe(second.body.order.id);

    const count = await db.Order.count({ where: { workspaceId: workspace.id } });
    expect(count).toBe(2);
  });

  it('a request that failed after its order was saved gets that order when it is sent again', async () => {
    const { auth, workspace, variant } = await setupWorkspaceWithProduct({ stock: 10 });
    const send = () =>
      request(app)
        .post(`/api/v1/workspaces/${workspace.id}/orders`)
        .set('Authorization', `Bearer ${auth.accessToken}`)
        .set('Idempotency-Key', 'lost-answer')
        .send({ items: [{ variantId: variant.id, quantity: 2 }], contact: { fullName: 'Lost Answer', phone: '01033335555' }, paymentMethod: 'cod' });
    const present = jest.spyOn(orderLock, 'presentOrder').mockRejectedValueOnce(new Error('the answer broke'));
    expect((await send()).status).toBe(500);
    present.mockRestore();

    const order = await db.Order.findOne({ where: { workspaceId: workspace.id } });
    for (const res of [await send(), await send()]) {
      expect(res.status).toBe(201);
      expect(res.body.order.id).toBe(order.id);
      expect(res.body.order.items).toHaveLength(1);
    }
    expect(await db.Order.count({ where: { workspaceId: workspace.id } })).toBe(1);
    expect((await db.ProductVariant.findByPk(variant.id)).reservedStock).toBe(2);
  });
});
