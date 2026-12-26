'use strict';

// Stock locations and transfers (modules/stockLocations): the default location
// holds the rest of each variant's total, other locations and transfers split
// it, and a decrease of the total never takes units another location holds.

const env = require('../../src/config/env');
const { app, request, setupWorkspaceWithProduct, createProductWithVariant } = require('../helpers/factories');
const db = require('../../src/db/models');
const inventoryService = require('../../src/modules/inventory/inventoryService');

const FEATURES = ['stock_locations', 'analytics_board'];
const ORIGINAL_FEATURES = [...env.storeFeatures];
beforeAll(() => {
  env.storeFeatures.splice(0, env.storeFeatures.length, ...ORIGINAL_FEATURES, ...FEATURES);
});
afterAll(() => {
  env.storeFeatures.splice(0, env.storeFeatures.length, ...ORIGINAL_FEATURES);
});

describe('stock locations', () => {
  let ctx;
  const call = (method, path, body) =>
    request(app)
      [method](`/api/v1/workspaces/${ctx.workspace.id}${path}`)
      .set({ Authorization: `Bearer ${ctx.auth.accessToken}` })
      .send(body);
  const locations = async () => (await call('get', '/stock-locations')).body;
  const addLocation = async (name) => {
    const res = await call('post', '/stock-locations', { name });
    expect(res.status).toBe(201);
    return res.body.location;
  };
  const place = (location, quantity, variant = ctx.variant) => call('put', `/stock-locations/${location.id}/stock/${variant.id}`, { quantity });
  const variantNow = () => db.ProductVariant.findByPk(ctx.variant.id);
  const productStock = async () => (await call('get', `/stock-locations/products/${ctx.product.id}`)).body;

  beforeEach(async () => {
    ctx = await setupWorkspaceWithProduct({ workspaceName: 'Shelves Co', stock: 10 });
  });

  it('answers 404 while the switch is off', async () => {
    env.storeFeatures.splice(env.storeFeatures.indexOf('stock_locations'), 1);
    try {
      expect((await call('get', '/stock-locations')).status).toBe(404);
      expect((await call('get', '/stock-transfers')).status).toBe(404);
    } finally {
      env.storeFeatures.push('stock_locations');
    }
  });

  it('makes the default location on first use, in the store language, holding everything', async () => {
    const workspace = await db.Workspace.findByPk(ctx.workspace.id);
    const body = await locations();
    expect(body.locations).toHaveLength(1);
    const [main] = body.locations;
    expect(main.isDefault).toBe(true);
    expect(main.name).toBe(String(workspace.defaultLocale).startsWith('ar') ? 'الرئيسي' : 'Main');
    expect(main.units).toBe(10);
    expect(body.inTransit).toBe(0);
    // Asking again does not make a second one.
    await locations();
    expect(await db.StockLocation.count({ where: { workspaceId: ctx.workspace.id } })).toBe(1);
  });

  it('moves units from and to the default when a location is set, and never changes the total', async () => {
    const shop = await addLocation('Downtown shop');
    const set = await place(shop, 4);
    expect(set.status).toBe(200);
    expect(set.body).toMatchObject({ quantity: 4, defaultQuantity: 6 });

    let body = await locations();
    expect(body.locations.map((l) => [l.name, l.units])).toEqual([
      [body.locations[0].name, 6],
      ['Downtown shop', 4],
    ]);
    expect((await variantNow()).stockOnHand).toBe(10);

    expect((await place(shop, 1)).body.defaultQuantity).toBe(9);
    body = await productStock();
    const [row] = body.variants;
    expect(row.stockOnHand).toBe(10);
    expect(row.quantities[shop.id]).toBe(1);
    expect(row.quantities[body.locations.find((l) => l.isDefault).id]).toBe(9);

    // The default's own quantity is the rest: it is not set.
    const main = body.locations.find((l) => l.isDefault);
    expect((await call('put', `/stock-locations/${main.id}/stock/${ctx.variant.id}`, { quantity: 3 })).body.error.code).toBe('LOCATION_IS_DEFAULT');
  });

  it('takes only the default free units, not those orders hold', async () => {
    const shop = await addLocation('Kiosk');
    await inventoryService.reserve({ workspaceId: ctx.workspace.id, variantId: ctx.variant.id, quantity: 7, referenceType: 'test', referenceId: 'held' });
    const refused = await place(shop, 4);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatchObject({ code: 'DEFAULT_LOCATION_SHORT', details: { needed: 4, free: 3 } });
    expect((await place(shop, 3)).status).toBe(200);
  });

  it('refuses a stock decrease the default location cannot cover', async () => {
    const shop = await addLocation('Warehouse');
    await place(shop, 8);

    // 10 in all, 8 at the warehouse: the default holds 2.
    const tooMuch = await call('post', `/inventory/${ctx.variant.id}/adjust`, { delta: -3, reason: 'Count' });
    expect(tooMuch.status).toBe(409);
    expect(tooMuch.body.error).toMatchObject({ code: 'DEFAULT_LOCATION_SHORT', details: { needed: 3, placedElsewhere: 8 } });
    expect((await variantNow()).stockOnHand).toBe(10);

    await expect(
      inventoryService.commit({ workspaceId: ctx.workspace.id, variantId: ctx.variant.id, quantity: 3, referenceType: 'test', referenceId: 'x' })
    ).rejects.toMatchObject({ code: 'DEFAULT_LOCATION_SHORT' });

    // The variant table's stock column keeps the same rule.
    const table = await call('patch', `/catalog/products/${ctx.product.id}/variants/bulk`, { variants: [{ id: ctx.variant.id, stockOnHand: 7 }] });
    expect(table.status).toBe(409);
    expect(table.body.error.code).toBe('DEFAULT_LOCATION_SHORT');

    const fine = await call('post', `/inventory/${ctx.variant.id}/adjust`, { delta: -2, reason: 'Count' });
    expect(fine.status).toBe(200);
    expect(fine.body.stockOnHand).toBe(8);
    expect((await productStock()).variants[0].quantities[shop.id]).toBe(8);
  });

  it('archives a location only when it is empty, and never the default', async () => {
    const shop = await addLocation('Pop-up');
    await place(shop, 2);
    const full = await call('post', `/stock-locations/${shop.id}/archive`);
    expect(full.body.error).toMatchObject({ code: 'LOCATION_NOT_EMPTY', details: { units: 2, openTransfers: 0 } });

    await place(shop, 0);
    const done = await call('post', `/stock-locations/${shop.id}/archive`);
    expect(done.status).toBe(200);
    expect(done.body.location.archivedAt).toBeTruthy();
    expect((await locations()).locations).toHaveLength(1);
    expect((await call('get', '/stock-locations?archived=true')).body.locations).toHaveLength(2);
    expect((await place(shop, 1)).body.error.code).toBe('LOCATION_ARCHIVED');

    const main = (await locations()).locations[0];
    expect((await call('post', `/stock-locations/${main.id}/archive`)).body.error.code).toBe('LOCATION_IS_DEFAULT');

    // Its name is free again; an open location's is not.
    expect((await call('post', '/stock-locations', { name: 'pop-up' })).status).toBe(201);
    expect((await call('post', '/stock-locations', { name: 'POP-UP' })).body.error.code).toBe('LOCATION_NAME_TAKEN');
    expect((await call('patch', `/stock-locations/${main.id}`, { name: 'Head office' })).body.location.name).toBe('Head office');
  });
});

describe('stock transfers', () => {
  let ctx;
  let main;
  let shop;
  const call = (method, path, body) =>
    request(app)
      [method](`/api/v1/workspaces/${ctx.workspace.id}${path}`)
      .set({ Authorization: `Bearer ${ctx.auth.accessToken}` })
      .send(body);
  const draft = async (from, to, items, note) => {
    const res = await call('post', '/stock-transfers', { fromLocationId: from.id, toLocationId: to.id, items, note });
    expect(res.status).toBe(201);
    return res.body.transfer;
  };
  const quantities = async () => (await call('get', `/stock-locations/products/${ctx.product.id}`)).body.variants[0];

  beforeEach(async () => {
    ctx = await setupWorkspaceWithProduct({ workspaceName: 'Moving Co', stock: 10 });
    main = (await call('get', '/stock-locations')).body.locations[0];
    shop = (await call('post', '/stock-locations', { name: 'Shop' })).body.location;
  });

  it('sends, carries and receives, with the units sent but not received lost and off the total', async () => {
    const t = await draft(main, shop, [{ variantId: ctx.variant.id, quantity: 6 }], 'For the weekend');
    expect(t).toMatchObject({ number: 1, status: 'draft', from: { id: main.id, isDefault: true }, to: { id: shop.id }, units: { sent: 6 } });
    expect(t.items[0]).toMatchObject({ quantity: 6, freeAtSource: 10, quantityReceived: null });
    // A draft holds nothing.
    expect((await quantities()).quantities[main.id]).toBe(10);

    const sent = await call('post', `/stock-transfers/${t.id}/send`);
    expect(sent.status).toBe(200);
    expect(sent.body.transfer.status).toBe('in_transit');
    let q = await quantities();
    expect(q).toMatchObject({ stockOnHand: 10, inTransit: 6 });
    expect(q.quantities[main.id]).toBe(4);
    expect((await call('get', '/stock-locations')).body.inTransit).toBe(6);

    // A sent transfer cannot be sent, changed or cancelled again.
    expect((await call('post', `/stock-transfers/${t.id}/send`)).body.error.code).toBe('TRANSFER_NOT_DRAFT');
    expect((await call('post', `/stock-transfers/${t.id}/cancel`)).body.error.code).toBe('TRANSFER_NOT_DRAFT');

    const tooMany = await call('post', `/stock-transfers/${t.id}/receive`, { items: [{ itemId: t.items[0].id, quantityReceived: 7 }] });
    expect(tooMany.status).toBe(422);

    const got = await call('post', `/stock-transfers/${t.id}/receive`, { items: [{ itemId: t.items[0].id, quantityReceived: 5 }] });
    expect(got.status).toBe(200);
    expect(got.body.transfer).toMatchObject({ status: 'received', units: { sent: 6, received: 5, lost: 1 } });
    expect(got.body.transfer.items[0]).toMatchObject({ quantity: 6, quantityReceived: 5, lost: 1 });

    q = await quantities();
    expect(q).toMatchObject({ stockOnHand: 9, inTransit: 0 });
    expect(q.quantities[shop.id]).toBe(5);
    expect(q.quantities[main.id]).toBe(4);
    const writeOff = await db.InventoryMovement.findOne({ where: { referenceType: 'stock_transfer', referenceId: t.id } });
    expect(writeOff).toMatchObject({ type: 'adjustment', quantityDelta: -1, reason: 'Lost in transfer #1' });

    const listed = (await call('get', '/stock-transfers')).body;
    expect(listed.transfers[0]).toMatchObject({ number: 1, units: { lost: 1 }, sentBy: { id: ctx.auth.userId }, receivedBy: { id: ctx.auth.userId } });
    expect((await call('post', `/stock-transfers/${t.id}/receive`)).body.error.code).toBe('TRANSFER_NOT_IN_TRANSIT');
  });

  it('receives a line left out in full, back to the default, and numbers transfers one by one', async () => {
    await call('put', `/stock-locations/${shop.id}/stock/${ctx.variant.id}`, { quantity: 3 });
    await draft(main, shop, [{ variantId: ctx.variant.id, quantity: 1 }]);
    const back = await draft(shop, main, [{ variantId: ctx.variant.id, quantity: 3 }]);
    expect(back.number).toBe(2);
    await call('post', `/stock-transfers/${back.id}/send`);
    expect((await quantities()).quantities).toMatchObject({ [shop.id]: 0, [main.id]: 7 });
    const got = await call('post', `/stock-transfers/${back.id}/receive`, {});
    expect(got.body.transfer.units).toEqual({ sent: 3, received: 3, lost: 0 });
    expect((await quantities()).quantities).toMatchObject({ [main.id]: 10 });
    expect(await db.InventoryMovement.count({ where: { referenceType: 'stock_transfer' } })).toBe(0);
  });

  it('refuses to send more than the source holds free, and lets two sends at once take only what is there', async () => {
    await call('put', `/stock-locations/${shop.id}/stock/${ctx.variant.id}`, { quantity: 5 });
    const short = await draft(shop, main, [{ variantId: ctx.variant.id, quantity: 6 }]);
    const refused = await call('post', `/stock-transfers/${short.id}/send`);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatchObject({ code: 'INSUFFICIENT_STOCK_AT_LOCATION', details: [{ variantId: ctx.variant.id, requested: 6, free: 5 }] });

    const a = await draft(shop, main, [{ variantId: ctx.variant.id, quantity: 4 }]);
    const b = await draft(shop, main, [{ variantId: ctx.variant.id, quantity: 4 }]);
    const results = await Promise.all([call('post', `/stock-transfers/${a.id}/send`), call('post', `/stock-transfers/${b.id}/send`)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(results.find((r) => r.status === 409).body.error.code).toBe('INSUFFICIENT_STOCK_AT_LOCATION');
    const q = await quantities();
    expect(q).toMatchObject({ stockOnHand: 10, inTransit: 4 });
    expect(q.quantities[shop.id]).toBe(1);
    expect(q.quantities[main.id]).toBe(5);
  });

  it('keeps a decrease from taking units in transit', async () => {
    const t = await draft(main, shop, [{ variantId: ctx.variant.id, quantity: 9 }]);
    await call('post', `/stock-transfers/${t.id}/send`);
    const res = await call('post', `/inventory/${ctx.variant.id}/adjust`, { delta: -2, reason: 'Count' });
    expect(res.body.error).toMatchObject({ code: 'DEFAULT_LOCATION_SHORT', details: { placedElsewhere: 9 } });
    // Restocking and orders still work on the total.
    expect((await call('post', `/inventory/${ctx.variant.id}/restock`, { quantity: 2 })).status).toBe(200);
  });

  it('changes and cancels a draft, and blocks archiving while one is open', async () => {
    const { variant: other } = await createProductWithVariant(ctx.auth.accessToken, ctx.workspace.id, { stock: 3 });
    const t = await draft(main, shop, [{ variantId: ctx.variant.id, quantity: 1 }]);
    expect((await call('post', `/stock-locations/${shop.id}/archive`)).body.error).toMatchObject({ code: 'LOCATION_NOT_EMPTY', details: { openTransfers: 1 } });

    const changed = await call('patch', `/stock-transfers/${t.id}`, { items: [{ variantId: other.id, quantity: 2 }], note: 'Other one' });
    expect(changed.body.transfer).toMatchObject({ note: 'Other one', lines: 1, units: { sent: 2 } });
    expect(changed.body.transfer.items[0]).toMatchObject({ variantId: other.id, freeAtSource: 3 });
    expect((await call('patch', `/stock-transfers/${t.id}`, { toLocationId: main.id })).status).toBe(422);

    const cancelled = await call('post', `/stock-transfers/${t.id}/cancel`);
    expect(cancelled.body.transfer).toMatchObject({ status: 'cancelled' });
    expect(cancelled.body.transfer.cancelledAt).toBeTruthy();
    expect((await call('post', `/stock-transfers/${t.id}/send`)).body.error.code).toBe('TRANSFER_NOT_DRAFT');
    expect((await call('post', `/stock-locations/${shop.id}/archive`)).status).toBe(200);
    expect((await call('get', '/stock-transfers?status=cancelled')).body.transfers).toHaveLength(1);
  });

  it('answers the stock_by_location and transfers_over_time reports', async () => {
    await db.ProductVariant.update({ costAmount: 500 }, { where: { id: ctx.variant.id } });
    await call('put', `/stock-locations/${shop.id}/stock/${ctx.variant.id}`, { quantity: 3 });
    const t = await draft(main, shop, [{ variantId: ctx.variant.id, quantity: 2 }]);
    await call('post', `/stock-transfers/${t.id}/send`);

    const byLocation = (await call('get', '/analytics/reports/list/stock_by_location')).body.report;
    expect(byLocation.now).toBe(true);
    expect(byLocation.rows).toEqual([
      { location: main.name, locationKind: 'default', units: 5, stockValue: 2500, withoutCost: 0 },
      { location: 'Shop', locationKind: 'location', units: 3, stockValue: 1500, withoutCost: 0 },
      { location: null, locationKind: 'in_transit', units: 2, stockValue: 1000, withoutCost: 0 },
    ]);

    await call('post', `/stock-transfers/${t.id}/receive`, { items: [{ itemId: t.items[0].id, quantityReceived: 1 }] });
    const over = (await call('get', '/analytics/reports/list/transfers_over_time')).body.report;
    expect(over.totals).toMatchObject({ transfers: 1, sent: 2, received: 1, lost: 1 });
  });
});
