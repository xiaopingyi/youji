/**
 * 远程服务器连通性与设备凭证探测。
 *
 * 只做只读请求：
 * 1. GET {baseUrl}/api/device-access/status —— 判断是否可达、是否已初始化
 * 2. GET {baseUrl}/api/sessions（带设备凭证）—— 判断凭证是否有效
 *
 * 返回统一的 state，供切换器、设置面板和接入页展示清晰反馈。
 */

const PROBE_TIMEOUT_MS = 4000

function timeoutMessage(error) {
  const name = error && error.name
  if (name === 'TimeoutError' || name === 'AbortError') return '连接超时'
  return '请检查地址与网络或服务器是否已启动'
}

function result(state, extra = {}) {
  return {
    state,
    reachable: false,
    authenticated: null,
    bootstrapped: null,
    deviceCount: null,
    status: null,
    message: null,
    ...extra,
  }
}

function timeoutSignal(timeoutMs) {
  if (typeof AbortSignal === 'undefined' || typeof AbortSignal.timeout !== 'function') {
    return undefined
  }
  return AbortSignal.timeout(timeoutMs)
}

async function probeRemote({
  baseUrl,
  token,
  timeoutMs = PROBE_TIMEOUT_MS,
  fetchImpl = fetch,
}) {
  const normalized = String(baseUrl || '')
    .trim()
    .replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(normalized)) {
    return result('invalid', {
      message: '服务器地址必须以 http:// 或 https:// 开头',
    })
  }

  let statusResponse
  try {
    statusResponse = await fetchImpl(`${normalized}/api/device-access/status`, {
      cache: 'no-store',
      signal: timeoutSignal(timeoutMs),
    })
  } catch (error) {
    return result('unreachable', { message: timeoutMessage(error) })
  }
  if (!statusResponse.ok) {
    return result('invalid', {
      reachable: true,
      status: statusResponse.status,
      message: `服务器返回 ${statusResponse.status}`,
    })
  }

  let body = null
  try {
    body = await statusResponse.json()
  } catch {
    body = null
  }
  if (!body || typeof body.bootstrapped !== 'boolean') {
    return result('invalid', {
      reachable: true,
      status: statusResponse.status,
      message: '该地址不是 YOUJI 服务器',
    })
  }

  const bootstrapped = body.bootstrapped
  const deviceCount = typeof body.deviceCount === 'number' ? body.deviceCount : null
  if (!token) {
    return result(bootstrapped ? 'needs-auth' : 'uninitialized', {
      reachable: true,
      authenticated: false,
      bootstrapped,
      deviceCount,
      status: statusResponse.status,
    })
  }

  let sessionsResponse
  try {
    sessionsResponse = await fetchImpl(`${normalized}/api/sessions`, {
      cache: 'no-store',
      headers: { Authorization: `Bearer ${token}` },
      signal: timeoutSignal(timeoutMs),
    })
  } catch (error) {
    return result('unreachable', {
      bootstrapped,
      deviceCount,
      message: timeoutMessage(error),
    })
  }
  if (sessionsResponse.ok) {
    return result('ok', {
      reachable: true,
      authenticated: true,
      bootstrapped,
      deviceCount,
      status: sessionsResponse.status,
    })
  }
  if (sessionsResponse.status === 401 || sessionsResponse.status === 403) {
    return result('unauthorized', {
      reachable: true,
      authenticated: false,
      bootstrapped,
      deviceCount,
      status: sessionsResponse.status,
      message: '设备凭证无效或已撤销',
    })
  }
  return result('error', {
    reachable: true,
    bootstrapped,
    deviceCount,
    status: sessionsResponse.status,
    message: `服务器返回 ${sessionsResponse.status}`,
  })
}

module.exports = { PROBE_TIMEOUT_MS, probeRemote }
