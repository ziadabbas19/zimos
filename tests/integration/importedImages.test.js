'use strict';

// An imported product's pictures are copied into the store's own library
// (catalog/importExport/productImages.js), and the library's tiles get small
// copies (media/mediaThumbnails.js).

const http = require('http');
const sharp = require('sharp');
const { app, request, registerAndActivate, createWorkspace, createProductWithVariant } = require('../helpers/factories');
const db = require('../../src/db/models');
const env = require('../../src/config/env');
const remoteImage = require('../../src/modules/media/remoteImage');
const { getStorage } = require('../../src/modules/media/storage');
const { MAX_COPIED, copyImages, remoteUrls } = require('../../src/modules/catalog/importExport/productImages');
const transfer = require('../../src/modules/catalog/importExport/productTransfer');

const OLD = 'https://old-shop.example.com/a.png';
const GONE = 'https://old-shop.example.com/gone.png';

let picture;
beforeAll(async () => {
  picture = await sharp({ create: { width: 900, height: 600, channels: 3, background: '#8e2f43' } }).png().toBuffer();
});

afterEach(() => jest.restoreAllMocks());

async function setup() {
  const auth = await registerAndActivate();
  const workspace = await createWorkspace(auth.accessToken);
  return { auth, workspace, H: { Authorization: `Bearer ${auth.accessToken}` }, media: `/api/v1/workspaces/${workspace.id}/media` };
}

const stubOldShop = () =>
  jest.spyOn(remoteImage, 'fetchRemoteImage').mockImplementation(async (url) => {
    if (url !== OLD) throw new Error('answered 404');
    return picture;
  });

describe('reading a picture from another site', () => {
  it('a redirect to an address that cannot be read is an error, not the end of the process', async () => {
    const server = http.createServer((req, res) => res.writeHead(302, { location: 'http://[' }).end());
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const allowed = env.webhooks.allowPrivateUrls;
    env.webhooks.allowPrivateUrls = true;
    try {
      await expect(remoteImage.fetchRemoteImage(`http://127.0.0.1:${server.address().port}/a.png`, 1000)).rejects.toThrow(/Invalid URL/);
    } finally {
      env.webhooks.allowPrivateUrls = allowed;
      server.close();
    }
  });
});

describe('pictures of an imported product', () => {
  it('move to the store, the ones that cannot be read keep their address', async () => {
    const { auth, workspace } = await setup();
    const fetched = stubOldShop();
    const payload = [{ name: 'Bag', status: 'draft', media: [{ url: OLD, alt: 'front' }, { url: GONE }, { url: OLD }], variants: [{ priceAmount: 2500, stockOnHand: 0 }] }];
    const row = await db.CatalogImport.create({ workspaceId: workspace.id, kind: 'json', createdBy: auth.userId, payload, total: 1 });

    await transfer.runImport(row.id);

    const product = await db.Product.findOne({ where: { workspaceId: workspace.id } });
    expect(product.media[0].url.startsWith(env.appUrl)).toBe(true);
    expect(product.media[0].alt).toBe('front');
    expect(product.media[1].url).toBe(GONE);
    expect(product.media[2].url).toBe(product.media[0].url);
    expect(fetched).toHaveBeenCalledTimes(2);

    // A second run reads only what is still elsewhere.
    expect(await copyImages({ workspaceId: workspace.id, productId: product.id, userId: auth.userId })).toEqual({ copied: 0, left: 1 });
  });

  it('never reads an address inside our network, nor a template picture or one of ours', async () => {
    const { allowPrivateUrls } = env.webhooks;
    env.webhooks.allowPrivateUrls = false;
    try {
      for (const url of ['http://169.254.169.254/latest', 'http://127.0.0.1/a.png', 'http://localhost/a.png', 'ftp://example.com/a.png']) {
        await expect(remoteImage.fetchRemoteImage(url, 1000)).rejects.toThrow();
      }
    } finally {
      env.webhooks.allowPrivateUrls = allowPrivateUrls;
    }
    expect(remoteImage.isRemoteImage(OLD)).toBe(true);
    expect(remoteImage.isRemoteImage(`${env.appUrl}/uploads/x/a.png`)).toBe(false);
    expect(remoteImage.isRemoteImage('https://shop.example.com/xs/24/a.jpg')).toBe(false);
    expect(remoteImage.isRemoteImage('/uploads/a.png')).toBe(false);
  });

  it('are read at most MAX_COPIED a product', () => {
    const many = Array.from({ length: MAX_COPIED + 15 }, (_, i) => ({ url: `https://old-shop.example.com/${i}.png` }));
    expect(remoteUrls(many)).toHaveLength(MAX_COPIED);
    expect(remoteUrls(many)[0]).toBe('https://old-shop.example.com/0.png');
  });
});

describe('library thumbnails', () => {
  it('come with the upload, or the first listing for an older picture, and go with the picture', async () => {
    const { H, media } = await setup();
    const upload = await request(app).post(media).set(H).attach('file', picture, { filename: 'a.png', contentType: 'image/png' });
    expect(upload.status).toBe(201);
    const row = await db.MediaAsset.findByPk(upload.body.id);
    expect(row.thumbnailUrl).toMatch(/\.thumb\.webp$/);
    const small = await getStorage().get(row.thumbnailPath);
    expect(await sharp(small.buffer).metadata()).toMatchObject({ format: 'webp', width: 480, height: 320 });

    await row.update({ thumbnailUrl: null, thumbnailPath: null });
    expect((await request(app).get(media).set(H)).body.media[0].thumbnailUrl).toBeNull();
    expect((await request(app).get(media).set(H)).body.media[0].thumbnailUrl).toMatch(/\.thumb\.webp$/);

    const { thumbnailPath } = await row.reload();
    expect((await request(app).delete(`${media}/${row.id}`).set(H)).status).toBe(200);
    expect(await getStorage().get(thumbnailPath)).toBeNull();
  });
});

describe('the products on an offer', () => {
  it('are those of running bundles and combos, with what the bundle saves', async () => {
    const { auth, workspace } = await setup();
    const make = async (name, priceAmount) => {
      const { product, variant } = await createProductWithVariant(auth.accessToken, workspace.id);
      await db.ProductVariant.update({ priceAmount }, { where: { id: variant.id } });
      await db.Product.update({ name, status: 'active' }, { where: { id: product.id } });
      return product;
    };
    const [shirt, , hat] = [await make('Shirt', 10000), await make('Plain', 5000), await make('Hat', 3000)];
    const bundle = await db.Bundle.create({ workspaceId: workspace.id, name: 'More for less' });
    await db.BundleTier.bulkCreate([
      { bundleId: bundle.id, quantity: 1, discountType: 'percentage', discountValue: 0 },
      { bundleId: bundle.id, quantity: 3, discountType: 'percentage', discountValue: 1000 },
    ]);
    await db.Product.update({ bundleId: bundle.id }, { where: { id: shirt.id } });
    const combo = await db.ProductCombo.create({ workspaceId: workspace.id, name: 'Set', status: 'active', priceValue: 2000 });
    await db.ProductComboItem.create({ comboId: combo.id, productId: hat.id, quantity: 1 });

    const list = async () =>
      (await request(app).get(`/api/v1/store/${workspace.id}/products?onOffer=true&sort=newest`)).body.products.sort((a, b) => a.name.localeCompare(b.name));
    const found = await list();
    expect(found.map((p) => p.name)).toEqual(['Hat', 'Shirt']);
    expect(found[0].bundleSaving).toBeNull();
    expect(found[1].bundleSaving).toEqual({ quantity: 3, fullAmount: 30000, totalAmount: 27000 });
  });
});
