'use strict';

// What is saved whole is saved over the copy it was made from (pages/draftVersion.js): a blog
// post, a course's details and outline, a saved section, a split test's versions. A tab left
// open since an older one is refused, and what is stored stays.

const { app, request, setupWorkspaceWithProduct } = require('../helpers/factories');
const db = require('../../src/db/models');
const env = require('../../src/config/env');

afterEach(() => {
  env.storeFeatures.length = 0;
});

async function setup() {
  const { auth, workspace } = await setupWorkspaceWithProduct();
  const H = { Authorization: `Bearer ${auth.accessToken}` };
  const base = `/api/v1/workspaces/${workspace.id}`;
  const send = (method, path, body) => request(app)[method](`${base}${path}`).set(H).send(body);
  return { workspace, get: (path) => request(app).get(`${base}${path}`).set(H), send };
}

const refused = (res) => expect([res.status, res.body.error && res.body.error.code]).toEqual([409, 'CHANGED_ELSEWHERE']);
const section = (text) => ({ id: 's1', type: 'section', rows: [{ id: 'r1', type: 'row', columns: [{ id: 'c1', type: 'column', span: 12, elements: [{ id: 'e1', type: 'text', props: { text } }] }] }] });

describe('a save over an older copy', () => {
  it('a blog post keeps the newer one; the same content again, and a save that names no version, go in', async () => {
    env.storeFeatures.push('blog');
    const { get, send } = await setup();
    const made = (await send('post', '/blog/posts', { title: 'Linen', blocks: [{ type: 'paragraph', text: 'One' }] })).body.post;
    expect(made.version).toMatch(/^[0-9a-f]{16}$/);

    const first = await send('patch', `/blog/posts/${made.id}`, { title: 'Linen two', version: made.version });
    expect(first.status).toBe(200);
    refused(await send('patch', `/blog/posts/${made.id}`, { title: 'Old tab', version: made.version }));
    expect((await get(`/blog/posts/${made.id}`)).body.post).toMatchObject({ title: 'Linen two', version: first.body.post.version });

    expect((await send('patch', `/blog/posts/${made.id}`, { title: 'Linen two', version: made.version })).status).toBe(200);
    expect((await send('patch', `/blog/posts/${made.id}`, { title: 'No version' })).status).toBe(200);
  });

  it("a course's outline keeps the lesson added in another tab, and its details are checked apart from it", async () => {
    const { get, send } = await setup();
    const course = (await send('post', '/courses', { title: 'Sewing' })).body.course;
    const lesson = (title) => ({ title, kind: 'text', body: 'Read' });
    const over = (modules, version) => send('put', `/courses/${course.id}/outline`, { modules, version });

    const saved = await over([{ title: 'Start', lessons: [lesson('One'), lesson('Two')] }], course.outlineVersion);
    expect(saved.status).toBe(200);
    refused(await over([{ title: 'Start', lessons: [lesson('Old tab')] }], course.outlineVersion));
    const now = (await get(`/courses/${course.id}`)).body.course;
    expect(now.modules[0].lessons.map((l) => l.title)).toEqual(['One', 'Two']);
    expect(now.outlineVersion).toBe(saved.body.course.outlineVersion);

    // The outline moved on; the details did not, nor does publishing move them.
    expect(now.version).toBe(course.version);
    expect((await send('patch', `/courses/${course.id}`, { status: 'published' })).body.course.version).toBe(course.version);
    expect((await send('patch', `/courses/${course.id}`, { title: 'Sewing at home', version: course.version })).status).toBe(200);
    refused(await send('patch', `/courses/${course.id}`, { title: 'Old tab', version: course.version }));
    expect((await get(`/courses/${course.id}`)).body.course.title).toBe('Sewing at home');
  });

  it('a saved section keeps the newer content; its name is not checked', async () => {
    const { get, send } = await setup();
    const made = (await send('post', '/saved-sections', { name: 'Banner', section: section('One') })).body.savedSection;
    expect((await send('patch', `/saved-sections/${made.id}`, { section: section('Two'), version: made.version })).status).toBe(200);
    refused(await send('patch', `/saved-sections/${made.id}`, { section: section('Old tab'), version: made.version }));
    expect((await send('patch', `/saved-sections/${made.id}`, { name: 'Top banner', version: made.version })).status).toBe(200);
    const [stored] = (await get('/saved-sections')).body.savedSections;
    expect(stored.name).toBe('Top banner');
    expect(stored.tree.rows[0].columns[0].elements[0].props.text).toBe('Two');
  });

  it("a split test's page keeps the newer one, and pausing it is not a newer version", async () => {
    const { workspace, get, send } = await setup();
    const funnel = await db.Funnel.create({ workspaceId: workspace.id, name: 'Offer', slug: 'offer', status: 'draft' });
    await db.FunnelStep.create({ workspaceId: workspace.id, funnelId: funnel.id, key: 'page', name: 'Page', stepType: 'landing', position: 0, builderData: { version: 1, sections: [] } });
    const variants = (text) => [
      { key: 'A', weight: 50 },
      { key: 'B', weight: 50, builderData: { version: 1, sections: [section(text)] } },
    ];
    const made = (await send('post', '/experiments', { funnelId: funnel.id, stepKey: 'page', name: 'Headline', variants: variants('One') })).body.experiment;

    const paused = await send('patch', `/experiments/${made.id}`, { status: 'paused' });
    expect(paused.body.experiment.version).toBe(made.version);
    expect((await send('patch', `/experiments/${made.id}`, { variants: variants('Two'), version: made.version })).status).toBe(200);
    refused(await send('patch', `/experiments/${made.id}`, { variants: variants('Old tab'), version: made.version }));
    const stored = (await get(`/experiments/${made.id}`)).body.experiment;
    expect(stored.variants[1].builderData.sections[0].rows[0].columns[0].elements[0].props.text).toBe('Two');
  });
});
