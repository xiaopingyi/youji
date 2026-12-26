import { useMemo, useState } from 'react'
import { Button, Checkbox, Empty, Modal, Space, Spin, Tag, Typography } from 'antd'
import { ImportOutlined, ReloadOutlined } from '@ant-design/icons'

import type { ModelImportModelOptionInfo, ModelImportSourceGroupInfo } from '../../../api'
import type { SettingsController } from '../useSettingsController'

const { Text } = Typography

const SOURCE_COLORS: Record<ModelImportModelOptionInfo['source'], string> = {
  qoder: 'purple',
  workbuddy: 'cyan',
  opencode: 'geekblue',
  claude: 'orange',
  codex: 'green',
}

function formatContext(value: number | null): string | null {
  if (!value) return null
  if (value >= 1000) return `${Math.round(value / 1000)}K 上下文`
  return `${value} 上下文`
}

export function ModelImportModal({ c }: { c: SettingsController }) {
  const {
    modelImportOpen,
    setModelImportOpen,
    modelImportLoading,
    modelImporting,
    modelImportResult,
    modelImportError,
    selectedImportIds,
    setSelectedImportIds,
    loadModelImports,
    submitModelImport,
  } = c

  const groups = useMemo(
    () =>
      (modelImportResult?.sources ?? []).filter((group) => group.models.length > 0),
    [modelImportResult],
  )
  const [activeSource, setActiveSource] = useState<string | null>(null)
  const activeGroup: ModelImportSourceGroupInfo | null =
    groups.find((group) => group.source === activeSource) ?? groups[0] ?? null
  const activeModels = activeGroup?.models ?? []
  const activeSelectable = activeModels.filter((model) => !model.already_added)
  const activeAllSelected =
    activeSelectable.length > 0 &&
    activeSelectable.every((model) => selectedImportIds.includes(model.id))

  const toggleModel = (modelId: string, checked: boolean) => {
    setSelectedImportIds((current) =>
      checked ? [...new Set([...current, modelId])] : current.filter((id) => id !== modelId),
    )
  }

  return (
    <Modal
      title="从其他客户端导入模型"
      open={modelImportOpen}
      onCancel={() => setModelImportOpen(false)}
      width={880}
      footer={[
        <Button key="cancel" onClick={() => setModelImportOpen(false)}>
          取消
        </Button>,
        <Button
          key="refresh"
          icon={<ReloadOutlined />}
          loading={modelImportLoading}
          onClick={() => void loadModelImports()}
        >
          重新扫描
        </Button>,
        <Button
          key="import"
          type="primary"
          icon={<ImportOutlined />}
          loading={modelImporting}
          disabled={selectedImportIds.length === 0}
          onClick={() => void submitModelImport()}
        >
          导入 {selectedImportIds.length} 个模型
        </Button>,
      ]}
      forceRender
    >
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        <Text type="secondary">
          读取本机 Qoder、WorkBuddy、OpenCode、Claude Code、Codex
          的自定义端点与模型。API Key 仅在本机加密保存，界面只显示尾号。
        </Text>
        {modelImportError && <Text type="danger">{modelImportError}</Text>}
        {modelImportLoading ? (
          <div className="ssh-import-loading">
            <Spin />
          </div>
        ) : groups.length === 0 ? (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={
              modelImportResult?.available === false
                ? modelImportResult.reason
                : '没有读取到已配置自定义模型的客户端'
            }
          />
        ) : (
          <div className="model-import-layout">
            <div className="model-import-source-list">
              {groups.map((group) => {
                const selectable = group.models.filter((model) => !model.already_added)
                const selected = selectable.filter((model) =>
                  selectedImportIds.includes(model.id),
                ).length
                return (
                  <button
                    key={group.source}
                    type="button"
                    className={`model-import-source${
                      activeGroup?.source === group.source ? ' is-active' : ''
                    }`}
                    onClick={() => setActiveSource(group.source)}
                  >
                    <span className="model-import-source-name">
                      <Tag color={SOURCE_COLORS[group.source]}>{group.label}</Tag>
                    </span>
                    <span className="model-import-source-count">
                      {selected > 0 ? `${selected}/` : ''}
                      {selectable.length}
                    </span>
                  </button>
                )
              })}
            </div>
            <div className="model-import-models">
              <div className="ssh-import-toolbar">
                <Button
                  type="link"
                  size="small"
                  disabled={activeSelectable.length === 0}
                  onClick={() =>
                    setSelectedImportIds((current) =>
                      activeAllSelected
                        ? current.filter(
                            (id) => !activeSelectable.some((model) => model.id === id),
                          )
                        : [...new Set([...current, ...activeSelectable.map((model) => model.id)])],
                    )
                  }
                >
                  {activeAllSelected ? '取消全选' : '全选该客户端'}
                </Button>
                <Text type="secondary">
                  {activeGroup?.label} · 共 {activeModels.length} 个模型
                </Text>
              </div>
              <div className="ssh-import-list">
                {activeModels.map((model) => {
                  const context = formatContext(model.context_window)
                  return (
                    <label
                      key={model.id}
                      className={`ssh-import-row${model.already_added ? ' is-disabled' : ''}`}
                    >
                      <Checkbox
                        disabled={model.already_added}
                        checked={selectedImportIds.includes(model.id)}
                        onChange={(event) => toggleModel(model.id, event.target.checked)}
                      />
                      <div className="ssh-import-main">
                        <div className="ssh-import-title">
                          <span>{model.display_name}</span>
                          {model.display_name !== model.model_id && (
                            <Text type="secondary" style={{ fontSize: 12 }}>
                              {model.model_id}
                            </Text>
                          )}
                          <Tag>{model.protocol === 'anthropic' ? 'Anthropic' : 'OpenAI'}</Tag>
                          {model.has_api_key ? (
                            <Tag color="green">Key {model.api_key_hint}</Tag>
                          ) : (
                            <Tag color="orange">Key 未找到</Tag>
                          )}
                          {context && <Tag>{context}</Tag>}
                          {model.already_added && <Tag>已导入</Tag>}
                        </div>
                        <div className="ssh-import-meta">
                          {model.provider_name} · {model.base_url}
                        </div>
                        {model.warnings.length > 0 && (
                          <div className="ssh-import-meta">{model.warnings.join('；')}</div>
                        )}
                      </div>
                    </label>
                  )
                })}
              </div>
            </div>
          </div>
        )}
        {modelImportResult && modelImportResult.errors.length > 0 && (
          <Text type="secondary">
            {modelImportResult.errors
              .map((error) => `${error.path || error.source}：${error.error}`)
              .join('；')}
          </Text>
        )}
      </Space>
    </Modal>
  )
}
