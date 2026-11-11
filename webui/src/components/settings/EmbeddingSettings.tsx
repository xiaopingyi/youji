import { useCallback, useEffect, useRef, useState } from 'react'
import { Alert, Button, Input, Switch, message } from 'antd'
import {
  ApiOutlined,
  DatabaseOutlined,
  DeploymentUnitOutlined,
  KeyOutlined,
  PlayCircleOutlined,
} from '@ant-design/icons'

import { api, type EmbeddingSettingsInfo, type EmbeddingTestResult } from '../../api'
import {
  SettingsList,
  SettingsPanel,
  SettingsRow,
  SettingsStatusBadge,
  errorText,
} from './shared'

export function EmbeddingSettings() {
  const [info, setInfo] = useState<EmbeddingSettingsInfo | null>(null)
  const [enabled, setEnabled] = useState(false)
  const [baseUrl, setBaseUrl] = useState('')
  const [model, setModel] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<EmbeddingTestResult | null>(null)

  const load = useCallback(async () => {
    try {
      const data = await api.getEmbeddingSettings()
      setInfo(data)
      setEnabled(data.enabled)
      setBaseUrl(data.base_url ?? '')
      setModel(data.model ?? '')
      setApiKey('')
    } catch (error) {
      message.error(`读取语义检索配置失败：${errorText(error)}`)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const save = async (options?: { silent?: boolean }) => {
    setSaving(true)
    setTestResult(null)
    try {
      const data = await api.updateEmbeddingSettings({
        enabled,
        base_url: baseUrl.trim() || null,
        model: model.trim() || null,
        ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}),
      })
      setInfo(data)
      if (!options?.silent) {
        setApiKey('')
        message.success(
          data.enabled
            ? '语义检索已启用，下一条消息生效'
            : '已改为关键词检索，知识库与工具检索继续可用',
        )
      }
    } catch (error) {
      message.error(`保存失败：${errorText(error)}`)
    } finally {
      setSaving(false)
    }
  }

  const test = async () => {
    setTesting(true)
    setTestResult(null)
    try {
      setTestResult(
        await api.testEmbeddingSettings({
          base_url: baseUrl.trim() || undefined,
          model: model.trim() || undefined,
          api_key: apiKey.trim() || undefined,
        }),
      )
    } catch (error) {
      message.error(`测试失败：${errorText(error)}`)
    } finally {
      setTesting(false)
    }
  }

  /* 改动自动保存：开关立即生效，文本输入停手 800ms 后保存 */
  const autoSavedRef = useRef('')
  const signature = `${enabled}|${baseUrl.trim()}|${model.trim()}|${apiKey.trim()}`
  useEffect(() => {
    if (!info) return
    if (!autoSavedRef.current) {
      autoSavedRef.current = `${info.enabled}|${info.base_url ?? ''}|${info.model ?? ''}|`
      if (signature === autoSavedRef.current) return
    }
    if (signature === autoSavedRef.current) return
    const timer = window.setTimeout(() => {
      autoSavedRef.current = signature
      void save({ silent: true })
    }, 800)
    return () => window.clearTimeout(timer)
  }, [signature, info])

  return (
    <SettingsPanel
      icon={<DatabaseOutlined />}
      title="语义检索（可选）"
      description="用于知识库文档和工具目录的语义召回。关闭时自动使用关键词检索，不影响对话模型。"
      extra={
        <SettingsStatusBadge
          ok={Boolean(info?.configured)}
          label={info?.configured ? '已启用' : '关键词检索'}
        />
      }
    >
      <SettingsList>
        <SettingsRow
          icon={<DatabaseOutlined />}
          title="启用语义检索"
          description="关闭时自动使用关键词检索，不影响对话模型。"
          control={<Switch checked={enabled} onChange={setEnabled} />}
        />
        {enabled && (
          <>
            <SettingsRow
              icon={<ApiOutlined />}
              title="嵌入地址"
              description="OpenAI 兼容的嵌入服务。"
              control={
                <Input
                  aria-label="嵌入地址"
                  value={baseUrl}
                  placeholder="http://127.0.0.1:11434/v1"
                  onChange={(event) => setBaseUrl(event.target.value)}
                />
              }
            />
            <SettingsRow
              icon={<DeploymentUnitOutlined />}
              title="嵌入模型"
              description="更换后旧向量需要重建。"
              control={
                <Input
                  aria-label="嵌入模型"
                  value={model}
                  placeholder="qwen3-embedding:0.6b"
                  onChange={(event) => setModel(event.target.value)}
                />
              }
            />
            <SettingsRow
              icon={<KeyOutlined />}
              title="API Key"
              description={
                info?.has_api_key
                  ? '已配置，留空保持不变。'
                  : '留空则复用对话 Key。'
              }
              control={
                <Input.Password
                  aria-label="API Key"
                  value={apiKey}
                  placeholder={info?.has_api_key ? '留空保持不变' : '留空则复用对话 Key'}
                  onChange={(event) => setApiKey(event.target.value)}
                />
              }
            />
          </>
        )}
      </SettingsList>
      {info?.legacy && (
        <Alert
          className="settings-inline-alert settings-inline-alert-spaced"
          type="info"
          showIcon
          message="检测到旧的按连接嵌入配置，已自动沿用；保存后会转为全局配置。"
        />
      )}
      {enabled && testResult?.ok && (
        <Alert
          className="settings-inline-alert settings-inline-alert-spaced"
          type={testResult.warning ? 'warning' : 'success'}
          showIcon
          message={
            testResult.warning ||
            `连接成功，向量维度 ${testResult.dimension}`
          }
        />
      )}
      {enabled && testResult && !testResult.ok && (
        <Alert
          className="settings-inline-alert settings-inline-alert-spaced"
          type="error"
          showIcon
          message={testResult.error || '连接失败'}
        />
      )}
      {!enabled && (
        <Alert
          className="settings-inline-alert settings-inline-alert-spaced"
          type="info"
          showIcon
          message="当前为关键词检索，知识库上传、问答和工具检索都能正常使用。"
          description="需要更强的语义召回时再开启，并填写一个兼容 OpenAI /embeddings 的服务。嵌入模型一旦用于建库就不要随意更换，否则旧向量需要重建。"
        />
      )}
      <div className="settings-row-actions">
        {enabled && (
          <Button
            icon={<PlayCircleOutlined />}
            loading={testing}
            onClick={() => void test()}
          >
            测试连接
          </Button>
        )}
        <span className="settings-action-hint">
          {saving ? '正在自动保存…' : '改动自动保存，下一条消息生效'}
        </span>
      </div>
    </SettingsPanel>
  )
}
