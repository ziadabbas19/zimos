'use strict';

// The Analytics page's board (analytics/board): the cards the sales report does
// not answer, their comparison period, the explorer, each member's own
// arrangement and the store's monthly targets.

const crypto = require('crypto');
const env = require('../../src/config/env');
const { app, request, setupWorkspaceWithProduct, createProductWithVariant, addMemberWithRole } = require('../helpers/factories');
const db = require('../../src/db/models');
const { BOARD_CARD_IDS, DEFAULT_BOARD } = require('../../src/modules/analytics/board/boardCards');

const FEATURE = 'analytics_board';
const ORIGINAL_FEATURES = [...env.storeFeatures];
beforeAll(() => {
  env.storeFeatures.splice(0, env.storeFeatures.length, ...ORIGINAL_FEATURES, FEATURE);
});
afterAll(() => {
  env.storeFeatures.splice(0, env.storeFeatures.length, ...ORIGINAL_FEATURES);
});

const DAY = 86400000;
const bearer = (t) => ({ Authorization: `Bearer ${t}` });
const ago = (days) => new Date(Date.now() - days * DAY);

async function place(ctx, { variant = ctx.variant, quantity = 1, at = ago(1), phone = '01012345678' } = {}) {
  const res = await request(app)
    .post(`/api/v1/store/${ctx.workspace.id}/checkout`)
    .set('Idempotency-Key', `board-${crypto.randomUUID()}`)
    .send({
      item: { variantId: variant.id, quantity },
      contact: { fullName: 'Board Buyer', phone },
      shippingAddress: { country: 'EG', province: 'القاهرة (Cairo)', city: 'City', addressLine: '1 Board Street' },
      paymentMethod: 'cod',
    });
  if (res.status !== 201) throw new Error(`checkout: ${res.status} ${JSON.stringify(res.body)}`);
  await db.sequelize.query('UPDATE orders SET created_at = :at WHERE id = :id', { replacements: { at, id: res.body.order.id } });
  return res.body.order;
}

/** One visit: its first page, and the order it ended in. */
async function visit(ctx, { sid = crypto.randomUUID(), at = ago(1), source = null, referrer = null, landing = '/', device = 'mobile', orderId = null }) {
  const row = (name, order) => ({
    id: crypto.randomUUID(),
    ws: ctx.workspace.id,
    sid,
    name,
    source,
    referrer,
    landing,
    order,
    meta: JSON.stringify({ device }),
    at,
  });
  for (const replacements of [row('page_view', null), ...(orderId ? [row('purchase', orderId)] : [])]) {
    await db.sequelize.query(
      `INSERT INTO analytics_events (id, workspace_id, visitor_id, session_id, event_name, event_type, source, referrer_domain, landing_page, order_id, metadata, created_at)
       VALUES (:id, :ws, :sid, :sid, :name, 1, :source, :referrer, :landing, :order, CAST(:meta AS jsonb), :at)`,
      { replacements }
    );
  }
}

describe('/analytics/reports board', () => {
  let ctx;
  let base;
  const get = (path, query = {}, token = ctx.auth.accessToken) => request(app).get(`${base}${path}`).set(bearer(token)).query(query);
  const put = (path, body, token = ctx.auth.accessToken) => request(app).put(`${base}${path}`).set(bearer(token)).send(body);
  const week = () => ({ from: ago(7).toISOString(), to: new Date().toISOString() });

  beforeEach(async () => {
    ctx = await setupWorkspaceWithProduct({ workspaceName: 'Board Co' });
    base = `/api/v1/workspaces/${ctx.workspace.id}/analytics/reports`;
  });

  it('answers each card with the comparison period beside it', async () => {
    const now = await place(ctx, { quantity: 2 });
    const then = await place(ctx, { at: ago(9), phone: '01112345678' });
    await visit(ctx, { source: 'ig', landing: '/products/a?x=1', orderId: now.id });
    await visit(ctx, { referrer: 'l.instagram.com', landing: '/products/a' });
    await visit(ctx, { device: 'desktop' });
    await visit(ctx, { at: ago(9), source: 'instagram_ads', orderId: then.id });

    const res = await get('/board', week());
    expect(res.status).toBe(200);
    const { visits, orders, compare, refreshedAt } = res.body.report;
    expect(compare).toBe('previous');
    expect(new Date(refreshedAt).getTime()).toBeGreaterThan(Date.now() - 60000);

    // Every spelling of Instagram is one network; a visit from nowhere is on none.
    const total = Number(now.totalAmount);
    expect(visits.social).toEqual([
      {
        key: 'instagram',
        sessions: 2,
        orders: 1,
        sales: total,
        conversionRate: 50,
        averageOrderValue: total,
        previous: { sessions: 1, orders: 1, sales: Number(then.totalAmount), conversionRate: 100, averageOrderValue: Number(then.totalAmount) },
      },
    ]);
    // The address without its query is one landing page.
    expect(visits.landing[0]).toMatchObject({ key: '/products/a', sessions: 2, orders: 1, previous: { sessions: 0, conversionRate: null } });
    expect(visits.device.map((r) => [r.key, r.sessions])).toEqual([['mobile', 2], ['desktop', 1]]);
    expect(visits.referrer.find((r) => r.key === 'direct').sessions).toBe(2);

    expect(orders.channel).toHaveLength(1);
    expect(orders.channel[0]).toMatchObject({ key: 'store', orders: 1, units: 2, sales: total, previous: { orders: 1, units: 1 } });
    expect(orders.product[0]).toMatchObject({ key: ctx.product.id, units: 2, orders: 1, previous: { units: 1 } });
    expect(orders.governorate[0].orders).toBe(1);
  });

  it('has no comparison when none is asked for, and reads the dates of a custom one', async () => {
    const order = await place(ctx, { at: ago(40) });
    await place(ctx, { phone: '01112345678' });
    const none = await get('/board', { ...week(), compare: 'none' });
    expect(none.body.report.previousRange).toBeNull();
    expect(none.body.report.orders.channel[0].previous).toBeNull();

    const custom = { ...week(), compare: 'custom' };
    expect((await get('/board', custom)).status).toBe(422);
    const res = await get('/board', { ...custom, compareFrom: ago(45).toISOString(), compareTo: ago(35).toISOString() });
    expect(res.status).toBe(200);
    expect(res.body.report.orders.channel[0].previous.sales).toBe(Number(order.totalAmount));
  });

  it('compares a day still running with the same hours of the day before', async () => {
    const to = new Date();
    const from = new Date(to.getTime() - 3 * 3600000);
    const res = await get('/sales', { from: from.toISOString(), to: to.toISOString() });
    expect(res.body.report.previousRange).toEqual({ from: new Date(from.getTime() - DAY).toISOString(), to: new Date(to.getTime() - DAY).toISOString() });
    const weekday = await get('/sales', { from: from.toISOString(), to: to.toISOString(), compare: 'year_weekday' });
    expect(new Date(weekday.body.report.previousRange.to).getUTCDay()).toBe(to.getUTCDay());
  });

  it('counts cohorts with their zeros, and the share of the counted stock that sold', async () => {
    await place(ctx, { at: ago(62) });
    await place(ctx, { at: ago(1) });
    const other = await createProductWithVariant(ctx.auth.accessToken, ctx.workspace.id, { stock: 3 });
    await place(ctx, { variant: other.variant, quantity: 1, phone: '01112345678' });

    const { cohorts, sellThrough } = (await get('/board', week())).body.report;
    const old = cohorts.cohorts[0];
    expect(old.size).toBe(1);
    expect(old.retention.length).toBeGreaterThanOrEqual(1);
    expect(old.retention.every((r) => r === 0 || r === 100)).toBe(true);
    expect(old.retention.filter((r) => r === 100)).toHaveLength(1);
    expect(cohorts.all.size).toBe(2);
    expect(cohorts.all.retention).toEqual(old.retention);

    // One sold, two left: a third of the shelf.
    expect(sellThrough.find((r) => r.productId === other.product.id)).toMatchObject({ units: 1, available: 2, rate: 33.3 });
  });

  it('adds what was fulfilled and the taxes to the sales report', async () => {
    const order = await place(ctx);
    await place(ctx, { phone: '01112345678' });
    await db.sequelize.query(
      `INSERT INTO shipments (id, workspace_id, order_id, carrier_code, status, tracking_code, created_at, updated_at)
       VALUES (gen_random_uuid(), :ws, :id, 'bosta', 'delivered', 'T1', NOW(), NOW())`,
      { replacements: { ws: ctx.workspace.id, id: order.id } }
    );
    const { kpis } = (await get('/sales', week())).body.report;
    expect(kpis.orders.value).toBe(2);
    expect(kpis.ordersFulfilled).toEqual({ value: 1, previous: 0 });
    expect(kpis.taxes.value).toBeGreaterThanOrEqual(0);
  });

  it('says day by day how many of the buyers had bought before', async () => {
    await place(ctx, { at: ago(40) });
    await place(ctx, { at: ago(2) });
    await place(ctx, { at: ago(2), phone: '01112345678' });
    const { series, kpis } = (await get('/sales', { ...week(), unit: 'day' })).body.report;
    const rates = series.map((row) => row.returningCustomerRate).filter((value) => value !== null);
    expect(rates).toEqual([50]);
    expect(kpis.returningCustomerRate.value).toBe(50);
  });

  it('explores any dimension in full and refuses an unknown one', async () => {
    await place(ctx);
    const res = await get('/explore', { ...week(), by: 'payment' });
    expect(res.status).toBe(200);
    expect(res.body.report).toMatchObject({ by: 'payment', rows: [{ key: 'cod', orders: 1 }] });
    for (const by of ['device', 'source', 'carrier', 'stage', 'governorate', 'product']) {
      expect((await get('/explore', { ...week(), by })).status).toBe(200);
    }
    expect((await get('/explore', { ...week(), by: 'customer_id' })).status).toBe(422);
  });

  it("keeps each member's own board", async () => {
    const first = await get('/board-layout');
    expect(first.body.layout).toMatchObject({ customized: false, cards: [...DEFAULT_BOARD], available: [...BOARD_CARD_IDS] });
    expect(first.body.layout.cards.slice(0, 4)).toEqual(['kpi_gross_sales', 'kpi_returning_rate', 'kpi_orders_fulfilled', 'kpi_orders']);

    const mine = ['sales_over_time', 'kpi_orders'];
    expect((await put('/board-layout', { cards: mine })).body.layout).toMatchObject({ customized: true, cards: mine });
    const member = await addMemberWithRole(ctx.auth.accessToken, ctx.workspace.id, 'accountant');
    expect((await get('/board-layout', {}, member.accessToken)).body.layout.customized).toBe(false);

    expect((await put('/board-layout', { cards: ['nope'] })).status).toBe(422);
    expect((await put('/board-layout', { cards: ['kpi_orders', 'kpi_orders'] })).status).toBe(422);
    const reset = await request(app).delete(`${base}/board-layout`).set(bearer(ctx.auth.accessToken));
    expect(reset.body.layout.customized).toBe(false);
  });

  it('sets monthly targets, keeps those left out, and says where the month stands', async () => {
    const order = await place(ctx, { at: new Date() });
    expect((await get('/targets')).body.targets.targets).toEqual([]);
    await put('/targets', { totalSales: 5000000, orders: 40 });
    const res = await put('/targets', { orders: 50 });
    expect(res.status).toBe(200);
    expect(res.body.targets.targets).toEqual([
      { metric: 'totalSales', target: 5000000, current: Number(order.totalAmount) },
      { metric: 'orders', target: 50, current: 1 },
    ]);
    expect((await put('/targets', { orders: null })).body.targets.targets).toHaveLength(1);
    expect((await put('/targets', {})).status).toBe(422);
    // Never on the workspace every member reads.
    const ws = await request(app).get(`/api/v1/workspaces/${ctx.workspace.id}`).set(bearer(ctx.auth.accessToken));
    expect(JSON.stringify(ws.body)).not.toContain('analyticsTargets');
  });

  it('is closed to a role without analytics', async () => {
    const editor = await addMemberWithRole(ctx.auth.accessToken, ctx.workspace.id, 'editor');
    for (const path of ['/board', '/board-layout', '/targets', '/explore?by=device']) {
      expect((await get(path, {}, editor.accessToken)).status).toBe(403);
    }
  });

  it('places the live view on the map, with how far visits got and who buys today', async () => {
    await place(ctx, { quantity: 2, at: ago(3) });
    await place(ctx, { quantity: 2, at: new Date() });
    await place(ctx, { at: new Date(), phone: '01112345678' });
    const sid = crypto.randomUUID();
    await visit(ctx, { sid, at: new Date() });
    await visit(ctx, { at: new Date() });
    await db.sequelize.query(
      `INSERT INTO analytics_sessions (id, workspace_id, visitor_id, current_visit_id, country, governorate_approx) VALUES (:sid, :ws, :sid, :sid, 'EG', 'giza')`,
      { replacements: { sid, ws: ctx.workspace.id } }
    );
    await db.sequelize.query("UPDATE analytics_events SET event_name = 'begin_checkout' WHERE session_id = :sid", { replacements: { sid } });

    const res = await request(app).get(`/api/v1/workspaces/${ctx.workspace.id}/analytics/live`).set(bearer(ctx.auth.accessToken));
    expect(res.status).toBe(200);
    const { places, steps, customers, products } = res.body.live;
    expect(places).toEqual([
      { country: 'EG', governorate: 'giza', visitors: 1, now: 1, orders: 0 },
      { country: 'EG', governorate: 'cairo', visitors: 0, now: 0, orders: 2 },
    ]);
    expect(steps).toEqual({ carts: 0, checkouts: 1, purchases: 0 });
    expect(customers).toEqual({ new: 1, returning: 1 });
    expect(products).toEqual([{ id: ctx.product.id, name: ctx.product.name, units: 3, sales: expect.any(Number) }]);
  });

  it("starts the live view's today at the store's own midnight", async () => {
    const [[{ midnight }]] = await db.sequelize.query(
      "SELECT CAST((now() AT TIME ZONE w.timezone)::date AS timestamp) AT TIME ZONE w.timezone AS midnight FROM workspaces w WHERE w.id = :ws",
      { replacements: { ws: ctx.workspace.id } }
    );
    await visit(ctx, { at: new Date(midnight.getTime() + 1000) });
    await visit(ctx, { at: new Date(midnight.getTime() - 1000) });
    const res = await request(app).get(`/api/v1/workspaces/${ctx.workspace.id}/analytics/live`).set(bearer(ctx.auth.accessToken));
    expect(res.body.live.today.visitors).toBe(1);
  });

  it('reads page speed at the 75th percentile, and lists the searches that still find nothing', async () => {
    const ws = ctx.workspace.id;
    for (const lcp of [1000, 2000, 3000, 4000, 5000]) {
      await db.sequelize.query("INSERT INTO page_speed_samples (workspace_id, session_id, path, device, lcp_ms, created_at) VALUES (:ws, 's', '/', 'mobile', :lcp, :at)", { replacements: { ws, lcp, at: ago(1) } });
    }
    const search = (sid, query, results, at) => db.sequelize.query('INSERT INTO store_searches (workspace_id, session_id, query, results, created_at) VALUES (:ws, :sid, :query, :results, :at)', { replacements: { ws, sid, query, results, at } });
    await search('a', 'coat', 0, ago(3));
    await search('a', 'coat', 0, ago(3));
    await search('b', 'coat', 0, ago(2));
    await search('a', 'shirt', 0, ago(3));
    await search('b', 'shirt', 4, ago(1)); // Added to the shop since.
    const rows = async (name) => (await get(`/list/${name}`, week())).body.report;
    expect((await rows('speed_over_time')).totals).toMatchObject({ lcp: 4000, inp: null, cls: null, loads: 5 });
    expect((await rows('speed_by_page')).rows).toEqual([{ page: '/', lcp: 4000, inp: null, cls: null, loads: 5 }]);
    expect((await rows('speed_by_page_type')).rows).toMatchObject([{ pageType: 'home', lcp: 4000 }]);
    expect((await rows('empty_searches')).rows).toMatchObject([{ query: 'coat', searches: 2 }]);
  });

  it('follows a buyer from source to source, once for each in a row', async () => {
    const order = await place(ctx);
    const visitor = crypto.randomUUID();
    const sids = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    await visit(ctx, { sid: sids[0], source: 'ig', at: ago(4) });
    await visit(ctx, { sid: sids[1], source: 'ig', at: ago(3) });
    await visit(ctx, { sid: sids[2], orderId: order.id, at: ago(1) });
    await db.sequelize.query('UPDATE analytics_events SET visitor_id = :visitor WHERE session_id IN (:sids)', { replacements: { visitor, sids } });
    const rows = async (name) => (await get(`/list/${name}`, week())).body.report.rows;
    const total = Number(order.totalAmount);
    expect(await rows('channel_paths')).toEqual([{ path: 'ig>direct', orders: 1, sales: total }]);
    expect(await rows('path_to_purchase')).toMatchObject([{ source: 'ig', medianVisits: 3, medianDays: 3, daysBetween: 1.5 }]);
    expect(await rows('items_by_source')).toMatchObject([{ source: 'direct', units: 1, orders: 1 }]);
    expect(await rows('sales_by_kind')).toMatchObject([{ soldAs: 'alone', units: 1, share: 100 }]);
  });

  it('takes what was paid back off what was paid, by day and by order', async () => {
    const ws = ctx.workspace.id;
    const order = await place(ctx);
    const id = crypto.randomUUID();
    await db.Payment.create({ id, workspaceId: ws, orderId: order.id, providerCode: 'paymob', status: 'captured', amount: 9000, currency: 'EGP', paidAt: ago(1) });
    await db.Refund.create({ workspaceId: ws, orderId: order.id, paymentId: id, amount: 2500, status: 'processed', processedAt: ago(1) });
    const { totals } = (await get('/list/payments_over_time', week())).body.report;
    expect(totals).toMatchObject({ net: 6500, amount: 9000, refundAmount: 2500, paid: 1 });
    expect((await get('/list/payments_by_order', week())).body.report.rows).toMatchObject([{ orderId: order.id, net: 6500, amount: 9000, refundAmount: 2500 }]);
  });

  it('counts a visit once by its campaign, whatever it bought', async () => {
    const order = await place(ctx);
    const sid = crypto.randomUUID();
    await visit(ctx, { sid, orderId: order.id });
    await visit(ctx, {});
    await db.sequelize.query("UPDATE analytics_events SET campaign = 'eid' WHERE session_id = :sid", { replacements: { sid } });
    const { rows } = (await get('/list/visits_by_campaign', week())).body.report;
    expect(rows).toEqual(expect.arrayContaining([
      { campaign: 'eid', sessions: 1, orders: 1, sales: Number(order.totalAmount), conversionRate: 100 },
      { campaign: null, sessions: 1, orders: 0, sales: 0, conversionRate: 0 },
    ]));
  });

  describe('/list and /pins', () => {
    const { LIST_REPORTS } = require('../../src/modules/analytics/board/listReports');
    const list = async (name, query = week()) => {
      const res = await get(`/list/${name}`, query);
      expect(res.status).toBe(200);
      return res.body.report;
    };

    it('answers every report, a row holding every column it promises', async () => {
      const order = await place(ctx);
      await visit(ctx, { orderId: order.id });
      for (const name of LIST_REPORTS) {
        const report = await list(name);
        expect(report).toMatchObject({ name, currency: 'EGP' });
        for (const { key } of report.columns) if (report.rows.length > 0) expect(report.rows[0]).toHaveProperty(key);
      }
    });

    it('tells a first order from the next, and who bought once from who came back', async () => {
      await place(ctx, { at: ago(40) });
      await place(ctx, { at: ago(1) });
      await place(ctx, { at: ago(1), phone: '01112345678' });
      const { rows: days, totals } = await list('new_customers_over_time');
      expect(totals).toMatchObject({ newCustomers: 1, returningCustomers: 1 });
      expect(days.reduce((n, d) => n + d.newCustomers, 0)).toBe(1);
      expect(days.reduce((n, d) => n + d.returningCustomers, 0)).toBe(1);
      expect((await list('one_time_customers')).rows).toHaveLength(1);
      expect((await list('returning_customers')).rows).toEqual([expect.objectContaining({ orders: 2 })]);
    });

    it('never reads a missing cost as zero', async () => {
      const order = await place(ctx, { quantity: 2 });
      const [row] = (await list('profit_by_product')).rows;
      expect(row).toMatchObject({ units: 2, profit: null, margin: null });
      expect(row.salesWithoutCost).toBeGreaterThan(0);
      await db.sequelize.query('UPDATE order_items SET unit_cost_amount = 100 WHERE order_id = :id', { replacements: { id: order.id } });
      const [costed] = (await list('profit_by_product')).rows;
      expect(costed).toMatchObject({ cost: 200, salesWithoutCost: 0, profit: costed.sales - 200 });
    });

    it('counts a pair of products once', async () => {
      const other = await createProductWithVariant(ctx.auth.accessToken, ctx.workspace.id);
      const a = await place(ctx);
      await place(ctx, { phone: '01112345678' });
      await db.sequelize.query(
        `INSERT INTO order_items (id, order_id, product_id, variant_id, product_name_snapshot, quantity, unit_price_amount, line_total_amount, created_at, updated_at)
         VALUES (gen_random_uuid(), :id, :product, :variant, 'Other', 1, 500, 500, now(), now())`,
        { replacements: { id: a.id, product: other.product.id, variant: other.variant.id } }
      );
      const { rows } = await list('bought_together');
      // The product with fewer orders leads: all of its orders held the other one.
      expect(rows).toEqual([expect.objectContaining({ productId: other.product.id, orders: 1, share: 100 })]);
    });

    it('gathers the searches typed in the shop, however the address wrote them', async () => {
      for (const query of ['q=%D9%81%D8%B3%D8%AA%D8%A7%D9%86', 'sort=new&q=%d9%81%d8%b3%d8%aa%d8%a7%d9%86', 'faq=1']) {
        const sid = crypto.randomUUID();
        await visit(ctx, { sid });
        await db.sequelize.query('UPDATE analytics_events SET url_query = :query WHERE session_id = :sid', { replacements: { query, sid } });
      }
      expect((await list('searches')).rows).toEqual([{ query: 'فستان', searches: 2, orders: 0, conversionRate: 0 }]);
    });

    it('keeps customers, orders and costs to the roles that may see them, and another store out', async () => {
      const { accessToken } = await addMemberWithRole(ctx.auth.accessToken, ctx.workspace.id, 'accountant');
      const statuses = async () => {
        const out = {};
        for (const name of ['returning_customers', 'sales_by_order', 'profit_by_product', 'abc_products']) out[name] = (await get(`/list/${name}`, {}, accessToken)).status;
        return out;
      };
      expect(await statuses()).toEqual({ returning_customers: 403, sales_by_order: 200, profit_by_product: 200, abc_products: 200 });
      await db.Role.update({ permissions: ['analytics.view'] }, { where: { workspaceId: ctx.workspace.id, key: 'accountant' } });
      expect(await statuses()).toEqual({ returning_customers: 403, sales_by_order: 403, profit_by_product: 403, abc_products: 200 });
      const stranger = await setupWorkspaceWithProduct({ workspaceName: 'Other Co' });
      expect((await get('/list/abc_products', {}, stranger.auth.accessToken)).status).not.toBe(200);
      expect((await get('/list/nothing')).status).toBe(422);
    });

    it('keeps the pinned reports of each member', async () => {
      expect((await get('/pins')).body).toEqual({ pins: [] });
      expect((await put('/pins', { pins: ['abc_products', 'totalSales:time'] })).body).toEqual({ pins: ['abc_products', 'totalSales:time'] });
      expect((await get('/pins')).body.pins).toHaveLength(2);
      expect((await put('/pins', { pins: ['a b'] })).status).toBe(422);
      expect((await put('/pins', { pins: [] })).body).toEqual({ pins: [] });
    });
  });
});
