'use strict';

// The order a merchant gives a product's variants (catalog/variantOrder.js):
// the store, the dashboard, a copy and an export all follow it, and a product
// nobody ordered shows them in the order they were made.

const { app, request, setupWorkspaceWithProduct, createWorkspace } = require('../helpers/factories');
const db = require('../../src/db/models');
const { exportProducts } = require('../../src/modules/catalog/importExport/productTransfer');

const colours = (variants) => variants.map((variant) => variant.optionValues.Colour);

async function store() {
  const ctx = await setupWorkspaceWithProduct({ price: 50000, stock: 10 });
  const api = (method, path, ws = ctx.workspace.id) => request(app)[method](`/api/v1/workspaces/${ws}/catalog${path}`).set({ Authorization: `Bearer ${ctx.auth.accessToken}` });
  await db.ProductVariant.update({ optionValues: { Colour: 'Navy' } }, { where: { id: ctx.variant.id } });
  const ids = { Navy: ctx.variant.id };
  const add = async (Colour) => {
    const res = await api('post', `/products/${ctx.product.id}/variants`).send({ priceAmount: 50000, stockOnHand: 3, optionValues: { Colour } });
    expect(res.status).toBe(201);
    ids[Colour] = res.body.variant.id;
  };
  await add('Pink');
  await add('Black');
  await api('patch', `/products/${ctx.product.id}`).send({ options: [{ name: 'Colour', values: ['Navy', 'Pink', 'Black'], displayType: 'color' }] }).expect(200);
  const reorder = (names, ws) => api('put', `/products/${ctx.product.id}/variants/order`, ws).send({ variantIds: names.map((name) => ids[name] || name) });
  const inStore = async () => (await request(app).get(`/api/v1/store/${ctx.workspace.id}/products/${ctx.product.slug}`).expect(200)).body.product;
  return { ...ctx, api, add, ids, reorder, inStore };
}

describe("the order of a product's variants", () => {
  it('is kept on the store, in the dashboard, in a copy and in an export', async () => {
    const ctx = await store();
    const res = await ctx.reorder(['Black', 'Navy', 'Pink']).expect(200);
    expect(res.body.variantIds).toEqual([ctx.ids.Black, ctx.ids.Navy, ctx.ids.Pink]);

    // A sale rewrites a variant's row, which used to move it: the order stays.
    await db.ProductVariant.update({ stockOnHand: 2 }, { where: { id: ctx.ids.Black } });

    const product = await ctx.inStore();
    expect(colours(product.variants)).toEqual(['Black', 'Navy', 'Pink']);
    expect(product.options[0].values).toEqual(['Black', 'Navy', 'Pink']);
    expect(product.variants[0]).not.toHaveProperty('position');

    const own = await ctx.api('get', `/products/${ctx.product.id}`).expect(200);
    expect(colours(own.body.product.variants)).toEqual(['Black', 'Navy', 'Pink']);

    const copy = await ctx.api('post', `/products/${ctx.product.id}/duplicate`).send({}).expect(201);
    const copied = await ctx.api('get', `/products/${copy.body.product.id}`).expect(200);
    expect(colours(copied.body.product.variants)).toEqual(['Black', 'Navy', 'Pink']);

    const exported = (await exportProducts(ctx.workspace.id)).products.find((p) => p.slug === ctx.product.slug);
    expect(colours(exported.variants)).toEqual(['Black', 'Navy', 'Pink']);
    expect(await db.AuditLog.count({ where: { workspaceId: ctx.workspace.id, action: 'product.reorder_variants' } })).toBe(1);
  });

  it('puts the ones left out, and one added later, after the listed ones', async () => {
    const ctx = await store();
    await ctx.reorder(['Pink', 'Black', 'Navy']).expect(200);
    await ctx.add('Red');
    expect(colours((await ctx.inStore()).variants)).toEqual(['Pink', 'Black', 'Navy', 'Red']);
    await ctx.reorder(['Navy']).expect(200);
    expect(colours((await ctx.inStore()).variants)).toEqual(['Navy', 'Pink', 'Black', 'Red']);
  });

  it('is the order they were made in until one is set, whatever is sold', async () => {
    const ctx = await store();
    expect(colours((await ctx.inStore()).variants)).toEqual(['Navy', 'Pink', 'Black']);

    // A sale or a new price writes the row again, and the database then gives it last.
    await db.ProductVariant.update({ stockOnHand: 9 }, { where: { id: ctx.ids.Navy } });
    await ctx.api('patch', `/variants/${ctx.ids.Pink}`).send({ priceAmount: 45000 }).expect(200);

    expect(colours((await ctx.inStore()).variants)).toEqual(['Navy', 'Pink', 'Black']);
    const own = await ctx.api('get', `/products/${ctx.product.id}`).expect(200);
    expect(colours(own.body.product.variants)).toEqual(['Navy', 'Pink', 'Black']);
  });

  it('writes no place on a product nobody ordered', async () => {
    const ctx = await store();
    await ctx.inStore();
    expect(await db.ProductVariant.count({ where: { productId: ctx.product.id, position: null } })).toBe(3);
  });

  it("refuses another product's variant and another store, and changes nothing", async () => {
    const ctx = await store();
    const other = await store();
    const foreign = await ctx.reorder(['Black', other.ids.Pink]);
    expect([foreign.status, foreign.body.error.code]).toEqual([422, 'VARIANT_NOT_IN_PRODUCT']);
    expect((await ctx.reorder([])).status).toBe(422);
    const elsewhere = await createWorkspace(ctx.auth.accessToken, 'Elsewhere');
    expect((await ctx.reorder(['Black'], elsewhere.id)).status).toBe(404);
    expect(await db.ProductVariant.count({ where: { productId: ctx.product.id, position: null } })).toBe(3);
  });
});
