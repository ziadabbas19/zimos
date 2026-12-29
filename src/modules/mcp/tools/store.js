'use strict';

const crypto = require('crypto');
const Joi = require('joi');
const db = require('../../../db/models');
const { PERMISSIONS } = require('../../../core/security/permissions');
const { AppError, NotFoundError, ValidationError } = require('../../../core/errors/AppError');
const { requireLive } = require('../../../core/middleware/subscriptionGuard');
const { requireConfirmedAccount } = require('../../../core/middleware/confirmedAccount');
const { zonedParts } = require('../../../core/utils/zonedMonth');
const { accessFor } = require('../../workspaces/workspaceAccessService');
const pagesService = require('../../pages/pagesService');
const { ALLOWED_ELEMENT_TYPES, ELEMENT_PROP_RULES } = require('../../pages/pageTree');
const { screenErrors } = require('../../pages/xsElements');
const { liveLook, withDraft, editLookDraft } = require('../../pages/lookDraft');
const { SAVED_SECTION_LINK_KEY } = require('../../savedSections/savedSectionsService');
const { storeOriginOf } = require('../../domains/primaryHost');
const { uuid, pictureUrl, pass } = require('./shared');

/**
 * The assistant's store tools. Everything it changes waits as a draft, in the
 * same places the website editor keeps one: a page's draft_data and the
 * website's look_draft. Shoppers see it only after publish_store, which needs
 * a scope of its own.
 */

// A whole page's settings are given up to this size; past it, each block's first words.
const MAX_PAGE_CHARS = 60000;
const MAX_BLOCKS = 20;
const DRAFT_NOTE = 'Saved as a draft. Shoppers see it after publish_store.';

// The merchant's own HTML has its own editor and its own table; the tree only names it.
const NOT_FOR_ASSISTANTS = new Set(['html_block']);
const blockTypes = [...ALLOWED_ELEMENT_TYPES].filter((type) => !NOT_FOR_ASSISTANTS.has(type));

const nodeId = () => crypto.randomUUID();
const hex = () => Joi.string().pattern(/^#[0-9a-fA-F]{6}$/);
const block = () =>
  Joi.object({
    type: Joi.string().valid(...blockTypes).required(),
    props: Joi.object().unknown(true).default({}),
  });
const pageRef = { pageId: uuid().required(), websiteId: uuid().description('Only for a store with several websites') };

/** The website the tools work on: the one named, else the published one, else the first. */
async function websiteOf(workspaceId, websiteId) {
  if (websiteId) {
    const named = await db.Website.findOne({ where: { id: websiteId, workspaceId } });
    if (!named) throw new NotFoundError('Website');
    return named;
  }
  const all = await db.Website.findAll({ where: { workspaceId }, order: [['createdAt', 'ASC']], limit: 20 });
  if (all.length === 0) throw new AppError('NO_WEBSITE', 'This store has no website yet. The merchant creates one from the dashboard: Website.', 409);
  return all.find((w) => w.status === 'published') || all[0];
}

/** The website a page is on: the page says it, so the assistant need not. */
async function siteOfPage(workspaceId, pageId) {
  const page = await db.WebsitePage.findOne({ where: { id: pageId, workspaceId }, attributes: ['id', 'websiteId'] });
  if (!page) throw new NotFoundError('Page');
  return page.websiteId;
}

const lookOut = (look) => {
  const bar = (look.themeSettings.header && look.themeSettings.header.announcement) || {};
  const messages = Array.isArray(bar.messages) ? bar.messages : bar.text ? [bar.text] : [];
  return {
    primaryColor: look.themeSettings.primaryColor || null,
    primaryColorDark: look.themeSettings.primaryColorDark || null,
    secondaryColor: look.themeSettings.secondaryColor || null,
    logoUrl: look.logoUrl || null,
    announcement: { enabled: messages.length > 0 && bar.enabled !== false, messages },
  };
};

const blocksOf = (section) =>
  (section.rows || []).flatMap((row) => (row.columns || []).flatMap((column) => column.elements || []));

const isLinked = (section) => Boolean(section.settings && section.settings[SAVED_SECTION_LINK_KEY]);

const sectionOut = (section, brief) => ({
  sectionId: section.id,
  ...(isLinked(section) ? { savedSection: true } : {}),
  blocks: blocksOf(section).map((el) => {
    const props = el.props || {};
    if (!brief) return { blockId: el.id, type: el.type, props };
    const text = JSON.stringify(props);
    return { blockId: el.id, type: el.type, propsStart: text.length > 200 ? `${text.slice(0, 200)}…` : text };
  }),
});

/** Refuses a setting given by screen where the store reads one value: saved, it would quietly draw the default. */
function checkScreens(blocks) {
  const errors = blocks.flatMap((b) => screenErrors(b.type, b.props));
  if (errors.length > 0) throw new ValidationError(errors);
}

function newSection(blocks) {
  checkScreens(blocks);
  return {
    id: nodeId(),
    type: 'section',
    rows: [{ id: nodeId(), type: 'row', columns: [{ id: nodeId(), type: 'column', span: 12, elements: blocks.map((b) => ({ id: nodeId(), type: b.type, props: b.props })) }] }],
  };
}

function indexOfSection(tree, sectionId, field = 'sectionId') {
  const index = tree.sections.findIndex((s) => s.id === sectionId);
  if (index === -1) throw new ValidationError([{ field, message: 'No section with this id on the page: read it again with get_page' }]);
  return index;
}

/** Where a section goes: after the one named, or at either end. */
const placeAfter = (tree, { afterSectionId, position }) =>
  afterSectionId ? indexOfSection(tree, afterSectionId, 'afterSectionId') + 1 : position === 'start' ? 0 : tree.sections.length;

const place = {
  afterSectionId: Joi.string().max(100).description('Put it right after this section'),
  position: Joi.string().valid('start', 'end').default('end').description('Where, when afterSectionId is not given'),
};

async function getStore({ workspaceId }) {
  const workspace = await db.Workspace.findByPk(workspaceId);
  const access = await accessFor(workspaceId);
  const now = zonedParts(new Date(), workspace.timezone || 'UTC');
  const store = {
    name: workspace.name,
    tagline: workspace.tagline || null,
    address: await storeOriginOf(workspace),
    currency: workspace.defaultCurrency,
    timeZone: workspace.timezone,
    today: [now.year, String(now.month).padStart(2, '0'), String(now.day).padStart(2, '0')].join('-'),
    // A draft store is edited freely but cannot publish or sell until it subscribes.
    canPublish: !access.draft,
  };
  const website = await websiteOf(workspaceId).catch((err) => {
    if (err.code === 'NO_WEBSITE') return null;
    throw err;
  });
  if (!website) return { store, website: null };
  // Whether a page has something waiting is compared in Postgres: the pages themselves are not loaded.
  const pages = await db.WebsitePage.findAll({
    where: { workspaceId, websiteId: website.id },
    attributes: ['id', 'path', 'title', [db.sequelize.literal('published_data IS NOT NULL'), 'isLive'], [db.sequelize.literal('draft_data IS DISTINCT FROM published_data'), 'waiting']],
    order: [['path', 'ASC']],
    limit: 200,
    raw: true,
  });
  const live = liveLook(workspace);
  return {
    store,
    website: {
      websiteId: website.id,
      published: website.status === 'published',
      look: lookOut(live),
      ...(website.lookDraft ? { draftLook: lookOut(withDraft(live, website.lookDraft)) } : {}),
      pages: pages.map((p) => ({ pageId: p.id, path: p.path, title: p.title, live: p.isLive, unpublishedChanges: p.waiting })),
    },
  };
}

async function getPage({ workspaceId, args }) {
  const page = await db.WebsitePage.findOne({ where: { id: args.pageId, workspaceId } });
  if (!page) throw new NotFoundError('Page');
  const sections = (page.draftData && page.draftData.sections) || [];
  const wanted = args.sectionId ? sections.filter((s) => s.id === args.sectionId) : sections;
  if (args.sectionId && wanted.length === 0) throw new NotFoundError('Section');
  const whole = wanted.map((s) => sectionOut(s, false));
  const brief = !args.sectionId && JSON.stringify(whole).length > MAX_PAGE_CHARS;
  return {
    page: { pageId: page.id, path: page.path, title: page.title, live: page.publishedData !== null },
    ...(brief ? { note: 'A long page: only the start of each block is shown. Pass sectionId to read one section in full.' } : {}),
    sections: brief ? wanted.map((s) => sectionOut(s, true)) : whole,
  };
}

const editPage = async (workspaceId, args, change, req) => {
  const websiteId = args.websiteId || (await siteOfPage(workspaceId, args.pageId));
  const result = await pagesService.editPageTree(workspaceId, websiteId, args.pageId, change, req);
  return { ...result, note: DRAFT_NOTE };
};

const updateBlock = ({ workspaceId, args, req }) =>
  editPage(workspaceId, args, (tree) => {
    for (const section of tree.sections) {
      const el = blocksOf(section).find((e) => e.id === args.blockId);
      if (!el) continue;
      if (isLinked(section)) {
        throw new AppError('SAVED_SECTION', 'This block is in a saved section shared by several pages: the merchant edits it from the website editor.', 409);
      }
      if (NOT_FOR_ASSISTANTS.has(el.type)) {
        throw new AppError('HTML_BLOCK', 'This block holds the merchant\'s own HTML: it is edited from the website editor.', 409);
      }
      checkScreens([{ type: el.type, props: args.props }]);
      const props = { ...(el.props || {}) };
      for (const [key, value] of Object.entries(args.props)) {
        if (value === null) delete props[key];
        else props[key] = value;
      }
      el.props = props;
      return { block: { blockId: el.id, type: el.type, props } };
    }
    throw new ValidationError([{ field: 'blockId', message: 'No block with this id on the page: read it again with get_page' }]);
  }, req);

const addSection = ({ workspaceId, args, req }) =>
  editPage(workspaceId, args, (tree) => {
    const section = newSection(args.blocks);
    tree.sections.splice(placeAfter(tree, args), 0, section);
    return { section: sectionOut(section, false) };
  }, req);

const moveSection = ({ workspaceId, args, req }) =>
  editPage(workspaceId, args, (tree) => {
    const [section] = tree.sections.splice(indexOfSection(tree, args.sectionId), 1);
    tree.sections.splice(placeAfter(tree, args), 0, section);
    return { order: tree.sections.map((s) => s.id) };
  }, req);

const removeSection = ({ workspaceId, args, req }) =>
  editPage(workspaceId, args, (tree) => {
    tree.sections.splice(indexOfSection(tree, args.sectionId), 1);
    return { removed: args.sectionId };
  }, req);

async function createPage({ workspaceId, args, req }) {
  const website = await websiteOf(workspaceId, args.websiteId);
  const page = await pagesService.createPage(
    workspaceId,
    website.id,
    { path: args.path, title: args.title, pageType: 'custom', draftData: { version: 1, sections: args.blocks.length ? [newSection(args.blocks)] : [] }, showInHeader: args.showInHeader, showInFooter: false },
    req
  );
  return { page: { pageId: page.id, path: page.path, title: page.title }, note: DRAFT_NOTE };
}

async function updateLook({ workspaceId, args, req: _req }) {
  const { websiteId, announcement, logoUrl, ...colors } = args;
  const website = await websiteOf(workspaceId, websiteId);
  const look = await editLookDraft(workspaceId, website.id, (next) => {
    const theme = next.themeSettings;
    Object.assign(theme, colors);
    // Theirs now, not the one a template brought (the dashboard's storeLook.ts).
    if (colors.primaryColor) delete theme.primaryColorSource;
    if (logoUrl !== undefined) next.logoUrl = logoUrl;
    if (announcement) {
      const header = { ...(theme.header || {}) };
      const bar = { ...(header.announcement || {}) };
      if (announcement.messages) {
        delete bar.text;
        delete bar.messages;
        if (announcement.messages.length > 0) bar.text = announcement.messages[0];
        if (announcement.messages.length > 1) bar.messages = announcement.messages;
      }
      const wanted = announcement.enabled !== undefined ? announcement.enabled : announcement.messages ? announcement.messages.length > 0 : bar.enabled !== false;
      bar.enabled = Boolean(wanted && (bar.text || bar.messages));
      header.announcement = bar;
      theme.header = header;
    }
    // The workspace's own cap, said now rather than at the publish (workspaceService.updateWorkspace).
    if (JSON.stringify(theme).length > 5000) throw new ValidationError([{ field: 'announcement', message: 'The look is too large: use shorter lines' }]);
  });
  return { draftLook: lookOut(look), note: DRAFT_NOTE };
}

async function publishStore({ workspaceId, args, req }) {
  await pass(req, requireConfirmedAccount, requireLive);
  const website = await websiteOf(workspaceId, args.websiteId);
  // Pages and look in one step: either may be refused, and then nothing is live.
  const { revision } = await pagesService.publishWebsite(workspaceId, website.id, req.user.id, args.note, req, { withLook: true });
  const look = Boolean(website.lookDraft);
  return { published: true, version: revision.revisionNumber, lookPublished: look, address: await storeOriginOf(await db.Workspace.findByPk(workspaceId)) };
}

const EDIT = { scope: 'store:edit', permission: PERMISSIONS.WEBSITE_EDIT };

module.exports = [
  {
    name: 'get_store',
    title: 'Read the store',
    description: 'Start here. The store\'s name, address, currency and today\'s date in its time zone; and, when the connection may edit the store, its colours, logo, announcement bar and pages, with what still waits to be published.',
    readOnly: true,
    input: Joi.object({}),
    run: async (call) => {
      const all = await getStore(call);
      return call.req.tenant.hasPermission(PERMISSIONS.WEBSITE_EDIT) ? all : { store: all.store };
    },
  },
  {
    ...EDIT,
    name: 'get_page',
    title: 'Read a page',
    description: 'A page of the store as it is being edited: its sections in order and the blocks in each, with their settings (props).',
    readOnly: true,
    input: Joi.object({ pageId: uuid().required(), sectionId: Joi.string().max(100).description('Only this section, in full') }),
    run: getPage,
  },
  {
    ...EDIT,
    name: 'list_block_types',
    title: 'List block types',
    description: 'The kinds of block a page can hold and the settings (props) each is known to take. A page already on the store is the best example of how one is filled: get_page.',
    readOnly: true,
    input: Joi.object({}),
    run: async () => ({ types: blockTypes.map((type) => ({ type, props: Object.keys(ELEMENT_PROP_RULES[type] || {}) })) }),
  },
  {
    ...EDIT,
    name: 'update_page_block',
    title: 'Edit a block',
    description: 'Changes the settings of one block on a page: a title, a text, a picture, a link. Only the props sent change; null removes one. Saved as a draft.',
    input: Joi.object({ ...pageRef, blockId: Joi.string().max(100).required(), props: Joi.object().unknown(true).min(1).required() }),
    run: updateBlock,
  },
  {
    ...EDIT,
    name: 'add_page_section',
    title: 'Add a section',
    description: 'Adds a section holding one or more blocks to a page. Saved as a draft.',
    input: Joi.object({ ...pageRef, blocks: Joi.array().items(block()).min(1).max(MAX_BLOCKS).required(), ...place }),
    run: addSection,
  },
  {
    ...EDIT,
    name: 'move_page_section',
    title: 'Move a section',
    description: 'Moves a section to another place on its page. Saved as a draft.',
    input: Joi.object({ ...pageRef, sectionId: Joi.string().max(100).required(), ...place }),
    run: moveSection,
  },
  {
    ...EDIT,
    name: 'remove_page_section',
    title: 'Remove a section',
    description: 'Takes a section, with its blocks, off a page\'s draft. Ask first: the draft does not keep it.',
    destructive: true,
    input: Joi.object({ ...pageRef, sectionId: Joi.string().max(100).required() }),
    run: removeSection,
  },
  {
    ...EDIT,
    name: 'create_page',
    title: 'Add a page',
    description: 'Adds a page to the store, such as /summer-sale. Saved as a draft.',
    input: Joi.object({
      websiteId: uuid(),
      path: Joi.string()
        .max(300)
        .pattern(/^\/?[A-Za-z0-9](?:[A-Za-z0-9\-_/]*[A-Za-z0-9])?$/)
        .required()
        .description('Its address after the store\'s: English letters, numbers and hyphens'),
      title: Joi.string().trim().min(1).max(200).required(),
      blocks: Joi.array().items(block()).max(MAX_BLOCKS).default([]),
      showInHeader: Joi.boolean().default(false).description('Whether the store\'s menu links to it'),
    }),
    run: createPage,
  },
  {
    ...EDIT,
    name: 'update_store_look',
    title: 'Edit the store\'s look',
    description: 'Changes the store\'s colours, logo or announcement bar (the line at the very top). Only what is sent changes. Saved as a draft.',
    input: Joi.object({
      websiteId: uuid(),
      primaryColor: hex().description('Buttons and links, e.g. #1F5D5B'),
      primaryColorDark: hex().description('The same in dark mode'),
      secondaryColor: hex(),
      logoUrl: pictureUrl(),
      announcement: Joi.object({
        enabled: Joi.boolean(),
        messages: Joi.array().items(Joi.string().trim().min(1).max(200)).max(5).description('One line, or several that take turns'),
      }).min(1),
    }).or('primaryColor', 'primaryColorDark', 'secondaryColor', 'logoUrl', 'announcement'),
    run: updateLook,
  },
  {
    name: 'publish_store',
    title: 'Publish the store',
    description: 'Puts everything waiting as a draft in front of shoppers, the merchant\'s own unfinished edits included: get_store says which pages have some. Tell the merchant what will go live and wait for a yes.',
    scope: 'store:publish',
    permission: PERMISSIONS.WEBSITE_PUBLISH,
    destructive: true,
    input: Joi.object({ websiteId: uuid(), note: Joi.string().trim().max(300).description('What changed, for the store\'s history') }),
    run: publishStore,
  },
];
