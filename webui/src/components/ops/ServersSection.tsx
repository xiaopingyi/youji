import { Fragment, memo, useEffect, useState } from 'react'
import { Button, Empty, Select, Space, Tag, message } from 'antd'
import {
  CloudServerOutlined,
  PlusOutlined,
  ReloadOutlined,
  SettingOutlined,
} from '@ant-design/icons'

import {
  api,
  type OpsFindingInfo,
  type OpsMonitoringInfo,
  type OpsResourceInfo,
  type ServerTargetInfo,
} from '../../api'

interface Props {
  workspaceId: string | null
  resources: OpsResourceInfo[]
  projects: ServerTargetInfo[]
  onReload: () => void
  onOpenJobs: () => void
  onOpenWiki: () => void
  onScan: (serverId: string) => void
  onOpenConnections?: () => void
}

export const ServersSection = memo(function ServersSection({
  workspaceId,
  resources,
  projects,
  onReload,
  onOpenJobs,
  onOpenWiki,
  onScan,
  onOpenConnections,
}: Props) {
  const [bulkAdding, setBulkAdding] = useState(false)
  const [monitoring, setMonitoring] = useState<OpsMonitoringInfo | null>(null)
  const [findings, setFindings] = useState<OpsFindingInfo[]>([])

  useEffect(() => {
    if (!workspaceId) {
      setMonitoring(null)
      setFindings([])
      return
    }
    let alive = true
    Promise.allSettled([
      api.getMonitoring(workspaceId),
      api.listFindings(workspaceId, { status: 'active', limit: 500 }),
    ]).then(([monitorResult, findingResult]) => {
      if (!alive) return
      setMonitoring(monitorResult.status === 'fulfilled' ? monitorResult.value : null)
      setFindings(findingResult.status === 'fulfilled' ? findingResult.value : [])
    })
    return () => {
      alive = false
    }
  }, [workspaceId])

function resolveEndpoint(project: ServerTargetInfo) {
  const resolved = project.resolved_ssh
  if (project.address && project.address.trim()) {
    return {
      address: `${project.address}:${project.ssh_port}`,
      source: 'direct' as const,
      host: project.address,
    }
  }
  if (resolved?.hostname) {
    const port = resolved.port || project.ssh_port
    /* hostname 与 config_alias 同名时说明只是把别名原样回填，没解析出真实地址。
       这种主机一旦测试失败，显示 "canlian-210:22" 会被误读成可达 IP。 */
    const unresolvedAlias =
      resolved.hostname === project.config_alias ||
      resolved.hostname === project.alias
    return {
      address: unresolvedAlias
        ? `别名 ${resolved.hostname}（未解析）`
        : `${resolved.hostname}:${port}`,
      source: unresolvedAlias ? ('alias' as const) : ('resolved' as const),
      host: resolved.hostname,
    }
  }
  if (project.config_alias) {
    return {
      address: `SSH 配置 ${project.config_alias}`,
      source: 'alias' as const,
      host: project.config_alias,
    }
  }
  return null
}

/* 判断一台已配置主机是否「具备连接信息」：
   有直连地址、有 ssh config 解析结果，或至少配了别名，才算加入后能采集。
   没有连接信息的主机照样列出来，但加入按钮置灰——避免点了才发现连不上。 */
function isReachable(project: ServerTargetInfo) {
  return resolveEndpoint(project) !== null
}

  const addResource = async (serverId: string) => {
    if (!workspaceId) return
    try {
      await api.addProjectResource(workspaceId, { server_id: serverId })
      message.success('已加入项目，快扫任务已提交')
      onReload()
      onOpenJobs()
    } catch (error) {
      message.error(`添加服务器失败：${String(error)}`)
    }
  }

  /* 批量加入：逐台串行，失败的累积到末尾一次性汇报，
     避免 9 台主机弹出 9 个 toast 把失败信息淹掉 */
  const addAllReachable = async () => {
    if (!workspaceId) return
    const targets = availableProjects.filter(isReachable)
    if (!targets.length) return
    setBulkAdding(true)
    let ok = 0
    const failed: string[] = []
    for (const project of targets) {
      try {
        await api.addProjectResource(workspaceId, {
          server_id: project.alias,
        })
        ok += 1
      } catch (error) {
        failed.push(project.name || project.alias)
        if (failed.length === 1) {
          // 只保留首个失败原因，便于定位是不是同一类问题
          console.error('批量加入失败', project.alias, error)
        }
      }
    }
    setBulkAdding(false)
    if (ok) message.success(`已加入 ${ok} 台服务器，快扫任务已提交`)
    if (failed.length) {
      message.warning(`${failed.length} 台加入失败：${failed.join('、')}`)
    }
    onReload()
    if (ok) onOpenJobs()
  }

  const monitoringByServer = new Map(
    (monitoring?.servers ?? []).map((item) => [item.server_id, item]),
  )
  const findingsByServer = new Map<string, number>()
  for (const finding of findings) {
    findingsByServer.set(finding.server_id, (findingsByServer.get(finding.server_id) ?? 0) + 1)
  }
  const metricMax = (metrics: Array<{ metric: string; value: number }> | undefined, name: string) => {
    const values = (metrics ?? [])
      .filter((item) => item.metric === name)
      .map((item) => Number(item.value))
      .filter((value) => Number.isFinite(value))
    return values.length ? Math.max(...values) : null
  }
  const relativeTime = (value: string | null) => {
    if (!value) return '未采样'
    const time = Date.parse(value)
    if (!Number.isFinite(time)) return value
    const minutes = Math.round((Date.now() - time) / 60_000)
    if (minutes < 1) return '刚刚'
    if (minutes < 60) return `${minutes} 分钟前`
    const hours = Math.round(minutes / 60)
    if (hours < 24) return `${hours} 小时前`
    return `${Math.round(hours / 24)} 天前`
  }

  const availableProjects = projects.filter(
    (item) =>
      item.enabled !== false &&
      !item.jump_only &&
      !resources.some((resource) => resource.resource_id === item.alias),
  )

  /* 待加入清单：按「能连的在前、连接异常的沉底」排一次，
     异常组前插一条分隔线。不给每组加标题——10 台主机切 5 个组标题，
     标题比内容还重；分组信息放在行内副行就够了。 */
  const orderedCandidates = [...availableProjects].sort((a, b) => {
    const rank = (p: ServerTargetInfo) => (p.last_test_ok === false ? 1 : 0)
    const diff = rank(a) - rank(b)
    if (diff !== 0) return diff
    return (a.name || a.alias).localeCompare(b.name || b.alias)
  })
  const firstFailingIndex = orderedCandidates.findIndex(
    (item) => item.last_test_ok === false,
  )
  const failedProjects = orderedCandidates.filter(
    (item) => item.last_test_ok === false,
  )

  /* 「服务器」是运维页的第一个分组：业务视角看主机，配置动作仍回设置中心 */
  type ServerRow = OpsResourceInfo & { target?: ServerTargetInfo }
  const serverRows: ServerRow[] = resources.map((item) => ({
    ...item,
    target: projects.find((project) => project.alias === item.resource_id),
  }))

  /* 按连接分组切段，空分组归到「未分组」并永远排最后 */
  const serverGroupMap = new Map<string, ServerRow[]>()
  for (const row of serverRows) {
    const key = row.target?.group_name?.trim() || '未分组'
    const list = serverGroupMap.get(key)
    if (list) list.push(row)
    else serverGroupMap.set(key, [row])
  }
  const serverGroups = [...serverGroupMap.entries()]
    .map(([name, rows]) => ({ name, rows }))
    .sort((a, b) =>
      a.name === '未分组' ? 1 : b.name === '未分组' ? -1 : a.name.localeCompare(b.name),
    )

  /* 单台主机卡片：状态点 → 名称 → 地址 → 元信息 → 动作，与未纳管清单同一套信息顺序 */
  const renderServerGrid = (rows: ServerRow[]) => (
    <div className="ops-server-grid">
      {rows.map((row) => {
        const target = row.target
        const name =
          target?.name && target.name !== row.resource_id
            ? target.name
            : row.resource_id
        const testFailed = target?.last_test_ok === false
        const testOk = target?.last_test_ok === true
        const endpoint = target ? resolveEndpoint(target) : null
        const loginUser = target
          ? target.ssh_user || target.resolved_ssh?.user || null
          : null
        return (
          <div className="ops-server-card" key={row.resource_id}>
            <div className="ops-server-head">
              <span
                className={`ops-server-icon${
                  testOk ? ' is-ok' : testFailed ? ' is-error' : ''
                }`}
                title={
                  testOk
                    ? '最近连通性测试通过'
                    : testFailed
                      ? `最近测试失败：${target?.last_test_error || '未知原因'}`
                      : '暂无连通性测试记录'
                }
              >
                <CloudServerOutlined />
              </span>
              <div className="ops-server-title">
                <strong title={name}>{name}</strong>
                {/* 名称与资源 id 相同时副行只是复读，不再重复一遍 */}
                {name !== row.resource_id ? (
                  <span title={row.resource_id}>{row.resource_id}</span>
                ) : null}
              </div>
              {row.enabled ? null : (
                <Tag className="kb-tag">已停用</Tag>
              )}
            </div>
            <div className="ops-server-addr">
              {endpoint ? (
                <span
                  className="ops-mono"
                  title={
                    endpoint.source === 'alias'
                      ? '地址来自 ssh config 别名，取决于本机解析'
                      : undefined
                  }
                >
                  {endpoint.address}
                </span>
              ) : (
                <span className="ops-server-muted">未配置地址</span>
              )}
            </div>
            <div className="ops-server-meta">
              <span>{loginUser || '未填用户'}</span>
              <span className="ops-server-dot">·</span>
              <span>{target?.group_name || '未分组'}</span>
              {row.role ? (
                <>
                  <span className="ops-server-dot">·</span>
                  <span>{row.role}</span>
                </>
              ) : null}
            </div>
            {(() => {
              const monitor = monitoringByServer.get(row.resource_id)
              const metrics = monitor?.metrics
              const cpu = metricMax(metrics, 'cpu.percent')
              const memory = metricMax(metrics, 'memory.percent')
              const disk = metricMax(metrics, 'disk.percent')
              const alerts = monitor?.alerts?.length ?? 0
              const findingCount = findingsByServer.get(row.resource_id) ?? 0
              return (
                <div className="ops-server-health">
                  <span>{relativeTime(monitor?.last_sample_at ?? null)}</span>
                  {cpu !== null ? <span>CPU {Math.round(cpu)}%</span> : null}
                  {memory !== null ? <span>内存 {Math.round(memory)}%</span> : null}
                  {disk !== null ? (
                    <span className={disk >= 90 ? 'is-danger' : ''}>
                      磁盘 {Math.round(disk)}%
                    </span>
                  ) : null}
                  {alerts > 0 ? <span className="is-danger">告警 {alerts}</span> : null}
                  {findingCount > 0 ? (
                    <span className="is-warning">隐患 {findingCount}</span>
                  ) : null}
                </div>
              )
            })()}
            <div className="ops-server-foot">
              <Button
                size="small"
                icon={<ReloadOutlined />}
                onClick={() => onScan(row.resource_id)}
              >
                采集
              </Button>
              <Button
                size="small"
                type="text"
                onClick={() => onOpenWiki()}
              >
                查看 Wiki
              </Button>
            </div>
          </div>
        )
      })}
    </div>
  )

  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <div className="ops-block-head">
        <div className="ops-block-copy">
          <div className="ops-block-title">项目服务器</div>
          <div className="ops-block-hint">
            只有加入当前工作区的服务器才会参与采集、巡检、监控与备份。
            连接地址与凭据统一在设置中心维护，这里只管纳管范围。
          </div>
        </div>
        <Space size={8}>
          {/* 已有服务器时仍需要继续添加的入口，否则加完第一台就断了后续动作 */}
          {serverRows.length > 0 && availableProjects.length > 0 ? (
            <Select
              className="ops-add-server"
              placeholder={`添加服务器（还有 ${availableProjects.length} 台可用）`}
              value={null}
              onSelect={(value) => {
                if (value) void addResource(value)
              }}
              suffixIcon={<PlusOutlined />}
              popupMatchSelectWidth={280}
              options={availableProjects.map((item) => ({
                value: item.alias,
                label:
                  item.name && item.name !== item.alias
                    ? `${item.name} · ${item.alias}`
                    : item.alias,
              }))}
            />
          ) : null}
          <Button icon={<SettingOutlined />} onClick={onOpenConnections}>
            连接与凭据配置
          </Button>
        </Space>
      </div>
      {serverRows.length === 0 ? (
        availableProjects.length > 0 ? (
          <div className="ops-onboard">
            <div className="ops-onboard-head">
              <span className="ops-onboard-head-icon">
                <CloudServerOutlined />
              </span>
              <div className="ops-onboard-head-copy">
                <div className="ops-onboard-title">
                  这个工作区还没有纳入服务器
                </div>
                <div className="ops-onboard-desc">
                  下面是从「连接」里读到、还没加入的主机。加入后会自动提交一次只读快扫，
                  采集结果进入 Wiki，不会修改远端任何文件。
                </div>
              </div>
              {availableProjects.filter(isReachable).length > 1 ? (
                <div className="ops-onboard-head-action">
                  <Button
                    type="primary"
                    icon={<PlusOutlined />}
                    loading={bulkAdding}
                    onClick={() => void addAllReachable()}
                  >
                    全部加入（{availableProjects.filter(isReachable).length}）
                  </Button>
                </div>
              ) : null}
            </div>

            <div className="ops-onboard-list">
              <div className="ops-onboard-list-head">
                <span className="ops-onboard-list-title">可加入的主机</span>
                <span className="ops-onboard-list-count">
                  {availableProjects.length}
                </span>
                <span className="ops-onboard-list-hint">
                  {failedProjects.length
                    ? `前 ${orderedCandidates.length - failedProjects.length} 台可直接加入，${failedProjects.length} 台连接异常已置底`
                    : '最近连通性测试均已通过'}
                </span>
              </div>
              {/* 连接异常的主机集中沉底，前面插一条分隔线说明为什么排在下面 */}
              {orderedCandidates.map((project, index) => {
                const endpoint = resolveEndpoint(project)
                const reachable = endpoint !== null
                const displayName =
                  project.name && project.name !== project.alias
                    ? project.name
                    : project.alias
                /* 用户也可能只写在 ssh config 里，两处取非空的那个 */
                const loginUser =
                  project.ssh_user || project.resolved_ssh?.user || null
                const authLabel =
                  project.auth_method === 'key'
                    ? '密钥'
                    : project.auth_method === 'agent'
                      ? 'SSH Agent'
                      : project.auth_method === 'password'
                        ? '密码'
                        : ''
                const testFailed = project.last_test_ok === false
                const testOk = project.last_test_ok === true
                return (
                  <Fragment key={project.alias}>
                  {index === firstFailingIndex && firstFailingIndex > 0 ? (
                    <div className="ops-onboard-group">
                      <span className="ops-onboard-group-name">连接异常</span>
                      <span className="ops-onboard-group-line" aria-hidden="true" />
                    </div>
                  ) : null}
                  <div className="ops-onboard-row">
                    <span
                      className={`ops-onboard-glyph${
                        testOk
                          ? ' is-ok'
                          : testFailed
                            ? ' is-error'
                            : reachable
                              ? ''
                              : ' is-unknown'
                      }`}
                      title={
                        testOk
                          ? '最近一次连通性测试通过'
                          : testFailed
                            ? `最近测试失败：${project.last_test_error || '未知原因'}`
                            : reachable
                              ? '尚未做过连通性测试'
                              : '缺少连接地址，加入后无法采集'
                      }
                    >
                      <CloudServerOutlined />
                    </span>

                    <div className="ops-onboard-identity">
                      <span className="ops-onboard-name">
                        <span title={displayName}>{displayName}</span>
                        {displayName !== project.alias ? (
                          <Tag className="kb-tag">{project.alias}</Tag>
                        ) : null}
                      </span>
                      <span className="ops-onboard-sub">
                        <span>{project.group_name || '未分组'}</span>
                        <span className="ops-onboard-sub-dot">·</span>
                        <span>
                          {loginUser || '未填 SSH 用户'}
                          {authLabel ? ` · ${authLabel}` : ''}
                        </span>
                      </span>
                    </div>

                    <div className="ops-onboard-conn">
                      <span
                        className={`ops-onboard-addr${endpoint ? '' : ' is-empty'}`}
                        title={endpoint?.address}
                      >
                        {endpoint?.address || '未配置地址'}
                      </span>
                      <span
                        className={`ops-onboard-conn-note${
                          testFailed ? ' is-error' : ''
                        }`}
                      >
                        {testFailed
                          ? '连接测试失败'
                          : testOk
                            ? '最近测试通过'
                            : endpoint?.source === 'alias'
                              ? '依赖 ssh config 别名'
                              : endpoint
                                ? '未测试'
                                : '需先在设置中补地址'}
                      </span>
                    </div>

                    <div className="ops-onboard-action">
                      {/* 十行同款主色按钮会把页面点满蓝块，主色留给 hover 与批量动作 */}
                      <Button
                        size="small"
                        disabled={!reachable}
                        onClick={() => void addResource(project.alias)}
                      >
                        加入
                      </Button>
                    </div>
                  </div>
                  </Fragment>
                )
              })}
            </div>
          </div>
        ) : (
          <Empty
            className="ops-empty-card"
            description="还没有配置任何主机，先在设置中心的「连接」里添加"
          />
        )
      ) : (
        <>
          {/* 有多台且分了组时按组切段：运维看机器永远是「先找环境，再找主机」 */}
          {serverGroups.length > 1
            ? serverGroups.map((group) => (
                <div className="ops-server-section" key={group.name}>
                  <div className="ops-server-section-head">
                    <span className="ops-server-section-title">{group.name}</span>
                    <span className="ops-section-count">{group.rows.length}</span>
                    <span className="ops-server-section-line" aria-hidden="true" />
                  </div>
                  {renderServerGrid(group.rows)}
                </div>
              ))
            : renderServerGrid(serverRows)}
        </>
      )}
    </Space>
  )
})
