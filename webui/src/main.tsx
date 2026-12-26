import ReactDOM from 'react-dom/client'

import 'antd/dist/reset.css'
import './styles/index.css'
import './styles/device-gate.css'
import './extensions'
import App from './App'
import { DeviceGate } from './app/DeviceGate'
import { applyDisplayPrefs, readDisplayPrefs } from './app/displayPrefs'
import { initApiBase, isRemoteConnection, setRemoteMode } from './api/client'

if (typeof navigator !== 'undefined' && navigator.userAgent.includes('Electron')) {
  document.documentElement.classList.add('is-electron')
}

applyDisplayPrefs(readDisplayPrefs())

/**
 * 启动前先确定后端地址：桌面端可能连的是远程服务器，而不是本机。
 * 这一步必须早于任何 API 调用，否则 withBase 会拿到错误的 base。
 */
async function boot(): Promise<void> {
  const bridge = typeof window === 'undefined' ? undefined : window.opsDesktop
  if (bridge?.getConnection) {
    try {
      const connection = await bridge.getConnection()
      setRemoteMode(connection?.mode === 'remote')
    } catch {
      // 读取失败按本机处理，与旧版本行为一致。
      setRemoteMode(false)
    }
  }
  await initApiBase()

  if (isRemoteConnection()) {
    document.documentElement.classList.add('is-remote')
  }

  // DeviceGate 只决定"显示哪个界面"，不承担安全职责：
  // 真正的授权由后端 onRequest hook 对每个 API 请求校验，绕过此门禁也拿不到任何数据。
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <DeviceGate>
      <App />
    </DeviceGate>,
  )
}

void boot()
