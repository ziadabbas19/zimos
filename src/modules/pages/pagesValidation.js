'use strict';

const Joi = require('joi');
const { pageFlagKeys } = require('./pageFlags');
const { workspaceRef } = require('../../core/utils/workspaceSlug');

const uuid = Joi.string().uuid();

// A page path / "slug": one or more URL segments, or the site root "/".
// Case and leading/trailing slashes are normalised server-side
// (pagesService.normalizePath); this only rejects clearly invalid input
// (spaces, query strings, dots, protocol-relative "//").
const path = Joi.string()
  .min(1)
  .max(300)
  .pattern(/^\/?[A-Za-z0-9](?:[A-Za-z0-9\-_/]*[A-Za-z0-9])?$/)
  .message('"path" may only contain letters, numbers, hyphens, underscores and "/" separators')
  .messages({ 'string.pattern.base': '"path" may only contain letters, numbers, hyphens, underscores and "/" separators' });

const rootOrPath = Joi.alternatives().try(Joi.string().valid('/'), path);

const seo = Joi.object({
  title: Joi.string().allow('').max(300),
  description: Joi.string().allow('').max(1000),
  image: Joi.string().allow('').max(1000),
  ogTitle: Joi.string().allow('').max(300),
  ogDescription: Joi.string().allow('').max(1000),
  ogImage: Joi.string().allow('').max(1000),
  canonical: Joi.string().allow('').max(1000),
  keywords: Joi.array().items(Joi.string().max(100)),
  noindex: Joi.boolean(),
}).unknown(true);

const styles = Joi.object().unknown(true);

// draftData is deep-validated by pageTree.validatePageTree in the service so
// the shape errors are specific and actionable; here it just has to be present
// and not be silently dropped.
const treeData = Joi.any();

const pageTypeEnum = Joi.string().valid('home', 'product', 'collection', 'static', 'blog_post', 'cart', 'custom');

const createWebsite = {
  params: Joi.object({ workspaceId: uuid.required() }),
  body: Joi.object({
    name: Joi.string().min(1).max(200).required(),
    subdomain: Joi.string()
      .lowercase()
      .min(3)
      .max(63)
      .pattern(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/)
      .optional(),
    // Start the site from a ready-made template (from GET /api/v1/templates).
    // Its pages are deep-copied into this website; there is no live link back.
    templateVersionId: uuid.optional(),
    globalStyles: styles.default({}),
    seo: seo.default({}),
  }),
};

// The look being edited: { look, base }, each what the editor would save to the
// workspace. Opaque here; the workspace PATCH checks it when it is published.
const lookPart = Joi.object({
  logoUrl: Joi.string().max(2000).allow(null, ''),
  themeSettings: Joi.object().unknown(true).required(),
});
const LOOK_DRAFT_MAX_CHARS = 40000;
const lookDraft = Joi.object({ look: lookPart.required(), base: lookPart.required() })
  .allow(null)
  .custom((value, helpers) =>
    value && JSON.stringify(value).length > LOOK_DRAFT_MAX_CHARS ? helpers.message('"lookDraft" is too large') : value
  );

// The version of the draft the save was made over (draftVersion.js); without it the save is not checked.
const heldVersion = Joi.string().hex().length(16);

const updateWebsite = {
  params: Joi.object({ workspaceId: uuid.required(), websiteId: uuid.required() }),
  body: Joi.object({
    name: Joi.string().min(1).max(200).optional(),
    globalStyles: styles.optional(),
    seo: seo.optional(),
    lookDraft: lookDraft.optional(),
    lookDraftVersion: heldVersion.optional(),
    copyName: Joi.string().trim().max(200).allow('', null).optional(),
  }).min(1),
};

const websiteIdParam = {
  params: Joi.object({ workspaceId: uuid.required(), websiteId: uuid.required() }),
};

const copyWebsite = {
  ...websiteIdParam,
  body: Joi.object({ name: Joi.string().trim().min(1).max(200).required() }),
};

const createPage = {
  params: Joi.object({ workspaceId: uuid.required(), websiteId: uuid.required() }),
  body: Joi.object({
    path: rootOrPath.required(),
    title: Joi.string().min(1).max(200).required(),
    pageType: pageTypeEnum.default('custom'),
    draftData: treeData.optional(),
    seo: seo.default({}),
    ...pageFlagKeys,
  }),
};

const updatePage = {
  params: Joi.object({ workspaceId: uuid.required(), websiteId: uuid.required(), pageId: uuid.required() }),
  body: Joi.object({
    path: rootOrPath.optional(),
    title: Joi.string().min(1).max(200).optional(),
    pageType: pageTypeEnum.optional(),
    draftData: treeData.optional(),
    draftVersion: heldVersion.optional(),
    seo: seo.optional(),
    ...pageFlagKeys,
  }).min(1),
};

const pageIdParam = {
  params: Joi.object({ workspaceId: uuid.required(), websiteId: uuid.required(), pageId: uuid.required() }),
};

const publish = {
  params: Joi.object({ workspaceId: uuid.required(), websiteId: uuid.required() }),
  body: Joi.object({
    note: Joi.string().max(300).allow('').optional(),
  }).default({}),
};

const rollback = {
  params: Joi.object({
    workspaceId: uuid.required(),
    websiteId: uuid.required(),
    revisionId: uuid.required(),
  }),
};

// --- public (buyer-facing, no staff auth) ---
// These are reached as /store/:workspaceId/pages, where :workspaceId is the
// workspace UUID *or* the store slug — resolvePublicWorkspace accepts both, so
// the schema has to as well.
const publicGetHome = {
  params: Joi.object({ workspaceId: workspaceRef().required() }),
  query: Joi.object({
    path: Joi.string().max(300).optional(),
    format: Joi.string().valid('json', 'html').optional(), // optional HTML rendering for browsers
  }),
};

const publicGetPage = {
  // `slug` here is the *page* path segment, unrelated to the store slug.
  params: Joi.object({ workspaceId: workspaceRef().required(), slug: Joi.string().max(300).required() }),
  query: Joi.object({ format: Joi.string().valid('json', 'html').optional() }),
};

module.exports = {
  createWebsite,
  updateWebsite,
  websiteIdParam,
  copyWebsite,
  createPage,
  updatePage,
  pageIdParam,
  publish,
  rollback,
  publicGetHome,
  publicGetPage,
};
