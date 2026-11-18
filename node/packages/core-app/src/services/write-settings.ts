import {
  createCommandPolicyRule,
  createConnectionLink,
  createCustomTool,
  createInteractionProfile,
  createMcpServer,
  deleteCommandPolicyRule,
  deleteConnectionLink,
  deleteCustomTool,
  deleteInteractionProfile,
  deleteMcpServer,
  getCommandPolicyRule,
  setPolicyState,
  updateCommandPolicyRule,
  updateConnectionLink,
  updateCustomTool,
  updateInteractionProfile,
  updateMcpServer,
  type CommandPolicyRuleRow,
  type CommandRuleInput,
  type ConnectionLinkInput,
  type ConnectionLinkRow,
  type CustomToolInput,
  type CustomToolRow,
  type InteractionProfileInput,
  type InteractionProfileRow,
  type McpServerInput,
  type McpServerRow,
  type OpsDatabase,
  type PolicyState,
} from '@ops-agent/core-db'

export interface WriteSettingsService {
  customTools: {
    create(input: CustomToolInput): CustomToolRow
    update(id: string, patch: Partial<CustomToolInput>): CustomToolRow | null
    remove(id: string): boolean
  }
  mcpServers: {
    create(input: McpServerInput): McpServerRow
    update(id: string, patch: Partial<McpServerInput>): McpServerRow | null
    remove(id: string): boolean
  }
  connections: {
    create(input: ConnectionLinkInput): ConnectionLinkRow
    update(id: string, patch: Partial<ConnectionLinkInput>): ConnectionLinkRow | null
    remove(id: string): boolean
  }
  profiles: {
    create(input: InteractionProfileInput): InteractionProfileRow
    update(id: string, patch: Partial<InteractionProfileInput>): InteractionProfileRow | null
    remove(id: string): boolean
  }
  policy: {
    createRule(input: CommandRuleInput): CommandPolicyRuleRow
    updateRule(id: string, patch: Partial<CommandRuleInput>): CommandPolicyRuleRow | null
    removeRule(id: string): boolean
    toggleRule(ruleId: string, enabled?: boolean): CommandPolicyRuleRow | null
    setEnforcement(input: Partial<PolicyState>): PolicyState
  }
}

/**
 * 设置写服务：只做仓储方法的薄封装，密码/OTP/服务器/默认值等不在本服务范围内。
 */
export function createWriteSettingsService(db: OpsDatabase): WriteSettingsService {
  return {
    customTools: {
      create: (input) => createCustomTool(db, input),
      update: (id, patch) => updateCustomTool(db, id, patch),
      remove: (id) => deleteCustomTool(db, id),
    },
    mcpServers: {
      create: (input) => createMcpServer(db, input),
      update: (id, patch) => updateMcpServer(db, id, patch),
      remove: (id) => deleteMcpServer(db, id),
    },
    connections: {
      create: (input) => createConnectionLink(db, input),
      update: (id, patch) => updateConnectionLink(db, id, patch),
      remove: (id) => deleteConnectionLink(db, id),
    },
    profiles: {
      create: (input) => createInteractionProfile(db, input),
      update: (id, patch) => updateInteractionProfile(db, id, patch),
      remove: (id) => deleteInteractionProfile(db, id),
    },
    policy: {
      createRule: (input) => createCommandPolicyRule(db, input),
      updateRule: (id, patch) => updateCommandPolicyRule(db, id, patch),
      removeRule: (id) => deleteCommandPolicyRule(db, id),
      toggleRule(ruleId, enabled) {
        const existing = getCommandPolicyRule(db, ruleId)
        if (!existing) return null
        // 与 Python 一致：未显式传值时启用规则，而不是取反。
        const next = enabled === undefined ? true : enabled
        return updateCommandPolicyRule(db, ruleId, { enabled: next })
      },
      setEnforcement: (input) => setPolicyState(db, input),
    },
  }
}
