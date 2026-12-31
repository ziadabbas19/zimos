'use strict';

const Joi = require('joi');
const { workspaceRef } = require('../../core/utils/workspaceSlug');

const uuid = Joi.string().uuid();

// A step "key" — stable identifier referenced by edges. Lowercase slug.
const stepKey = Joi.string()
  .min(1)
  .max(100)
  .pattern(/^[a-z0-9](?:[a-z0-9-_]*[a-z0-9])?$/)
  .message('"key" may only contain lowercase letters, numbers, hyphens and underscores');

const stepTypeEnum = Joi.string().valid(
  'landing',
  'sales',
  'opt_in',
  'checkout',
  'upsell',
  'downsell',
  'thank_you',
  'custom',
  'article'
);

const seo = Joi.object({
  title: Joi.string().allow('').max(300),
  description: Joi.string().allow('').max(1000),
  ogTitle: Joi.string().allow('').max(300),
  ogDescription: Joi.string().allow('').max(1000),
  ogImage: Joi.string().allow('').max(1000),
  canonical: Joi.string().allow('').max(1000),
  noindex: Joi.boolean(),
}).unknown(true);

// builderData is deep-validated by funnelGraph.validateStepData in the service
// so shape errors are specific; here it only has to be present.
const treeData = Joi.any();

const condition = Joi.alternatives()
  .try(
    Joi.valid(null),
    Joi.object({
      type: Joi.string().valid('always', 'completed_checkout', 'accepted_offer', 'declined_offer', 'clicked_through').required(),
      // A link drawn from one button of the page (funnelRouting.js).
      sourceElementId: Joi.string().max(120).optional(),
    }).unknown(true)
  );

// --- staff ---------------------------------------------------------------

const createFunnel = {
  params: Joi.object({ workspaceId: uuid.required() }),
  body: Joi.object({
    name: Joi.string().min(1).max(200).required(),
    subdomain: Joi.string()
      .lowercase()
      .min(3)
      .max(63)
      .pattern(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/)
      .optional(),
  }),
};

const updateFunnel = {
  params: Joi.object({ workspaceId: uuid.required(), funnelId: uuid.required() }),
  body: Joi.object({
    name: Joi.string().min(1).max(200).optional(),
    // The funnel's link (/f/<subdomain>); a taken one is refused (409 FUNNEL_SUBDOMAIN_TAKEN).
    subdomain: Joi.string().lowercase().min(3).max(63).pattern(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/).optional(),
  }).min(1),
};

const funnelIdParam = {
  params: Joi.object({ workspaceId: uuid.required(), funnelId: uuid.required() }),
};

// `name` is optional — the service falls back to "<source name> (copy)".
// `subdomain`: the copy's link, as on create (the funnel wizard's "Your funnels").
const duplicateFunnel = {
  params: Joi.object({ workspaceId: uuid.required(), funnelId: uuid.required() }),
  body: Joi.object({
    name: Joi.string().min(1).max(200).optional(),
    subdomain: Joi.string().lowercase().min(3).max(63).pattern(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/).optional(),
  }).default({}),
};

const createStep = {
  params: Joi.object({ workspaceId: uuid.required(), funnelId: uuid.required() }),
  body: Joi.object({
    key: stepKey.required(),
    stepType: stepTypeEnum.required(),
    name: Joi.string().min(1).max(200).required(),
    builderData: treeData.optional(),
    offerId: uuid.optional(),
    // Checkout steps only: the order bump offered on the step's form.
    bumpOfferId: uuid.allow(null).optional(),
    seo: seo.default({}),
  }),
};

const updateStep = {
  params: Joi.object({ workspaceId: uuid.required(), funnelId: uuid.required(), stepId: uuid.required() }),
  body: Joi.object({
    // `key` is immutable after create — edges reference it.
    stepType: stepTypeEnum.optional(),
    name: Joi.string().min(1).max(200).optional(),
    builderData: treeData.optional(),
    // The version of the page the save was made over (pages/draftVersion.js); without it the save is not checked.
    draftVersion: Joi.string().hex().length(16).optional(),
    offerId: uuid.allow(null).optional(),
    bumpOfferId: uuid.allow(null).optional(),
    seo: seo.optional(),
  }).min(1),
};

const stepIdParam = {
  params: Joi.object({ workspaceId: uuid.required(), funnelId: uuid.required(), stepId: uuid.required() }),
};

const createEdge = {
  params: Joi.object({ workspaceId: uuid.required(), funnelId: uuid.required() }),
  body: Joi.object({
    fromStepKey: stepKey.required(),
    toStepKey: stepKey.required(),
    condition: condition.optional(),
    priority: Joi.number().integer().default(0),
  }),
};

const updateEdge = {
  params: Joi.object({ workspaceId: uuid.required(), funnelId: uuid.required(), edgeId: uuid.required() }),
  body: Joi.object({
    fromStepKey: stepKey.optional(),
    toStepKey: stepKey.optional(),
    condition: condition.optional(),
    priority: Joi.number().integer().optional(),
  }).min(1),
};

const edgeIdParam = {
  params: Joi.object({ workspaceId: uuid.required(), funnelId: uuid.required(), edgeId: uuid.required() }),
};

const publish = {
  params: Joi.object({ workspaceId: uuid.required(), funnelId: uuid.required() }),
  body: Joi.object({ note: Joi.string().max(300).allow('').optional() }).default({}),
};

const rollback = {
  params: Joi.object({
    workspaceId: uuid.required(),
    funnelId: uuid.required(),
    revisionId: uuid.required(),
  }),
};

// --- public runtime (no staff auth) -----------------------------------

// Mounted under /store/:workspaceId/funnels, where the workspace may be named
// by UUID or by store slug — resolvePublicWorkspace accepts both, so these
// schemas have to as well.
const startSession = {
  params: Joi.object({ workspaceId: workspaceRef().required(), funnelRef: Joi.string().max(100).required() }),
  body: Joi.object({
    visitorId: Joi.string().min(1).max(64).required(),
    attribution: Joi.object().unknown(true).default({}),
  }),
};

const sessionStep = {
  params: Joi.object({
    workspaceId: workspaceRef().required(),
    funnelId: uuid.required(),
    sessionId: uuid.required(),
  }),
};

const advance = {
  params: Joi.object({
    workspaceId: workspaceRef().required(),
    funnelId: uuid.required(),
    sessionId: uuid.required(),
  }),
  body: Joi.object({
    // Which step the visitor produced this outcome on. Optional for backward
    // compatibility; when sent it must still be the session's current step or
    // the advance is refused with 409 STEP_MISMATCH, so a stale tab or a
    // double-submitted button cannot route the visitor from the wrong place.
    fromStepKey: stepKey.optional(),
    outcome: Joi.object({
      type: Joi.string()
        .valid('completed_checkout', 'accepted_offer', 'declined_offer', 'clicked_through')
        .required(),
      orderId: uuid.optional(),
      // Which button was pressed, for edges drawn from a page element.
      sourceElementId: Joi.string().max(120).optional(),
      // The variant the shopper chose for the offer (accepted_offer; offers/offerVariantChoice.js).
      variantId: uuid.optional(),
    }).required(),
  }),
};

module.exports = {
  createFunnel,
  updateFunnel,
  funnelIdParam,
  duplicateFunnel,
  createStep,
  updateStep,
  stepIdParam,
  createEdge,
  updateEdge,
  edgeIdParam,
  publish,
  rollback,
  startSession,
  sessionStep,
  advance,
};
