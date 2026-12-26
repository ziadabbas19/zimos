'use strict';

// How likely an order is to be delivered (risk/deliveryOdds.js, STORE_FEATURES delivery_odds to show it,
// delivery_odds_rules to judge new orders by it):
// the phone's record on every store and in customer_history, never the order itself.

const { app, request, setupWorkspaceWithProduct } = require('../helpers/factories');
const db = require('../../src/db/models');
const env = require('../../src/config/env');
const { score, phoneKey, historyHash } = require('../../src/modules/risk/deliveryOdds');

const bearer = (t) => ({ Authorization: `Bearer ${t}` });
const key = () => `do-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const ADDRESS = { country: 'EG', city: 'Cairo', addressLine: '12 Tahrir St.' };

afterEach(() => {
  env.storeFeatures.length = 0;
});

async function order(ctx, phone) {
  const res = await request(app)
    .post(`/api/v1/store/${ctx.workspace.id}/checkout`)
    .set('Idempotency-Key', key())
    .send({
      item: { variantId: ctx.variant.id, quantity: 1 },
      contact: { fullName: 'Odds Test Buyer', phone },
      shippingAddress: ADDRESS,
      paymentMethod: 'cod',
    });
  return res.body.order.id;
}

const odds = (ctx, ids) =>
  request(app).get(`/api/v1/workspaces/${ctx.workspace.id}/orders/delivery-odds?ids=${ids.join(',')}`).set(bearer(ctx.auth.accessToken));

describe('delivery odds', () => {
  it('weighs the record against the area, so one delivered order is not 100%', () => {
    expect(score({ ok: 0, returned: 0, cancelled: 0 }, 0.6)).toMatchObject({ pct: 60, isNew: true, level: 'mid' });
    expect(score({ ok: 1, returned: 0, cancelled: 0 }, 0.6).pct).toBe(70);
    expect(score({ ok: 0, returned: 3, cancelled: 0 }, 0.6)).toMatchObject({ pct: 30, level: 'low' });
    // A cancellation weighs half a refusal.
    expect(score({ ok: 0, returned: 0, cancelled: 2 }, 0.6).pct).toBe(45);
    expect(phoneKey('+201012345678')).toBe('1012345678');
    expect(phoneKey('01012345678')).toBe('1012345678');
    expect(phoneKey('123')).toBe('');
    // The Sharks tool's fingerprint of 01012345678.
    expect(historyHash('1012345678')).toBe('0825073382b92a1064a7f3053504582f');
  });

  it('off: no route', async () => {
    const ctx = await setupWorkspaceWithProduct();
    const id = await order(ctx, '01077770001');
    const res = await odds(ctx, [id]);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('FEATURE_UNAVAILABLE');
  });

  it('counts the phone on every store and in the old orders, never the order itself or another store\'s order', async () => {
    env.storeFeatures.push('delivery_odds');
    const phone = '01077770002';
    const mine = await setupWorkspaceWithProduct();
    const other = await setupWorkspaceWithProduct();

    // Elsewhere: one delivered, one refused at the door.
    const [d, r] = [await order(other, phone), await order(other, phone)];
    await db.Order.update({ fulfillmentState: 'fulfilled' }, { where: { id: d } });
    await db.Order.update({ fulfillmentState: 'returned' }, { where: { id: r } });
    // From before Zimos: two delivered, one cancelled, and one that was not the customer's doing.
    await db.sequelize.query(
      `INSERT INTO customer_history (source, order_code, phone_hash, outcome) VALUES
         ('Test', $1, $5, 1), ('Test', $2, $5, 1), ('Test', $3, $5, 3), ('Test', $4, $5, 0)`,
      { bind: [`${key()}a`, `${key()}b`, `${key()}c`, `${key()}d`, historyHash(phoneKey(phone))] }
    );

    const open = await order(mine, phone);
    const closed = await order(mine, phone);
    await db.Order.update({ fulfillmentState: 'fulfilled' }, { where: { id: closed } });
    const stranger = await order(mine, '01077770003');

    const res = await odds(mine, [open, closed, stranger, d]);
    expect(res.status).toBe(200);
    // ok 1 + 2 + 1 (the store's own delivered one), returned 1, cancelled 1, a new store's 60%:
    // (4 + 3 × 0.6) / (4 + 1 + ½ + 3) = 68%.
    expect(res.body.odds[open]).toMatchObject({ ok: 4, returned: 1, cancelled: 1, closed: 6, isNew: false, pct: 68, level: 'mid' });
    // The delivered order itself is left out of its own odds.
    expect(res.body.odds[closed]).toMatchObject({ ok: 3, returned: 1, cancelled: 1 });
    expect(res.body.odds[stranger]).toMatchObject({ isNew: true, pct: 60 });
    // Another store's order is not this store's to read.
    expect(res.body.odds[d]).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain(other.workspace.id);

    expect((await odds(mine, ['not-an-id'])).status).toBe(422);
  });

  it('judges a new order by the chance only with delivery_odds_rules, and leaves a stranger alone', async () => {
    const ctx = await setupWorkspaceWithProduct({ stock: 10 });
    const rules = await request(app)
      .patch(`/api/v1/workspaces/${ctx.workspace.id}`)
      .set(bearer(ctx.auth.accessToken))
      .send({ settings: { fraud_rules: { min_network_delivery_rate: { value: 50, action: 'flag' } } } });
    expect(rules.status).toBe(200);
    const phone = '01077770004';
    // Three refusals from before Zimos: (0 + 3 × 0.6) / (3 + 3) = 30%.
    await db.sequelize.query(
      `INSERT INTO customer_history (source, order_code, phone_hash, outcome) VALUES ('Test', $1, $4, 2), ('Test', $2, $4, 2), ('Test', $3, $4, 2)`,
      { bind: [`${key()}a`, `${key()}b`, `${key()}c`, historyHash(phoneKey(phone))] }
    );
    const flagsOf = async (id) => (await db.Order.findByPk(id)).riskFlags;

    // Off: the record is not read, the rule cannot fire.
    expect(await flagsOf(await order(ctx, phone))).not.toContain('low_delivery_rate');
    const capabilities = () => request(app).get(`/api/v1/workspaces/${ctx.workspace.id}/fraud/capabilities`).set(bearer(ctx.auth.accessToken));
    expect((await capabilities()).body.networkDeliveryRate).toEqual({ available: false });

    // Shown to the merchant: the list reads 30%, and the order is still not judged by it.
    env.storeFeatures.push('delivery_odds');
    const shown = await order(ctx, phone);
    expect((await odds(ctx, [shown])).body.odds[shown]).toMatchObject({ returned: 3, pct: 30, level: 'low' });
    const judged = await db.Order.findByPk(shown);
    expect(judged.riskFlags).not.toContain('low_delivery_rate');
    expect(judged.riskReasons || []).not.toContain('low_delivery_rate');
    expect((await capabilities()).body.networkDeliveryRate).toEqual({ available: false });

    env.storeFeatures.push('delivery_odds_rules');
    expect((await capabilities()).body.networkDeliveryRate).toEqual({ available: true });
    expect(await flagsOf(await order(ctx, phone))).toContain('low_delivery_rate');
    // A phone with no closed order anywhere is not a bad record.
    expect(await flagsOf(await order(ctx, '01077770005'))).not.toContain('low_delivery_rate');
  });
});
