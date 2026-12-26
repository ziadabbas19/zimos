'use strict';

// The tables a member puts on the dashboard's Home page, per member and store
// (dashboard/homePanels.js, memberships.home_panels). Migration 765.

const { app, request, registerAndActivate, createWorkspace, addMemberWithRole } = require('../helpers/factories');

const bearer = (account) => ({ Authorization: `Bearer ${account.accessToken}` });

describe("the Home page's tables", () => {
  let owner;
  let url;
  let workspace;
  beforeEach(async () => {
    owner = await registerAndActivate();
    workspace = await createWorkspace(owner.accessToken);
    url = `/api/v1/workspaces/${workspace.id}/home-panels`;
  });

  it('starts on the default ones, keeps the order chosen, hands it to the bootstrap, and resets', async () => {
    const first = await request(app).get(url).set(bearer(owner));
    expect(first.status).toBe(200);
    expect(first.body.homePanels).toMatchObject({
      customized: false,
      shortcuts: ['recent_orders', 'top_products', 'sources', 'governorates'],
      max: 8,
    });

    const saved = await request(app).put(url).set(bearer(owner)).send({ shortcuts: ['lost_orders', 'recent_orders'] });
    expect(saved.body.homePanels).toMatchObject({ customized: true, shortcuts: ['lost_orders', 'recent_orders'] });
    const boot = await request(app).get(`/api/v1/workspaces/${workspace.id}/bootstrap`).set(bearer(owner));
    expect(boot.body.bootstrap.homePanels.shortcuts).toEqual(['lost_orders', 'recent_orders']);

    // Every one taken off is a choice too, not the default again.
    const none = await request(app).put(url).set(bearer(owner)).send({ shortcuts: [] });
    expect(none.body.homePanels).toMatchObject({ customized: true, shortcuts: [] });

    const reset = await request(app).delete(url).set(bearer(owner));
    expect(reset.body.homePanels).toMatchObject({ customized: false, shortcuts: first.body.homePanels.shortcuts });
  });

  it('refuses a table it does not know, and the same one twice', async () => {
    for (const shortcuts of [['nope'], ['sources', 'sources']]) {
      const refused = await request(app).put(url).set(bearer(owner)).send({ shortcuts });
      expect(refused.status).toBe(422);
    }
  });

  it("refuses a table the member's role cannot read, and leaves the owner's alone", async () => {
    const editor = await addMemberWithRole(owner.accessToken, workspace.id, 'editor');
    const first = await request(app).get(url).set(bearer(editor));
    expect(first.body.homePanels.available).not.toContain('recent_orders');
    const refused = await request(app).put(url).set(bearer(editor)).send({ shortcuts: ['recent_orders'] });
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe('HOME_PANEL_NOT_ALLOWED');
    const team = await request(app).get(`/api/v1/workspaces/${workspace.id}/members`).set(bearer(owner));
    expect(JSON.stringify(team.body)).not.toContain('homePanels');
  });
});
