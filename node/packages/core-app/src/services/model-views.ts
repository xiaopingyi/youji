/** 模型条目视图：REST 与 RPC 共用，字段与 Python _model_entry_dict 对齐。 */
export function providerModelView(row: any, provider?: any) {
  let extraBody: unknown = null
  if (row.extraBodyJson) {
    try {
      extraBody = JSON.parse(String(row.extraBodyJson))
    } catch {
      extraBody = null
    }
  }
  return {
    id: row.id,
    provider_id: row.providerId,
    model_id: row.modelId,
    display_name: row.displayName ?? row.modelId,
    protocol: row.protocol ?? 'openai',
    context_window: row.contextWindow,
    max_output_tokens: row.maxOutputTokens,
    context_budget_tokens: row.contextBudgetTokens,
    context_source: row.contextSource,
    input_price_per_million: row.inputPricePerMillion,
    output_price_per_million: row.outputPricePerMillion,
    reasoning_mode: row.reasoningMode ?? 'none',
    reasoning_effort: row.reasoningEffort ?? null,
    reasoning_budget_tokens: row.reasoningBudgetTokens ?? 0,
    extra_body: extraBody,
    supports_tools:
      row.supportsTools === null || row.supportsTools === undefined
        ? null
        : Boolean(row.supportsTools),
    supports_tool_list_change: true,
    name: provider?.name ?? null,
    provider_name: provider?.name ?? null,
    provider_is_default: Boolean(provider?.isDefault),
    model: row.modelId,
    enabled: Boolean(row.enabled),
    is_default: Boolean(row.isDefault),
    last_tested_at: row.lastTestedAt ?? null,
    last_test_ok:
      row.lastTestOk === null || row.lastTestOk === undefined ? null : Boolean(row.lastTestOk),
    last_test_error: row.lastTestError ?? null,
    created_at: row.createdAt ?? null,
    updated_at: row.updatedAt ?? null,
  }
}
