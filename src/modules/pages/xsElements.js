'use strict';

/**
 * The imported store templates' bands ("xs" looks): one element type per kind
 * of band — a slider, a row of banners, a product grid, a contact block… —
 * each drawn in the look of the template its `look` prop names (the
 * storefront's page-renderer/xs). They are ordinary page-tree elements (typed
 * props, never markup), registered into pageTree.js's allowlist from here so
 * that file only gains two lines.
 *
 * They declare no prop rules: like the original types, their props only have
 * to be an object. PAGE_TREE_STRICT_PROPS checks only the types that have a
 * rule set, so it leaves them alone too. The storefront resolves every link
 * and picture address they carry itself before drawing it.
 *
 * The AI features do not offer them (ai/features.js, ai/featuresP2.js): a
 * generated page has no template look to draw them in.
 */

const TYPES = [
  'xs_slider',
  'xs_banners',
  'xs_products',
  'xs_title',
  'xs_story',
  'xs_contact',
  'xs_hero',
  'xs_showcase',
  'xs_features',
  'xs_split',
  'xs_minis',
  'xs_quotes',
  'xs_gallery',
  'xs_newsletter',
  'xs_team',
  'xs_video',
  'xs_posts',
  'xs_rail',
  'xs_stack',
  'xs_journey',
  'xs_reels',
];

const TYPE_SET = new Set(TYPES);

/** Whether an element type is one of the imported templates' bands. */
const isXsType = (type) => TYPE_SET.has(type);

/** The settings a band reads one by screen, `{ base, tablet, mobile }` (the storefront's xs/own.tsx); every other takes one value. */
const BY_SCREEN = new Set([
  'headingColor', 'textColor', 'accentColor', 'backgroundColor',
  'columns', 'height', 'width', 'paddingTop', 'paddingBottom', 'gap', 'align', 'flip',
  'headingSize', 'headingWeight', 'titleSize', 'textSize',
  'imageRatio', 'imageHeight', 'imageFit', 'imageRadius', 'imageWidth',
  'buttonSize', 'buttonRadius', 'boxRadius',
]);
/** A setting of one value whose phone has a setting of its own. */
const PHONE_KEY = { xs_banners: { layout: 'phoneLayout' } };
const SCREENS = ['base', 'tablet', 'mobile'];

/** What is wrong with a band's props given by screen where the store reads one value: it would draw the default instead. */
function screenErrors(type, props) {
  if (!isXsType(type)) return [];
  return Object.entries(props || {})
    .filter(([key, value]) => value && typeof value === 'object' && !Array.isArray(value) && !BY_SCREEN.has(key) && SCREENS.some((screen) => screen in value))
    .map(([key]) => {
      const phone = PHONE_KEY[type] && PHONE_KEY[type][key];
      return { field: `props.${key}`, message: `${key} takes one value for every screen${phone ? `: set the phone's with ${phone}` : ''}` };
    });
}

module.exports = { TYPES, isXsType, screenErrors };
