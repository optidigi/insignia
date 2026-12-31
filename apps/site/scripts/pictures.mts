import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { startPreview, visit } from '../test/preview.mts';

// Astro brings sharp along.
const sharp = createRequire(import.meta.resolve('astro'))('sharp');
const assets = fileURLToPath(new URL('../public/assets/', import.meta.url));
const { origin, stop } = await startPreview();
const browser = await chromium.launch();

async function editor(lang: string, width: number, height: number) {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 2, reducedMotion: 'reduce' });
  await visit(page, origin + (lang === 'nl' ? '/nl' : '/'));
  await page.locator('#setup button').click();
  const app = page.locator('.merchant .app');
  await app.waitFor();
  await page.evaluate(() => document.fonts.ready);
  await page.waitForLoadState('networkidle');
  return sharp(await app.screenshot());
}
try {
  for (const lang of ['en', 'nl']) {
    const name = `${assets}editor-${lang}`;
    const wide = await editor(lang, 1280, 788);
    await wide.clone().resize(2400).avif({ quality: 58, effort: 6 }).toFile(`${name}-large.avif`);
    await wide.clone().resize(1200).avif({ quality: 60, effort: 6 }).toFile(`${name}.avif`);
    await wide.clone().resize(1200).webp({ quality: 78, effort: 6 }).toFile(`${name}.webp`);
    const phone = await editor(lang, 390, 748);
    await phone.resize(760).avif({ quality: 58, effort: 6 }).toFile(`${name}-phone.avif`);
  }
} finally {
  await browser.close();
  await stop();
}
