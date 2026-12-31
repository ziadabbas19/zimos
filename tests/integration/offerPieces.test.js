'use strict';

// An offer line counts offers, not pieces: what comes back to stock with a
// return, and how many licence codes a buyer gets, go by the pieces it holds.

const { app, request, setupWorkspaceWithProduct, confirmCodOrder } = require('../helpers/factories');
const db = require('../../src/db/models');
const { onOrderPaid } = require('../../src/modules/digital/digitalService');

async function store() {
  const { auth, workspace, product, variant } = await setupWorkspaceWithProduct({ price: 1000, stock: 50 });
  const H = { Authorization: `Bearer ${auth.accessToken}` };
  const api = (method, path) => request(app)[method](`/api/v1/workspaces/${workspace.id}${path}`).set(H);
  const other = (await api('post', `/catalog/products/${product.id}/variants`).send({ sku: `B-${Date.now()}`, priceAmount: 1000, stockOnHand: 50, optionValues: { Color: 'Blue' } }).expect(201)).body.variant;
  return { ws: workspace.id, token: auth.accessToken, product, variant, other, api };
}

const offer = async (ctx, lines) =>
  (await ctx.api('post', `/catalog/products/${ctx.product.id}/offers`).send({ name: 'Pack', priceAmount: 2500, lines }).expect(201)).body.offer;

async function place(ctx, items) {
  const res = await ctx
    .api('post', '/orders')
    .set('Idempotency-Key', `op-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    .send({ items, contact: { fullName: 'Pack Buyer', phone: '01000004444' }, shippingAddress: { country: 'EG', city: 'Cairo', addressLine: '3 C St' }, paymentMethod: 'cod' });
  expect(res.status).toBe(201);
  return res.body.order;
}

const onHand = async (variant) => Number((await db.ProductVariant.findByPk(variant.id)).stockOnHand);

/** Delivers the order, returns `quantity` of each line and puts it back: what each variant gained. */
async function returned(ctx, order, quantity, between = async () => {}) {
  await confirmCodOrder(ctx.token, ctx.ws, order.id);
  const { shipment } = (await ctx.api('post', `/orders/${order.id}/shipments`).send({ carrierCode: 'local-courier' })).body;
  await ctx.api('patch', `/orders/${order.id}/shipments/${shipment.id}`).send({ status: 'delivered' }).expect(200);
  await between();
  const before = [await onHand(ctx.variant), await onHand(ctx.other)];
  const lines = await db.OrderItem.findAll({ where: { orderId: order.id } });
  const made = await ctx.api('post', `/orders/${order.id}/returns`).send({ reasonCode: 'damaged', items: lines.map((l) => ({ orderItemId: l.id, quantity })) }).expect(201);
  await ctx.api('patch', `/returns/${made.body.return.id}`).send({ action: 'approve' }).expect(200);
  await ctx.api('post', `/returns/${made.body.return.id}/restock`).expect(200);
  return [(await onHand(ctx.variant)) - before[0], (await onHand(ctx.other)) - before[1]];
}

describe('restocking a returned offer', () => {
  it('puts back every piece of a quantity offer, one offer of two at a time', async () => {
    const ctx = await store();
    const three = await offer(ctx, [{ variantId: ctx.variant.id, quantity: 3 }]);
    const order = await place(ctx, [{ variantId: ctx.variant.id, offerId: three.id, quantity: 2 }]);
    expect(await returned(ctx, order, 1)).toEqual([3, 0]);
  });

  it('puts back each variant of a bundle, next to a plain line', async () => {
    const ctx = await store();
    const pair = await offer(ctx, [{ variantId: ctx.variant.id, quantity: 1 }, { variantId: ctx.other.id, quantity: 2 }]);
    const order = await place(ctx, [{ variantId: ctx.variant.id, offerId: pair.id, quantity: 1 }, { variantId: ctx.variant.id, quantity: 1 }]);
    expect(await returned(ctx, order, 1)).toEqual([2, 2]);
  });

  it('puts back what was sold when the offer was changed since', async () => {
    const ctx = await store();
    const pack = await offer(ctx, [{ variantId: ctx.variant.id, quantity: 3 }]);
    const order = await place(ctx, [{ variantId: ctx.variant.id, offerId: pack.id, quantity: 1 }]);
    const change = () => ctx.api('patch', `/catalog/offers/${pack.id}`).send({ lines: [{ variantId: ctx.variant.id, quantity: 5 }] }).expect(200);
    expect(await returned(ctx, order, 1, change)).toEqual([3, 0]);
  });
});

describe('licence codes for an offer', () => {
  it('gives one code per piece, and says how many are missing', async () => {
    const ctx = await store();
    await db.Product.update({ productType: 'digital' }, { where: { id: ctx.product.id } });
    await db.DigitalDelivery.create({ workspaceId: ctx.ws, productId: ctx.product.id, type: 'license_codes' });
    await ctx.api('post', `/digital/products/${ctx.product.id}/codes`).send({ codes: 'C-1\nC-2\nC-3\nC-4' }).expect(201);
    const three = await offer(ctx, [{ variantId: ctx.variant.id, quantity: 3 }]);

    const first = await place(ctx, [{ variantId: ctx.variant.id, offerId: three.id, quantity: 1 }]);
    const [grant] = await onOrderPaid(ctx.ws, first.id);
    expect(grant.codes).toHaveLength(3);
    expect(grant.codesMissing).toBe(0);

    const second = await place(ctx, [{ variantId: ctx.variant.id, offerId: three.id, quantity: 1 }]);
    const [short] = await onOrderPaid(ctx.ws, second.id);
    expect(short.codes).toHaveLength(1);
    expect(short.codesMissing).toBe(2);

    // Two lists of codes added at the same moment: what was missing is given once, the rest stays for sale.
    const add = (codes) => ctx.api('post', `/digital/products/${ctx.product.id}/codes`).send({ codes });
    const added = await Promise.all([add('D-1\nD-2\nD-3'), add('E-1\nE-2\nE-3')]);
    expect(added.map((res) => res.status)).toEqual([201, 201]);
    await short.reload();
    expect([short.codes.length, short.codesMissing]).toEqual([3, 0]);
    expect(await db.LicenseCode.count({ where: { productId: ctx.product.id, assignedAt: null } })).toBe(4);
  });
});

describe('deleting a digital file', () => {
  it('is refused while a buyer or a lesson still uses it', async () => {
    const ctx = await store();
    const file = () => db.DigitalFile.create({ workspaceId: ctx.ws, name: 'book.pdf', storageKey: `test/${Math.random()}`, mimeType: 'application/pdf', sizeBytes: 10 });
    const remove = async (f) => {
      const res = await ctx.api('delete', `/digital/files/${f.id}`);
      return res.body.error ? res.body.error.details : res.status;
    };

    const sold = await file();
    const order = await place(ctx, [{ variantId: ctx.variant.id, quantity: 1 }]);
    const item = await db.OrderItem.findOne({ where: { orderId: order.id } });
    const grant = await db.DigitalGrant.create({ workspaceId: ctx.ws, orderId: order.id, orderItemId: item.id, productId: ctx.product.id, productName: 'Book', type: 'file', fileId: sold.id, token: `t${Math.random()}`, maxDownloads: 2, downloadCount: 0 });
    expect(await remove(sold)).toEqual({ buyers: 1 });
    // The buyer has taken every download they had: nobody needs it any more.
    await grant.update({ downloadCount: 2 });
    expect(await remove(sold)).toBe(204);

    const taught = await file();
    const course = await db.Course.create({ workspaceId: ctx.ws, title: 'Course', slug: 'course' });
    const module = await db.CourseModule.create({ courseId: course.id, title: 'One' });
    const lesson = await db.Lesson.create({ courseId: course.id, moduleId: module.id, title: 'Read', kind: 'file', fileId: taught.id });
    expect(await remove(taught)).toEqual({ lessons: 1 });
    await lesson.destroy();
    expect(await remove(taught)).toBe(204);
  });
});
