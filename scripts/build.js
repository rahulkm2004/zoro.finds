const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');
const sharp = require('sharp');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const THUMBS_DIR = path.join(ROOT, 'images', 'thumbs');

function minifyCss(css) {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\r?\n/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s*([{};,])\s*/g, '$1')
    .replace(/;}/g, '}')
    .trim();
}

async function generateCardThumbs(primaryImages) {
  fs.mkdirSync(THUMBS_DIR, { recursive: true });
  const generatedSet = new Set();
  const tasks = [];

  for (const rel of primaryImages) {
    if (!/^images\/[^/]+\.jpe?g$/i.test(rel)) continue;
    const srcPath = path.join(ROOT, rel);
    if (!fs.existsSync(srcPath)) continue;
    const webpRel = rel.replace(/^images\//, 'images/thumbs/').replace(/\.jpe?g$/i, '.webp');
    const dstPath = path.join(ROOT, webpRel);

    let needsBuild = !fs.existsSync(dstPath);
    if (!needsBuild) {
      const sStat = fs.statSync(srcPath);
      const dStat = fs.statSync(dstPath);
      if (sStat.mtimeMs > dStat.mtimeMs) needsBuild = true;
    }

    if (needsBuild) {
      tasks.push(
        sharp(srcPath)
          .rotate()
          .resize({ width: 560, withoutEnlargement: true })
          .webp({ quality: 82 })
          .toFile(dstPath)
          .then(() => { generatedSet.add(rel); })
      );
    } else {
      generatedSet.add(rel);
    }
  }

  // Run in batches of 16 to avoid memory/FD spikes
  for (let i = 0; i < tasks.length; i += 16) {
    await Promise.all(tasks.slice(i, i + 16));
  }
  console.log(`✓ Card WebP thumbnails ready: ${generatedSet.size} total (${tasks.length} newly built)`);
  return [...generatedSet];
}

(async () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

  // 1. Locate static product arrays block (`let PREMIUM = [` up to APPLICATION STATE comment)
  const startMarker = 'let PREMIUM = [';
  const endMarker = '/* =========================================================================\r\n   APPLICATION STATE & CORE HELPERS';
  const endMarkerLf = '/* =========================================================================\n   APPLICATION STATE & CORE HELPERS';

  const startIdx = html.indexOf(startMarker);
  let endIdx = html.indexOf(endMarker);
  if (endIdx === -1) endIdx = html.indexOf(endMarkerLf);
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
    throw new Error('Could not locate PREMIUM..HOODIES catalogue block in index.html');
  }

  const rawCatalogueBlock = html.slice(startIdx, endIdx).trim();

  // Evaluate raw block cleanly to collect counts and primary card images
  const ctx = {
    PREMIUM: [],
    PANTS: [],
    PRODUCTS: [],
    HOODIES: [],
    window: {}
  };
  const evalCode = rawCatalogueBlock
    .replace(/\blet PREMIUM\s*=/, 'PREMIUM =')
    .replace(/\blet PANTS\s*=/, 'PANTS =')
    .replace(/\blet PRODUCTS\s*=/, 'PRODUCTS =')
    .replace(/\blet HOODIES\s*=/, 'HOODIES =');
  vm.runInNewContext(evalCode, ctx, { filename: 'catalogue-extract.js' });

  const isAvail = (p) => p && p.status !== 'sold' && p.status !== 'SOLD_OUT' && p.status !== 'archived' && p.status !== 'ARCHIVED';
  const bootCounts = {
    jackets: ctx.PRODUCTS.filter(isAvail).length,
    pants: ctx.PANTS.filter(isAvail).length,
    hoodies: ctx.HOODIES.filter(isAvail).length,
    premium: ctx.PREMIUM.filter(isAvail).length
  };

  const primaryImages = [];
  for (const list of [ctx.PRODUCTS, ctx.HOODIES, ctx.PREMIUM, ctx.PANTS]) {
    for (const item of list) {
      if (Array.isArray(item.images) && item.images[0]) {
        primaryImages.push(item.images[0]);
      }
    }
  }

  // 2. Build 560px WebP card thumbnails
  const thumbOriginals = await generateCardThumbs(primaryImages);

  // 3. Emit fingerprinted external catalogue script
  const catalogueBundle =
    evalCode +
    `\nwindow.__CARD_THUMBS__ = new Set(${JSON.stringify(thumbOriginals)});\n`;
  new vm.Script(catalogueBundle, { filename: 'dist/catalogue.js' });

  const hash = crypto.createHash('sha256').update(catalogueBundle).digest('hex').slice(0, 8);
  const catalogueFilename = `catalogue.${hash}.js`;

  fs.mkdirSync(DIST, { recursive: true });
  for (const f of fs.readdirSync(DIST)) {
    if (/^catalogue\.[a-f0-9]+\.js$/i.test(f)) {
      fs.unlinkSync(path.join(DIST, f));
    }
  }
  fs.writeFileSync(path.join(DIST, catalogueFilename), catalogueBundle, 'utf8');

  // 4. Produce minified & code-split dist/index.html
  let distHtml =
    html.slice(0, startIdx) +
    `let PREMIUM = [], PANTS = [], PRODUCTS = [], HOODIES = [];\n` +
    `window.__BOOT_COUNTS__ = ${JSON.stringify(bootCounts)};\n` +
    `window.__CATALOGUE_SRC__ = "${catalogueFilename}";\n\n` +
    html.slice(endIdx);

  // Minify inline <style> block cleanly
  distHtml = distHtml.replace(/<style>([\s\S]*?)<\/style>/i, (_, css) => `<style>${minifyCss(css)}</style>`);

  // Verify all <script> tags in dist/index.html compile cleanly
  const scriptMatches = [...distHtml.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)];
  scriptMatches.forEach((m, i) => new vm.Script(m[1], { filename: `dist/index.html#script-${i}` }));

  fs.writeFileSync(path.join(DIST, 'index.html'), distHtml, 'utf8');

  // 5. Write Cloudflare Static Assets _headers
  const headersContent = `/
  Cache-Control: public, max-age=0, must-revalidate
/index.html
  Cache-Control: public, max-age=0, must-revalidate
/${catalogueFilename}
  Cache-Control: public, max-age=31536000, immutable
/images/*
  Cache-Control: public, max-age=2592000, stale-while-revalidate=86400
`;
  fs.writeFileSync(path.join(DIST, '_headers'), headersContent, 'utf8');

  // 6. Copy static directories cleanly into dist/
  if (fs.existsSync(path.join(ROOT, 'admin.html'))) {
    fs.copyFileSync(path.join(ROOT, 'admin.html'), path.join(DIST, 'admin.html'));
  }
  if (fs.existsSync(path.join(ROOT, 'CNAME'))) {
    fs.copyFileSync(path.join(ROOT, 'CNAME'), path.join(DIST, 'CNAME'));
  }
  for (const dir of ['images', 'public', 'zoro unseen']) {
    const srcDir = path.join(ROOT, dir);
    if (fs.existsSync(srcDir)) {
      fs.cpSync(srcDir, path.join(DIST, dir), { recursive: true });
    }
  }

  console.log(
    `✓ Build complete: dist/index.html (${Math.round(distHtml.length / 1024)} KB, down from ${Math.round(html.length / 1024)} KB), ` +
    `dist/${catalogueFilename} (${Math.round(catalogueBundle.length / 1024)} KB), ` +
    `bootCounts=${JSON.stringify(bootCounts)}`
  );
})();
