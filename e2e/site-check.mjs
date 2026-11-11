import path from 'node:path';
import { loadPlaywright } from './lib/harness.mjs';

const BASE = process.env.SITE_BASE || 'http://127.0.0.1:5180';
const SHOTS = process.env.SITE_SHOTS || '/tmp/ops-site-shots';
const CHROME =
  process.env.CHROME_PATH ||
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PAGES = ['/', '/product.html', '/architecture.html', '/security.html', '/quickstart.html', '/404.html'];

const { chromium } = await loadPlaywright();
const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const failures = [];

function check(cond, label, detail = '') {
  if (cond) return;
  failures.push(`${label}${detail ? ` — ${detail}` : ''}`);
}

try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
  const page = await context.newPage();
  const errors = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console: ${msg.text()}`);
  });
  page.on('pageerror', (err) => errors.push(`pageerror: ${err}`));
  page.on('requestfailed', (req) => errors.push(`requestfailed: ${req.url()} ${req.failure()?.errorText || ''}`));

  const internalLinks = new Set();
  const seenTitles = new Map();
  const seenCanonicals = new Map();
  for (const pathname of PAGES) {
    const response = await page.goto(`${BASE}${pathname}`, { waitUntil: 'load' });
    await page.evaluate(() => {
      document.querySelectorAll('img[loading="lazy"]').forEach((img) => {
        img.loading = 'eager';
      });
    });
    await page.evaluate(async () => {
      for (let y = 0; y < document.body.scrollHeight; y += 600) {
        window.scrollTo(0, y);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      window.scrollTo(0, 0);
    });
    await page.waitForTimeout(500);
    await page.evaluate(() =>
      Promise.all([...document.images].map((img) => img.decode().catch(() => {}))),
    );
    const info = await page.evaluate(() => {
      const meta = (name) => document.querySelector(`meta[name="${name}"]`)?.content || '';
      const og = (prop) => document.querySelector(`meta[property="${prop}"]`)?.content || '';
      const jsonLd = [...document.querySelectorAll('script[type="application/ld+json"]')].map((node) => {
        try {
          JSON.parse(node.textContent || '');
          return 'ok';
        } catch (error) {
          return `bad:${error.message}`;
        }
      });
      return {
        title: document.title,
        description: meta('description'),
        robots: meta('robots'),
        canonical: document.querySelector('link[rel="canonical"]')?.href || '',
        ogTitle: og('og:title'),
        ogImage: og('og:image'),
        lang: document.documentElement.lang,
        h1: [...document.querySelectorAll('h1')].map((node) => node.textContent.trim()),
        h2: document.querySelectorAll('h2').length,
        jsonLd,
        textLength: document.body.innerText.length,
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        missingAlt: [...document.images].filter((img) => !img.alt).length,
        duplicateIds: (() => {
          const ids = [...document.querySelectorAll('[id]')].map((node) => node.id);
          return [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))];
        })(),
        badAnchors: [...document.querySelectorAll('a[href^="#"]')]
          .map((a) => a.getAttribute('href'))
          .filter((href) => href.length > 1 && !document.getElementById(href.slice(1))),
        brokenImages: [...document.images]
          .filter((img) => !img.complete || img.naturalWidth === 0)
          .map((img) => img.currentSrc || img.src),
        links: [...document.querySelectorAll('a[href]')].map((a) => a.getAttribute('href')),
      };
    });

    const is404 = pathname === '/404.html';
    check(response?.status() === 200, `${pathname} status`, String(response?.status()));
    check(info.title.length >= 12 && info.title.length <= 70, `${pathname} title length`, `${info.title.length}`);
    check(!is404 ? info.description.length >= 40 : true, `${pathname} description`, `${info.description.length}`);
    check(info.lang === 'zh-CN', `${pathname} lang`, info.lang);
    check(info.h1.length === 1, `${pathname} single h1`, JSON.stringify(info.h1));
    check(info.h2 >= 3 || is404, `${pathname} h2 depth`, String(info.h2));
    check(info.jsonLd.every((item) => item === 'ok'), `${pathname} JSON-LD`, JSON.stringify(info.jsonLd));
    check(!info.canonical.endsWith('#'), `${pathname} canonical`, info.canonical);
    check(info.overflow <= 0, `${pathname} horizontal overflow`, `${info.overflow}px`);
    check(info.missingAlt === 0, `${pathname} image alt`, `${info.missingAlt} missing`);
    check(info.duplicateIds.length === 0, `${pathname} duplicate ids`, info.duplicateIds.join(','));
    check(info.badAnchors.length === 0, `${pathname} anchors`, info.badAnchors.join(','));
    check(!seenTitles.has(info.title), `${pathname} duplicate title`, seenTitles.get(info.title) || '');
    seenTitles.set(info.title, pathname);
    if (!is404) {
      check(!seenCanonicals.has(info.canonical), `${pathname} duplicate canonical`, seenCanonicals.get(info.canonical) || '');
      seenCanonicals.set(info.canonical, pathname);
    }
    check(info.brokenImages.length === 0, `${pathname} images`, info.brokenImages.join(', '));
    check(info.textLength > 700 || is404, `${pathname} crawlable text`, `${info.textLength} chars`);
    if (!is404) {
      check(info.canonical.includes('xiaopingyi.github.io/remote-ops-agent/'), `${pathname} canonical host`, info.canonical);
      check(Boolean(info.ogTitle), `${pathname} og:title`);
      check(Boolean(info.ogImage), `${pathname} og:image`);
      check(info.robots.includes('index'), `${pathname} robots`, info.robots);
    }
    for (const href of info.links) {
      if (!href || href.startsWith('#') || /^(https?:|mailto:)/.test(href)) continue;
      internalLinks.add(new URL(href, `${BASE}${pathname}`).toString());
    }

    console.log(
      `${pathname.padEnd(20)} ${String(response?.status()).padEnd(4)} h1=${info.h1.length} h2=${info.h2} text=${info.textLength} overflow=${info.overflow} jsonld=${info.jsonLd.join(',')}`,
    );

    if (pathname === '/') {
      const faq = await page.evaluate(() => {
        const answers = [];
        for (const node of document.querySelectorAll('script[type="application/ld+json"]')) {
          try {
            const data = JSON.parse(node.textContent || '');
            const graph = data['@graph'] || [data];
            for (const item of graph) {
              if (item['@type'] !== 'FAQPage') continue;
              for (const question of item.mainEntity || []) {
                answers.push(question.acceptedAnswer?.text || '');
              }
            }
          } catch {
            // JSON-LD 解析失败已在 jsonLd 检查中报告
          }
        }
        return { answers, text: document.body.innerText.replace(/\s+/g, '') };
      });
      for (const answer of faq.answers) {
        check(
          faq.text.includes(answer.replace(/\s+/g, '')),
          'FAQ schema matches visible text',
          answer.slice(0, 24),
        );
      }
    }
  }

  for (const url of [...internalLinks].sort()) {
    const res = await context.request.get(url);
    check(res.status() === 200, `internal link ${url}`, String(res.status()));
  }
  console.log(`internal links checked: ${internalLinks.size}`);

  // No-JS: content must stay visible and readable.
  const noJs = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 1440, height: 900 } });
  const noJsPage = await noJs.newPage();
  await noJsPage.goto(`${BASE}/`, { waitUntil: 'load' });
  const noJsInfo = await noJsPage.evaluate(() => ({
    titleVisible: (() => {
      const node = document.querySelector('h1');
      if (!node) return false;
      return getComputedStyle(node).opacity !== '0' && node.getBoundingClientRect().height > 0;
    })(),
    textLength: document.body.innerText.length,
    hasJsClass: document.documentElement.classList.contains('js'),
  }));
  check(noJsInfo.titleVisible, 'no-JS hero visible');
  check(noJsInfo.textLength > 2000, 'no-JS crawlable text', String(noJsInfo.textLength));
  check(!noJsInfo.hasJsClass, 'no-JS html class');
  await noJs.close();

  // Screenshots for visual review.
  const prepare = async () => {
    await page.evaluate(() => {
      document.querySelectorAll('img[loading="lazy"]').forEach((img) => {
        img.loading = 'eager';
      });
      document.querySelectorAll('.reveal').forEach((node) => node.classList.add('is-in'));
    });
    await page.evaluate(() =>
      Promise.all([...document.images].map((img) => img.decode().catch(() => {}))),
    );
    await page.waitForTimeout(700);
  };
  await page.goto(`${BASE}/`, { waitUntil: 'load' });
  await prepare();
  await page.screenshot({ path: path.join(SHOTS, 'index-desktop.png'), fullPage: true });
  await page.screenshot({ path: path.join(SHOTS, 'index-fold.png') });
  await page.goto(`${BASE}/architecture.html`, { waitUntil: 'load' });
  await prepare();
  await page.screenshot({ path: path.join(SHOTS, 'architecture-desktop.png'), fullPage: true });

  for (const name of ['product', 'security', 'quickstart']) {
    await page.goto(`${BASE}/${name}.html`, { waitUntil: 'load' });
    await prepare();
    await page.screenshot({ path: path.join(SHOTS, `${name}-desktop.png`), fullPage: true });
  }

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${BASE}/`, { waitUntil: 'load' });
  await prepare();
  await page.screenshot({ path: path.join(SHOTS, 'index-mobile.png'), fullPage: true });
  await page.screenshot({ path: path.join(SHOTS, 'index-mobile-fold.png') });

  check(errors.length === 0, 'runtime errors', errors.join(' | '));

  if (failures.length) {
    console.error(`\nFAILURES (${failures.length})`);
    for (const failure of failures) console.error(`- ${failure}`);
    process.exitCode = 1;
  } else {
    console.log('\nALL CHECKS PASSED');
  }
} finally {
  await browser.close();
}
