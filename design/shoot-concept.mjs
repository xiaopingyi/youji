import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPlaywright } from '../e2e/lib/harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const source = `file://${path.join(HERE, 'concepts/control-plane.html')}`;
const OUT = process.env.CONCEPT_OUT || '/tmp/ops-concept';
const CHROME =
  process.env.CHROME_PATH ||
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const { chromium } = await loadPlaywright();
const browser = await chromium.launch({ executablePath: CHROME, headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 });
  await page.goto(source, { waitUntil: 'load' });
  await page.evaluate(() => document.querySelectorAll('.reveal').forEach((n) => n.classList.add('is-in')));
  await page.evaluate(() => Promise.all([...document.images].map((img) => img.decode().catch(() => {}))));
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(OUT, 'desktop-fold.png') });
  await page.screenshot({ path: path.join(OUT, 'desktop-full.png'), fullPage: true });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(source, { waitUntil: 'load' });
  await page.evaluate(() => document.querySelectorAll('.reveal').forEach((n) => n.classList.add('is-in')));
  await page.evaluate(() => Promise.all([...document.images].map((img) => img.decode().catch(() => {}))));
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(OUT, 'mobile-fold.png') });
  if (process.env.CONCEPT_DEBUG) {
    console.log(
      await page.evaluate(() => {
        const rect = (selector) => {
          const node = document.querySelector(selector);
          if (!node) return null;
          const box = node.getBoundingClientRect();
          return { x: Math.round(box.x), width: Math.round(box.width) };
        };
        return {
          h1: rect('h1'),
          lede: rect('.lede'),
          eyebrow: rect('.eyebrow'),
          heroGrid: rect('.hero-grid'),
          brand: rect('.brand'),
          innerWidth,
          scrollWidth: document.documentElement.scrollWidth,
          gutter: getComputedStyle(document.documentElement).getPropertyValue('--gutter'),
        };
      }),
    );
  }
  await page.screenshot({ path: path.join(OUT, 'mobile-full.png'), fullPage: true });

  console.log(`[concept] ${OUT}`);
} finally {
  await browser.close();
}
