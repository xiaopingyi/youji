import {
  createAccessNode,
  createConnectionLink,
  createInteractionProfile,
  createServerTarget,
  deleteAccessNode,
  deleteConnectionLink,
  deleteGroup,
  deleteInteractionProfile,
  deleteServerTarget,
  getServerTarget,
  listGroupNames,
  renameGroup,
  updateAccessNode,
  updateConnectionLink,
  updateInteractionProfile,
  updateServerTarget,
  type AccessNodeInput,
  type AccessNodeRow,
  type ConnectionLinkInput,
  type ConnectionLinkRow,
  type InteractionProfileInput,
  type InteractionProfileRow,
  type OpsDatabase,
  type ServerTargetInput,
  type ServerTargetRow,
} from '@ops-agent/core-db'

/**
 * 设置中心「连接」写入 Application Service（RPC Goal R1）。
 *
 * 覆盖 servers / accessNodes / groups / links / profiles 五组写路径。
 * 与仓储的分工：
 * - 仓储只管落库，本层补 404（行不存在）与 422（必填缺失）；
 * - 明文密码只在本层出现，落库前经 cipher 加密成 passwordCiphertext；
 * - 出参一律脱敏（不含 passwordCiphertext，仅暴露 hasPassword）。
 * 视图（snake_case）映射仍留在路由/网关层，不在此处。
 */

/** 最小加密接口：只需把明文转成可落库的密文。 */
export interface SettingsCipher {
  encrypt(text: string): string
}

type Redacted<T extends { passwordCiphertext: string | null }> = Omit<T, 'passwordCiphertext'> & {
  hasPassword: boolean
}

export type ServerTargetWriteOutput = Redacted<ServerTargetRow>
export type AccessNodeWriteOutput = Redacted<AccessNodeRow>

export type ServerTargetWriteInput = Omit<ServerTargetInput, 'passwordCiphertext'> & {
  /** 明文密码，仅在本层被加密，不会出现在返回值里。 */
  password?: string | null
}

export type AccessNodeWriteInput = Omit<AccessNodeInput, 'passwordCiphertext'> & {
  password?: string | null
}

export interface SettingsConnectionsWriteService {
  servers: {
    create(input: ServerTargetWriteInput): ServerTargetWriteOutput
    update(serverId: string, patch: Partial<ServerTargetWriteInput>): ServerTargetWriteOutput
    remove(serverId: string): { id: string; deleted: true }
  }
  accessNodes: {
    create(input: AccessNodeWriteInput): AccessNodeWriteOutput
    update(nodeId: string, patch: Partial<AccessNodeWriteInput>): AccessNodeWriteOutput
    remove(nodeId: string): { id: string; deleted: true }
  }
  groups: {
    rename(from: string, to: string): { from: string; to: string }
    remove(name: string): { name: string; deleted: true }
  }
  links: {
    create(input: ConnectionLinkInput): ConnectionLinkRow
    update(linkId: string, patch: Partial<ConnectionLinkInput>): ConnectionLinkRow
    remove(linkId: string): { id: string; deleted: true }
  }
  profiles: {
    create(input: InteractionProfileInput): InteractionProfileRow
    update(profileId: string, patch: Partial<InteractionProfileInput>): InteractionProfileRow
    remove(profileId: string): { id: string; deleted: true }
  }
}

function httpError(statusCode: number, message: string): Error {
  const error = new Error(message)
  ;(error as { statusCode?: number }).statusCode = statusCode
  return error
}

function notFound(message: string): Error {
  return httpError(404, message)
}

function invalid(message: string): Error {
  return httpError(422, message)
}

function requireText(value: string | null | undefined, message: string): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) throw invalid(message)
  return text
}

function redact<T extends { passwordCiphertext: string | null }>(row: T): Redacted<T> {
  const { passwordCiphertext, ...rest } = row
  return { ...rest, hasPassword: Boolean(passwordCiphertext) }
}

export function createSettingsConnectionsWriteService(
  db: OpsDatabase,
  cipher?: SettingsCipher,
): SettingsConnectionsWriteService {
  /** 明文密码 -> 密文；无 cipher 时拒绝写入，避免静默丢弃密码。 */
  function encryptPassword(password: string | null | undefined): string {
    if (typeof password !== 'string') throw invalid('password 必须是字符串')
    if (!cipher) throw invalid('未配置密码加密器，无法保存密码')
    return cipher.encrypt(password)
  }

  /** 把 input.password 换成 passwordCiphertext，并移除明文。 */
  function withSecret<T extends { password?: string | null }>(
    input: T,
  ): Omit<T, 'password'> & { passwordCiphertext?: string } {
    const { password, ...rest } = input
    if (password === undefined) return rest
    return { ...rest, passwordCiphertext: encryptPassword(password) }
  }

  function requireServer(serverId: string): ServerTargetRow {
    const row = getServerTarget(db, serverId)
    if (!row) throw notFound('服务器不存在')
    return row
  }

  return {
    servers: {
      create(input) {
        requireText(input.alias, 'alias 不能为空')
        requireText(input.name, 'name 不能为空')
        return redact(createServerTarget(db, withSecret(input)))
      },
      update(serverId, patch) {
        requireServer(serverId)
        if (patch.alias !== undefined) requireText(patch.alias, 'alias 不能为空')
        if (patch.name !== undefined) requireText(patch.name, 'name 不能为空')
        const row = updateServerTarget(db, serverId, withSecret(patch))
        if (!row) throw notFound('服务器不存在')
        return redact(row)
      },
      remove(serverId) {
        if (!deleteServerTarget(db, serverId)) throw notFound('服务器不存在')
        return { id: serverId, deleted: true }
      },
    },
    accessNodes: {
      create(input) {
        requireText(input.name, 'name 不能为空')
        return redact(createAccessNode(db, withSecret(input)))
      },
      update(nodeId, patch) {
        if (patch.name !== undefined) requireText(patch.name, 'name 不能为空')
        const row = updateAccessNode(db, nodeId, withSecret(patch))
        if (!row) throw notFound('接入节点不存在')
        return redact(row)
      },
      remove(nodeId) {
        if (!deleteAccessNode(db, nodeId)) throw notFound('接入节点不存在')
        return { id: nodeId, deleted: true }
      },
    },
    groups: {
      rename(from, to) {
        const source = requireText(from, 'from 不能为空')
        const target = requireText(to, 'to 不能为空')
        if (!listGroupNames(db).includes(source)) throw notFound('分组不存在')
        renameGroup(db, source, target)
        return { from: source, to: target }
      },
      remove(name) {
        const groupName = requireText(name, 'name 不能为空')
        if (!listGroupNames(db).includes(groupName)) throw notFound('分组不存在')
        deleteGroup(db, groupName)
        return { name: groupName, deleted: true }
      },
    },
    links: {
      create(input) {
        requireText(input.name, 'name 不能为空')
        requireServer(requireText(input.targetId, 'targetId 不能为空'))
        return createConnectionLink(db, input)
      },
      update(linkId, patch) {
        if (patch.name !== undefined) requireText(patch.name, 'name 不能为空')
        if (patch.targetId !== undefined) {
          requireServer(requireText(patch.targetId, 'targetId 不能为空'))
        }
        const row = updateConnectionLink(db, linkId, patch)
        if (!row) throw notFound('连接不存在')
        return row
      },
      remove(linkId) {
        if (!deleteConnectionLink(db, linkId)) throw notFound('连接不存在')
        return { id: linkId, deleted: true }
      },
    },
    profiles: {
      create(input) {
        requireText(input.name, 'name 不能为空')
        return createInteractionProfile(db, input)
      },
      update(profileId, patch) {
        if (patch.name !== undefined) requireText(patch.name, 'name 不能为空')
        const row = updateInteractionProfile(db, profileId, patch)
        if (!row) throw notFound('交互配置不存在')
        return row
      },
      remove(profileId) {
        if (!deleteInteractionProfile(db, profileId)) throw notFound('交互配置不存在')
        return { id: profileId, deleted: true }
      },
    },
  }
}
