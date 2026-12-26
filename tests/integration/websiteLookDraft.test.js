'use strict';

// The store look as a draft (websites.look_draft, migration 766): the editor
// keeps it with PATCH /websites/:id, reads it back with the site, and nothing
// of it reaches the workspace until the look is published.

const { app, request, registerAndActivate, createWorkspace } = require('../helpers/factories');
const db = require('../../src/db/models');

const bearer = (token) => ({ Authorization: `Bearer ${token}` });
const part = (primaryColor) => ({ logoUrl: null, themeSettings: { primaryColor } });

async function siteOf() {
  const auth = await registerAndActivate();
  const workspace = await createWorkspace(auth.accessToken);
  const H = bearer(auth.accessToken);
  const url = `/api/v1/workspaces/${workspace.id}/websites`;
  const created = await request(app).post(url).set(H).send({ name: 'Look store' });
  expect(created.status).toBe(201);
  return { workspace, H, url: `${url}/${created.body.website.id}`, list: url };
}

describe("the store look's draft", () => {
  it('is kept with the site, read back with it, and changes nothing live', async () => {
    const { workspace, H, url, list } = await siteOf();
    expect((await request(app).get(url).set(H)).body.website.lookDraft).toBeNull();

    const before = await db.Workspace.findByPk(workspace.id);
    const lookDraft = { look: part('#112233'), base: part('#e8415b') };
    const saved = await request(app).patch(url).set(H).send({ lookDraft });
    expect(saved.status).toBe(200);
    expect(saved.body.website.lookDraft).toEqual(lookDraft);
    expect((await request(app).get(url).set(H)).body.website.lookDraft).toEqual(lookDraft);

    const after = await db.Workspace.findByPk(workspace.id);
    expect(after.themeSettings).toEqual(before.themeSettings);
    // The list is every site at a glance: no drafts in it.
    const sites = await request(app).get(list).set(H);
    expect(sites.body.websites[0]).not.toHaveProperty('lookDraft');

    const cleared = await request(app).patch(url).set(H).send({ lookDraft: null });
    expect(cleared.body.website.lookDraft).toBeNull();
  });

  it('writes no audit row by itself, and does with a change that shows', async () => {
    const { workspace, H, url } = await siteOf();
    const rows = () => db.AuditLog.count({ where: { workspaceId: workspace.id, action: 'website.update' } });
    await request(app).patch(url).set(H).send({ lookDraft: { look: part('#112233'), base: part('#e8415b') } });
    expect(await rows()).toBe(0);
    await request(app).patch(url).set(H).send({ name: 'New name' });
    expect(await rows()).toBe(1);
  });

  it('refuses a draft that is not a look, or is far too large', async () => {
    const { H, url } = await siteOf();
    expect((await request(app).patch(url).set(H).send({ lookDraft: { primaryColor: '#112233' } })).status).toBe(422);
    const huge = { logoUrl: null, themeSettings: { footer: { text: 'x'.repeat(41000) } } };
    expect((await request(app).patch(url).set(H).send({ lookDraft: { look: huge, base: part('#e8415b') } })).status).toBe(422);
  });

  it('is not saved over one changed since it was read', async () => {
    const { H, url } = await siteOf();
    const save = (colour, lookDraftVersion) => request(app).patch(url).set(H).send({ lookDraft: colour && { look: part(colour), base: part('#e8415b') }, lookDraftVersion });
    const read = (await request(app).get(url).set(H)).body.website.lookDraftVersion;
    const first = await save('#112233', read);
    expect(first.status).toBe(200);
    const late = await save('#445566', read);
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('LOOK_DRAFT_CHANGED');
    expect((await request(app).get(url).set(H)).body.website.lookDraft.look.themeSettings.primaryColor).toBe('#112233');
    // A change of name is no newer draft, and a client that sends no version is not checked.
    await request(app).patch(url).set(H).send({ name: 'New name' });
    expect((await save('#445566', first.body.website.lookDraftVersion)).status).toBe(200);
    expect((await save(null)).status).toBe(200);
  });

  it('is closed to another store', async () => {
    const { url } = await siteOf();
    const other = await siteOf();
    const res = await request(app).patch(url).set(other.H).send({ lookDraft: null });
    expect([403, 404]).toContain(res.status);
  });
});
