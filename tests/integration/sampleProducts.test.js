'use strict';

// Sample products (catalog/sampleProducts.js): shoppers see them, nobody can
// order them, and they go in one press.

const { app, request, setupWorkspaceWithProduct, createProductWithVariant } = require('../helpers/factories');
const db = require('../../src/db/models');

const PICTURE = { url: 'https://cdn.example.com/tee.jpg', mimeType: 'image/jpeg' };

async function storeWithSample() {
  const { auth, workspace, product, variant } = await setupWorkspaceWithProduct({ stock: 20 });
  const H = { Authorization: `Bearer ${auth.accessToken}` };
  const catalog = `/api/v1/workspaces/${workspace.id}/catalog`;
  const patch = (id, body) => request(app).patch(`${catalog}/products/${id}`).set(H).send(body);
  const marked = await patch(product.id, { media: [PICTURE], pageSettings: { sample: true } });
  expect(marked.status).toBe(200);
  return { auth, workspace, product, variant, H, catalog, patch };
}

const addToCart = async (workspaceId, variantId) => {
  const cart = (await request(app).post(`/api/v1/store/${workspaceId}/cart`)).body.guestToken;
  return request(app).post(`/api/v1/store/${workspaceId}/cart/items`).set('X-Cart-Token', cart).send({ variantId, quantity: 1 });
};

const checkout = (workspaceId, variantId) =>
  request(app)
    .post(`/api/v1/store/${workspaceId}/checkout`)
    .set('Idempotency-Key', `smp-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    .set('User-Agent', 'Mozilla/5.0 (test)')
    .send({ item: { variantId, quantity: 1 }, contact: { fullName: 'Sample Shopper', phone: '01033330009' }, paymentMethod: 'cod' });

describe('sample products', () => {
  it('are shown in the store but refused by the cart and the checkout', async () => {
    const { workspace, product, variant } = await storeWithSample();
    const listed = await request(app).get(`/api/v1/store/${workspace.id}/products`);
    expect(listed.body.products.map((p) => p.id)).toEqual([product.id]);
    expect(listed.body.products[0].pageSettings.sample).toBe(true);

    for (const res of [await addToCart(workspace.id, variant.id), await checkout(workspace.id, variant.id)]) {
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('SAMPLE_PRODUCT');
    }
    expect(await db.Order.count({ where: { workspaceId: workspace.id } })).toBe(0);
  });

  it('stay out of the sitemap, and do not count as the store having a product', async () => {
    const { workspace, product, H, patch } = await storeWithSample();
    const paths = async () => JSON.stringify((await request(app).get(`/api/v1/store/${workspace.id}/sitemap`)).body);
    const step = async () =>
      (await request(app).get(`/api/v1/workspaces/${workspace.id}/setup-guide`).set(H)).body.steps.find((s) => s.key === 'product').done;
    expect(await paths()).not.toContain(`/products/${product.slug}`);
    expect(await step()).toBe(false);

    await patch(product.id, { pageSettings: { sample: false } });
    expect(await paths()).toContain(`/products/${product.slug}`);
    expect(await step()).toBe(true);
  });

  it('become a product for sale with a new name or other pictures, and only then', async () => {
    const { workspace, product, variant, patch } = await storeWithSample();
    const sample = async () => Boolean((await db.Product.findByPk(product.id)).pageSettings.sample);

    // The same name and pictures saved again, or another field, leave it a sample.
    await patch(product.id, { name: product.name, description: 'Soft cotton', media: [{ mimeType: 'image/jpeg', url: PICTURE.url }] });
    expect(await sample()).toBe(true);

    await patch(product.id, { name: 'My own tee', pageSettings: { sample: true, skip_cart: true } });
    expect(await sample()).toBe(false);
    expect((await db.Product.findByPk(product.id)).pageSettings.skip_cart).toBe(true);
    expect((await checkout(workspace.id, variant.id)).status).toBe(201);

    await patch(product.id, { pageSettings: { sample: true } });
    await patch(product.id, { media: [{ url: 'https://cdn.example.com/mine.jpg' }] });
    expect(await sample()).toBe(false);
  });

  it('go in one press, with the categories that held nothing else', async () => {
    const { auth, workspace, product, H, catalog } = await storeWithSample();
    const own = await createProductWithVariant(auth.accessToken, workspace.id);
    const collection = async (name, productIds) => {
      const { collection: made } = (await request(app).post(`${catalog}/collections`).set(H).send({ name })).body;
      for (const productId of productIds) await db.ProductCollection.create({ productId, collectionId: made.id, workspaceId: workspace.id });
      return made;
    };
    const samplesOnly = await collection('Samples only', [product.id]);
    const shared = await collection('Shared', [product.id, own.product.id]);
    const edited = await collection('Edited', [product.id]);
    await request(app).patch(`${catalog}/collections/${edited.id}`).set(H).send({ name: 'Mine now' });

    expect((await request(app).get(`${catalog}/products/count`).query({ sample: true }).set(H)).body.count).toBe(1);
    const res = await request(app).delete(`${catalog}/products/samples`).set(H);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ deleted: 1, kept: 0, collections: 1 });

    expect((await db.Product.findAll({ where: { workspaceId: workspace.id } })).map((p) => p.id)).toEqual([own.product.id]);
    const left = (await db.Collection.findAll({ where: { workspaceId: workspace.id } })).map((c) => c.id);
    expect(left).toEqual(expect.arrayContaining([shared.id, edited.id]));
    expect(left).not.toContain(samplesOnly.id);
    expect((await request(app).delete(`${catalog}/products/samples`).set(H)).body).toEqual({ deleted: 0, kept: 0, collections: 0 });
  });

  it('are not removed by a teammate who may only look', async () => {
    const { workspace } = await storeWithSample();
    expect((await request(app).delete(`/api/v1/workspaces/${workspace.id}/catalog/products/samples`)).status).toBe(401);
  });
});
