import { useEffect, useMemo, useState } from 'react'
import {
  Button,
  Checkbox,
  Empty,
  Input,
  Modal,
  Select,
  Space,
  Spin,
  Tag,
  Typography,
  message,
} from 'antd'
import { DeleteOutlined, ReloadOutlined, ThunderboltOutlined } from '@ant-design/icons'

import {
  api,
  type CommandPolicyDraft,
  type CommandPolicyMatcher,
  type CommandPolicyPreview,
  type ModelProviderInfo,
} from '../../api'
import { errorText } from './shared'

const { Text } = Typography

type DraftRuleState = CommandPolicyDraft['rules'][number] & { localId: string }

interface Props {
  open: boolean
  aliases: string[]
  onClose: () => void
  onSaved: () => void | Promise<void>
  onOpenModelSettings?: () => void
}

function matcherSummary(matcher: CommandPolicyMatcher): string {
  const parts: string[] = []
  if (matcher.executables?.length) parts.push(matcher.executables.join(' / '))
  if (matcher.subcommands?.length) parts.push(`子命令 ${matcher.subcommands.join('/')}`)
  if (matcher.flags_any?.length) parts.push(`任一 ${matcher.flags_any.join(' ')}`)
  if (matcher.flags_all?.length) parts.push(`同时 ${matcher.flags_all.join(' ')}`)
  if (matcher.path_prefixes?.length) {
    parts.push(
      `路径 ${matcher.path_prefixes.join(' / ')}${
        matcher.path_match === 'within_or_ancestor' ? '（含上级）' : ''
      }`,
    )
  }
  if (matcher.command_regex?.length) parts.push(`正则 ${matcher.command_regex.length} 条`)
  if (matcher.services?.length) parts.push(`服务 ${matcher.services.join(' / ')}`)
  if (matcher.containers?.length) parts.push(`容器 ${matcher.containers.join(' / ')}`)
  return parts.join(' · ') || '无匹配条件'
}

function buildModelOptions(providers: ModelProviderInfo[], preferredEntryId?: string | null) {
  return providers.flatMap((provider) => {
    const models = provider.models.filter((item) => item.enabled)
    if (models.length === 0) {
      return [
        {
          value: `${provider.id}::`,
          label: `${provider.name} · ${provider.model}${provider.has_api_key ? '' : '（未配置 Key）'}`,
          providerId: provider.id,
          modelId: null as string | null,
          entryId: null as string | null,
          disabled: !provider.has_api_key,
        },
      ]
    }
    return models.map((model) => ({
      value: `${provider.id}::${model.id}`,
      label: `${provider.name} · ${model.display_name || model.model_id}${
        model.id === preferredEntryId ? '（对话使用）' : ''
      }${provider.has_api_key ? '' : '（未配置 Key）'}`,
      providerId: provider.id,
      modelId: model.model_id,
      entryId: model.id,
      disabled: !provider.has_api_key,
    }))
  })
}

export function CommandPolicyDraftModal({
  open,
  aliases,
  onClose,
  onSaved,
  onOpenModelSettings,
}: Props) {
  const [text, setText] = useState('')
  const [samples, setSamples] = useState('')
  const [hostAliases, setHostAliases] = useState<string[]>([])
  const [draft, setDraft] = useState<(Omit<CommandPolicyDraft, 'rules'> & { rules: DraftRuleState[] }) | null>(
    null,
  )
  const [selectedRules, setSelectedRules] = useState<Set<string>>(new Set())
  const [preview, setPreview] = useState<CommandPolicyPreview | null>(null)
  const [generating, setGenerating] = useState(false)
  const [saving, setSaving] = useState(false)
  const [providers, setProviders] = useState<ModelProviderInfo[]>([])
  const [preferredEntryId, setPreferredEntryId] = useState<string | null>(null)
  const [selectedModel, setSelectedModel] = useState<string>()
  const [loadingModels, setLoadingModels] = useState(false)
  const [testingModel, setTestingModel] = useState(false)
  const [modelTest, setModelTest] = useState<{ ok: boolean; text: string } | null>(null)

  useEffect(() => {
    if (!open) return
    let alive = true
    setLoadingModels(true)
    Promise.all([api.listModelProviders(), api.listSessions()])
      .then(([items, sessions]) => {
        if (!alive) return
        const enabled = items.filter((provider) => provider.enabled)
        setProviders(enabled)
        setModelTest(null)
        const recent = [...sessions]
          .filter((session) => session.model_entry_id)
          .sort((left, right) =>
            String(right.last_run_at ?? right.created_at ?? '').localeCompare(
              String(left.last_run_at ?? left.created_at ?? ''),
            ),
          )[0]
        const preferred = recent?.model_entry_id ?? null
        setPreferredEntryId(preferred)
        const options = buildModelOptions(enabled, preferred)
        const match = preferred
          ? options.find((item) => item.entryId === preferred)
          : undefined
        if (match) {
          setSelectedModel(match.value)
          return
        }
        const provider =
          enabled.find((item) => item.has_api_key && item.is_default) ??
          enabled.find((item) => item.has_api_key) ??
          enabled.find((item) => item.is_default) ??
          enabled[0]
        const model =
          provider?.models.find((item) => item.enabled && item.is_default) ??
          provider?.models.find((item) => item.enabled)
        setSelectedModel(provider ? `${provider.id}::${model?.id ?? ''}` : undefined)
      })
      .catch(() => {
        if (alive) setProviders([])
      })
      .finally(() => {
        if (alive) setLoadingModels(false)
      })
    return () => {
      alive = false
    }
  }, [open])

  const modelOptions = useMemo(
    () => buildModelOptions(providers, preferredEntryId),
    [providers, preferredEntryId],
  )

  const selectableModels = useMemo(
    () => modelOptions.filter((item) => !item.disabled),
    [modelOptions],
  )

  const testSelectedModel = async () => {
    const choice = modelOptions.find((item) => item.value === selectedModel)
    if (!choice?.entryId) {
      setModelTest({ ok: false, text: '这个模型没有可测试的目录条目' })
      return
    }
    setTestingModel(true)
    try {
      const result = await api.testProviderModel(choice.entryId)
      setModelTest({
        ok: result.ok,
        text: result.ok ? `连接正常（${result.latency_ms}ms）` : result.error || '测试失败',
      })
    } catch (error) {
      setModelTest({ ok: false, text: errorText(error) })
    } finally {
      setTestingModel(false)
    }
  }

  const sampleCommands = useMemo(
    () =>
      samples
        .split('\n')
        .map((item) => item.trim())
        .filter(Boolean)
        .slice(0, 10),
    [samples],
  )

  const reset = () => {
    setText('')
    setSamples('')
    setHostAliases([])
    setDraft(null)
    setPreview(null)
    setSelectedRules(new Set())
  }

  const runPreview = async (nextDraft: CommandPolicyDraft) => {
    if (nextDraft.rules.length === 0) {
      setPreview(null)
      return
    }
    const result = await api.previewCommandPolicy({
      rules: nextDraft.rules,
      sample_commands: sampleCommands,
      include_recent: true,
    })
    setPreview(result)
  }

  const generate = async () => {
    if (!text.trim()) {
      message.error('先用一句话描述要禁止的操作')
      return
    }
    setGenerating(true)
    try {
      const choice = modelOptions.find((item) => item.value === selectedModel)
      if (!choice || choice.disabled) {
        message.error('请选择已配置 API Key 的模型')
        return
      }
      const result = await api.draftCommandPolicy({
        text: text.trim(),
        sample_commands: sampleCommands,
        host_scope: hostAliases.length ? { aliases: hostAliases } : {},
        provider_id: choice.providerId,
        model_id: choice.modelId,
      })
      const rules = result.rules.map((rule, index) => ({
        ...rule,
        localId: `draft-${Date.now()}-${index}`,
      }))
      setDraft({ ...result, rules })
      setSelectedRules(new Set(rules.map((rule) => rule.localId)))
      await runPreview({ ...result, rules })
    } catch (error) {
      message.error(`生成规则失败：${errorText(error)}`)
    } finally {
      setGenerating(false)
    }
  }

  const removeRule = async (localId: string) => {
    if (!draft) return
    const next = { ...draft, rules: draft.rules.filter((rule) => rule.localId !== localId) }
    setDraft(next)
    setSelectedRules((current) => {
      const updated = new Set(current)
      updated.delete(localId)
      return updated
    })
    try {
      await runPreview(next)
    } catch (error) {
      message.error(`重新试跑失败：${errorText(error)}`)
    }
  }

  const toggleRule = (localId: string, checked: boolean) => {
    setSelectedRules((current) => {
      const updated = new Set(current)
      if (checked) updated.add(localId)
      else updated.delete(localId)
      return updated
    })
  }

  const toggleAll = (checked: boolean) => {
    setSelectedRules(checked ? new Set(draft?.rules.map((rule) => rule.localId) ?? []) : new Set())
  }

  const save = async (enabled: boolean) => {
    if (!draft) return
    const selected = draft.rules.filter((rule) => selectedRules.has(rule.localId))
    if (selected.length === 0) {
      message.error('至少选中一条规则')
      return
    }
    setSaving(true)
    try {
      const result = await api.createCommandPolicyRulesBatch({
        group_name: draft.summary || '自然语言禁止规则',
        enabled,
        description: text.trim() || null,
        rules: selected.map(({ localId: _localId, ...rule }) => rule),
      })
      message.success(
        enabled
          ? `已保存并启用 ${result.rules.length} 条规则`
          : `已保存 ${result.rules.length} 条规则，尚未启用`,
      )
      reset()
      await onSaved()
      onClose()
    } catch (error) {
      message.error(`保存规则失败：${errorText(error)}`)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open={open}
      title="用一句话添加禁止规则"
      width={860}
      footer={null}
      destroyOnHidden
      styles={{ body: { maxHeight: '68vh', overflowY: 'auto' } }}
      onCancel={() => {
        reset()
        onClose()
      }}
    >
      <div className="policy-draft">
        <div className="policy-draft-row">
          <div className="policy-draft-field">
            <label>生成模型</label>
            <div className="policy-draft-model-row">
              <Select
                showSearch
                optionFilterProp="label"
                value={selectedModel}
                onChange={(value) => {
                  setSelectedModel(value)
                  setModelTest(null)
                }}
                loading={loadingModels}
                options={modelOptions}
                placeholder={
                  selectableModels.length ? '选择模型' : '没有已配置 Key 的模型'
                }
                notFoundContent="没有已启用的模型服务"
              />
              <Button
                size="small"
                loading={testingModel}
                disabled={!selectedModel}
                onClick={() => void testSelectedModel()}
              >
                测试
              </Button>
            </div>
            {modelTest ? (
              <div className={`policy-draft-model-test ${modelTest.ok ? 'is-ok' : 'is-error'}`}>
                {modelTest.text}
              </div>
            ) : null}
          </div>
          <div className="policy-draft-field">
            <label>适用范围</label>
            <Select
              mode="multiple"
              allowClear
              value={hostAliases}
              onChange={setHostAliases}
              options={aliases.map((alias) => ({ value: alias, label: alias }))}
              placeholder="默认全部主机"
            />
          </div>
        </div>
        {!loadingModels && selectableModels.length === 0 ? (
          <div className="policy-draft-note">
            没有可用于生成规则的模型 Key。
            {onOpenModelSettings ? (
              <Button type="link" size="small" onClick={onOpenModelSettings}>
                去模型服务配置
              </Button>
            ) : null}
          </div>
        ) : null}
        <p className="policy-draft-hint">
          描述要禁止的操作，可以贴几条示例命令。只会生成“禁止执行”的 Shell 规则；保存前会对最近命令试跑，不会执行任何命令。
        </p>
        <Input.TextArea
          value={text}
          onChange={(event) => setText(event.target.value)}
          autoSize={{ minRows: 3, maxRows: 6 }}
          maxLength={5000}
          placeholder="例如：禁止删除 /opt/app 和 /data 下的文件；带 --force 的 find 也禁止"
        />
        <div className="policy-draft-field">
          <label>示例命令（可选，每行一条）</label>
          <Input.TextArea
            value={samples}
            onChange={(event) => setSamples(event.target.value)}
            autoSize={{ minRows: 2, maxRows: 4 }}
            placeholder={'rm -rf /opt/app/data\nfind /data -name "*.log" -delete'}
          />
        </div>
        <div className="policy-draft-actions">
          <Button
            type="primary"
            icon={<ThunderboltOutlined />}
            loading={generating}
            disabled={selectableModels.length === 0}
            onClick={() => void generate()}
          >
            生成预览
          </Button>
          {draft ? (
            <Button
              icon={<ReloadOutlined />}
              loading={generating}
              onClick={() => void generate()}
            >
              重新生成
            </Button>
          ) : null}
        </div>

        {generating ? (
          <div className="policy-draft-loading">
            <Spin size="small" /> 正在拆解规则并试跑最近命令…
          </div>
        ) : null}

        {draft && !generating ? (
          <div className="policy-draft-result">
            <div className="policy-draft-summary">
              <b>{draft.summary || '规则草稿'}</b>
              <span>
                已选 {selectedRules.size} / {draft.rules.length} 条 · 模型：{draft.model}
              </span>
            </div>
            {draft.rules.length > 0 ? (
              <label className="policy-draft-select-all">
                <Checkbox
                  checked={selectedRules.size === draft.rules.length && draft.rules.length > 0}
                  indeterminate={
                    selectedRules.size > 0 && selectedRules.size < draft.rules.length
                  }
                  onChange={(event) => toggleAll(event.target.checked)}
                />
                全选
              </label>
            ) : null}
            {draft.questions.length > 0 ? (
              <div className="policy-draft-note">
                需要补充：{draft.questions.join('；')}
              </div>
            ) : null}
            {draft.warnings.length > 0 ? (
              <div className="policy-draft-note">
                {draft.warnings.join('；')}
              </div>
            ) : null}
            {draft.rules.length === 0 ? (
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有生成可用的规则" />
            ) : (
              <div className="policy-draft-rules">
                {draft.rules.map((rule, index) => {
                  const stat = preview?.rules.find((item) => item.name === rule.name)
                  return (
                    <div className="policy-draft-rule" key={rule.localId}>
                      <div className="policy-draft-rule-head">
                        <Checkbox
                          checked={selectedRules.has(rule.localId)}
                          onChange={(event) => toggleRule(rule.localId, event.target.checked)}
                        />
                        <b>{rule.name}</b>
                        <Tag color="red">禁止</Tag>
                        <Button
                          type="text"
                          size="small"
                          danger
                          aria-label={`删除规则 ${rule.name}`}
                          icon={<DeleteOutlined />}
                          onClick={() => void removeRule(rule.localId)}
                        />
                      </div>
                      <div className="policy-draft-rule-match">{matcherSummary(rule.matcher)}</div>
                      {rule.matcher.command_regex?.length ? (
                        <div className="policy-draft-regex">
                          {rule.matcher.command_regex.map((pattern) => (
                            <code key={pattern}>{pattern}</code>
                          ))}
                        </div>
                      ) : null}
                      <div className="policy-draft-rule-meta">
                        <Text type="secondary">{rule.reason}</Text>
                        <span>
                          {stat
                            ? `最近 ${preview?.sampled ?? 0} 条中命中 ${stat.matched} 条`
                            : '尚未试跑'}
                        </span>
                      </div>
                      {stat && stat.examples.length > 0 ? (
                        <div className="policy-draft-examples">
                          {stat.examples.map((example) => (
                            <code key={example}>{example}</code>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  )
                })}
              </div>
            )}
            {preview?.warnings.length ? (
              <div className="policy-draft-note">{preview.warnings.join('；')}</div>
            ) : null}
            {draft.rules.length > 0 ? (
              <div className="policy-draft-save">
                <span>
                  将保存 {selectedRules.size} 条；只影响新运行，完全访问模式下也只有“禁止”规则生效。
                </span>
                <Space>
                  <Button loading={saving} onClick={() => void save(false)}>
                    仅保存
                  </Button>
                  <Button type="primary" loading={saving} onClick={() => void save(true)}>
                    保存并启用
                  </Button>
                </Space>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </Modal>
  )
}
