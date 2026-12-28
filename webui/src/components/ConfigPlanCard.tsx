import { useEffect, useMemo, useState } from 'react'
import { Alert, Button, Input, Modal, Space, Tag, Typography, message } from 'antd'

import { api, type ConfigPlanInfo, type ConfigPlanSecretRequest } from '../api'

interface ConfigPlanCardProps {
  content: string
  onSendMessage?: (text: string) => void
}

const OP_LABELS: Record<string, string> = {
  create_workspace: '创建工作区',
  create_access_node: '创建接入节点',
  create_server: '创建服务器',
  create_interaction_profile: '创建交互流程',
  create_connection_link: '创建连接链路',
  update_server: '修改服务器',
  update_access_node: '修改接入节点',
  update_interaction_profile: '修改交互流程',
  update_connection_link: '修改连接链路',
  bind_server: '绑定服务器',
  test_server: '测试连接',
}

function formatIssue(item: unknown): string {
  if (typeof item === 'string') return item
  if (item && typeof item === 'object') {
    const record = item as Record<string, unknown>
    return String(record.message ?? record.field ?? JSON.stringify(item))
  }
  return String(item)
}

function formatChangeSide(value: unknown, label?: string | null): string {
  if (label) return label
  if (value === null || value === undefined || value === '') return '无'
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

const STATUS_COLORS: Record<string, string> = {
  ready: 'green',
  needs_secrets: 'orange',
  invalid: 'red',
  applied: 'green',
  partial: 'orange',
  failed: 'red',
  draft: 'blue',
}

function parsePlan(content: string): ConfigPlanInfo | null {
  try {
    const data = JSON.parse(content) as {
      plan?: ConfigPlanInfo & { plan_id?: string }
      ok?: boolean
      plan_id?: string
    }
    const raw = data?.plan ?? (data as unknown as ConfigPlanInfo & { plan_id?: string })
    const id = raw?.id || data?.plan_id || raw?.plan_id
    if (!raw || !id || !Array.isArray(raw.steps)) return null
    return {
      ...raw,
      id,
      status: raw.status || 'draft',
      steps: raw.steps.map((step, index) => ({ ...step, seq: step.seq || index + 1 })),
      missing: raw.missing || [],
      conflicts: raw.conflicts || [],
      warnings: raw.warnings || [],
      secret_requests: raw.secret_requests || [],
    }
  } catch {
    return null
  }
  return null
}

export function ConfigPlanCard({ content, onSendMessage }: ConfigPlanCardProps) {
  const plan = useMemo(() => parsePlan(content), [content])
  const [secretsOpen, setSecretsOpen] = useState(false)
  const [secretsSaved, setSecretsSaved] = useState(false)
  const [saving, setSaving] = useState(false)
  const [values, setValues] = useState<Record<string, string>>({})

  useEffect(() => {
    setSecretsSaved(false)
    setValues({})
    setSecretsOpen(false)
  }, [plan?.id])

  if (!plan) return null

  const missing = plan.missing || []
  const conflicts = plan.conflicts || []
  const warnings = plan.warnings || []
  const requests: ConfigPlanSecretRequest[] = plan.secret_requests || []
  const blocked = missing.length > 0 || conflicts.length > 0
  const needsSecrets = requests.length > 0 && !secretsSaved && plan.status !== 'ready'

  const saveSecrets = async () => {
    const payload: Record<string, string> = {}
    for (const request of requests) {
      const value = values[request.key]?.trim()
      if (!value) {
        message.warning(`请填写：${request.label}`)
        return
      }
      payload[request.key] = value
    }
    setSaving(true)
    try {
      const result = await api.saveConfigPlanSecrets(plan.id, payload)
      setSecretsSaved(true)
      setSecretsOpen(false)
      message.success(`已保存 ${result.saved.length} 项密钥`)
    } catch (error) {
      message.error(error instanceof Error ? error.message : '密钥保存失败')
    } finally {
      setSaving(false)
    }
  }

  const apply = () => {
    if (!onSendMessage) return
    onSendMessage(`应用配置计划 ${plan.id}`)
  }

  return (
    <div className="config-plan-card">
      <div className="config-plan-head">
        <div className="config-plan-title">
          <span>{plan.title}</span>
          <Tag color={STATUS_COLORS[plan.status] || 'default'}>
            {plan.status}
          </Tag>
        </div>
        <Typography.Text type="secondary" className="config-plan-summary">
          {plan.summary || `${plan.steps.length} 个步骤`}
        </Typography.Text>
      </div>

      <div className="config-plan-steps">
        {plan.steps.map((step) => (
          <div className="config-plan-step-block" key={`${step.seq}-${step.op}`}>
            <div className="config-plan-step">
              <span className="config-plan-seq">{step.seq}</span>
              <Tag>{OP_LABELS[step.op] || step.op}</Tag>
              <span className="config-plan-step-title">{step.title || step.op}</span>
              <span className={`config-plan-step-status is-${step.status}`}>
                {step.status}
              </span>
            </div>
            {step.changes && step.changes.length > 0 && (
              <div className="config-plan-changes">
                {step.changes.map((change) => (
                  <div className="config-plan-change" key={`${step.seq}-${change.field}`}>
                    <span className="config-plan-change-label">{change.label}</span>
                    <span className="config-plan-change-before">
                      {formatChangeSide(change.before, change.before_label)}
                    </span>
                    <span className="config-plan-change-arrow">→</span>
                    <span className="config-plan-change-after">
                      {formatChangeSide(change.after, change.after_label)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>

      {conflicts.length > 0 && (
        <Alert
          type="error"
          showIcon
          message="计划存在冲突"
          description={conflicts.map(formatIssue).join('；')}
        />
      )}
      {missing.length > 0 && (
        <Alert
          type="warning"
          showIcon
          message="需要补充信息"
          description={missing.map(formatIssue).join('；')}
        />
      )}
      {warnings.length > 0 && (
        <Typography.Text type="secondary">
          {warnings.join('；')}
        </Typography.Text>
      )}

      {requests.length > 0 && (
        <div className="config-plan-secrets">
          <Typography.Text type="secondary">
            需要填写 {requests.length} 项密钥（不会进入对话记录）
          </Typography.Text>
          {secretsSaved ? (
            <Tag color="green">已填写</Tag>
          ) : (
            <Button size="small" onClick={() => setSecretsOpen(true)}>
              填写密钥
            </Button>
          )}
        </div>
      )}

      <Space className="config-plan-actions">
        <Button
          type="primary"
          size="small"
          disabled={blocked || needsSecrets || !onSendMessage}
          onClick={apply}
        >
          应用计划
        </Button>
        <Typography.Text type="secondary">
          执行前会再次审批；不会在聊天里传输密码。
        </Typography.Text>
      </Space>

      <Modal
        open={secretsOpen}
        title="填写配置密钥"
        okText="保存"
        cancelText="取消"
        confirmLoading={saving}
        onOk={() => void saveSecrets()}
        onCancel={() => setSecretsOpen(false)}
        destroyOnClose
      >
        <Space direction="vertical" style={{ width: '100%' }} size={12}>
          <Typography.Text type="secondary">
            密钥只提交给本机后端并加密保存，不进入模型上下文或对话记录。
          </Typography.Text>
          {requests.map((request) => (
            <div key={request.key}>
              <Typography.Text>{request.label}</Typography.Text>
              <Input.Password
                value={values[request.key] || ''}
                onChange={(event) =>
                  setValues((prev) => ({
                    ...prev,
                    [request.key]: event.target.value,
                  }))
                }
                placeholder={request.key}
                autoComplete="new-password"
              />
            </div>
          ))}
        </Space>
      </Modal>
    </div>
  )
}
