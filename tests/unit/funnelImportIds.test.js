'use strict';

// A funnel copied by its share code keeps nothing that names the store it came from (funnels/funnelExtras.withoutProducts).

const { withoutProducts } = require('../../src/modules/funnels/funnelExtras');
const { validatePageTree } = require('../../src/modules/pages/pageTree');

const ID = '3f0c1a52-7f2e-4a51-9f39-0b8f2f1f7a10';
const page = (elements, settings = {}) => ({
  version: 1,
  productId: ID,
  sections: [{ id: 's1', type: 'section', settings, rows: [{ id: 'r1', type: 'row', columns: [{ id: 'c1', type: 'column', span: 12, elements: elements.map((el, i) => ({ id: `e${i}`, ...el })) }] }] }],
});

it('clears products, categories, pictures and the saved section wherever an element names one, and stays a valid page', () => {
  const source = page(
    [
      { type: 'button', props: { label: 'Buy', productId: ID, variantId: ID } },
      ...['variant_selector', 'bundle_selector', 'review_form', 'product_card', 'price'].map((type) => ({ type, props: { productId: ID } })),
      { type: 'orbit_gallery', props: { collectionId: ID } },
      { type: 'shoppable_image', props: { imageId: ID, title: 'Look' } },
      { type: 'html_block', props: { blockId: 'promo2026box', version: 'abc' } },
    ],
    { savedSectionId: ID, background: '#fff' }
  );
  const copy = withoutProducts(source);
  expect(JSON.stringify(copy)).not.toContain(ID);
  expect(copy.sections[0].settings).toEqual({ background: '#fff' });
  const elements = copy.sections[0].rows[0].columns[0].elements;
  expect(elements[0].props).toEqual({ label: 'Buy', productId: '', variantId: '' });
  expect(elements[7].props).toEqual({ imageId: '', title: 'Look' });
  expect(elements[8].props.blockId).not.toBe('promo2026box');
  expect(elements[8].props.version).toBeUndefined();
  expect(() => validatePageTree(copy)).not.toThrow();
  // The source funnel is left as it was.
  expect(source.sections[0].rows[0].columns[0].elements[0].props.productId).toBe(ID);
});
