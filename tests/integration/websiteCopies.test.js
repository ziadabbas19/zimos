'use strict';

// Kept copies of the store (modules/pages/siteCopies.js, STORE_FEATURES store_copies): a copy is
// edited on its own, and publishing it swaps it with the site that was live.

const { app, request, registerAndActivate, createWorkspace } = require('../helpers/factories');
const db = require('../../src/db/models');
const env = require('../../src/config/env');
const { MAX_SITES, storeSite } = require('../../src/modules/pages/siteCopies');
const { MAX_PER_STORE } = require('../../src/modules/customCode/htmlBlocks');

afterEach(() => {
  env.storeFeatures.length = 0;
});

const tree = (elements) => ({
  version: 1,
  sections: [
    { id: 's1', type: 'section', props: {}, rows: [{ id: 'r1', type: 'row', props: {}, columns: [{ id: 'c1', type: 'column', props: { span: 12 }, elements }] }] },
  ],
});
const words = (text) => tree([{ id: 'e1', type: 'heading', props: { text } }]);

async function store() {
  const auth = await registerAndActivate();
  const workspace = await createWorkspace(auth.accessToken);
  const H = { Authorization: `Bearer ${auth.accessToken}` };
  const list = `/api/v1/workspaces/${workspace.id}/websites`;
  const site = (await request(app).post(list).set(H).send({ name: 'Nile' })).body.website;
  const page = (await request(app).post(`${list}/${site.id}/pages`).set(H).send({ path: '/', title: 'Home', pageType: 'home', draftData: words('Summer') })).body.page;
  const setLook = (themeSettings) => db.Workspace.update({ themeSettings }, { where: { id: workspace.id } });
  const themeOf = async () => (await db.Workspace.findByPk(workspace.id)).themeSettings;
  const publish = (id) => request(app).post(`${list}/${id}/publish`).set(H).send({});
  const copy = (id, name) => request(app).post(`${list}/${id}/copies`).set(H).send({ name });
  const shown = async () => JSON.stringify((await request(app).get(`/api/v1/store/${workspace.id}/pages`)).body);
  return { workspace, H, list, site, page, setLook, themeOf, publish, copy, shown };
}

const live = (workspaceId) => db.Website.findAll({ where: { workspaceId, status: 'published' } });

describe('kept copies of the store', () => {
  it('off: no route', async () => {
    const s = await store();
    const res = await s.copy(s.site.id, 'Eid');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('FEATURE_UNAVAILABLE');
  });

  it('takes the pages and the look as they are being edited, and shares nothing with the store', async () => {
    env.storeFeatures.push('store_copies', 'html_blocks');
    const s = await store();
    await s.setLook({ primaryColor: '#111111', other: 'stays out' });
    const code = tree([{ id: 'e1', type: 'html_block', props: { blockId: 'promo2026box' } }]);
    await request(app).put(`/api/v1/workspaces/${s.workspace.id}/html-blocks/promo2026box`).set(s.H).send({ html: '<b>1</b>', css: '' });
    await request(app).patch(`${s.list}/${s.site.id}/pages/${s.page.id}`).set(s.H).send({ draftData: code, showInFooter: true });
    await db.Translation.create({ workspaceId: s.workspace.id, entityType: 'page', entityId: s.page.id, locale: 'en', field: 'habc', value: 'Summer' });

    const made = await s.copy(s.site.id, 'Eid look');
    expect(made.status).toBe(201);
    expect(made.body.website).toMatchObject({ name: 'Nile', copyName: 'Eid look', status: 'draft', publishedRevisionId: null });
    expect(made.body.website.lookDraft.look).toEqual({ logoUrl: null, themeSettings: { primaryColor: '#111111' } });

    const [page] = await db.WebsitePage.findAll({ where: { websiteId: made.body.website.id } });
    expect(page).toMatchObject({ path: '/', title: 'Home', showInFooter: true, publishedData: null });
    // Its own code, so changing it leaves the store's alone.
    const block = page.draftData.sections[0].rows[0].columns[0].elements[0].props;
    expect(block.blockId).not.toBe('promo2026box');
    expect((await db.HtmlBlock.findOne({ where: { workspaceId: s.workspace.id, blockId: block.blockId } })).html).toBe('<b>1</b>');
    expect(await db.Translation.count({ where: { entityType: 'page', entityId: page.id } })).toBe(1);

    const renamed = await request(app).patch(`${s.list}/${made.body.website.id}`).set(s.H).send({ copyName: 'Eid 2027' });
    expect(renamed.body.website).toMatchObject({ name: 'Nile', copyName: 'Eid 2027' });
  });

  it('publishing a copy swaps it with the live site, and publishing that one goes back', async () => {
    env.storeFeatures.push('store_copies');
    const s = await store();
    await s.setLook({ primaryColor: '#111111', footer: { text: 'old' }, xsLook: '05', unrelated: 1 });
    expect((await s.publish(s.site.id)).status).toBe(201);
    const domain = await db.Domain.create({ workspaceId: s.workspace.id, websiteId: s.site.id, hostname: 'nile-copies.com', verificationToken: 't', status: 'active' });
    const address = (await db.Website.findByPk(s.site.id)).subdomain;

    const copy = (await s.copy(s.site.id, 'Eid')).body.website;
    const [copyPage] = await db.WebsitePage.findAll({ where: { websiteId: copy.id } });
    await request(app).patch(`${s.list}/${copy.id}/pages/${copyPage.id}`).set(s.H).send({ draftData: words('Eid offers') });
    expect(await s.shown()).toContain('Summer');
    // The store changes colour and gains a header after the copy was taken: the copy keeps the look it had.
    await s.setLook({ primaryColor: '#222222', header: { style: 'x' }, xsLook: '12', unrelated: 2 });

    expect((await s.publish(copy.id)).status).toBe(201);
    expect(await s.shown()).toContain('Eid offers');
    expect((await live(s.workspace.id)).map((w) => w.id)).toEqual([copy.id]);
    // The template it wears with them: its pages in another one's header and footer are not the store that was kept.
    expect(await s.themeOf()).toEqual({ primaryColor: '#111111', footer: { text: 'old' }, xsLook: '05', unrelated: 2 });
    expect((await domain.reload()).websiteId).toBe(copy.id);
    expect((await db.Website.findByPk(copy.id)).subdomain).toBe(address);

    // An edit to the one that stepped down does not bring it back.
    const was = await db.Website.findByPk(s.site.id);
    expect(was).toMatchObject({ status: 'draft' });
    await request(app).patch(`${s.list}/${s.site.id}`).set(s.H).send({ lookDraft: was.lookDraft });
    expect(await s.shown()).toContain('Eid offers');

    expect((await s.publish(s.site.id)).status).toBe(201);
    expect(await s.shown()).toContain('Summer');
    expect(await s.themeOf()).toEqual({ primaryColor: '#222222', header: { style: 'x' }, xsLook: '12', unrelated: 2 });

    // Deleting the copy leaves the store's domain where it is.
    await db.Domain.update({ websiteId: copy.id }, { where: { id: domain.id } });
    expect((await request(app).delete(`${s.list}/${copy.id}`).set(s.H)).status).toBe(200);
    expect((await domain.reload()).websiteId).toBe(s.site.id);
  });

  it('a new site started from a template shows its header, footer and colours only once it is published', async () => {
    env.storeFeatures.push('store_copies');
    const s = await store();
    await s.setLook({ primaryColor: '#111111', footer: { text: 'Nile' }, xsLook: '05' });
    await s.publish(s.site.id);

    const fresh = (await request(app).post(s.list).set(s.H).send({ name: 'Atelier' })).body.website;
    await request(app).post(`${s.list}/${fresh.id}/pages`).set(s.H).send({ path: '/', title: 'Home', pageType: 'home', draftData: words('Atelier') });
    // As the gallery keeps it (TemplateSheet.tsx): the whole look, over nothing.
    const look = { logoUrl: null, themeSettings: { primaryColor: '#333333', footer: { text: 'About Atelier' }, xsLook: '12' } };
    expect((await request(app).patch(`${s.list}/${fresh.id}`).set(s.H).send({ lookDraft: { look, base: { logoUrl: '', themeSettings: {} } } })).status).toBe(200);
    expect(await s.themeOf()).toEqual({ primaryColor: '#111111', footer: { text: 'Nile' }, xsLook: '05' });
    expect(await s.shown()).toContain('Summer');

    expect((await s.publish(fresh.id)).status).toBe(201);
    expect(await s.themeOf()).toEqual(look.themeSettings);
    expect(await s.shown()).toContain('Atelier');
    // The store it replaced is kept with the look it had, and can come back.
    const was = await db.Website.findByPk(s.site.id);
    expect(was).toMatchObject({ status: 'draft' });
    expect(was.lookDraft.look.themeSettings).toEqual({ primaryColor: '#111111', footer: { text: 'Nile' }, xsLook: '05' });
  });

  it('a refused publish leaves the store as it was', async () => {
    env.storeFeatures.push('store_copies');
    const s = await store();
    await s.publish(s.site.id);
    const copy = (await s.copy(s.site.id, 'Eid')).body.website;
    // A look over the workspace's limit is refused by the workspace's own check, after the pages were written.
    const big = { logoUrl: null, themeSettings: { footer: { text: 'x'.repeat(6000) } } };
    await db.Website.update({ lookDraft: { look: big, base: { logoUrl: '', themeSettings: {} } } }, { where: { id: copy.id } });
    expect((await s.publish(copy.id)).status).toBe(422);
    expect((await live(s.workspace.id)).map((w) => w.id)).toEqual([s.site.id]);
    expect(await s.shown()).toContain('Summer');
  });

  it('is refused whole when the store has no room for its HTML blocks', async () => {
    env.storeFeatures.push('store_copies', 'html_blocks');
    const s = await store();
    await db.HtmlBlock.bulkCreate(Array.from({ length: MAX_PER_STORE }, (_, i) => ({ workspaceId: s.workspace.id, blockId: `block${String(i).padStart(4, '0')}`, html: 'x' })));
    await db.WebsitePage.update({ draftData: tree([{ id: 'e1', type: 'html_block', props: { blockId: 'block0000' } }]) }, { where: { id: s.page.id } });
    const res = await s.copy(s.site.id, 'Eid');
    expect([res.status, res.body.error.code]).toEqual([409, 'HTML_BLOCKS_LIMIT']);
    expect(await db.Website.count({ where: { workspaceId: s.workspace.id } })).toBe(1);
  });

  it('a page made outside the editor goes to the live site, never to the copy edited last', async () => {
    env.storeFeatures.push('store_copies');
    const s = await store();
    await s.publish(s.site.id);
    const copy = (await s.copy(s.site.id, 'Eid')).body.website;
    await request(app).patch(`${s.list}/${copy.id}`).set(s.H).send({ copyName: 'Eid 2027' });
    expect((await storeSite(s.workspace.id, [['updatedAt', 'DESC']])).id).toBe(s.site.id);
  });

  it('keeps so many, and only for the store they belong to', async () => {
    env.storeFeatures.push('store_copies');
    const s = await store();
    const other = await store();
    expect((await request(app).post(`${s.list}/${other.site.id}/copies`).set(s.H).send({ name: 'x' })).status).toBe(404);
    expect((await s.copy(s.site.id, ' ')).status).toBe(422);
    await db.Website.bulkCreate(
      Array.from({ length: MAX_SITES - 1 }, (_, i) => ({ workspaceId: s.workspace.id, name: 'x', subdomain: `full-${s.workspace.id.slice(0, 8)}-${i}` }))
    );
    const refused = await s.copy(s.site.id, 'one more');
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('STORE_COPIES_LIMIT');
  });
});
