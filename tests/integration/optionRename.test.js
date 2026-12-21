'use strict';

// An option's name and values in other words (catalog/optionRename.js): the
// product and all its variants together, with stock and past orders as they were.

const { app, request, setupWorkspaceWithProduct, createWorkspace } = require('../helpers/factories');
const db = require('../../src/db/models');

async function store() {
  const ctx = await setupWorkspaceWithProduct({ price: 50000, stock: 10 });
  const api = (method, path, ws = ctx.workspace.id) => request(app)[method](`/api/v1/workspaces/${ws}/catalog${path}`).set({ Authorization: `Bearer ${ctx.auth.accessToken}` });
  await api('patch', `/products/${ctx.product.id}`)
    .send({ options: [{ name: 'الخيار', values: ['ازرق', 'احمر'], displayType: 'color', swatches: { ازرق: '#0000ff', احمر: '#ff0000' } }] })
    .expect(200);
  // The API sets a variant's options only when it is made.
  await db.ProductVariant.update({ optionValues: { الخيار: 'ازرق', Size: 'M' } }, { where: { id: ctx.variant.id } });
  const red = await api('post', `/products/${ctx.product.id}/variants`).send({ sku: 'RED-1', priceAmount: 50000, stockOnHand: 3, optionValues: { الخيار: 'احمر', Size: 'M' } });
  expect(red.status).toBe(201);
  await api('delete', `/variants/${red.body.variant.id}`);
  const rename = (body, ws) => api('post', `/products/${ctx.product.id}/options/rename`, ws).send(body);
  return { ...ctx, api, rename, redId: red.body.variant.id };
}

describe('renaming an option', () => {
  it('changes the product, its colours and every variant, archived ones too, and nothing else', async () => {
    const ctx = await store();
    const stock = (await db.ProductVariant.findByPk(ctx.variant.id)).stockOnHand;
    const res = await ctx.rename({ option: 'الخيار', name: ' اللون ', values: { ازرق: 'أزرق', احمر: 'أحمر' } });
    expect(res.status).toBe(200);
    expect(res.body.product.options).toEqual([{ name: 'اللون', values: ['أزرق', 'أحمر'], displayType: 'color', swatches: { أزرق: '#0000ff', أحمر: '#ff0000' } }]);
    const blue = await db.ProductVariant.findByPk(ctx.variant.id);
    expect(blue.optionValues).toEqual({ اللون: 'أزرق', Size: 'M' });
    expect(blue.stockOnHand).toBe(stock);
    expect((await db.ProductVariant.findByPk(ctx.redId)).optionValues).toEqual({ اللون: 'أحمر', Size: 'M' });
    expect(await db.AuditLog.count({ where: { workspaceId: ctx.workspace.id, action: 'product.option_rename' } })).toBe(1);
  });

  it('swaps two words at once, and refuses two that would end up the same', async () => {
    const ctx = await store();
    await ctx.rename({ option: 'الخيار', values: { ازرق: 'احمر', احمر: 'ازرق' } }).expect(200);
    expect((await db.ProductVariant.findByPk(ctx.variant.id)).optionValues.الخيار).toBe('احمر');

    for (const body of [{ option: 'الخيار', values: { ازرق: 'احمر' } }, { option: 'الخيار', name: 'Size' }]) {
      const res = await ctx.rename(body);
      expect([res.status, res.body.error.code]).toEqual([409, 'OPTION_TAKEN']);
    }
    expect((await db.ProductVariant.findByPk(ctx.variant.id)).optionValues).toEqual({ الخيار: 'احمر', Size: 'M' });
  });

  it('says so for an option the product does not have, an empty word, and another store', async () => {
    const ctx = await store();
    expect((await ctx.rename({ option: 'Material', name: 'Fabric' })).status).toBe(404);
    expect((await ctx.rename({ option: 'الخيار', values: { ازرق: ' ' } })).status).toBe(422);
    const other = await createWorkspace(ctx.auth.accessToken, 'Other');
    expect((await ctx.rename({ option: 'الخيار', name: 'اللون' }, other.id)).status).toBe(404);
  });
});
