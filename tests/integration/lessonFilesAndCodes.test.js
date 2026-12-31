'use strict';

// A course lesson's file (a large one is fetched from storage, never through
// the API's memory), and who reads what in the lists beside it: licence codes
// nobody bought yet, students' and store credit holders' phones.

const { app, request, setupWorkspaceWithProduct, addMemberWithRole } = require('../helpers/factories');
const db = require('../../src/db/models');
const env = require('../../src/config/env');
const { getStorage } = require('../../src/modules/media/storage');

const bearer = (token) => ({ Authorization: `Bearer ${token}` });
const MB = 1024 * 1024;

afterEach(() => {
  env.storeFeatures.length = 0;
  jest.restoreAllMocks();
});

/** A member whose role holds exactly `permissions`. */
async function memberWith(ctx, permissions) {
  const member = await addMemberWithRole(ctx.auth.accessToken, ctx.workspace.id, 'editor');
  const role = await db.Role.create({ workspaceId: ctx.workspace.id, key: `only-${Date.now()}`, name: 'Only', permissions });
  await db.Membership.update({ roleId: role.id }, { where: { workspaceId: ctx.workspace.id, userId: member.userId } });
  return bearer(member.accessToken);
}

describe("a lesson's file", () => {
  async function lessonWith(sizeBytes) {
    const ctx = await setupWorkspaceWithProduct();
    const file = await db.DigitalFile.create({ workspaceId: ctx.workspace.id, name: 'book.pdf', storageKey: `digital/${ctx.workspace.id}/book`, mimeType: 'application/pdf', sizeBytes });
    const course = await db.Course.create({ workspaceId: ctx.workspace.id, title: 'Course', slug: 'course', status: 'published' });
    const part = await db.CourseModule.create({ courseId: course.id, title: 'One' });
    const lesson = await db.Lesson.create({ courseId: course.id, moduleId: part.id, title: 'Read', kind: 'file', fileId: file.id, isFreePreview: true });
    return `/api/v1/store/${ctx.workspace.id}/learn/courses/course/lessons/${lesson.id}/file`;
  }

  it('above 100 MB answers a signed link to storage and never reads the bytes', async () => {
    const read = jest.spyOn(getStorage(), 'getPrivate').mockResolvedValue({ buffer: Buffer.from('x') });
    const res = await request(app).get(await lessonWith(2000 * MB)).redirects(0);
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/signature=/);
    expect(res.headers['cache-control']).toMatch(/no-store/);
    expect(read).not.toHaveBeenCalled();
  });

  it('a small one comes as before', async () => {
    jest.spyOn(getStorage(), 'getPrivate').mockResolvedValue({ buffer: Buffer.from('small file') });
    const res = await request(app).get(await lessonWith(10)).buffer(true);
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toMatch(/book\.pdf/);
  });
});

describe("an online order's download links", () => {
  it('are shown on the thank-you page to whoever holds the payment token, and to nobody else', async () => {
    const ctx = await setupWorkspaceWithProduct({ stock: 5 });
    const placed = await request(app)
      .post(`/api/v1/workspaces/${ctx.workspace.id}/orders`)
      .set(bearer(ctx.auth.accessToken))
      .set('Idempotency-Key', 'digital-1')
      .send({ items: [{ variantId: ctx.variant.id, quantity: 1 }], contact: { fullName: 'Mona', phone: '01012340000' }, paymentMethod: 'cod' })
      .expect(201);
    const orderId = placed.body.order.id;
    const paymentTokenHash = require('crypto').createHash('sha256').update('the-token').digest('hex');
    await db.Order.update({ paymentTokenHash }, { where: { id: orderId } });
    await db.DigitalGrant.create({ workspaceId: ctx.workspace.id, orderId, orderItemId: placed.body.order.items[0].id, productId: ctx.product.id, productName: 'Book', type: 'file', token: 'grant-token' });
    const links = (token) => request(app).get(`/api/v1/store/${ctx.workspace.id}/downloads/order/${orderId}`).set('X-Payment-Token', token);

    const mine = await links('the-token');
    expect(mine.status).toBe(200);
    expect(mine.body.downloads).toEqual([{ token: 'grant-token', productName: 'Book', type: 'file' }]);
    expect((await links('another')).status).toBe(404);
  });
});

describe('who reads what', () => {
  it('a licence code nobody bought yet is hidden from a member who only views products', async () => {
    const ctx = await setupWorkspaceWithProduct();
    await db.Product.update({ productType: 'digital' }, { where: { id: ctx.product.id } });
    const row = { workspaceId: ctx.workspace.id, productId: ctx.product.id };
    await db.LicenseCode.create({ ...row, code: 'UNSOLD-1' });
    await db.LicenseCode.create({ ...row, code: 'SOLD-1', assignedAt: new Date() });
    const codes = async (H) => {
      const res = await request(app).get(`/api/v1/workspaces/${ctx.workspace.id}/digital/products/${ctx.product.id}/codes`).set(H);
      expect(res.status).toBe(200);
      return res.body.codes.map((c) => c.code).sort();
    };
    expect(await codes(bearer(ctx.auth.accessToken))).toEqual(['SOLD-1', 'UNSOLD-1']);
    expect(await codes(await memberWith(ctx, ['products.view']))).toEqual(['SOLD-1', '••••••']);
  });

  it('phones of students and store credit holders are partly hidden without customers.reveal_sensitive', async () => {
    env.storeFeatures.push('store_credit');
    const ctx = await setupWorkspaceWithProduct();
    const customer = await db.Customer.create({ workspaceId: ctx.workspace.id, phoneNormalized: '201012345665', phoneRaw: '01012345665', fullName: 'Salma', storeCreditAmount: 5000 });
    const course = await db.Course.create({ workspaceId: ctx.workspace.id, title: 'Course', slug: 'course' });
    await db.Enrollment.create({ workspaceId: ctx.workspace.id, courseId: course.id, customerId: customer.id, source: 'manual', enrolledAt: new Date() });
    const H = await memberWith(ctx, ['customers.view']);
    for (const path of [`/courses/${course.id}/students`, '/store-credit']) {
      const url = `/api/v1/workspaces/${ctx.workspace.id}${path}`;
      const hidden = await request(app).get(url).set(H);
      expect([path, hidden.status]).toEqual([path, 200]);
      expect(JSON.stringify(hidden.body)).toContain('Salma');
      expect(JSON.stringify(hidden.body)).not.toMatch(/1012345665/);
      expect(JSON.stringify((await request(app).get(url).set(bearer(ctx.auth.accessToken))).body)).toMatch(/1012345665/);
    }
  });
});
