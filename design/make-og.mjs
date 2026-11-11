import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPlaywright } from '../e2e/lib/harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(HERE, '..');
const source = path.join(HERE, 'og-cover.svg');
const output = path.join(root, 'docs/assets/og-cover.png');
const CHROME =
  process.env.CHROME_PATH ||
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const { chromium } = await loadPlaywright();
const browser = await chromium.launch({ executablePath: CHROME, headless: true });
try {
  const page = await browser.newPage({
    viewport: { width: 1200, height: 630 },
    deviceScaleFactor: 1,
  });
  await page.goto(`file://${source}`, { waitUntil: 'load' });
  await page.screenshot({ path: output });
  console.log(`[og] ${output}`);
} finally {
  await browser.close();
}
