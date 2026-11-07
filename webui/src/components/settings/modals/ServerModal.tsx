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

export function ServerModal({ c }: { c: SettingsController }) {
  const {
    serverForm,
    setSection,
    setConnectionTab,
    connections,
    interactionProfiles,
    otpCredentials,
    saving,
    serverModalOpen,
    setServerModalOpen,
    editingServer,
    serverAuthMethod,
    nativeTssh,
    interactionProfileId,
    serverOtpCredential,
    serverHasLink,
    serverNeedsAddress,
    groupNames,
    saveServer,
    startRecording,
  } = c
  return (
      <Modal
        className="settings-modal"
        title={editingServer ? '编辑服务器' : '添加服务器'}
        open={serverModalOpen}
        onCancel={() => setServerModalOpen(false)}
        onOk={() => void saveServer()}
        confirmLoading={saving}
        okText="保存"
        cancelText="取消"
        width={680}
        forceRender
      >
        <Form form={serverForm} layout="vertical" className="settings-form">
          <FormSection
            title="连接信息"
            description="别名会出现在工具参数和环境选择中，创建后请尽量保持稳定。"
          >
            <div className="settings-form-grid">
              <Form.Item
                name="alias"
                label="SSH 别名"
                rules={[
                  { required: true, message: '请输入别名' },
                  {
                    pattern: /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/,
                    message: '只能包含字母、数字、点、下划线和短横线',
                  },
                ]}
                extra="工具调用时使用这个别名，例如 xinjiapo"
              >
                <Input placeholder="xinjiapo" />
              </Form.Item>
              <Form.Item name="name" label="显示名称">
                <Input placeholder="新加坡节点" />
              </Form.Item>
              <Form.Item
                name="group_name"
                label="分组"
                extra="仅用于列表筛选和展示，不影响连接链路选择节点或口令"
              >
                <GroupSelect
                  groups={groupNames}
                  placeholder="例如：公司内网"
                />
              </Form.Item>
              <Form.Item
                name="native_tssh"
                label="连接来源"
                valuePropName="checked"
                extra="复用本机 ~/.ssh/config 的 alias、ProxyJump、密钥/密码和 tssh Expect；地址与用户无需填写"
              >
                <Switch checkedChildren="本机 tssh" unCheckedChildren="手动配置" />
              </Form.Item>
              {nativeTssh && (
                <Form.Item
                  name="config_alias"
                  label="本机 tssh 别名"
                  extra="留空使用目标别名；例如 canlian"
                >
                  <Input placeholder="canlian" />
                </Form.Item>
              )}
              {nativeTssh && (
                <Form.Item
                  name="interaction_profile_id"
                  label="交互流程"
                  extra={
                    <span>
                      选择共享流程后，菜单步骤由交互流程统一维护；留空则使用下方内联步骤。
                      <Button
                        type="link"
                        size="small"
                        style={{ paddingInline: 4, height: 'auto' }}
                        onClick={() => {
                          setServerModalOpen(false)
                          setSection('connections')
                          setConnectionTab('interaction')
                        }}
                      >
                        管理交互流程
                      </Button>
                      {editingServer && (
                        <>
                          {' · '}
                          <Tooltip title="使用已保存的服务器配置录制；未保存的修改不会生效">
                            <Button
                              type="link"
                              size="small"
                              style={{ paddingInline: 4, height: 'auto' }}
                              onClick={() => {
                                const target = editingServer
                                setServerModalOpen(false)
                                void startRecording(target)
                              }}
                            >
                              录制登录交互
                            </Button>
                          </Tooltip>
                        </>
                      )}
                    </span>
                  }
                >
                  <Select
                    allowClear
                    placeholder="不使用共享流程"
                    options={interactionProfiles.map((profile) => ({
                      value: profile.id,
                      label: `${profile.name}${profile.enabled ? '' : '（停用）'}`,
                    }))}
                  />
                </Form.Item>
              )}
              {nativeTssh && interactionProfileId && (
                <Form.Item
                  name="interaction_vars"
                  label="流程变量"
                  style={{ gridColumn: '1 / -1' }}
                  extra="每行 key=value；例如 device_ip=10.52.22.210、device_index=0"
                >
                  <Input.TextArea
                    rows={3}
                    placeholder={'device_ip=10.52.22.210\ndevice_index=0'}
                  />
                </Form.Item>
              )}
              {nativeTssh && !interactionProfileId && (
                <Form.Item
                  name="compat_post_steps"
                  label="登录后交互步骤"
                  style={{ gridColumn: '1 / -1' }}
                  extra="每行格式：匹配提示 => 发送内容。支持 {enter}、{password}、{user}；适用于固定菜单流程。"
                >
                  <Input.TextArea
                    rows={5}
                    placeholder={
                      '选择要访问的设备 => 0\n10.52.22.210 => 0\nSSH22 => 0\n1. root => 1\n确认使用已保存的密码连接 => {enter}'
                    }
                  />
                </Form.Item>
              )}
              {!nativeTssh && (
                <>
              <Form.Item
                name="auth_method"
                label="认证方式"
                rules={[{ required: true, message: '请选择认证方式' }]}
                extra="密钥/密码需要地址与用户；Agent 方式可复用 SSH 配置"
              >
                <Select
                  options={[
                    { value: 'key', label: 'SSH 密钥' },
                    { value: 'password', label: '密码' },
                    {
                      value: 'agent',
                      label: 'SSH Agent / SSH 配置',
                    },
                  ]}
                />
              </Form.Item>
              <Form.Item
                name="address"
                label="地址"
                rules={
                  serverNeedsAddress
                    ? [{ required: true, message: '请输入服务器地址' }]
                    : []
                }
                extra={
                  serverNeedsAddress
                    ? '例如 10.0.0.8 或 host.example.com'
                    : '留空则直接使用 SSH 配置中的 Host 别名'
                }
              >
                <Input placeholder="140.245.55.195" />
              </Form.Item>
              <Form.Item
                name="ssh_user"
                label="SSH 用户"
                rules={
                  serverNeedsAddress
                    ? [{ required: true, message: '请输入 SSH 用户' }]
                    : []
                }
              >
                <Input placeholder="root" />
              </Form.Item>
              <Form.Item
                name="ssh_port"
                label="端口"
                rules={[{ required: true, message: '请输入端口' }]}
              >
                <InputNumber min={1} max={65535} style={{ width: '100%' }} />
              </Form.Item>
              {serverAuthMethod === 'key' && (
                <Form.Item
                  name="identity_file"
                  label="私钥路径"
                  rules={[{ required: true, message: '请输入私钥路径' }]}
                  extra="例如 ~/.ssh/id_ed25519，支持 ~"
                >
                  <Input placeholder="~/.ssh/id_ed25519" />
                </Form.Item>
              )}
              {serverAuthMethod === 'password' && (
                <Form.Item
                  name="password"
                  label="密码"
                  rules={
                    editingServer?.has_password
                      ? []
                      : [{ required: true, message: '请输入密码' }]
                  }
                  extra={
                    serverHasLink
                      ? '该密码用于堡垒机资源登录（目标服务器密码），不是堡垒机密码；留空保持现有密码'
                      : editingServer?.has_password
                        ? '留空表示保持现有密码；密码加密保存，不会回显'
                        : '密码只加密保存，不会回显；首次连接会记录主机指纹'
                  }
                >
                  <Input.Password
                    autoComplete="new-password"
                    placeholder={
                      editingServer?.has_password ? '••••••••' : '请输入 SSH 密码'
                    }
                  />
                </Form.Item>
              )}
                </>
              )}
              {!serverHasLink && !nativeTssh && (
                <Form.Item
                  name="otp_credential_id"
                  label="关联动态口令"
                  extra="仅直连目标需要；堡垒机的动态口令在接入节点上配置"
                >
                  <Select
                    allowClear
                    showSearch
                    optionFilterProp="label"
                    placeholder="不关联"
                    options={otpCredentials.map((item) => ({
                      value: item.id,
                      label: `${item.name}${
                        item.issuer ? ` · ${item.issuer}` : ''
                      }`,
                    }))}
                  />
                </Form.Item>
              )}
              {!serverHasLink && !nativeTssh && serverOtpCredential && (
                <Form.Item
                  name="otp_mode"
                  label="OTP 认证方式"
                  extra="交互认证按服务器提示依次提交；追加密码会把密码和验证码拼接"
                >
                  <Select
                    options={[
                      { value: 'interactive', label: '交互认证（推荐）' },
                      { value: 'append_password', label: '密码 + OTP 拼接' },
                    ]}
                  />
                </Form.Item>
              )}
              <Form.Item name="description" label="说明">
                <Input placeholder="用途、负责人或网络环境" />
              </Form.Item>
            </div>
          </FormSection>
          <FormSection
            title="连接方式"
            description="跳板机、堡垒机和多跳顺序在“连接链路”中配置；这里不再保存它们的密码。"
          >
            <Space direction="vertical" size={10} style={{ width: '100%' }}>
              {serverHasLink && editingServer?.default_connection ? (
                <Alert
                  type="info"
                  showIcon
                  message={`当前使用链路：${editingServer.default_connection.name}`}
                  description={editingServer.default_connection.summary}
                />
              ) : editingServer?.legacy_connection ? (
                <Alert
                  type="warning"
                  showIcon
                  message="检测到旧版连接配置"
                  description="该服务器仍在用旧的跳板/堡垒机字段。建议新建连接链路，把跳板和堡垒机凭据迁移到接入节点。"
                />
              ) : (
                <Alert
                  type="info"
                  showIcon
                  message="直连"
                  description="新服务器默认直连；需要跳板机或堡垒机时，保存后到“连接链路”中创建。"
                />
              )}
              {serverHasLink && (
                <Text type="secondary">
                  目标服务器的 SSH 用户/密码会作为堡垒机资源登录凭据；堡垒机自身的密码和
                  OTP 在接入节点上配置。
                </Text>
              )}
              {editingServer && (
                <Button
                  onClick={() => {
                    setServerModalOpen(false)
                    setSection('connections')
                    setConnectionTab('links')
                  }}
                >
                  管理连接链路
                </Button>
              )}
            </Space>
          </FormSection>
          <FormSection
            title="权限与状态"
            description="只有被显式授权的 systemd 服务才能被重启；可读目录之外的路径会进入审批。"
          >
            <Form.Item
              name="restartable_services"
              label="可重启服务"
              extra="输入服务名后按回车添加，例如 nginx.service"
            >
              <Select
                mode="tags"
                tokenSeparators={[',', ' ']}
                placeholder="nginx.service"
                options={[]}
              />
            </Form.Item>
            <Form.Item
              name="read_roots"
              label="可读目录"
              extra="run_command 只读该服务器下列目录；留空则沿用全局默认（/opt、/var/log、/srv）。目录外路径会请求审批。"
            >
              <Select
                mode="tags"
                tokenSeparators={[',', ' ']}
                placeholder="/home/logs"
                options={[]}
              />
            </Form.Item>
            <div className="settings-switch-row">
              <Form.Item name="enabled" label="启用" valuePropName="checked">
                <Switch />
              </Form.Item>
            </div>
          </FormSection>
        </Form>
      </Modal>
  )
}
