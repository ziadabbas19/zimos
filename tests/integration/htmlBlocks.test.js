'use strict';

// The merchant's own HTML and CSS behind an html_block element (modules/customCode/htmlBlocks.js, STORE_FEATURES html_blocks).

const { app, request, setupWorkspaceWithProduct } = require('../helpers/factories');
const db = require('../../src/db/models');
const env = require('../../src/config/env');
const { MAX_PER_STORE } = require('../../src/modules/customCode/htmlBlocks');
const { STORE_ENTITIES } = require('../../src/modules/storefront/storefrontCache');
const { issueStorePreviewToken } = require('../../src/core/security/storePreview');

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

  it('on: a new block reads empty, a save is a draft no shopper sees, and is not logged', async () => {
    env.storeFeatures.push('html_blocks');
    const { auth, workspace } = await setupWorkspaceWithProduct();
    const H = { Authorization: `Bearer ${auth.accessToken}` };
    const base = `/api/v1/workspaces/${workspace.id}/html-blocks`;
    const shop = `/api/v1/store/${workspace.id}/html-blocks/${BLOCK}`;

    const fresh = await request(app).get(`${base}/${BLOCK}`).set(H);
    expect(fresh.status).toBe(200);
    expect(fresh.body.block).toEqual({ blockId: BLOCK, html: '', css: '', updatedAt: null, live: false, version: expect.stringMatching(/^[0-9a-f]{16}$/) });
    expect((await request(app).get(shop)).status).toBe(404);

    expect((await request(app).put(`${base}/Not-A-Block!`).set(H).send({ html: '<p>x</p>' })).status).toBe(422);
    expect((await request(app).put(`${base}/${BLOCK}`).set(H).send({ html: 'x'.repeat(100001) })).status).toBe(422);

    const html = '<div class="promo-box"><h2>خصم 30%</h2></div>';
    const css = '.promo-box{background:#007E60}';
    const saved = await request(app).put(`${base}/${BLOCK}`).set(H).send({ html, css });
    expect(saved.status).toBe(200);
    expect(saved.body.block).toMatchObject({ blockId: BLOCK, html, css, live: false });

    // Not published: a shopper reads nothing, the editor's preview reads the draft.
    expect((await request(app).get(shop)).status).toBe(404);
    expect((await request(app).get(`${shop}?draft=1`)).status).toBe(404);
    const preview = await request(app).get(`${shop}?draft=1`).set('X-Store-Preview', issueStorePreviewToken(workspace.id).token);
    expect(preview.status).toBe(200);
    expect(preview.body.block).toEqual({ blockId: BLOCK, html, css });

    await request(app).put(`${base}/${BLOCK}`).set(H).send({ html: '<p>تاني</p>', css: '' });
    expect(await db.HtmlBlock.count({ where: { workspaceId: workspace.id } })).toBe(1);
    expect(await db.AuditLog.count({ where: { workspaceId: workspace.id, action: 'website.html_block_update' } })).toBe(0);
  });

  it('code changed since it was read is not written over, unless the save names no version', async () => {
    env.storeFeatures.push('html_blocks');
    const { auth, workspace } = await setupWorkspaceWithProduct();
    const url = `/api/v1/workspaces/${workspace.id}/html-blocks/${BLOCK}`;
    const H = { Authorization: `Bearer ${auth.accessToken}` };
    const put = (body) => request(app).put(url).set(H).send(body);
    const read = (await request(app).get(url).set(H)).body.block.version;
    const first = await put({ html: '<p>one</p>', version: read });
    expect(first.status).toBe(200);
    const late = await put({ html: '<p>two</p>', version: read });
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('HTML_BLOCK_CHANGED');
    expect((await request(app).get(url).set(H)).body.block.html).toBe('<p>one</p>');
    // The same code again takes nothing away; a save over what is there now goes in.
    expect((await put({ html: '<p>one</p>', version: read })).status).toBe(200);
    expect((await put({ html: '<p>two</p>', version: first.body.block.version })).status).toBe(200);
    expect((await put({ html: '<p>three</p>' })).status).toBe(200);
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

  it('a change to a block drops the pages the store has cached', () => {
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

  // A page with one "HTML code" section; `extra` more props on it (a copy's copyOf).
  const pageWith = (blockId, extra = {}) => ({
    version: 1,
    sections: [
      {
        id: 's1',
        type: 'section',
        settings: {},
        rows: [{ id: 'r1', type: 'row', settings: {}, columns: [{ id: 'c1', type: 'column', span: 12, settings: {}, elements: [{ id: 'e1', type: 'html_block', props: { blockId, ...extra } }] }] }],
      },
    ],
  });

  async function site() {
    env.storeFeatures.push('html_blocks');
    const { auth, workspace } = await setupWorkspaceWithProduct();
    const H = { Authorization: `Bearer ${auth.accessToken}` };
    const ws = `/api/v1/workspaces/${workspace.id}`;
    const website = (await request(app).post(`${ws}/websites`).set(H).send({ name: 'Shop' })).body.website;
    const sitePath = `${ws}/websites/${website.id}`;
    return {
      workspace,
      H,
      save: (blockId, html) => request(app).put(`${ws}/html-blocks/${blockId}`).set(H).send({ html, css: '' }),
      read: (blockId, from) => request(app).get(`${ws}/html-blocks/${blockId}${from ? `?from=${from}` : ''}`).set(H),
      page: (draftData) => request(app).post(`${sitePath}/pages`).set(H).send({ path: '/', title: 'Home', draftData }),
      patch: (pageId, draftData) => request(app).patch(`${sitePath}/pages/${pageId}`).set(H).send({ draftData }),
      publish: () => request(app).post(`${sitePath}/publish`).set(H).send({}),
      rollback: (revId) => request(app).post(`${sitePath}/revisions/${revId}/rollback`).set(H).send({}),
      live: async () => {
        const res = await request(app).get(`/api/v1/store/${workspace.id}/pages`);
        const props = res.body.page.tree.sections[0].rows[0].columns[0].elements[0].props;
        const block = await request(app).get(`/api/v1/store/${workspace.id}/html-blocks/${props.blockId}${props.version ? `?v=${props.version}` : ''}`);
        return block.status === 200 ? block.body.block.html : null;
      },
    };
  }

  it('the code goes live with Publish, and going back to a revision brings its code back', async () => {
    const s = await site();
    await s.save(BLOCK, '<p>one</p>');
    await s.page(pageWith(BLOCK));
    const first = (await s.publish()).body.revision;
    expect(await s.live()).toBe('<p>one</p>');
    expect((await s.read(BLOCK)).body.block.live).toBe(true);

    // Edited, not published: shoppers still see the first.
    await s.save(BLOCK, '<p>two</p>');
    expect(await s.live()).toBe('<p>one</p>');
    expect((await s.read(BLOCK)).body.block.live).toBe(false);

    await s.publish();
    expect(await s.live()).toBe('<p>two</p>');

    await s.rollback(first.id);
    expect(await s.live()).toBe('<p>one</p>');
    // The draft is left as it was, as a page's draft is.
    expect((await s.read(BLOCK)).body.block.html).toBe('<p>two</p>');
    expect(await db.HtmlBlockVersion.count({ where: { workspaceId: s.workspace.id } })).toBe(2);
  });

  it('a copied section gets its own code when its page is saved: editing one leaves the other', async () => {
    const s = await site();
    await s.save(BLOCK, '<p>original</p>');
    const page = (await s.page(pageWith(BLOCK))).body.page;

    // Before the page is saved, the copy reads the code it was copied from.
    expect((await s.read('copyof2026box', BLOCK)).body.block.html).toBe('<p>original</p>');

    const both = pageWith(BLOCK);
    both.sections.push({ ...pageWith('copyof2026box', { copyOf: BLOCK }).sections[0], id: 's2' });
    expect((await s.patch(page.id, both)).status).toBe(200);
    expect((await s.read('copyof2026box')).body.block.html).toBe('<p>original</p>');

    await s.save('copyof2026box', '<p>the copy</p>');
    expect((await s.read(BLOCK)).body.block.html).toBe('<p>original</p>');
  });

  it("a block no page names is removed at the next publish, a day after its last edit; its published versions stay", async () => {
    const s = await site();
    await s.save(BLOCK, '<p>kept</p>');
    await s.save('gone2026block', '<p>gone</p>');
    await s.save('fresh2026block', '<p>just typed</p>');
    await s.page(pageWith(BLOCK));
    await db.sequelize.query("UPDATE html_blocks SET updated_at = NOW() - INTERVAL '2 days' WHERE workspace_id = :ws AND block_id IN ('gone2026block', :keep)", { replacements: { ws: s.workspace.id, keep: BLOCK } });
    await s.publish();
    const left = (await db.HtmlBlock.findAll({ where: { workspaceId: s.workspace.id } })).map((b) => b.blockId).sort();
    expect(left).toEqual(['fresh2026block', BLOCK].sort());
    expect(await db.HtmlBlockVersion.count({ where: { workspaceId: s.workspace.id, blockId: BLOCK } })).toBe(1);
  });

  it('a section deleted, published without and brought back by an undo still has its code', async () => {
    const s = await site();
    await s.save(BLOCK, '<p>live once</p>');
    const page = (await s.page(pageWith(BLOCK))).body.page;
    await s.publish();
    await s.save(BLOCK, '<p>never live</p>');
    await s.save('other2026block', '<p>other</p>');
    await s.patch(page.id, pageWith('other2026block'));
    await db.sequelize.query("UPDATE html_blocks SET updated_at = NOW() - INTERVAL '2 days' WHERE workspace_id = :ws", { replacements: { ws: s.workspace.id } });
    await s.publish();
    expect(await db.HtmlBlock.count({ where: { workspaceId: s.workspace.id, blockId: BLOCK } })).toBe(0);

    await s.patch(page.id, pageWith(BLOCK));
    expect((await s.read(BLOCK)).body.block).toMatchObject({ html: '<p>never live</p>', live: false });
    await s.publish();
    expect(await s.live()).toBe('<p>never live</p>');
    // Typed in again, it is a block like any other.
    await s.save(BLOCK, '<p>again</p>');
    expect((await s.read(BLOCK)).body.block.html).toBe('<p>again</p>');
  });

  it('a new page made from another has code of its own', async () => {
    const s = await site();
    await s.save(BLOCK, '<p>one</p>');
    await s.page(pageWith(BLOCK));
    await request(app)
      .post(`/api/v1/workspaces/${s.workspace.id}/websites/${(await db.Website.findOne({ where: { workspaceId: s.workspace.id } })).id}/pages`)
      .set(s.H)
      .send({ path: '/copy', title: 'Copy', draftData: pageWith('copy2026block', { copyOf: BLOCK }) });
    await s.save(BLOCK, '<p>two</p>');
    expect((await s.read('copy2026block')).body.block.html).toBe('<p>one</p>');
  });

  describe('in a funnel', () => {
    async function funnel(s) {
      const base = `/api/v1/workspaces/${s.workspace.id}`;
      const row = (await request(app).post(`${base}/funnels`).set(s.H).send({ name: 'Funnel' })).body.funnel;
      const url = `${base}/funnels/${row.id}`;
      await request(app).post(`${url}/steps`).set(s.H).send({ key: 'landing', stepType: 'landing', name: 'L', builderData: pageWith(BLOCK) });
      return { base, id: row.id, url, publish: () => request(app).post(`${url}/publish`).set(s.H).send({}) };
    }

    it("a split test's page shows its code, as it was when the test was saved, and keeps it", async () => {
      const s = await site();
      await s.save(BLOCK, '<p>original</p>');
      await s.save('testb2026box', '<p>version B</p>');
      const f = await funnel(s);
      expect((await f.publish()).status).toBe(201);
      const started = await request(app)
        .post(`${f.base}/experiments`)
        .set(s.H)
        .send({ funnelId: f.id, stepKey: 'landing', name: 'Test', variants: [{ key: 'A', weight: 0 }, { key: 'B', weight: 100, builderData: pageWith('testb2026box') }] });
      expect(started.status).toBe(201);

      const seen = async () => {
        const { step } = (await request(app).post(`/api/v1/store/${s.workspace.id}/funnels/${f.id}/sessions`).send({ visitorId: 'v1' })).body;
        const { props } = step.tree.sections[0].rows[0].columns[0].elements[0];
        const res = await request(app).get(`/api/v1/store/${s.workspace.id}/html-blocks/${props.blockId}?v=${props.version}`);
        return res.status === 200 ? res.body.block.html : null;
      };
      expect(await seen()).toBe('<p>version B</p>');

      // Edited since: it goes live with the funnel's next publish, however old the block is.
      await s.save('testb2026box', '<p>version B again</p>');
      expect(await seen()).toBe('<p>version B</p>');
      await db.sequelize.query("UPDATE html_blocks SET updated_at = NOW() - INTERVAL '2 days' WHERE workspace_id = :ws", { replacements: { ws: s.workspace.id } });
      expect((await f.publish()).status).toBe(201);
      expect(await seen()).toBe('<p>version B again</p>');
      expect(await db.HtmlBlock.count({ where: { workspaceId: s.workspace.id, blockId: 'testb2026box' } })).toBe(1);
    });

    it('imported by its code: an own block, with the code only in the store that wrote it', async () => {
      const s = await site();
      await s.save(BLOCK, '<p>mine</p>');
      const f = await funnel(s);
      const { shareCode } = (await request(app).post(`${f.url}/share`).set(s.H).send({})).body;
      expect(shareCode).toBeTruthy();
      const other = await site();
      const importedInto = async (store) => {
        const res = await request(app).post(`/api/v1/workspaces/${store.workspace.id}/funnels/import`).set(store.H).send({ shareCode });
        expect(res.status).toBe(201);
        const step = await db.FunnelStep.findOne({ where: { funnelId: res.body.funnel.id } });
        const { blockId } = step.builderData.sections[0].rows[0].columns[0].elements[0].props;
        expect(blockId).not.toBe(BLOCK);
        return (await store.read(blockId, BLOCK)).body.block.html;
      };
      expect(await importedInto(s)).toBe('<p>mine</p>');
      expect(await importedInto(other)).toBe('');
    });
  });
});
