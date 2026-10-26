import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Alert,
  Button,
  Card,
  Drawer,
  Empty,
  Input,
  List,
  Select,
  Space,
  Spin,
  Table,
  Tabs,
  Tag,
  Typography,
  message,
} from 'antd'
import { ReloadOutlined, PlusOutlined } from '@ant-design/icons'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

import {
  api,
  type OpsBackupInfo,
  type OpsJobInfo,
  type OpsResourceInfo,
  type OpsWikiPageDetail,
  type OpsWikiPageInfo,
  type ServerTargetInfo,
  type WorkspaceInfo,
} from '../api'
import { formatTime } from '../status'

const { Text } = Typography

interface Props {
  open: boolean
  onClose: () => void
  workspaces: WorkspaceInfo[]
  defaultWorkspaceId: string | null
  projects: ServerTargetInfo[]
}

function statusColor(status: string) {
  if (status === 'succeeded') return 'green'
  if (status === 'failed') return 'red'
  if (status === 'partial') return 'orange'
  if (status === 'running') return 'blue'
  return 'default'
}

export function OpsDrawer({
  open,
  onClose,
  workspaces,
  defaultWorkspaceId,
  projects,
}: Props) {
  const [workspaceId, setWorkspaceId] = useState<string | null>(null)
  const [tab, setTab] = useState('wiki')
  const [resources, setResources] = useState<OpsResourceInfo[]>([])
  const [pages, setPages] = useState<OpsWikiPageInfo[]>([])
  const [selectedPage, setSelectedPage] = useState<string | null>(null)
  const [pageDetail, setPageDetail] = useState<OpsWikiPageDetail | null>(null)
  const [note, setNote] = useState('')
  const [jobs, setJobs] = useState<OpsJobInfo[]>([])
  const [backupServer, setBackupServer] = useState<string | null>(null)
  const [backupPath, setBackupPath] = useState('')
  const [backups, setBackups] = useState<OpsBackupInfo[]>([])
  const [loading, setLoading] = useState(false)
  const [jobLoading, setJobLoading] = useState(false)

  useEffect(() => {
    if (!open) return
    setWorkspaceId((current) => current || defaultWorkspaceId || workspaces[0]?.id || null)
  }, [open, defaultWorkspaceId, workspaces])

  const loadWorkspace = useCallback(async () => {
    if (!workspaceId) {
      setResources([])
      setPages([])
      setJobs([])
      return
    }
    setLoading(true)
    try {
      const [nextResources, nextPages, nextJobs] = await Promise.all([
        api.listProjectResources(workspaceId),
        api.listWikiPages(workspaceId),
        api.listJobs(workspaceId, 20),
      ])
      setResources(nextResources)
      setPages(nextPages)
      setJobs(nextJobs)
      setBackupServer(
        (current) => current || nextResources[0]?.resource_id || null,
      )
      setSelectedPage((current) => {
        if (current && !nextPages.some((item) => item.id === current)) {
          setPageDetail(null)
          return null
        }
        return current
      })
    } catch (error) {
      message.error(`加载运维数据失败：${String(error)}`)
    } finally {
      setLoading(false)
    }
  }, [workspaceId])

  useEffect(() => {
    if (open) void loadWorkspace()
  }, [open, loadWorkspace])

  useEffect(() => {
    if (!selectedPage) {
      setPageDetail(null)
      return
    }
    let alive = true
    api
      .getWikiPage(selectedPage)
      .then((detail) => {
        if (alive) {
          setPageDetail(detail)
          setNote(detail.note_md || '')
        }
      })
      .catch((error) => message.error(`读取 Wiki 页面失败：${String(error)}`))
    return () => {
      alive = false
    }
  }, [selectedPage])

  const projectPages = useMemo(
    () => pages.filter((item) => item.scope_type === 'project'),
    [pages],
  )
  const serverPages = useMemo(
    () => pages.filter((item) => item.scope_type === 'server'),
    [pages],
  )

  const submitScan = async (serverId?: string) => {
    if (!workspaceId) return
    setJobLoading(true)
    try {
      await api.scanProject(workspaceId, {
        servers: serverId ? [serverId] : [],
        mode: 'quick',
      })
      message.success('已提交只读采集任务')
      await loadWorkspace()
      setTab('jobs')
    } catch (error) {
      message.error(`提交任务失败：${String(error)}`)
    } finally {
      setJobLoading(false)
    }
  }

  const addResource = async (serverId: string) => {
    if (!workspaceId) return
    try {
      await api.addProjectResource(workspaceId, { server_id: serverId })
      message.success('已加入项目，快扫任务已提交')
      await loadWorkspace()
      setTab('jobs')
    } catch (error) {
      message.error(`添加服务器失败：${String(error)}`)
    }
  }

  const saveNote = async () => {
    if (!pageDetail) return
    try {
      await api.updateWikiNote(pageDetail.id, note)
      message.success('备注已保存')
      const detail = await api.getWikiPage(pageDetail.id)
      setPageDetail(detail)
    } catch (error) {
      message.error(`保存备注失败：${String(error)}`)
    }
  }

  const loadBackups = async () => {
    if (!workspaceId || !backupServer || !backupPath.trim()) {
      setBackups([])
      return
    }
    try {
      setBackups(await api.listBackups(workspaceId, backupServer, backupPath.trim()))
    } catch (error) {
      message.error(`加载备份失败：${String(error)}`)
    }
  }

  const availableProjects = projects.filter(
    (item) =>
      item.enabled !== false &&
      !item.jump_only &&
      !resources.some((resource) => resource.resource_id === item.alias),
  )

  const wikiContent = (
    <div style={{ display: 'flex', gap: 16, minHeight: 420 }}>
      <div style={{ width: 260, borderRight: '1px solid #f0f0f0', paddingRight: 12 }}>
        <Space direction="vertical" size="small" style={{ width: '100%' }}>
          <Text type="secondary">项目页</Text>
          <List
            size="small"
            dataSource={projectPages}
            locale={{ emptyText: '尚未生成' }}
            renderItem={(item) => (
              <List.Item
                style={{ cursor: 'pointer', background: selectedPage === item.id ? '#f5f7ff' : undefined }}
                onClick={() => setSelectedPage(item.id)}
              >
                <Text strong={selectedPage === item.id}>{item.title}</Text>
              </List.Item>
            )}
          />
          <Text type="secondary" style={{ marginTop: 12 }}>服务器页</Text>
          <List
            size="small"
            dataSource={serverPages}
            locale={{ emptyText: '尚未采集' }}
            renderItem={(item) => (
              <List.Item
                style={{ cursor: 'pointer', background: selectedPage === item.id ? '#f5f7ff' : undefined }}
                onClick={() => setSelectedPage(item.id)}
              >
                <div>
                  <Text strong={selectedPage === item.id}>{item.title}</Text>
                  {item.freshness_at ? (
                    <div><Text type="secondary" style={{ fontSize: 12 }}>{formatTime(item.freshness_at)}</Text></div>
                  ) : null}
                </div>
              </List.Item>
            )}
          />
        </Space>
      </div>
      <div style={{ flex: 1, overflow: 'auto', maxHeight: 'calc(100vh - 220px)' }}>
        {pageDetail ? (
          <Card
            size="small"
            title={pageDetail.title}
            extra={<Tag>v{pageDetail.current_version}</Tag>}
          >
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{pageDetail.content_md}</ReactMarkdown>
            <Card size="small" title="人工备注" style={{ marginTop: 16 }}>
              <Input.TextArea
                rows={4}
                value={note}
                onChange={(event) => setNote(event.target.value)}
                placeholder="备注与采集事实分开保存；支持 Markdown"
              />
              <Space style={{ marginTop: 8 }}>
                <Button onClick={() => void saveNote()}>保存备注</Button>
              </Space>
            </Card>
            <div style={{ marginTop: 12 }}>
              <Text type="secondary">
                版本：{pageDetail.versions.map((item) => `v${item.version}`).join('、')}
              </Text>
            </div>
          </Card>
        ) : (
          <Empty description="选择左侧页面查看确定性事实" />
        )}
      </div>
    </div>
  )

  const backupContent = (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Alert
        type="info"
        showIcon
        message="备份列表只读；恢复/删除请通过对话由 Agent 发起，并走审批。"
      />
      <Space wrap>
        <Select
          style={{ width: 220 }}
          placeholder="选择服务器"
          value={backupServer || undefined}
          onChange={setBackupServer}
          options={resources.map((item) => ({
            value: item.resource_id,
            label: item.role ? `${item.resource_id} · ${item.role}` : item.resource_id,
          }))}
        />
        <Input
          style={{ width: 360 }}
          placeholder="远程文件绝对路径，例如 /opt/app/app.jar"
          value={backupPath}
          onChange={(event) => setBackupPath(event.target.value)}
        />
        <Button onClick={() => void loadBackups()}>查询版本</Button>
      </Space>
      <Table<OpsBackupInfo>
        size="small"
        rowKey="id"
        dataSource={backups}
        pagination={false}
        columns={[
          { title: '版本', dataIndex: 'version', width: 80 },
          { title: '类型', dataIndex: 'kind', width: 90 },
          { title: '位置', dataIndex: 'destination', width: 100 },
          { title: '大小', dataIndex: 'size_bytes', render: (value) => `${Math.round(Number(value) / 1024)} KB` },
          { title: '状态', dataIndex: 'status', render: (value) => <Tag color={statusColor(value)}>{value}</Tag> },
          { title: '备份路径', dataIndex: 'backup_path', ellipsis: true },
          { title: '时间', dataIndex: 'created_at', render: (value) => (value ? formatTime(value) : '—') },
        ]}
      />
    </Space>
  )

  const jobsContent = (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Space>
        <Button icon={<ReloadOutlined />} onClick={() => void loadWorkspace()}>刷新</Button>
        <Button type="primary" loading={jobLoading} onClick={() => void submitScan()}>
          采集全部服务器
        </Button>
      </Space>
      <Table<OpsJobInfo>
        size="small"
        rowKey="id"
        dataSource={jobs}
        pagination={false}
        columns={[
          { title: '类型', dataIndex: 'job_type', width: 120 },
          { title: '状态', dataIndex: 'status', width: 110, render: (value) => <Tag color={statusColor(value)}>{value}</Tag> },
          {
            title: '进度',
            dataIndex: 'progress',
            render: (value: Record<string, unknown>) =>
              value && value.planned ? `${value.done ?? 0}/${value.planned}` : '—',
          },
          { title: '创建时间', dataIndex: 'created_at', render: (value) => (value ? formatTime(value) : '—') },
          { title: '错误', dataIndex: 'error', ellipsis: true },
        ]}
      />
    </Space>
  )

  return (
    <Drawer
      title="运维 Wiki 与控制台"
      width={1080}
      open={open}
      onClose={onClose}
      destroyOnClose={false}
    >
      <Space direction="vertical" size="middle" style={{ width: '100%' }}>
        <Space wrap>
          <Text strong>项目</Text>
          <Select
            style={{ width: 240 }}
            value={workspaceId || undefined}
            onChange={setWorkspaceId}
            placeholder="选择项目"
            options={workspaces.map((item) => ({ value: item.id, label: item.name }))}
          />
          <Button icon={<ReloadOutlined />} onClick={() => void loadWorkspace()}>刷新</Button>
          <Select
            style={{ width: 220 }}
            placeholder="添加服务器到项目"
            value={undefined}
            onSelect={(value) => {
              if (value) void addResource(value)
            }}
            options={availableProjects.map((item) => ({
              value: item.alias,
              label: item.name && item.name !== item.alias ? `${item.name} · ${item.alias}` : item.alias,
            }))}
            suffixIcon={<PlusOutlined />}
          />
        </Space>
        {!workspaceId ? (
          <Empty description="请选择一个项目" />
        ) : (
          <Spin spinning={loading}>
            <Tabs
              activeKey={tab}
              onChange={setTab}
              items={[
                { key: 'wiki', label: 'Wiki', children: wikiContent },
                { key: 'backups', label: '备份版本', children: backupContent },
                { key: 'jobs', label: '任务', children: jobsContent },
              ]}
            />
            <div style={{ marginTop: 12 }}>
              <Text type="secondary">
                项目服务器：{resources.map((item) => item.resource_id).join('、') || '尚未绑定'}
              </Text>
              {resources.length > 0 ? (
                <Button
                  type="link"
                  size="small"
                  onClick={() => void submitScan(resources[0].resource_id)}
                >
                  采集 {resources[0].resource_id}
                </Button>
              ) : null}
            </div>
          </Spin>
        )}
      </Space>
    </Drawer>
  )
}
