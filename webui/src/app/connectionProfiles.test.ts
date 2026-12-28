import { describe, expect, it } from 'vitest'

import {
  connectionDisplayName,
  connectionShortName,
  consumeAddConnectionProfile,
  countRunningSessions,
  defaultNameFromUrl,
  errorProbeResult,
  isCurrentTarget,
  probeStateTone,
  requestAddConnectionProfile,
} from './connectionProfiles'

function probe(
  state: DesktopConnectionProbeResult['state'],
  message: string | null = null,
): DesktopConnectionProbeResult {
  return {
    state,
    reachable: state !== 'unreachable' && state !== 'invalid',
    authenticated: state === 'ok' ? true : state === 'unauthorized' ? false : null,
    bootstrapped: null,
    deviceCount: null,
    status: null,
    message,
  }
}

const connection: DesktopConnection = {
  mode: 'remote',
  baseUrl: 'http://192.168.1.226:8787',
  name: '家里的 NAS',
  hasToken: true,
  activeProfileId: 'p-nas',
  profiles: [
    {
      id: 'p-nas',
      name: '家里的 NAS',
      baseUrl: 'http://192.168.1.226:8787',
      hasToken: true,
      lastUsedAt: null,
      updatedAt: null,
    },
    {
      id: 'p-company',
      name: '公司服务器',
      baseUrl: 'https://youji.company.example',
      hasToken: true,
      lastUsedAt: null,
      updatedAt: null,
    },
  ],
}

describe('连接配置辅助函数', () => {
  it('把探测状态映射为清晰的标签与色调', () => {
    expect(probeStateTone(probe('ok'))).toMatchObject({ tone: 'ok', label: '在线' })
    expect(probeStateTone(probe('unauthorized'))).toMatchObject({
      tone: 'error',
      label: '凭证失效',
    })
    expect(probeStateTone(probe('needs-auth'))).toMatchObject({
      tone: 'warn',
      label: '未授权',
    })
    expect(probeStateTone(probe('uninitialized'))).toMatchObject({
      tone: 'warn',
      label: '待初始化',
    })
    expect(probeStateTone(probe('unreachable', '连接超时'))).toMatchObject({
      tone: 'error',
      label: '无法连接',
      detail: '连接超时',
    })
    expect(probeStateTone(probe('invalid', '该地址不是 YOUJI 服务器'))).toMatchObject({
      tone: 'error',
      label: '地址无效',
    })
    expect(probeStateTone(probe('error'))).toMatchObject({ tone: 'error', label: '检测失败' })
    expect(probeStateTone(null)).toMatchObject({ tone: 'muted', label: '未检测' })
  })

  it('当前连接显示名称优先使用激活配置名称', () => {
    expect(connectionDisplayName(connection)).toBe('家里的 NAS')
    expect(connectionShortName(connection)).toBe('家里的 NAS')
    expect(connectionDisplayName({ ...connection, mode: 'local', name: null })).toBe(
      '本机模式',
    )
    expect(connectionShortName({ ...connection, mode: 'local', name: null })).toBe('本机')
    expect(
      connectionDisplayName({
        ...connection,
        name: null,
        activeProfileId: 'p-company',
      }),
    ).toBe('公司服务器')
  })

  it('判断目标是否就是当前连接', () => {
    expect(isCurrentTarget(connection, { kind: 'local' })).toBe(false)
    expect(isCurrentTarget(connection, { kind: 'profile', profileId: 'p-nas' })).toBe(true)
    expect(isCurrentTarget(connection, { kind: 'profile', profileId: 'p-company' })).toBe(
      false,
    )
    const local = { ...connection, mode: 'local' as const, activeProfileId: null }
    expect(isCurrentTarget(local, { kind: 'local' })).toBe(true)
    expect(isCurrentTarget(local, { kind: 'profile', profileId: 'p-nas' })).toBe(false)
  })

  it('统计运行中的任务数并去重当前会话', () => {
    const sessions = [
      { id: 's1', last_run_status: 'running' },
      { id: 's2', last_run_status: 'waiting_approval' },
      { id: 's3', last_run_status: 'succeeded' },
      { id: 's4', last_run_status: null },
    ]
    expect(countRunningSessions(sessions)).toBe(2)
    expect(
      countRunningSessions(sessions, { session_id: 's1', status: 'running' }),
    ).toBe(2)
    expect(
      countRunningSessions(sessions, { session_id: 's4', status: 'queued' }),
    ).toBe(3)
    expect(
      countRunningSessions(sessions, { session_id: 's4', status: 'succeeded' }),
    ).toBe(2)
  })

  it('从地址推导默认名称', () => {
    expect(defaultNameFromUrl('http://192.168.1.226:8787/')).toBe('192.168.1.226:8787')
    expect(defaultNameFromUrl('https://youji.example.com')).toBe('youji.example.com')
    expect(defaultNameFromUrl('')).toBe('远程服务器')
  })

  it('错误探测结果统一为 error 状态', () => {
    expect(errorProbeResult('超时')).toMatchObject({
      state: 'error',
      reachable: false,
      message: '超时',
    })
  })

  it('添加服务器请求标记只消费一次', () => {
    expect(consumeAddConnectionProfile()).toBe(false)
    requestAddConnectionProfile()
    expect(consumeAddConnectionProfile()).toBe(true)
    expect(consumeAddConnectionProfile()).toBe(false)
  })
})
