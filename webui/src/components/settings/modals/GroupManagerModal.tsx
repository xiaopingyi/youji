import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Alert,
  Button,
  Checkbox,
  Dropdown,
  Empty,
  Form,
  Input,
  InputNumber,
  Layout,
  Modal,
  Popconfirm,
  Select,
  Space,
  Spin,
  Steps,
  Switch,
  Tabs,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd'
import {
  ApiOutlined,
  ArrowLeftOutlined,
  BarChartOutlined,
  BgColorsOutlined,
  BookOutlined,
  BugOutlined,
  CloudServerOutlined,
  CopyOutlined,
  DatabaseOutlined,
  DeleteOutlined,
  DeploymentUnitOutlined,
  DesktopOutlined,
  DownloadOutlined,
  EditOutlined,
  FilterOutlined,
  FolderOpenOutlined,
  GatewayOutlined,
  ImportOutlined,
  InfoCircleOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  ReloadOutlined,
  RobotOutlined,
  SafetyCertificateOutlined,
  SearchOutlined,
  SettingOutlined,
  StarFilled,
  SyncOutlined,
  ThunderboltOutlined,
  ToolOutlined,
  VideoCameraOutlined,
} from '@ant-design/icons'

import { AccessNodesSettings } from '../../AccessNodesSettings'
import { ConnectionsSettings } from '../../ConnectionsSettings'
import { ExternalToolsSettings } from '../../ExternalToolsSettings'
import { GroupSelect } from '../../GroupSelect'
import { InteractionProfilesSettings } from '../../InteractionProfilesSettings'
import { OtpSettings } from '../../OtpSettings'
import { ProviderModelsModal } from '../../ProviderModelsModal'
import {
  api,
  type AccessNodeInfo,
  type ConnectSessionSpec,
  type ConnectionGroupInfo,
  type ConnectionLinkInfo,
  type CustomToolInfo,
  type InteractionProfileInfo,
  type InteractionRecording,
  type CustomToolPayload,
  type CustomToolTestResult,
  type McpServerInfo,
  type McpServerPayload,
  type McpToolInfo,
  type ModelProviderInfo,
  type ModelProviderPayload,
  type OtpCredentialInfo,
  type ProviderTestResult,
  type ServerTargetInfo,
  type ServerTargetPayload,
  type ServerTestResult,
  type SshConfigHostCandidate,
  type SettingsDefaults,
  type SettingsStatus,
} from '../../../api'
import { useSettingsController, type SettingsController } from '../useSettingsController'
import {
  ContextBudgetKInput,
  FormSection,
  SERVER_TEST_STAGE_LABELS,
  SettingsEmpty,
  SettingsMeta,
  SettingsPanel,
  SettingsStatusBadge,
  contextSourceLabel,
  downloadText,
  errorText,
  formatContextSize,
  formatInteractionVars,
  formatTestedAt,
  isConnectionTab,
  matchesGroup,
  parseEnvText,
  parseHeaderText,
  parseInteractionVars,
} from '../shared'

const { Text, Title } = Typography

export function GroupManagerModal({ c }: { c: SettingsController }) {
  const {
    groupManagerOpen,
    setGroupManagerOpen,
    renamingGroup,
    setRenamingGroup,
    groupSaving,
    servers,
    connectionGroups,
    loading,
    saveGroupRename,
    removeGroup,
  } = c
  return (
      <Modal
        className="settings-modal"
        title="管理分组"
        open={groupManagerOpen}
        onCancel={() => {
          setGroupManagerOpen(false)
          setRenamingGroup(null)
        }}
        footer={
          <Button
            type="primary"
            onClick={() => {
              setGroupManagerOpen(false)
              setRenamingGroup(null)
            }}
          >
            关闭
          </Button>
        }
        width={680}
        destroyOnHidden
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Alert
            type="info"
            showIcon
            message="分组只影响列表展示"
            description="删除分组只会把相关对象改为未分组，不会删除服务器、接入节点、连接链路或动态口令。新分组可以在编辑任意对象时直接输入创建。"
          />
          {connectionGroups.length === 0 ? (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description="还没有分组，编辑对象时可以直接输入新分组"
            />
          ) : (
            connectionGroups.map((group) => (
              <div
                key={group.name}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  padding: '10px 12px',
                  border: '1px solid var(--border-subtle)',
                  borderRadius: 8,
                }}
              >
                {renamingGroup?.name === group.name ? (
                  <>
                    <Input
                      autoFocus
                      value={renamingGroup.value}
                      onChange={(event) =>
                        setRenamingGroup({
                          name: group.name,
                          value: event.target.value,
                        })
                      }
                      onPressEnter={() => void saveGroupRename()}
                      style={{ flex: 1 }}
                    />
                    <Button
                      size="small"
                      type="primary"
                      loading={groupSaving}
                      onClick={() => void saveGroupRename()}
                    >
                      保存
                    </Button>
                    <Button
                      size="small"
                      onClick={() => setRenamingGroup(null)}
                    >
                      取消
                    </Button>
                  </>
                ) : (
                  <>
                    <Tag color="purple">{group.name}</Tag>
                    <div style={{ flex: 1 }}>
                      <Text type="secondary" style={{ fontSize: 12 }}>
                        服务器 {group.servers} · 节点 {group.nodes} · 链路{' '}
                        {group.links} · 口令 {group.otp}
                      </Text>
                    </div>
                    <Button
                      size="small"
                      type="link"
                      onClick={() =>
                        setRenamingGroup({
                          name: group.name,
                          value: group.name,
                        })
                      }
                    >
                      重命名
                    </Button>
                    <Popconfirm
                      title={`删除分组「${group.name}」？`}
                      description={`${group.total} 个对象会改为未分组，不会删除对象本身。`}
                      okText="删除"
                      cancelText="取消"
                      okButtonProps={{ danger: true }}
                      onConfirm={() => void removeGroup(group.name)}
                    >
                      <Button size="small" type="link" danger>
                        删除
                      </Button>
                    </Popconfirm>
                  </>
                )}
              </div>
            ))
          )}
        </Space>
      </Modal>
  )
}
