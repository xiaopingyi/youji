import { startHarness } from './e2e/lib/harness.mjs'
import { launchElectron, desktopHealth } from './e2e/lib/electron.mjs'
const ctx = await startHarness()
let close = null
try {
  const desktop = await launchElectron(ctx)
  close = desktop.close
  const page = desktop.page
  page.on('console', (msg) => console.log('[console]', msg.type(), msg.text().slice(0, 200)))
  page.on('pageerror', (err) => console.log('[pageerror]', String(err).slice(0, 300)))
  for (let i = 0; i < 12; i += 1) {
    await page.waitForTimeout(2500)
    console.log('[state]', i, page.url(), 'health', await desktopHealth(ctx.token))
    const html = await page.content()
    console.log('[html]', html.slice(0, 300).replace(/\s+/g, ' '))
  }
  console.log('[baseDir]', ctx.baseDir)
} finally {
  if (close) await Promise.race([close(), new Promise((r) => setTimeout(r, 5000))])
  console.log('[kept]', ctx.baseDir)
}
