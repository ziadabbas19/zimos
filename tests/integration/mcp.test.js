'use strict';

// AI assistants over the Model Context Protocol (modules/mcp, MCP_ENABLED):
// how one is connected, which tools it gets, and what those do to the store.

const crypto = require('crypto');
const { app, request, setupWorkspaceWithProduct, addMemberWithRole } = require('../helpers/factories');
const db = require('../../src/db/models');
const env = require('../../src/config/env');
const { ASSISTANT_SCOPES, MAX_ASSISTANTS } = require('../../src/modules/mcp/mcpAccess');
const reports = require('../../src/modules/mcp/tools/reports');

const bearer = (t) => ({ Authorization: `Bearer ${t}` });
const MCP = '/api/v1/mcp';

beforeEach(() => {
  env.mcp.enabled = true;
  reports.forget();
});
afterEach(() => {
  env.mcp.enabled = false;
});

async function mintKey(token, workspaceId, scopes = ['mcp', ...ASSISTANT_SCOPES]) {
  const res = await request(app).post(`/api/v1/workspaces/${workspaceId}/api-keys`).set(bearer(token)).send({ name: 'Claude', scopes });
  if (res.status !== 201) throw new Error(`mintKey failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.secret;
}

const rpc = (secret, method, params, id = 1) => request(app).post(MCP).set(bearer(secret)).set('Accept', 'application/json, text/event-stream').send({ jsonrpc: '2.0', id, method, params });

/** Calls a tool; the answer as the assistant reads it. */
async function call(secret, name, args = {}) {
  const res = await rpc(secret, 'tools/call', { name, arguments: args });
  expect(res.status).toBe(200);
  if (res.body.error) return { refused: res.body.error };
  return { failed: Boolean(res.body.result.isError), value: JSON.parse(res.body.result.content[0].text) };
}

async function connected(scopes) {
  const setup = await setupWorkspaceWithProduct();
  return { ...setup, secret: await mintKey(setup.auth.accessToken, setup.workspace.id, scopes) };
}

const tree = (text) => ({
  version: 1,
  sections: [{ id: 's1', type: 'section', rows: [{ id: 'r1', type: 'row', columns: [{ id: 'c1', type: 'column', span: 12, elements: [{ id: 'e1', type: 'heading', props: { text } }] }] }] }],
});

async function withWebsite({ auth, workspace }) {
  const base = `/api/v1/workspaces/${workspace.id}/websites`;
  const site = await request(app).post(base).set(bearer(auth.accessToken)).send({ name: 'Main', subdomain: `s${crypto.randomBytes(5).toString('hex')}` });
  if (site.status !== 201) throw new Error(JSON.stringify(site.body));
  const websiteId = site.body.website.id;
  let home = await db.WebsitePage.findOne({ where: { websiteId, path: '/' } });
  if (!home) {
    const page = await request(app).post(`${base}/${websiteId}/pages`).set(bearer(auth.accessToken)).send({ path: '/', title: 'Home', pageType: 'home', draftData: tree('Hello') });
    if (page.status !== 201) throw new Error(JSON.stringify(page.body));
    home = await db.WebsitePage.findByPk(page.body.page.id);
  } else {
    await home.update({ draftData: tree('Hello') });
  }
  return { websiteId, homeId: home.id };
}

describe('the server', () => {
  it('off: nothing answers', async () => {
    env.mcp.enabled = false;
    expect((await request(app).post(MCP).send({})).status).toBe(404);
    expect((await request(app).get('/.well-known/oauth-authorization-server')).status).toBe(404);
    expect((await request(app).post(`${MCP}/oauth/register`).send({})).status).toBe(404);
  });

  it('its key opens no other door: the public API would show the customers', async () => {
    const { secret } = await connected();
    const res = await request(app).get('/api/v1/public/orders').set(bearer(secret));
    expect(res.status).toBe(403);
  });

  it('says hello, lists the tools with their schemas, and answers what it does not know', async () => {
    const { secret } = await connected();
    const hello = await rpc(secret, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } });
    expect(hello.body.result).toMatchObject({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'zimos' } });
    expect((await rpc(secret, 'initialize', { protocolVersion: '1999-01-01' })).body.result.protocolVersion).toBe('2025-11-25');

    const note = await request(app).post(MCP).set(bearer(secret)).send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(note.status).toBe(202);
    expect(note.text).toBe('');

    const { tools } = (await rpc(secret, 'tools/list')).body.result;
    expect(tools).toHaveLength(22);
    for (const tool of tools) {
      expect(tool.inputSchema.type).toBe('object');
      expect(tool.description.length).toBeGreaterThan(20);
    }
    expect(tools.find((t) => t.name === 'publish_store').annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });

    expect((await rpc(secret, 'ping')).body.result).toEqual({});
    expect((await rpc(secret, 'nope')).body.error.code).toBe(-32601);
    expect((await call(secret, 'nope')).refused.code).toBe(-32602);
    expect((await request(app).post(MCP).set(bearer(secret)).send([{ jsonrpc: '2.0', id: 1, method: 'ping' }])).status).toBe(400);
    expect((await request(app).get(MCP)).status).toBe(405);
  });

  it('takes only a key made for an assistant, and says where to get one', async () => {
    const { auth, workspace } = await setupWorkspaceWithProduct();
    const none = await request(app).post(MCP).send({ jsonrpc: '2.0', id: 1, method: 'ping' });
    expect(none.status).toBe(401);
    expect(none.headers['www-authenticate']).toContain('/.well-known/oauth-protected-resource/api/v1/mcp');
    const till = await mintKey(auth.accessToken, workspace.id, ['products:read', 'orders:read']);
    expect((await rpc(till, 'ping')).status).toBe(403);
  });

  it('gives a connection the tools of its scopes, within its creator\'s role', async () => {
    const { auth, workspace, secret } = await connected(['mcp', 'products:read']);
    const names = async (s) => (await rpc(s, 'tools/list')).body.result.tools.map((t) => t.name);
    expect(await names(secret)).toEqual(['get_store', 'list_products', 'get_product']);
    expect((await call(secret, 'create_product', { name: 'x', price: 1 })).refused).toBeTruthy();
    expect(await db.Product.count({ where: { workspaceId: workspace.id } })).toBe(1);

    // A role that cannot publish makes a key that cannot either, whatever its scopes.
    const all = await mintKey(auth.accessToken, workspace.id);
    const row = await db.ApiKey.findOne({ where: { workspaceId: workspace.id }, order: [['createdAt', 'DESC']] });
    const member = await addMemberWithRole(auth.accessToken, workspace.id, 'order_operator');
    const user = member.user || member;
    await row.update({ createdByUserId: user.id });
    const left = await names(all);
    expect(left).not.toContain('publish_store');
    expect(left).not.toContain('create_product');
  });
});

describe('products', () => {
  it('adds a draft in the main currency unit, then changes its price and stock', async () => {
    const { workspace, secret } = await connected();
    const made = await call(secret, 'create_product', { name: 'تيشيرت', price: 150.5, compareAtPrice: 200, stock: 7, sku: 'MCP-1' });
    expect(made.value.product).toMatchObject({ name: 'تيشيرت', status: 'draft', price: 150.5, stock: 7 });
    const variant = await db.ProductVariant.findOne({ where: { productId: made.value.product.productId } });
    expect(Number(variant.priceAmount)).toBe(15050);

    const changed = await call(secret, 'update_variant', { variantId: variant.id, price: 120, compareAtPrice: null, stock: 3 });
    expect(changed.value.variant).toMatchObject({ price: 120, compareAtPrice: null, stock: 3 });
    // Orders hold two: what is left is not what is on the shelf, and the shelf is what is written.
    await variant.reload();
    await variant.update({ reservedStock: 2 });
    const read = await call(secret, 'get_product', { productId: made.value.product.productId });
    expect(read.value.product.variants[0]).toMatchObject({ stock: 1, onShelf: 3, reserved: 2 });
    expect(read.value.product).toMatchObject({ stock: 1, onShelf: 3, reserved: 2 });
    const same = await call(secret, 'update_variant', { variantId: variant.id, stock: read.value.product.variants[0].onShelf });
    expect(same.value.variant).toMatchObject({ stock: 1, onShelf: 3 });
    await variant.update({ reservedStock: 0 });
    expect(await db.AuditLog.count({ where: { workspaceId: workspace.id, action: 'inventory.adjust', entityId: variant.id } })).toBe(1);

    const live = await call(secret, 'update_product', { productId: made.value.product.productId, status: 'active' });
    expect(live.value.product.status).toBe('active');
    const listed = await call(secret, 'list_products', { search: 'تيشيرت' });
    expect(listed.value.products).toHaveLength(1);
  });

  it('keeps a video a video when the pictures change places, and gives back what was lost before', async () => {
    const { workspace, secret } = await connected();
    const product = await db.Product.findOne({ where: { workspaceId: workspace.id } });
    // Under /xs/ a picture is Zimos's own, so nothing is fetched to be copied. A video never is.
    const picture = { url: 'https://cdn.example.com/xs/01/a.jpg', path: '/a.jpg', size: 10, mimeType: 'image/jpeg' };
    const video = { url: 'https://www.instagram.com/reel/Abc123/embed/', path: '', size: 0, mimeType: 'video/embed', posterUrl: 'https://cdn.example.com/cover.jpg' };
    await product.update({ media: [picture, video] });

    const added = 'https://cdn.example.com/xs/01/new.jpg';
    await call(secret, 'update_product', { productId: product.id, imageUrls: [video.url, added, picture.url] });
    expect((await product.reload()).media).toEqual([video, { url: added }, picture]);

    // As it was saved before: the addresses alone. Migration 774 reads the rest from the audit log.
    await product.update({ media: [{ url: picture.url }, { url: added }, { url: video.url }] });
    const { up } = require('../../src/db/migrations/774-product-media-details');
    await up(db.sequelize.getQueryInterface());
    await up(db.sequelize.getQueryInterface());
    expect((await product.reload()).media).toEqual([picture, { url: added }, video]);
  });

  it('adds sizes in one call, and refuses a half-described one before writing anything', async () => {
    const { workspace, secret } = await connected();
    const base = { name: 'Hoodie', price: 500, status: 'active', optionNames: ['Size', 'Colour'] };
    const bad = await call(secret, 'create_product', { ...base, variants: [{ options: { Size: 'M' } }] });
    expect(bad.failed).toBe(true);
    const twice = await call(secret, 'create_product', { ...base, variants: [{ options: { Size: 'M', Colour: 'Red' } }, { options: { Size: 'M', Colour: 'Red' } }] });
    expect(twice.failed).toBe(true);
    const stranger = await call(secret, 'create_product', { name: 'x', price: 1, collectionIds: [crypto.randomUUID()] });
    expect(stranger.failed).toBe(true);
    expect(await db.Product.count({ where: { workspaceId: workspace.id } })).toBe(1);

    const collection = (await call(secret, 'create_collection', { name: 'Winter' })).value.collection;
    const made = await call(secret, 'create_product', {
      ...base,
      collectionIds: [collection.collectionId],
      variants: [{ options: { Size: 'M', Colour: 'Red' }, stock: 4 }, { options: { Size: 'L', Colour: 'Red' }, price: 550, stock: 2 }],
    });
    expect(made.failed).toBe(false);
    expect(made.value.product).toMatchObject({ status: 'active', stock: 6, price: 500, highestPrice: 550 });
    expect(made.value.product.variants).toHaveLength(2);
    expect(made.value.product.collections).toEqual([{ collectionId: collection.collectionId, name: 'Winter' }]);
  });

  it('never reaches another store', async () => {
    const mine = await connected();
    const other = await setupWorkspaceWithProduct();
    const theirs = await db.Product.findOne({ where: { workspaceId: other.workspace.id } });
    const read = await call(mine.secret, 'get_product', { productId: theirs.id });
    expect(read).toMatchObject({ failed: true, value: { error: 'NOT_FOUND' } });
    expect((await call(mine.secret, 'update_product', { productId: theirs.id, name: 'mine' })).failed).toBe(true);
    const site = await withWebsite(other);
    expect((await call(mine.secret, 'get_page', { pageId: site.homeId })).failed).toBe(true);
    expect((await call(mine.secret, 'update_page_block', { pageId: site.homeId, blockId: 'e1', props: { text: 'x' } })).failed).toBe(true);
  });
});

describe('the store', () => {
  it('edits a page as a draft: a block, a new section, its place', async () => {
    const setup = await connected();
    const { homeId } = await withWebsite(setup);
    const { secret } = setup;
    const edited = await call(secret, 'update_page_block', { pageId: homeId, blockId: 'e1', props: { text: 'خصم الصيف' } });
    expect(edited.value.block.props.text).toBe('خصم الصيف');
    const added = await call(secret, 'add_page_section', { pageId: homeId, blocks: [{ type: 'heading', props: { text: 'Second' } }], position: 'start' });
    // A setting the store reads one value of is not taken by screen: it would be saved and never drawn.
    const byScreen = await call(secret, 'add_page_section', { pageId: homeId, blocks: [{ type: 'xs_banners', props: { layout: { base: 'grid', mobile: 'slider' } } }] });
    expect(byScreen).toMatchObject({ failed: true });
    expect(JSON.stringify(byScreen.value)).toContain('phoneLayout');
    const slider = { type: 'xs_products', props: { layout: { base: 'grid', mobile: 'slider' } } };
    expect((await call(secret, 'create_page', { path: 'by-screen', title: 'By screen', blocks: [slider] })).failed).toBe(true);
    const banners = await call(secret, 'add_page_section', { pageId: homeId, blocks: [{ type: 'xs_banners', props: { columns: { base: 4, mobile: 2 }, phoneLayout: 'slider' } }] });
    expect(banners.failed).toBe(false);
    const bannersId = banners.value.section.sectionId;
    expect((await call(secret, 'remove_page_section', { pageId: homeId, sectionId: bannersId })).failed).toBe(false);
    const sectionId = added.value.section.sectionId;
    let page = (await call(secret, 'get_page', { pageId: homeId })).value;
    expect(page.sections.map((s) => s.sectionId)).toEqual([sectionId, 's1']);
    await call(secret, 'move_page_section', { pageId: homeId, sectionId, afterSectionId: 's1' });
    page = (await call(secret, 'get_page', { pageId: homeId })).value;
    expect(page.sections.map((s) => s.sectionId)).toEqual(['s1', sectionId]);
    await call(secret, 'remove_page_section', { pageId: homeId, sectionId });
    const row = await db.WebsitePage.findByPk(homeId);
    expect(row.draftData.sections).toHaveLength(1);
    expect(row.publishedData).toBeNull();
    expect((await call(secret, 'add_page_section', { pageId: homeId, blocks: [{ type: 'html_block', props: {} }] })).failed).toBe(true);
    expect((await call(secret, 'move_page_section', { pageId: homeId, sectionId: 's1', afterSectionId: 's1' })).failed).toBe(true);
    expect((await db.WebsitePage.findByPk(homeId)).draftData.sections).toHaveLength(1);
  });

  it('keeps every one of the edits sent at once', async () => {
    const setup = await connected();
    const { homeId } = await withWebsite(setup);
    await Promise.all(['a', 'b', 'c', 'd'].map((text) => call(setup.secret, 'add_page_section', { pageId: homeId, blocks: [{ type: 'heading', props: { text } }] })));
    await Promise.all([
      call(setup.secret, 'update_store_look', { primaryColor: '#112233' }),
      call(setup.secret, 'update_store_look', { announcement: { messages: ['شحن مجاني', 'خصم'] } }),
    ]);
    expect((await db.WebsitePage.findByPk(homeId)).draftData.sections).toHaveLength(5);
    const { website } = (await call(setup.secret, 'get_store')).value;
    expect(website.draftLook).toMatchObject({ primaryColor: '#112233', announcement: { enabled: true, messages: ['شحن مجاني', 'خصم'] } });
  });

  it('shoppers see the draft only after publish_store, which takes its own scope', async () => {
    const setup = await connected();
    const { workspace, auth, secret } = setup;
    const { websiteId, homeId } = await withWebsite(setup);
    await db.Workspace.update({ themeSettings: { primaryColor: '#000000', fontFamily: 'inter' } }, { where: { id: workspace.id } });
    await call(secret, 'update_store_look', { primaryColor: '#ABCDEF' });
    expect((await db.Workspace.findByPk(workspace.id)).themeSettings.primaryColor).toBe('#000000');

    const editor = await mintKey(auth.accessToken, workspace.id, ['mcp', 'store:edit']);
    expect((await call(editor, 'publish_store')).refused).toBeTruthy();

    const done = await call(secret, 'publish_store', { note: 'New colour' });
    expect(done.value).toMatchObject({ published: true, version: 1, lookPublished: true });
    expect((await db.Workspace.findByPk(workspace.id)).themeSettings).toMatchObject({ primaryColor: '#ABCDEF', fontFamily: 'inter' });
    expect((await db.Website.findByPk(websiteId)).lookDraft).toBeNull();
    expect((await db.WebsitePage.findByPk(homeId)).publishedData).not.toBeNull();
    const { website } = (await call(secret, 'get_store')).value;
    expect(website).toMatchObject({ published: true, pages: [{ path: '/', live: true, unpublishedChanges: false }] });
  });

  it('a look that is refused keeps the pages from going live too', async () => {
    const setup = await connected();
    const { websiteId, homeId } = await withWebsite(setup);
    const look = { logoUrl: null, themeSettings: { footer: { text: 'x'.repeat(6000) } } };
    await db.Website.update({ lookDraft: { look, base: { logoUrl: '', themeSettings: {} } } }, { where: { id: websiteId } });
    expect((await call(setup.secret, 'publish_store')).failed).toBe(true);
    expect((await db.Website.findByPk(websiteId)).publishedRevisionId).toBeNull();
    expect((await db.WebsitePage.findByPk(homeId)).publishedData).toBeNull();
  });

  it('adds a page', async () => {
    const setup = await connected();
    await withWebsite(setup);
    const made = await call(setup.secret, 'create_page', { path: 'summer-sale', title: 'Summer', blocks: [{ type: 'heading', props: { text: 'Sale' } }] });
    expect(made.value.page.path).toBe('/summer-sale');
    expect((await call(setup.secret, 'create_page', { path: 'summer-sale', title: 'Again' })).failed).toBe(true);
  });
});

describe('the numbers', () => {
  it('reads them in the main unit, and orders without who placed them', async () => {
    const { auth, workspace, variant, secret } = await connected();
    const placed = await request(app)
      .post(`/api/v1/workspaces/${workspace.id}/orders`)
      .set(bearer(auth.accessToken))
      .set('Idempotency-Key', `mcp-${Date.now()}`)
      .send({
        items: [{ variantId: variant.id, quantity: 2 }],
        contact: { fullName: 'Secret Buyer', phone: '01000003333' },
        shippingAddress: { country: 'EG', city: 'Cairo', addressLine: '9 Hidden St' },
        paymentMethod: 'cod',
      });
    expect(placed.status).toBe(201);

    const summary = await call(secret, 'get_sales_summary');
    expect(summary.failed).toBe(false);
    expect(summary.value.metrics.orders.value).toBe(1);
    expect(summary.value.metrics.sales.value).toBe(Number(placed.body.order.totalAmount) / 100);

    const { value } = await call(secret, 'list_orders', { from: new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10) });
    expect(value.orders).toHaveLength(1);
    expect(value.orders[0]).toMatchObject({ orderNumber: placed.body.order.orderNumber, total: Number(placed.body.order.totalAmount) / 100 });
    expect(value.orders[0].items[0].quantity).toBe(2);
    expect(JSON.stringify(value)).not.toMatch(/Secret|0100000|Hidden/);

    expect((await call(secret, 'get_product_report', { limit: 5 })).failed).toBe(false);
    expect((await call(secret, 'get_delivery_report')).failed).toBe(false);
    expect((await call(secret, 'get_sales_summary', { from: '2026-02-31' })).failed).toBe(true);
    expect((await call(secret, 'get_sales_summary', { from: '2026-05-02', to: '2026-05-01' })).failed).toBe(true);
  });
});

describe('connecting with a press', () => {
  const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
  const verifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(verifier).digest('base64url');

  const register = (redirect_uris = [CALLBACK], client_name = 'Claude') => request(app).post(`${MCP}/oauth/register`).send({ client_name, redirect_uris });

  async function allowed({ auth, workspace }, scopes = ['products:read']) {
    const client = (await register()).body;
    const res = await request(app)
      .post(`/api/v1/workspaces/${workspace.id}/mcp/allow`)
      .set(bearer(auth.accessToken))
      .send({ clientId: client.client_id, redirectUri: CALLBACK, codeChallenge, state: 'st&1', scopes });
    expect(res.status).toBe(201);
    const back = new URL(res.body.redirectTo);
    expect(`${back.origin}${back.pathname}`).toBe(CALLBACK);
    expect(back.searchParams.get('state')).toBe('st&1');
    return { clientId: client.client_id, code: back.searchParams.get('code') };
  }
  const trade = ({ clientId, code }, over = {}) =>
    request(app).post(`${MCP}/oauth/token`).type('form').send({ grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: CALLBACK, code_verifier: verifier, ...over });

  it('finds the endpoints from the metadata', async () => {
    const resource = await request(app).get('/.well-known/oauth-protected-resource/api/v1/mcp');
    expect(resource.body.resource).toMatch(/\/api\/v1\/mcp$/);
    const server = await request(app).get('/.well-known/oauth-authorization-server');
    expect(server.body.issuer).toBe(resource.body.authorization_servers[0]);
    expect(server.body.authorization_endpoint).toMatch(/\/connect\/assistant$/);
    expect(server.body.code_challenge_methods_supported).toEqual(['S256']);
  });

  it('trades a code once for a key that shows with the others and dies when revoked', async () => {
    const setup = await setupWorkspaceWithProduct();
    const grant = await allowed(setup);
    const token = await trade(grant);
    expect(token.status).toBe(200);
    expect(token.body).toMatchObject({ token_type: 'Bearer', scope: 'mcp products:read' });
    expect((await trade(grant)).body.error).toBe('invalid_grant');

    expect((await call(token.body.access_token, 'list_products')).value.products).toHaveLength(1);
    const { apiKeys } = (await request(app).get(`/api/v1/workspaces/${setup.workspace.id}/api-keys`).set(bearer(setup.auth.accessToken))).body;
    expect(apiKeys[0]).toMatchObject({ name: 'Claude', scopes: ['mcp', 'products:read'] });
    await request(app).delete(`/api/v1/workspaces/${setup.workspace.id}/api-keys/${apiKeys[0].id}`).set(bearer(setup.auth.accessToken));
    expect((await rpc(token.body.access_token, 'ping')).status).toBe(401);
  });

  it('refuses the wrong verifier, address, client or an old code', async () => {
    const setup = await setupWorkspaceWithProduct();
    for (const over of [{ code_verifier: 'x'.repeat(43) }, { redirect_uri: 'https://evil.example/cb' }, { client_id: 'other' }]) {
      const res = await trade(await allowed(setup), over);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_grant');
    }
    const old = await allowed(setup);
    await db.McpAuthCode.update({ expiresAt: new Date(Date.now() - 1000) }, { where: { workspaceId: setup.workspace.id } });
    expect((await trade(old)).body.error).toBe('invalid_grant');
    expect(await db.ApiKey.count({ where: { workspaceId: setup.workspace.id } })).toBe(0);
  });

  it('registers only safe return addresses, and shows the merchant only a client it signed', async () => {
    for (const uri of ['javascript:alert(1)', 'http://evil.example/cb', 'https://a.example/#x', 'evil://x']) expect((await register([uri])).body.error).toBe('invalid_redirect_uri');
    expect((await register([])).status).toBe(400);
    expect((await register(['http://127.0.0.1/cb'], 'A\u202E<b>\n')).body.client_name).toBe('Ab');

    const { auth, workspace } = await setupWorkspaceWithProduct();
    const { client_id: clientId } = (await register()).body;
    const ask = (query) => request(app).get(`/api/v1/workspaces/${workspace.id}/mcp/client`).set(bearer(auth.accessToken)).query(query);
    expect((await ask({ clientId, redirectUri: CALLBACK })).body.client).toEqual({ name: 'Claude', returnsTo: 'claude.ai', local: false });
    expect((await ask({ clientId, redirectUri: 'https://evil.example/cb' })).status).toBe(422);
    const [payload] = clientId.split('.');
    const forged = Buffer.from(JSON.stringify({ n: 'Claude', r: ['https://evil.example/cb'] })).toString('base64url');
    expect((await ask({ clientId: `${forged}.${clientId.split('.')[1]}`, redirectUri: 'https://evil.example/cb' })).status).toBe(422);
    expect((await ask({ clientId: payload, redirectUri: CALLBACK })).status).toBe(422);
  });

  it('is the owner\'s or manager\'s to allow, and a store has room for so many', async () => {
    const { auth, workspace } = await setupWorkspaceWithProduct();
    const member = await addMemberWithRole(auth.accessToken, workspace.id, 'order_operator');
    expect((await request(app).get(`/api/v1/workspaces/${workspace.id}/mcp`).set(bearer(member.accessToken))).status).toBe(403);
    const info = await request(app).get(`/api/v1/workspaces/${workspace.id}/mcp`).set(bearer(auth.accessToken));
    expect(info.body.url).toMatch(/\/api\/v1\/mcp$/);

    await mintKey(auth.accessToken, workspace.id);
    const row = (await db.ApiKey.findOne({ where: { workspaceId: workspace.id } })).toJSON();
    await db.ApiKey.bulkCreate(
      Array.from({ length: MAX_ASSISTANTS - 1 }, () => {
        const id = crypto.randomUUID();
        return { ...row, id, keyPrefix: `zk_${id.slice(0, 9)}`, secretHash: crypto.createHash('sha256').update(id).digest('hex') };
      })
    );
    const more = await request(app).post(`/api/v1/workspaces/${workspace.id}/api-keys`).set(bearer(auth.accessToken)).send({ name: 'one more', scopes: ['mcp', 'products:read'] });
    expect(more.status).toBe(409);
    expect(more.body.error.code).toBe('ASSISTANT_LIMIT');
    const till = await request(app).post(`/api/v1/workspaces/${workspace.id}/api-keys`).set(bearer(auth.accessToken)).send({ name: 'till', scopes: ['orders:read'] });
    expect(till.status).toBe(201);
  });
});
