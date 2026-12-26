const fs = require('node:fs')
const path = require('node:path')

/**
 * electron-builder 的 createFilter 会固定跳过 extraResources 根部的
 * node_modules（filter.js: relative === 'node_modules'），导致内置后端缺
 * better-sqlite3 原生模块。这里在打包后补拷一次。
 */
module.exports = async function afterPack(context) {
  const webui = path.resolve(__dirname, '..')
  const source = path.join(webui, '.node-backend', 'node_modules')
  let resourcesDir
  if (context.electronPlatformName === 'darwin') {
    resourcesDir = path.join(
      context.appOutDir,
      `${context.packager.appInfo.productFilename}.app`,
      'Contents',
      'Resources',
    )
  } else {
    resourcesDir = path.join(context.appOutDir, 'resources')
  }
  const target = path.join(resourcesDir, 'node-backend', 'node_modules')
  if (!fs.existsSync(source)) {
    throw new Error(`缺少后端依赖：${source}（先运行 npm run stage:backend）`)
  }
  fs.rmSync(target, { recursive: true, force: true })
  fs.cpSync(source, target, { recursive: true })
  console.log(`已补拷后端原生依赖：${target}`)
}
