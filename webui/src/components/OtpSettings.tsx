import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Alert,
  Button,
  Empty,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Segmented,
  Select,
  Space,
  Switch,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd'
import {
  CopyOutlined,
  DeleteOutlined,
  DownloadOutlined,
  EditOutlined,
  ImportOutlined,
  InfoCircleOutlined,
  LinkOutlined,
  PlusOutlined,
  QrcodeOutlined,
  ReloadOutlined,
} from '@ant-design/icons'

import {
  api,
  type OtpCredentialInfo,
  type OtpCredentialPayload,
  type OtpImportResult,
} from '../api'
import { GroupSelect } from './GroupSelect'

const { Text } = Typography

interface Props {
  credentials: OtpCredentialInfo[]
  groupNames: string[]
  groupFilter?: string | null
  onClearGroupFilter?: () => void
  onChanged: () => void | Promise<void>
}

function errorText(error: unknown): string {
  const text = String(error)
  const match = text.match(/"detail"\s*:\s*"([^"]+)"/)
  return match ? match[1] : text
}

function formatCode(code?: string | null): string {
  if (!code) return '------'
  return code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code
}

async function copyText(value: string, success: string) {
  try {
    await navigator.clipboard.writeText(value)
    message.success(success)
  } catch (error) {
    console.error(error)
    message.error('复制失败，请手动选择')
  }
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  URL.revokeObjectURL(url)
}

let qrDecoder: Promise<typeof import('jsqr')> | null = null

function loadQrDecoder() {
  // 扫码是低频动作，jsqr 约 260KB，不进设置页首屏
  qrDecoder ??= import('jsqr')
  return qrDecoder
}

async function decodeQrCanvas(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
): Promise<string | null> {
  const { default: jsQR } = await loadQrDecoder()
  const image = context.getImageData(0, 0, width, height)
  const result = jsQR(image.data, image.width, image.height, {
    inversionAttempts: 'attemptBoth',
  })
  return result?.data.trim() || null
}

async function decodeQrImage(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file)
  try {
    const canvas = document.createElement('canvas')
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    const context = canvas.getContext('2d', { willReadFrequently: true })
    if (!context) throw new Error('无法读取二维码图片')

    context.drawImage(bitmap, 0, 0)
    const fullImageResult = await decodeQrCanvas(context, bitmap.width, bitmap.height)
    if (fullImageResult) return fullImageResult

    const minDimension = Math.min(bitmap.width, bitmap.height)
    const ratios = [0.5, 0.25, 0.75, 0, 1]
    for (const scale of [1, 0.8]) {
      const cropSize = Math.round(minDimension * scale)
      const targetSize = Math.min(2000, Math.max(1200, cropSize * 2))
      canvas.width = targetSize
      canvas.height = targetSize
      context.imageSmoothingEnabled = true
      context.imageSmoothingQuality = 'high'
      for (const ratio of ratios) {
        const sourceX = Math.round(
          (bitmap.width - cropSize) *
            (bitmap.width > bitmap.height ? ratio : 0.5),
        )
        const sourceY = Math.round(
          (bitmap.height - cropSize) *
            (bitmap.height > bitmap.width ? ratio : 0.5),
        )
        context.clearRect(0, 0, targetSize, targetSize)
        context.drawImage(
          bitmap,
          sourceX,
          sourceY,
          cropSize,
          cropSize,
          0,
          0,
          targetSize,
          targetSize,
        )
        const croppedResult = await decodeQrCanvas(context, targetSize, targetSize)
        if (croppedResult) return croppedResult
      }
    }
    throw new Error('图片中未识别到二维码')
  } finally {
    bitmap.close()
  }
}

export function OtpSettings({
  credentials,
  groupNames,
  groupFilter = null,
  onClearGroupFilter,
  onChanged,
}: Props) {
  const [items, setItems] = useState<OtpCredentialInfo[]>(credentials)
  const [loading, setLoading] = useState(false)
  const [editing, setEditing] = useState<OtpCredentialInfo | null>(null)
  const [modalOpen, setModalOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [importMode, setImportMode] = useState<'uri' | 'qr' | 'backup'>('uri')
  const [importText, setImportText] = useState('')
  const [importQrUri, setImportQrUri] = useState('')
  const [importQrName, setImportQrName] = useState('')
  const [decodingQr, setDecodingQr] = useState(false)
  const [importPassword, setImportPassword] = useState('')
  const [importBackup, setImportBackup] = useState<Record<string, unknown> | null>(
    null,
  )
  const [importBackupName, setImportBackupName] = useState('')
  const [importing, setImporting] = useState(false)
  const [exportOpen, setExportOpen] = useState(false)
  const [exportPassword, setExportPassword] = useState('')
  const [exportPasswordConfirm, setExportPasswordConfirm] = useState('')
  const [exporting, setExporting] = useState(false)
  const [otpForm] = Form.useForm()
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const qrFileInputRef = useRef<HTMLInputElement | null>(null)
  const visibleItems = items.filter((item) =>
    groupFilter === null
      ? true
      : (item.group_name || '').trim() === groupFilter,
  )

  const refreshCodes = useCallback(async () => {
    setLoading(true)
    try {
      const list = await api.listOtpCredentials(true)
      setItems(list)
    } catch (error) {
      console.error(error)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    setItems((prev) =>
      credentials.map((item) => {
        const current = prev.find((value) => value.id === item.id)
        return current
          ? {
              ...item,
              code: current.code,
              remaining_seconds: current.remaining_seconds,
            }
          : item
      }),
    )
  }, [credentials])

  useEffect(() => {
    void refreshCodes()
    const timer = window.setInterval(() => void refreshCodes(), 5000)
    return () => window.clearInterval(timer)
  }, [refreshCodes])

  const openModal = (credential?: OtpCredentialInfo) => {
    setEditing(credential ?? null)
    otpForm.resetFields()
    otpForm.setFieldsValue(
      credential
        ? {
            ...credential,
            group_name: credential.group_name ?? '',
            secret: '',
          }
        : {
            group_name: '',
            algorithm: 'SHA1',
            digits: 6,
            period: 30,
            enabled: true,
          },
    )
    setModalOpen(true)
  }

  const saveCredential = async () => {
    const values = await otpForm.validateFields()
    const payload: OtpCredentialPayload = {
      name: values.name.trim(),
      issuer: values.issuer?.trim() || null,
      account: values.account?.trim() || null,
      group_name: values.group_name?.trim() || null,
      secret: values.secret?.trim() || undefined,
      algorithm: values.algorithm,
      digits: Number(values.digits),
      period: Number(values.period),
      enabled: Boolean(values.enabled),
    }
    setSaving(true)
    try {
      if (editing) {
        await api.updateOtpCredential(editing.id, payload)
        message.success('动态口令已更新')
      } else {
        await api.createOtpCredential(payload)
        message.success('动态口令已添加')
      }
      setModalOpen(false)
      await onChanged()
      await refreshCodes()
    } catch (error) {
      message.error(`保存失败：${errorText(error)}`)
    } finally {
      setSaving(false)
    }
  }

  const deleteCredential = async (credential: OtpCredentialInfo) => {
    try {
      await api.deleteOtpCredential(credential.id)
      message.success('动态口令已删除')
      await onChanged()
      await refreshCodes()
    } catch (error) {
      message.error(`删除失败：${errorText(error)}`)
    }
  }

  const copyUri = async (credential: OtpCredentialInfo) => {
    try {
      const result = await api.exportOtpUri(credential.id)
      await copyText(result.uri, 'otpauth 链接已复制')
    } catch (error) {
      message.error(`导出失败：${errorText(error)}`)
    }
  }

  const submitImport = async () => {
    setImporting(true)
    try {
      let result: OtpImportResult
      if (importMode === 'uri') {
        const uris = importText
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
        if (uris.length === 0) {
          message.warning('请粘贴 otpauth 或认证器导出链接')
          return
        }
        result = await api.importOtpCredentials(uris)
      } else if (importMode === 'qr') {
        if (!importQrUri) {
          message.warning('请选择并识别二维码截图')
          return
        }
        result = await api.importOtpCredentials([importQrUri])
      } else {
        if (!importBackup) {
          message.warning('请选择备份文件')
          return
        }
        if (!importPassword) {
          message.warning('请输入备份密码')
          return
        }
        result = await api.importOtpBackup(importBackup, importPassword)
      }
      const skipped = result.skipped.length
      if (result.imported === 0 && skipped > 0) {
        const reasons = result.skipped
          .slice(0, 3)
          .map((item) => `${item.name}：${item.reason}`)
          .join('；')
        message.warning(`没有导入任何动态口令。${reasons}`)
        return
      }
      message.success(
        `导入完成：新增 ${result.imported} 条${skipped ? `，跳过 ${skipped} 条` : ''}`,
      )
      setImportOpen(false)
      setImportText('')
      setImportQrUri('')
      setImportQrName('')
      setImportPassword('')
      setImportBackup(null)
      setImportBackupName('')
      await onChanged()
      await refreshCodes()
    } catch (error) {
      message.error(`导入失败：${errorText(error)}`)
    } finally {
      setImporting(false)
    }
  }

  const chooseQrImage = async (file: File | null) => {
    if (!file) return
    setDecodingQr(true)
    setImportQrName(file.name)
    setImportQrUri('')
    try {
      const uri = await decodeQrImage(file)
      if (
        !uri.startsWith('otpauth://') &&
        !uri.startsWith('otpauth-migration://')
      ) {
        throw new Error('二维码不是动态口令或 Authenticator 导出码')
      }
      setImportQrUri(uri)
      message.success('二维码识别成功')
    } catch (error) {
      console.error(error)
      message.error(error instanceof Error ? error.message : String(error))
    } finally {
      setDecodingQr(false)
    }
  }

  const chooseBackupFile = async (file: File | null) => {
    if (!file) return
    try {
      const raw = await file.text()
      const parsed = JSON.parse(raw) as Record<string, unknown>
      setImportBackup(parsed)
      setImportBackupName(file.name)
    } catch (error) {
      console.error(error)
      message.error('备份文件不是有效的 JSON')
    }
  }

  const submitExport = async () => {
    if (exportPassword.length < 8) {
      message.warning('备份密码至少需要 8 个字符')
      return
    }
    if (exportPassword !== exportPasswordConfirm) {
      message.warning('两次输入的备份密码不一致')
      return
    }
    setExporting(true)
    try {
      const blob = await api.exportOtpBackup(exportPassword)
      downloadBlob(blob, 'ops-agent-otp-backup.json')
      message.success('加密备份已导出')
      setExportOpen(false)
      setExportPassword('')
      setExportPasswordConfirm('')
    } catch (error) {
      message.error(`导出失败：${errorText(error)}`)
    } finally {
      setExporting(false)
    }
  }

  return (
    <Space direction="vertical" size={10} style={{ width: '100%' }}>
      <div className="otp-hint">
        <InfoCircleOutlined />
        <span>密钥本地加密保存；验证码不进入对话、日志或审计记录。</span>
      </div>
      <div className="otp-toolbar">
        <Space size={6} wrap>
          <Button
            type="primary"
            icon={<PlusOutlined />}
            onClick={() => openModal()}
          >
            添加动态口令
          </Button>
          <Button
            icon={<ImportOutlined />}
            onClick={() => setImportOpen(true)}
          >
            导入
          </Button>
          <Button
            icon={<DownloadOutlined />}
            onClick={() => setExportOpen(true)}
          >
            导出备份
          </Button>
        </Space>
        <Button
          icon={<ReloadOutlined />}
          loading={loading}
          onClick={() => void refreshCodes()}
        >
          刷新验证码
        </Button>
      </div>

      {items.length === 0 ? (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description="暂无动态口令，可从 otpauth 链接或加密备份导入"
        />
      ) : visibleItems.length === 0 ? (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description="当前分组下没有动态口令"
        >
          <Button onClick={() => onClearGroupFilter?.()}>显示全部</Button>
        </Empty>
      ) : (
        <div className="otp-grid">
          {visibleItems.map((item) => {
            const remaining = item.remaining_seconds ?? 0
            const percent = item.period
              ? Math.max(0, Math.min(100, (remaining / item.period) * 100))
              : 0
            const secondary = [item.issuer, item.account]
              .filter(Boolean)
              .join(' · ')
            return (
              <article
                key={item.id}
                className={`otp-card${item.enabled ? '' : ' is-disabled'}`}
              >
                <header className="otp-card-head">
                  <div className="otp-card-title">
                    <strong title={item.name}>{item.name}</strong>
                    {secondary && secondary !== item.name && (
                      <span title={secondary}>{secondary}</span>
                    )}
                  </div>
                  <div className="otp-card-badges">
                    {item.group_name && (
                      <Tag color="purple">{item.group_name}</Tag>
                    )}
                    {!item.enabled && <Tag>已停用</Tag>}
                  </div>
                </header>

                <div className="otp-code-row">
                  <span className="otp-code">{formatCode(item.code)}</span>
                  <div className="otp-code-side">
                    <span className="otp-remaining">
                      {item.enabled ? `${remaining}s` : '—'}
                    </span>
                    <Tooltip title="复制验证码">
                      <Button
                        type="text"
                        size="small"
                        aria-label="复制验证码"
                        icon={<CopyOutlined />}
                        disabled={!item.code}
                        onClick={() =>
                          item.code
                            ? void copyText(item.code, '验证码已复制')
                            : undefined
                        }
                      />
                    </Tooltip>
                  </div>
                </div>
                <div className="otp-countdown-bar">
                  <span style={{ width: `${percent}%` }} />
                </div>

                <div className="otp-meta">
                  <span className="otp-meta-specs">
                    {item.algorithm} · {item.digits} 位 · {item.period}s
                  </span>
                  {item.linked_servers.length > 0 && (
                    <span
                      className="otp-meta-link"
                      title={`关联：${item.linked_servers.join('、')}`}
                    >
                      <LinkOutlined />
                      {item.linked_servers.join('、')}
                    </span>
                  )}
                  <span className="otp-meta-spacer" />
                  <div className="otp-card-actions">
                    <Popconfirm
                      title="复制 otpauth 链接？"
                      description="链接包含可生成验证码的种子，请只在可信环境使用。"
                      okText="复制"
                      cancelText="取消"
                      onConfirm={() => void copyUri(item)}
                    >
                      <Tooltip title="复制 otpauth 链接">
                        <Button
                          size="small"
                          type="text"
                          aria-label="复制 otpauth 链接"
                          icon={<CopyOutlined />}
                        />
                      </Tooltip>
                    </Popconfirm>
                    <Tooltip title="编辑动态口令">
                      <Button
                        size="small"
                        type="text"
                        aria-label="编辑动态口令"
                        icon={<EditOutlined />}
                        onClick={() => openModal(item)}
                      />
                    </Tooltip>
                    <Popconfirm
                      title="删除这条动态口令？"
                      description={
                        item.linked_servers.length
                          ? `关联的 ${item.linked_servers.join('、')} 会解除关联。`
                          : '删除后无法恢复，导出备份可作为恢复手段。'
                      }
                      okText="删除"
                      cancelText="取消"
                      okButtonProps={{ danger: true }}
                      onConfirm={() => void deleteCredential(item)}
                    >
                      <Tooltip title="删除动态口令">
                        <Button
                          size="small"
                          type="text"
                          danger
                          aria-label="删除动态口令"
                          icon={<DeleteOutlined />}
                        />
                      </Tooltip>
                    </Popconfirm>
                  </div>
                </div>
              </article>
            )
          })}
        </div>
      )}

      <Modal
        title={editing ? '编辑动态口令' : '添加动态口令'}
        open={modalOpen}
        onCancel={() => setModalOpen(false)}
        onOk={() => void saveCredential()}
        confirmLoading={saving}
        okText="保存"
        cancelText="取消"
        width={620}
        forceRender
      >
        <Form form={otpForm} layout="vertical" className="settings-form">
          <div className="settings-form-grid">
            <Form.Item
              name="name"
              label="名称"
              rules={[{ required: true, message: '请输入名称' }]}
            >
              <Input placeholder="例如 生产堡垒机" />
            </Form.Item>
            <Form.Item
              name="group_name"
              label="分组"
              extra="仅用于列表筛选和展示，不影响关联或链路选择"
            >
              <GroupSelect
                groups={groupNames}
                placeholder="例如：HW 253"
              />
            </Form.Item>
            <Form.Item name="issuer" label="发行方">
              <Input placeholder="例如 公司统一认证" />
            </Form.Item>
            <Form.Item name="account" label="账号">
              <Input placeholder="例如 ops@example.com" />
            </Form.Item>
            <Form.Item
              name="secret"
              label="TOTP 密钥"
              rules={
                editing
                  ? []
                  : [{ required: true, message: '请输入密钥或使用导入' }]
              }
              extra={
                editing
                  ? '留空保持现有密钥；密钥不会回显'
                  : 'Base32 密钥，本地加密保存'
              }
            >
              <Input.Password
                autoComplete="new-password"
                placeholder={editing ? '留空保持现有密钥' : 'JBSWY3DPEHPK3PXP'}
              />
            </Form.Item>
            <Form.Item name="algorithm" label="算法">
              <Select
                options={[
                  { value: 'SHA1', label: 'SHA1（默认）' },
                  { value: 'SHA256', label: 'SHA256' },
                  { value: 'SHA512', label: 'SHA512' },
                ]}
              />
            </Form.Item>
            <Form.Item name="digits" label="位数">
              <Select
                options={[
                  { value: 6, label: '6 位' },
                  { value: 8, label: '8 位' },
                ]}
              />
            </Form.Item>
            <Form.Item name="period" label="刷新周期（秒）">
              <InputNumber min={15} max={300} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item name="enabled" label="启用" valuePropName="checked">
              <Switch />
            </Form.Item>
          </div>
        </Form>
      </Modal>

      <Modal
        title="导入动态口令"
        open={importOpen}
        onCancel={() => setImportOpen(false)}
        onOk={() => void submitImport()}
        confirmLoading={importing}
        okButtonProps={{ disabled: decodingQr }}
        okText="开始导入"
        cancelText="取消"
        width={620}
        destroyOnHidden
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Segmented
            value={importMode}
            onChange={(value) =>
              setImportMode(value as 'uri' | 'qr' | 'backup')
            }
            options={[
              { value: 'uri', label: '链接' },
              { value: 'qr', label: '二维码截图' },
              { value: 'backup', label: '加密备份' },
            ]}
          />
          {importMode === 'uri' ? (
            <>
              <Input.TextArea
                rows={6}
                value={importText}
                onChange={(event) => setImportText(event.target.value)}
                placeholder={
                  'otpauth://totp/Corp%3Aops?secret=JBSWY3DPEHPK3PXP&issuer=Corp\notpauth-migration://offline?data=...\n每行一条，可批量粘贴'
                }
              />
              <Text type="secondary" style={{ fontSize: 11 }}>
                支持 otpauth://totp/ 链接和 Google Authenticator 的
                otpauth-migration:// 导出链接（一条可含多个口令）。
              </Text>
            </>
          ) : importMode === 'qr' ? (
            <>
              <input
                ref={qrFileInputRef}
                type="file"
                accept=".png,.jpg,.jpeg,.webp,.bmp,image/png,image/jpeg,image/webp,image/bmp"
                hidden
                onChange={(event) => {
                  void chooseQrImage(event.target.files?.[0] ?? null)
                  event.target.value = ''
                }}
              />
              <Space>
                <Button
                  icon={<QrcodeOutlined />}
                  loading={decodingQr}
                  onClick={() => qrFileInputRef.current?.click()}
                >
                  选择二维码截图
                </Button>
                <Text type="secondary">{importQrName || '未选择图片'}</Text>
              </Space>
              {importQrUri ? (
                <Alert
                  type="success"
                  showIcon
                  message="二维码已识别"
                  description="点击开始导入后，将导入二维码中包含的全部动态口令。"
                />
              ) : (
                <Text type="secondary" style={{ fontSize: 11 }}>
                  支持 Google Authenticator 导出二维码和普通 TOTP
                  二维码；图片仅在本机解析，不会上传。
                </Text>
              )}
            </>
          ) : (
            <>
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,application/json"
                hidden
                onChange={(event) => {
                  void chooseBackupFile(event.target.files?.[0] ?? null)
                  event.target.value = ''
                }}
              />
              <Space>
                <Button onClick={() => fileInputRef.current?.click()}>
                  选择备份文件
                </Button>
                <Text type="secondary">
                  {importBackupName || '未选择文件'}
                </Text>
              </Space>
              <Input.Password
                value={importPassword}
                onChange={(event) => setImportPassword(event.target.value)}
                placeholder="备份密码"
                autoComplete="new-password"
              />
            </>
          )}
          <Alert
            type="warning"
            showIcon
            message="动态口令种子具有登录能力"
            description="导入完成后请妥善保管备份；仅从可信来源导入。"
          />
        </Space>
      </Modal>

      <Modal
        title="导出加密备份"
        open={exportOpen}
        onCancel={() => setExportOpen(false)}
        onOk={() => void submitExport()}
        confirmLoading={exporting}
        okText="下载备份"
        cancelText="取消"
        width={520}
        destroyOnHidden
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Alert
            type="warning"
            showIcon
            message="备份包含全部 TOTP 种子"
            description="文件使用你设置的密码加密。忘记密码将无法恢复，请单独保存密码。"
          />
          <Input.Password
            value={exportPassword}
            onChange={(event) => setExportPassword(event.target.value)}
            placeholder="设置备份密码（至少 8 位）"
            autoComplete="new-password"
          />
          <Input.Password
            value={exportPasswordConfirm}
            onChange={(event) => setExportPasswordConfirm(event.target.value)}
            placeholder="再次输入备份密码"
            autoComplete="new-password"
          />
        </Space>
      </Modal>
    </Space>
  )
}
