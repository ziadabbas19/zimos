'use strict';

// A coupon's dates given as days alone (discounts/discountDates.js): days of
// the store, from when the first begins there to when the last is over there.

const { app, request, setupWorkspaceWithProduct } = require('../helpers/factories');
const db = require('../../src/db/models');
const discountService = require('../../src/modules/discounts/discountService');

const bearer = (t) => ({ Authorization: `Bearer ${t}` });
const DAY = 24 * 60 * 60 * 1000;

async function store(timezone) {
  const ctx = await setupWorkspaceWithProduct({ price: 10000 });
  await db.Workspace.update({ timezone }, { where: { id: ctx.workspace.id } });
  const H = bearer(ctx.auth.accessToken);
  const base = `/api/v1/workspaces/${ctx.workspace.id}/discounts`;
  const create = (body) => request(app).post(base).set(H).send({ type: 'percentage', value: 1000, ...body });
  return { ...ctx, H, base, create };
}

const use = (ctx, code) => discountService.evaluate(ctx.workspace.id, code, { subtotal: 10000, productIds: [ctx.product.id] });

/** Today's date on the clock of `timeZone`. */
const today = (timeZone, at = Date.now()) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(at));

describe('coupon dates given as days', () => {
  it('start when the day begins in the store and end when it is over there', async () => {
    const ctx = await store('Africa/Cairo');
    const res = await ctx.create({ code: 'NOV', startsAt: '2026-11-01', endsAt: '2026-11-30' });
    expect(res.status).toBe(201);
    // Cairo is two hours ahead of UTC in November.
    expect(res.body.discount.startsAt).toBe('2026-10-31T22:00:00.000Z');
    expect(res.body.discount.endsAt).toBe('2026-11-30T21:59:59.999Z');

    const summer = await ctx.create({ code: 'JUL', endsAt: '2026-07-15' });
    expect(summer.body.discount.endsAt).toBe('2026-07-15T20:59:59.999Z');

    const riyadh = await store('Asia/Riyadh');
    expect((await riyadh.create({ code: 'KSA', endsAt: '2026-11-30' })).body.discount.endsAt).toBe('2026-11-30T20:59:59.999Z');
  });

  it('a code "until today" still works today, and one until yesterday does not', async () => {
    const zone = 'Africa/Cairo';
    const ctx = await store(zone);
    await ctx.create({ code: 'TODAY', startsAt: today(zone), endsAt: today(zone) });
    await ctx.create({ code: 'GONE', endsAt: today(zone, Date.now() - DAY) });
    expect((await use(ctx, 'TODAY')).amount).toBe(1000);
    await expect(use(ctx, 'GONE')).rejects.toMatchObject({ code: 'DISCOUNT_EXPIRED' });
  });

  it('a date with its time is kept as sent; an edit and bulk codes follow the same rule', async () => {
    const ctx = await store('Africa/Cairo');
    const { discount } = (await ctx.create({ code: 'TIMED', endsAt: '2026-11-30T15:30:00.000Z' })).body;
    expect(discount.endsAt).toBe('2026-11-30T15:30:00.000Z');

    const edited = await request(app).patch(`${ctx.base}/${discount.id}`).set(ctx.H).send({ endsAt: '2026-12-05' });
    expect(edited.body.discount.endsAt).toBe('2026-12-05T21:59:59.999Z');
    const cleared = await request(app).patch(`${ctx.base}/${discount.id}`).set(ctx.H).send({ endsAt: null });
    expect(cleared.body.discount.endsAt).toBeNull();

    const bulk = await request(app).post(`${ctx.base}/bulk`).set(ctx.H).send({ count: 2, type: 'fixed', value: 500, endsAt: '2026-12-05' });
    expect(bulk.status).toBe(201);
    const rows = await db.Discount.findAll({ where: { workspaceId: ctx.workspace.id, code: bulk.body.codes } });
    expect(rows.map((r) => r.endsAt.toISOString())).toEqual(['2026-12-05T21:59:59.999Z', '2026-12-05T21:59:59.999Z']);

    expect((await ctx.create({ code: 'BAD', endsAt: '2026-13-40' })).status).toBe(422);
  });
});
