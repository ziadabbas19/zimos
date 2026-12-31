'use strict';

// The contacts file and the Segments page (modules/contacts).

const { app, request, setupWorkspaceWithProduct } = require('../helpers/factories');
const db = require('../../src/db/models');

let ctx;
const staff = (method, path) => request(app)[method](`/api/v1/workspaces/${ctx.workspace.id}${path}`).set({ Authorization: `Bearer ${ctx.auth.accessToken}` });
beforeEach(async () => {
  ctx = await setupWorkspaceWithProduct();
});

describe('the contacts file', () => {
  it('holds every contact of a store with more than ten thousand, each once', async () => {
    const workspaceId = ctx.workspace.id;
    await db.sequelize.query(
      `INSERT INTO customers (id, workspace_id, full_name, phone_raw, phone_normalized, tags, created_at, updated_at)
       SELECT gen_random_uuid(), :workspaceId, 'Contact ' || n, '010' || n, '2010' || n, CASE WHEN n <= 3 THEN ARRAY['vip'] ELSE ARRAY[]::varchar[] END, now(), now()
         FROM generate_series(1, 10050) AS n`,
      { replacements: { workspaceId } }
    );
    const res = await staff('get', '/contacts/export');
    expect(res.status).toBe(200);
    const names = res.text.trim().split('\r\n').slice(1).map((line) => line.split(',')[0]);
    expect(names).toHaveLength(10050);
    expect(new Set(names).size).toBe(10050);
    const vip = await staff('get', '/contacts/export?tag=vip');
    expect(vip.text.trim().split('\r\n')).toHaveLength(4);
  });
});

describe('the Segments page', () => {
  it('counts one segment at a time', async () => {
    await db.Customer.create({ workspaceId: ctx.workspace.id, fullName: 'Mona', phoneRaw: '1', phoneNormalized: '1', tags: ['vip'] });
    for (const name of ['a', 'b', 'c']) {
      expect((await staff('post', '/contacts/segments').send({ name, rules: { includeTags: ['vip'] } })).status).toBe(201);
    }
    let now = 0;
    let most = 0;
    const query = db.sequelize.query.bind(db.sequelize);
    const spy = jest.spyOn(db.sequelize, 'query').mockImplementation(async (sql, options) => {
      const counting = /AS consenting/.test(String(sql));
      if (counting) most = Math.max(most, (now += 1));
      try {
        return await query(sql, options);
      } finally {
        if (counting) now -= 1;
      }
    });
    const res = await staff('get', '/contacts/segments');
    spy.mockRestore();
    expect(res.body.segments.map((s) => [s.name, s.contactsCount])).toEqual([['c', 1], ['b', 1], ['a', 1]]);
    expect(most).toBe(1);
  });
});
