'use strict';

// Configurable shipping & tax: zone/rate is_active filtering, the positive
// `regions` zone filter, the free-shipping threshold, the default fallback
// rate, estimated-delivery storage, and the tax_enabled gate — all driven off
// workspaces.settings via the existing PATCH /workspaces/:id path.

const { app, request, registerAndActivate, createWorkspace, setupWorkspaceWithProduct } = require('../helpers/factories');
const db = require('../../src/db/models');
const { calculateShippingAmount } = require('../../src/modules/shipping/shippingPricing');
const { publicDays } = require('../../src/modules/shipping/deliveryDays');
const { calculateTax } = require('../../src/modules/tax/taxService');

const bearer = (t) => ({ Authorization: `Bearer ${t}` });

async function freshWorkspace() {
  const auth = await registerAndActivate();
  const workspace = await createWorkspace(auth.accessToken, 'Ship/Tax Co');
  return { auth, workspace, H: bearer(auth.accessToken) };
}

async function makeZone(workspaceId, over = {}) {
  return db.ShippingZone.create({
    workspaceId,
    name: 'Zone',
    countries: ['EG'],
    regions: [],
    excludedRegions: [],
    ...over,
  });
}

async function makeFlatRate(workspaceId, zoneId, amount, over = {}) {
  return db.ShippingRate.create({
    workspaceId,
    zoneId,
    name: 'Flat',
    rateType: 'flat',
    config: { amount },
    ...over,
  });
}

const dest = (over = {}) => ({
  country: 'EG',
  region: 'Cairo',
  subtotal: 20000,
  totalWeightGrams: 100,
  totalQuantity: 1,
  ...over,
});

describe('shipping pricing — is_active filtering', () => {
  it('ignores inactive rates and inactive zones when choosing a rate', async () => {
    const { workspace } = await freshWorkspace();
    const zone = await makeZone(workspace.id);
    await makeFlatRate(workspace.id, zone.id, 1000, { name: 'cheap-inactive', isActive: false });
    await makeFlatRate(workspace.id, zone.id, 4000, { name: 'active' });

    // the 1000 rate is inactive -> the 4000 active rate is used
    expect((await calculateShippingAmount(workspace.id, dest())).amount).toBe(4000);

    // deactivating the whole zone -> no match -> free fallback (nothing configured)
    await zone.update({ isActive: false });
    expect((await calculateShippingAmount(workspace.id, dest())).amount).toBe(0);
  });
});

describe('shipping pricing — which price wins', () => {
  it('of two zones that take the destination the older one prices it, also after it was edited', async () => {
    const { workspace } = await freshWorkspace();
    const older = await makeZone(workspace.id, { name: 'Older' });
    await makeFlatRate(workspace.id, older.id, 5000);
    const newer = await makeZone(workspace.id, { name: 'Newer' });
    await makeFlatRate(workspace.id, newer.id, 9000);
    expect((await calculateShippingAmount(workspace.id, dest())).amount).toBe(5000);

    await older.update({ name: 'Older, renamed' });
    expect((await calculateShippingAmount(workspace.id, dest())).amount).toBe(5000);
  });

  it('weight and quantity tiers saved out of order price as if sorted', async () => {
    const { workspace } = await freshWorkspace();
    const zone = await makeZone(workspace.id);
    const rate = await makeFlatRate(workspace.id, zone.id, 0, {
      rateType: 'weight_based',
      config: { tiers: [{ upToGrams: 5000, amount: 9000 }, { upToGrams: 1000, amount: 3000 }], overflowAmount: 12000 },
    });
    const priced = async (over) => (await calculateShippingAmount(workspace.id, dest(over))).amount;
    expect([await priced({ totalWeightGrams: 500 }), await priced({ totalWeightGrams: 4000 }), await priced({ totalWeightGrams: 9000 })]).toEqual([3000, 9000, 12000]);

    await rate.update({ rateType: 'quantity_based', config: { tiers: [{ upToQuantity: 10, amount: 8000 }, { upToQuantity: 2, amount: 4000 }] } });
    expect([await priced({ totalQuantity: 1 }), await priced({ totalQuantity: 5 })]).toEqual([4000, 8000]);
  });
});

describe('shipping pricing — positive regions filter', () => {
  it('matches only listed regions when regions is non-empty, still not excludedRegions', async () => {
    const { workspace } = await freshWorkspace();
    const zone = await makeZone(workspace.id, { regions: ['Cairo', 'Giza'], excludedRegions: ['Giza'] });
    await makeFlatRate(workspace.id, zone.id, 7000);

    expect((await calculateShippingAmount(workspace.id, dest({ region: 'Cairo' }))).amount).toBe(7000);
    // in `regions` but also excluded -> no match -> fallback
    expect((await calculateShippingAmount(workspace.id, dest({ region: 'Giza' }))).amount).toBe(0);
    // not in `regions` -> no match -> fallback
    expect((await calculateShippingAmount(workspace.id, dest({ region: 'Aswan' }))).amount).toBe(0);
  });

  it('an excludedRegions-only zone keeps its original country-wide behaviour', async () => {
    const { workspace } = await freshWorkspace();
    const zone = await makeZone(workspace.id, { regions: [], excludedRegions: ['Sinai'] });
    await makeFlatRate(workspace.id, zone.id, 6000);

    expect((await calculateShippingAmount(workspace.id, dest({ region: 'Cairo' }))).amount).toBe(6000);
    expect((await calculateShippingAmount(workspace.id, dest({ region: 'Sinai' }))).amount).toBe(0);
    expect((await calculateShippingAmount(workspace.id, dest({ region: undefined }))).amount).toBe(6000);
  });
});

describe('shipping pricing — free-shipping threshold', () => {
  it('returns 0 at/above the configured threshold and prices normally below it', async () => {
    const { workspace, H } = await freshWorkspace();
    const zone = await makeZone(workspace.id);
    await makeFlatRate(workspace.id, zone.id, 9000);

    await request(app)
      .patch(`/api/v1/workspaces/${workspace.id}`)
      .set(H)
      .send({ settings: { free_shipping_threshold_amount: 50000 } })
      .expect(200);

    expect((await calculateShippingAmount(workspace.id, dest({ subtotal: 49999 }))).amount).toBe(9000);
    expect((await calculateShippingAmount(workspace.id, dest({ subtotal: 50000 }))).amount).toBe(0);

    // clearing the threshold restores normal pricing
    await request(app)
      .patch(`/api/v1/workspaces/${workspace.id}`)
      .set(H)
      .send({ settings: { free_shipping_threshold_amount: null } })
      .expect(200);
    expect((await calculateShippingAmount(workspace.id, dest({ subtotal: 50000 }))).amount).toBe(9000);
  });
});

describe('shipping pricing — default fallback rate', () => {
  it('uses default_shipping_rate_amount when no zone/rate matches, else free', async () => {
    const { workspace, H } = await freshWorkspace();

    // nothing configured -> free
    expect((await calculateShippingAmount(workspace.id, dest({ country: 'DE', region: 'Berlin' }))).amount).toBe(0);

    await request(app)
      .patch(`/api/v1/workspaces/${workspace.id}`)
      .set(H)
      .send({ settings: { default_shipping_rate_amount: 3500 } })
      .expect(200);

    expect((await calculateShippingAmount(workspace.id, dest({ country: 'DE', region: 'Berlin' }))).amount).toBe(3500);

    // an active matching zone still wins over the fallback
    const zone = await makeZone(workspace.id, { countries: ['DE'] });
    await makeFlatRate(workspace.id, zone.id, 1200);
    expect((await calculateShippingAmount(workspace.id, dest({ country: 'DE', region: 'Berlin' }))).amount).toBe(1200);
  });
});

describe('tax — tax_enabled gate', () => {
  it('returns zero tax until tax_enabled is true, regardless of tax_rate rows', async () => {
    const { workspace, H } = await freshWorkspace();
    await db.TaxRate.create({ workspaceId: workspace.id, name: 'VAT', country: 'EG', rateBasisPoints: 1400 });
    const lines = [{ productId: null, lineTotal: 100000 }];

    expect(await calculateTax(workspace.id, { country: 'EG', region: 'Cairo', lines, shippingAmount: 0 })).toEqual({
      taxAmount: 0,
      pricesIncludeTax: false,
    });

    await request(app)
      .patch(`/api/v1/workspaces/${workspace.id}`)
      .set(H)
      .send({ settings: { tax_enabled: true } })
      .expect(200);

    const enabled = await calculateTax(workspace.id, { country: 'EG', region: 'Cairo', lines, shippingAmount: 0 });
    expect(enabled.taxAmount).toBe(14000);
  });
});

describe('PATCH /workspaces/:id — merchant settings', () => {
  it('round-trips the three settings, merges partial patches, and clears with null', async () => {
    const { workspace, H } = await freshWorkspace();
    const url = `/api/v1/workspaces/${workspace.id}`;

    const full = await request(app)
      .patch(url)
      .set(H)
      .send({ settings: { free_shipping_threshold_amount: 20000, default_shipping_rate_amount: 4000, tax_enabled: true } });
    expect(full.status).toBe(200);
    expect(full.body.workspace.settings).toEqual({
      free_shipping_threshold_amount: 20000,
      default_shipping_rate_amount: 4000,
      tax_enabled: true,
    });

    // a themeSettings-only patch must not disturb settings
    await request(app).patch(url).set(H).send({ themeSettings: { accent: 'blue' } }).expect(200);
    let reread = await db.Workspace.findByPk(workspace.id);
    expect(reread.settings).toEqual({
      free_shipping_threshold_amount: 20000,
      default_shipping_rate_amount: 4000,
      tax_enabled: true,
    });

    // partial patch merges; null clears just that key
    const cleared = await request(app)
      .patch(url)
      .set(H)
      .send({ settings: { free_shipping_threshold_amount: null } });
    expect(cleared.body.workspace.settings).toEqual({ default_shipping_rate_amount: 4000, tax_enabled: true });

    // an audit row captures the change
    const audit = await db.AuditLog.findOne({
      where: { workspaceId: workspace.id, action: 'workspace.update' },
      order: [['createdAt', 'DESC']],
    });
    expect(audit).not.toBeNull();
    expect(audit.afterState.settings).toEqual({ default_shipping_rate_amount: 4000, tax_enabled: true });
  });

  it('rejects a negative amount', async () => {
    const { workspace, H } = await freshWorkspace();
    const res = await request(app)
      .patch(`/api/v1/workspaces/${workspace.id}`)
      .set(H)
      .send({ settings: { default_shipping_rate_amount: -1 } });
    expect(res.status).toBe(422);
  });
});

describe('shipping rate — is_active + estimated delivery via CRUD', () => {
  it('accepts and returns is_active and estimated delivery days; PATCH is a true partial update', async () => {
    const { workspace, H } = await freshWorkspace();
    const base = `/api/v1/workspaces/${workspace.id}/shipping`;

    const zone = await request(app).post(`${base}/zones`).set(H).send({ name: 'Z', countries: ['EG'] });
    expect(zone.status).toBe(201);

    const rate = await request(app)
      .post(`${base}/zones/${zone.body.zone.id}/rates`)
      .set(H)
      .send({
        name: 'Std',
        rateType: 'flat',
        config: { amount: 5000 },
        isActive: false,
        estimatedDeliveryMinDays: 2,
        estimatedDeliveryMaxDays: 5,
      });
    expect(rate.status).toBe(201);
    expect(rate.body.rate).toMatchObject({
      isActive: false,
      estimatedDeliveryMinDays: 2,
      estimatedDeliveryMaxDays: 5,
    });

    // toggling isActive must not wipe the config or the delivery estimate
    const patched = await request(app)
      .patch(`${base}/rates/${rate.body.rate.id}`)
      .set(H)
      .send({ isActive: true });
    expect(patched.status).toBe(200);
    expect(patched.body.rate.isActive).toBe(true);
    expect(patched.body.rate.config).toEqual({ amount: 5000 });
    expect(patched.body.rate.estimatedDeliveryMinDays).toBe(2);
  });

  it('deactivating a zone via PATCH does not clear its countries', async () => {
    const { workspace, H } = await freshWorkspace();
    const base = `/api/v1/workspaces/${workspace.id}/shipping`;
    const zone = await request(app).post(`${base}/zones`).set(H).send({ name: 'Z', countries: ['EG', 'SA'] });

    const patched = await request(app)
      .patch(`${base}/zones/${zone.body.zone.id}`)
      .set(H)
      .send({ isActive: false });
    expect(patched.status).toBe(200);
    expect(patched.body.zone.isActive).toBe(false);
    expect(patched.body.zone.countries).toEqual(['EG', 'SA']);
  });
});

describe('the days delivery takes, for the product page', () => {
  it('span the active rates of the active zones, and are null while none says', async () => {
    const { workspace } = await freshWorkspace();
    const days = () => publicDays(workspace.id);
    const zone = await makeZone(workspace.id);
    await makeFlatRate(workspace.id, zone.id, 4000);
    expect(await days()).toBeNull();

    await makeFlatRate(workspace.id, zone.id, 5000, { estimatedDeliveryMinDays: 1, estimatedDeliveryMaxDays: 3 });
    await makeFlatRate(workspace.id, zone.id, 6000, { estimatedDeliveryMaxDays: 5 });
    await makeFlatRate(workspace.id, zone.id, 7000, { estimatedDeliveryMinDays: 9, estimatedDeliveryMaxDays: 12, isActive: false });
    const closed = await makeZone(workspace.id, { isActive: false });
    await makeFlatRate(workspace.id, closed.id, 7000, { estimatedDeliveryMinDays: 20, estimatedDeliveryMaxDays: 30 });
    expect(await days()).toEqual({ min: 1, max: 5 });

    const res = await request(app).get(`/api/v1/store/${workspace.id}`).expect(200);
    expect(res.body.store.delivery.days).toEqual({ min: 1, max: 5 });
  });

  it('are working days once a rate that shows them counts those', async () => {
    const { workspace, H } = await freshWorkspace();
    const zone = await makeZone(workspace.id);
    // It writes no days, so it has no say in how they are counted.
    await makeFlatRate(workspace.id, zone.id, 4000, { estimatedDeliveryWorkingDays: true });
    const rate = await makeFlatRate(workspace.id, zone.id, 5000, { estimatedDeliveryMinDays: 3, estimatedDeliveryMaxDays: 7 });
    expect(await publicDays(workspace.id)).toEqual({ min: 3, max: 7 });

    const patched = await request(app).patch(`/api/v1/workspaces/${workspace.id}/shipping/rates/${rate.id}`).set(H).send({ estimatedDeliveryWorkingDays: true });
    expect(patched.status).toBe(200);
    expect(patched.body.rate.estimatedDeliveryWorkingDays).toBe(true);
    expect(await publicDays(workspace.id)).toEqual({ min: 3, max: 7, workingDays: true });
  });
});

describe('tax — shipping', () => {
  it('taxes the shipping fee once, however many lines the order has', async () => {
    const { workspace } = await freshWorkspace();
    await db.Workspace.update({ settings: { tax_enabled: true } }, { where: { id: workspace.id } });
    await db.TaxRate.create({ workspaceId: workspace.id, name: 'VAT', country: 'EG', rateBasisPoints: 1400, appliesToShipping: true });
    const lines = [
      { productId: null, lineTotal: 10000 },
      { productId: null, lineTotal: 10000 },
      { productId: null, lineTotal: 10000 },
    ];
    const { taxAmount } = await calculateTax(workspace.id, { country: 'EG', region: 'Cairo', lines, shippingAmount: 5000 });
    // 14% of 30000 for the lines and 14% of 5000 for shipping, once.
    expect(taxAmount).toBe(4200 + 700);
  });
});

describe('a tax rate for one product', () => {
  it("takes this store's products only", async () => {
    const { workspace, H } = await freshWorkspace();
    const other = await setupWorkspaceWithProduct();
    const mine = await db.Product.create({ workspaceId: workspace.id, name: 'Mine', slug: 'mine', productCode: '700001' });
    const base = `/api/v1/workspaces/${workspace.id}/tax-rates`;
    const rate = (productId) => ({ name: 'VAT', country: 'EG', rateBasisPoints: 1400, productId });

    expect((await request(app).post(base).set(H).send(rate(other.product.id))).status).toBe(404);
    expect(await db.TaxRate.count()).toBe(0);
    const created = await request(app).post(base).set(H).send(rate(mine.id));
    expect(created.status).toBe(201);
    const { id } = await db.TaxRate.findOne();
    expect((await request(app).patch(`${base}/${id}`).set(H).send({ productId: other.product.id })).status).toBe(404);
    expect((await request(app).patch(`${base}/${id}`).set(H).send({ productId: null })).status).toBe(200);
  });
});
