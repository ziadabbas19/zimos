'use strict';

// Two editors on one page (pages/draftVersion.js): a draft is saved over the one it was made from, never over a newer one.

const { app, request, registerAndActivate, createWorkspace } = require('../helpers/factories');
const { versionOf } = require('../../src/modules/pages/draftVersion');

const tree = (text) => ({
  version: 1,
  sections: [{ id: 's1', type: 'section', rows: [{ id: 'r1', type: 'row', columns: [{ id: 'c1', type: 'column', span: 12, elements: [{ id: 'e1', type: 'heading', props: { text, level: 1 } }] }] }] }],
});

async function pageOf() {
  const auth = await registerAndActivate();
  const workspace = await createWorkspace(auth.accessToken);
  const H = { Authorization: `Bearer ${auth.accessToken}` };
  const base = `/api/v1/workspaces/${workspace.id}/websites`;
  const site = `${base}/${(await request(app).post(base).set(H).send({ name: 'Two tabs' })).body.website.id}`;
  const created = await request(app).post(`${site}/pages`).set(H).send({ path: '/', title: 'Home', pageType: 'home', draftData: tree('one') });
  expect(created.status).toBe(201);
  const url = `${site}/pages/${created.body.page.id}`;
  return {
    site: async () => (await request(app).get(site).set(H)).body,
    publish: () => request(app).post(`${site}/publish`).set(H).send({}),
    created: created.body.page,
    read: async () => (await request(app).get(url).set(H)).body.page,
    save: (body) => request(app).patch(url).set(H).send(body),
  };
}

describe("a page's draft in two editors", () => {
  it('the second to save is refused, and what the first saved stays', async () => {
    const { created, read, save, site } = await pageOf();
    const held = created.draftVersion;
    // One version wherever the page is read, whatever order the database gives its keys in.
    expect((await read()).draftVersion).toBe(held);
    expect((await site()).pages.find((p) => p.id === created.id).draftVersion).toBe(held);

    const first = await save({ draftData: tree('two'), draftVersion: held });
    expect(first.status).toBe(200);
    const late = await save({ draftData: tree('three'), draftVersion: held });
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('PAGE_CHANGED');
    expect((await read()).draftData).toEqual(tree('two'));

    expect((await read()).draftVersion).toBe(first.body.page.draftVersion);
    expect((await save({ draftData: tree('three'), draftVersion: first.body.page.draftVersion })).status).toBe(200);
  });

  it('of two sent at the same moment, one goes in', async () => {
    const { created, save } = await pageOf();
    const both = await Promise.all(['two', 'three'].map((text) => save({ draftData: tree(text), draftVersion: created.draftVersion })));
    expect(both.map((res) => res.status).sort()).toEqual([200, 409]);
  });

  it('a name, a publish or the same content is no newer draft; a save without a version is not checked', async () => {
    const { created, publish, save } = await pageOf();
    const held = created.draftVersion;
    expect((await save({ title: 'Home page', showInHeader: true })).body.page.draftVersion).toBe(held);
    expect((await publish()).status).toBe(201);
    const two = await save({ draftData: tree('two'), draftVersion: held });
    expect(two.status).toBe(200);
    expect((await save({ draftData: tree('two'), draftVersion: held })).status).toBe(200);
    expect((await save({ draftData: tree('three') })).status).toBe(200);
    expect((await save({ draftData: tree('four'), draftVersion: 'not a version' })).status).toBe(422);
  });

  it('reads the same content the same in any order of keys', () => {
    expect(versionOf({ a: 1, b: [{ c: 2, d: null }] })).toBe(versionOf({ b: [{ d: null, c: 2 }], a: 1 }));
    expect(versionOf({ a: [1, 2] })).not.toBe(versionOf({ a: [2, 1] }));
    expect(versionOf(undefined)).toBe(versionOf(null));
  });
});
