'use strict';

// The merchant's own HTML and CSS behind an html_block element (modules/customCode/htmlBlocks.js, STORE_FEATURES html_blocks).

const { app, request, setupWorkspaceWithProduct } = require('../helpers/factories');
const db = require('../../src/db/models');
const env = require('../../src/config/env');
const { MAX_PER_STORE } = require('../../src/modules/customCode/htmlBlocks');
const { STORE_ENTITIES } = require('../../src/modules/storefront/storefrontCache');

afterEach(() => {
  env.storeFeatures.length = 0;
});

const BLOCK = 'promo2026box';

describe('HTML blocks', () => {
  it('off: no routes', async () => {
    const { auth, workspace } = await setupWorkspaceWithProduct();
    const res = await request(app).get(`/api/v1/workspaces/${workspace.id}/html-blocks/${BLOCK}`).set('Authorization', `Bearer ${auth.accessToken}`);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('FEATURE_UNAVAILABLE');
    expect((await request(app).get(`/api/v1/store/${workspace.id}/html-blocks/${BLOCK}`)).status).toBe(404);
  });

  it('on: a new block reads empty, a save is live on the store and logged by its sizes only', async () => {
    env.storeFeatures.push('html_blocks');
    const { auth, workspace } = await setupWorkspaceWithProduct();
    const H = { Authorization: `Bearer ${auth.accessToken}` };
    const base = `/api/v1/workspaces/${workspace.id}/html-blocks`;
    const shop = `/api/v1/store/${workspace.id}/html-blocks/${BLOCK}`;

    const fresh = await request(app).get(`${base}/${BLOCK}`).set(H);
    expect(fresh.status).toBe(200);
    expect(fresh.body.block).toEqual({ blockId: BLOCK, html: '', css: '', updatedAt: null });
    expect((await request(app).get(shop)).status).toBe(404);

    expect((await request(app).put(`${base}/Not-A-Block!`).set(H).send({ html: '<p>x</p>' })).status).toBe(422);
    expect((await request(app).put(`${base}/${BLOCK}`).set(H).send({ html: 'x'.repeat(100001) })).status).toBe(422);

    const html = '<div class="promo-box"><h2>خصم 30%</h2></div>';
    const css = '.promo-box{background:#007E60}';
    const saved = await request(app).put(`${base}/${BLOCK}`).set(H).send({ html, css });
    expect(saved.status).toBe(200);
    expect(saved.body.block).toMatchObject({ blockId: BLOCK, html, css });

    const live = await request(app).get(shop);
    expect(live.status).toBe(200);
    expect(live.body.block).toEqual({ blockId: BLOCK, html, css });

    // A second save changes the same row.
    await request(app).put(`${base}/${BLOCK}`).set(H).send({ html: '<p>تاني</p>', css: '' });
    expect(await db.HtmlBlock.count({ where: { workspaceId: workspace.id } })).toBe(1);
    expect((await request(app).get(shop)).body.block.html).toBe('<p>تاني</p>');

    const logged = await db.AuditLog.findAll({ where: { workspaceId: workspace.id, action: 'website.html_block_update' }, order: [['createdAt', 'ASC']] });
    expect(logged).toHaveLength(2);
    expect(logged[0].afterState).toEqual({ blockId: BLOCK, html: html.length, css: css.length });
    expect(JSON.stringify(logged.map((l) => [l.beforeState, l.afterState]))).not.toContain('promo-box');
  });

  it('a store keeps so many blocks: past that a new one is refused, the ones it has still save', async () => {
    env.storeFeatures.push('html_blocks');
    const { auth, workspace } = await setupWorkspaceWithProduct();
    const H = { Authorization: `Bearer ${auth.accessToken}` };
    const base = `/api/v1/workspaces/${workspace.id}/html-blocks`;
    await db.HtmlBlock.bulkCreate(Array.from({ length: MAX_PER_STORE }, (_, i) => ({ workspaceId: workspace.id, blockId: `block${String(i).padStart(4, '0')}`, html: 'x' })));
    expect((await request(app).put(`${base}/${BLOCK}`).set(H).send({ html: '<p>one more</p>' })).status).toBe(422);
    expect((await request(app).put(`${base}/block0000`).set(H).send({ html: '<p>changed</p>' })).status).toBe(200);
  });

  it('a save drops the pages the store has cached', () => {
    expect(STORE_ENTITIES.has('HtmlBlock')).toBe(true);
  });

  it("a block is the store's own: another store reads nothing", async () => {
    env.storeFeatures.push('html_blocks');
    const one = await setupWorkspaceWithProduct();
    const two = await setupWorkspaceWithProduct();
    await request(app).put(`/api/v1/workspaces/${one.workspace.id}/html-blocks/${BLOCK}`).set('Authorization', `Bearer ${one.auth.accessToken}`).send({ html: '<p>one</p>' });
    expect((await request(app).get(`/api/v1/store/${two.workspace.id}/html-blocks/${BLOCK}`)).status).toBe(404);
    const other = await request(app).get(`/api/v1/workspaces/${two.workspace.id}/html-blocks/${BLOCK}`).set('Authorization', `Bearer ${two.auth.accessToken}`);
    expect(other.body.block.html).toBe('');
  });
});
