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

  it('a publish that turns a countdown into a date answers with the draft it wrote, to be edited on', async () => {
    const { created, publish, save, read } = await pageOf();
    const timed = tree('two');
    timed.sections[0].rows[0].columns[0].elements[0] = { id: 'e1', type: 'countdown', props: { endsInHours: 5 } };
    const saved = await save({ draftData: timed, draftVersion: created.draftVersion });
    expect(saved.status).toBe(200);

    const { pages } = (await publish()).body;
    expect(pages.map((p) => p.id)).toEqual([created.id]);
    const page = await read();
    expect(pages[0]).toMatchObject({ draftData: page.draftData, draftVersion: page.draftVersion });
    expect(pages[0].draftVersion).not.toBe(saved.body.page.draftVersion);
    expect((await save({ draftData: tree('three'), draftVersion: pages[0].draftVersion })).status).toBe(200);

    // Nothing was written to a draft: no page to take.
    expect((await publish()).body.pages).toEqual([]);
  });
});

describe('a funnel in two editors', () => {
  async function funnelOf() {
    const auth = await registerAndActivate();
    const workspace = await createWorkspace(auth.accessToken);
    const H = { Authorization: `Bearer ${auth.accessToken}` };
    const base = `/api/v1/workspaces/${workspace.id}/funnels`;
    const url = `${base}/${(await request(app).post(base).set(H).send({ name: 'Two tabs' })).body.funnel.id}`;
    const step = (await request(app).post(`${url}/steps`).set(H).send({ key: 'landing', stepType: 'landing', name: 'L', builderData: tree('one') })).body.step;
    const saveStep = (body) => request(app).patch(`${url}/steps/${step.id}`).set(H).send(body);
    return {
      step,
      saveStep,
      funnel: async () => (await request(app).get(url).set(H)).body,
      map: async () => (await request(app).get(`${url}/draft`).set(H)).body,
      saveMap: (body) => request(app).put(`${url}/draft`).set(H).send(body),
      publish: () => request(app).post(`${url}/publish`).set(H).send({}),
    };
  }

  it("a step's page: the second to save is refused, and what the first saved stays", async () => {
    const { step, saveStep, funnel } = await funnelOf();
    const held = step.draftVersion;
    expect((await funnel()).steps[0].draftVersion).toBe(held);

    const first = await saveStep({ builderData: tree('two'), draftVersion: held });
    expect(first.status).toBe(200);
    const late = await saveStep({ builderData: tree('three'), draftVersion: held });
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('PAGE_CHANGED');
    expect((await funnel()).steps[0]).toMatchObject({ builderData: tree('two'), draftVersion: first.body.step.draftVersion });

    // A name is no newer page, and a save that names no version is not checked.
    expect((await saveStep({ name: 'Landing' })).body.step.draftVersion).toBe(first.body.step.draftVersion);
    expect((await saveStep({ builderData: tree('four') })).status).toBe(200);

    const now = (await funnel()).steps[0].draftVersion;
    const both = await Promise.all(['five', 'six'].map((text) => saveStep({ builderData: tree(text), draftVersion: now })));
    expect(both.map((res) => res.status).sort()).toEqual([200, 409]);
  });

  it('the map: the second to save is refused, from the first save on', async () => {
    const { map, saveMap } = await funnelOf();
    const empty = await map();
    expect(empty.draft).toBeNull();

    const first = await saveMap({ draft: { steps: [1] }, draftVersion: empty.draftVersion });
    expect(first.status).toBe(200);
    expect((await map()).draftVersion).toBe(first.body.draftVersion);
    const late = await saveMap({ draft: { steps: [2] }, draftVersion: empty.draftVersion });
    expect(late.status).toBe(409);
    expect((await map()).draft).toEqual({ steps: [1] });
    expect((await saveMap({ draft: { steps: [3] } })).status).toBe(200);
  });
});
