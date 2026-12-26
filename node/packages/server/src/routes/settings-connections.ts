import { createSettingsService, resolveSshHost } from '@ops-agent/core-app'
import type { OpsDatabase } from '@ops-agent/core-db'
import type { FastifyInstance } from 'fastify'
import {
  createAccessNode,
  createServerTarget,
  deleteAccessNode,
  deleteGroup,
  deleteServerTarget,
  getAccessNode,
  getServerTarget,
  listConnectionLinks,
  listInteractionProfiles,
  listConnectionGroupInfos,
  renameGroup,
  updateAccessNode,
  updateServerTarget,
} from '@ops-agent/core-db'

import { encryptSecret } from '../secret-box'
import { HttpError } from '../views'
import { linkView } from './settings-links'

type Body = Record<string, unknown>
const bodyOf = (request: any): Body => (request.body ?? {}) as Body

/** 空值表示未设置或保持现有密码；非空明文先加密再落库。 */
function encryptedPassword(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '') return undefined
  return encryptSecret(value)
}

function required(body: Body, key: string): string {
  const value = String(body[key] ?? '').trim()
  if (!value) throw new HttpError(422, `${key} 不能为空`)
  return value
}


export function accessNodeViews(db: OpsDatabase, rows: any[]) {
  const links = listConnectionLinks(db)
  return rows.map((row) =>
    nodeView(
      row,
      links
        .filter((link) =>
          Array.isArray(link.nodeIds) ? (link.nodeIds as string[]).includes(row.id) : false,
        )
        .map((link) => link.name),
    ),
  )
}

export function serverView(row: any) {
  return {
    id: row.id,
    alias: row.alias,
    name: row.name,
    group_name: row.groupName,
    description: row.description,
    config_alias: row.configAlias,
    interaction_profile_id: row.interactionProfileId,
    interaction_vars: row.interactionVars,
    address: row.address,
    ssh_user: row.sshUser,
    ssh_port: row.sshPort,
    identity_file: row.identityFile,
    auth_method: row.authMethod,
    has_password: Boolean(row.passwordCiphertext),
    otp_credential_id: row.otpCredentialId,
    otp_mode: row.otpMode,
    jump_target_id: row.jumpTargetId,
    jump_only: row.jumpOnly,
    compat_mode: row.compatMode,
    compat_menu_pattern: row.compatMenuPattern ?? null,
    compat_menu_choice: row.compatMenuChoice ?? null,
    compat_otp_pattern: row.compatOtpPattern ?? null,
    compat_tssh_path: row.compatTsshPath ?? null,
    compat_post_steps: row.compatPostSteps ?? null,
    compat_user: row.compatUser ?? null,
    has_compat_password: Boolean(row.compatPasswordCiphertext),
    restartable_services: row.restartableServices ?? [],
    read_roots: row.readRoots ?? [],
    enabled: row.enabled,
    last_tested_at: row.lastTestedAt,
    last_test_ok: row.lastTestOk,
    last_test_error: row.lastTestError,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

export function serverDetailView(db: OpsDatabase, row: any) {
  const profile = row.interactionProfileId
    ? listInteractionProfiles(db).find((item: any) => item.id === row.interactionProfileId)
    : null
  const connections = listConnectionLinks(db)
    .filter((item: any) => item.targetId === row.id)
    .map(linkView)
  const jumpTarget = row.jumpTargetId ? getServerTarget(db, row.jumpTargetId) : null
  const alias = row.configAlias || row.alias
  const resolved = resolveSshHost(alias)
  const resolvedSsh = resolved ?? null
  return {
    ...serverView(row),
    interaction_profile_name: profile?.name ?? null,
    jump_target_alias: jumpTarget?.alias ?? null,
    resolved_ssh: resolvedSsh,
    connections,
    default_connection: null,
    legacy_connection: false,
  }
}

export function nodeView(row: any, usedByLinks: string[] = []) {
  return {
    used_by_links: usedByLinks,
    id: row.id,
    name: row.name,
    kind: row.kind,
    group_name: row.groupName,
    description: row.description,
    config_alias: row.configAlias,
    address: row.address,
    ssh_user: row.sshUser,
    ssh_port: row.sshPort,
    identity_file: row.identityFile,
    auth_method: row.authMethod,
    has_password: Boolean(row.passwordCiphertext),
    otp_credential_id: row.otpCredentialId,
    flow: row.flow,
    enabled: row.enabled,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

export function registerConnectionSettingsRoutes(app: FastifyInstance, db: OpsDatabase): void {
  const settings = createSettingsService(db)

  app.get('/api/settings/servers', async () =>
    settings.servers().map((row) => serverDetailView(db, row)),
  )

  app.post('/api/settings/servers', async (request: any, reply: any) => {
    const body = bodyOf(request)
    const passwordCiphertext = encryptedPassword(body.password)
    try {
      const server = createServerTarget(db, {
        alias: required(body, 'alias'),
        name: required(body, 'name'),
        ...(body.group_name !== undefined ? { groupName: body.group_name as string | null } : {}),
        ...(body.description !== undefined
          ? { description: body.description as string | null }
          : {}),
        ...(body.address !== undefined ? { address: body.address as string | null } : {}),
        ...(body.ssh_user !== undefined ? { sshUser: body.ssh_user as string | null } : {}),
        ...(body.ssh_port !== undefined ? { sshPort: Number(body.ssh_port) } : {}),
        ...(body.identity_file !== undefined
          ? { identityFile: body.identity_file as string | null }
          : {}),
        ...(body.auth_method !== undefined
          ? { authMethod: body.auth_method as string | null }
          : {}),
        ...(passwordCiphertext ? { passwordCiphertext } : {}),
        ...(body.otp_credential_id !== undefined
          ? { otpCredentialId: body.otp_credential_id as string | null }
          : {}),
        ...(body.jump_target_id !== undefined
          ? { jumpTargetId: body.jump_target_id as string | null }
          : {}),
        ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
      })
      reply.code(201)
      return serverDetailView(db, server)
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(409, error instanceof Error ? error.message : String(error))
    }
  })

  app.put('/api/settings/servers/:serverId', async (request: any) => {
    const body = bodyOf(request)
    const passwordCiphertext = encryptedPassword(body.password)
    const server = updateServerTarget(db, String(request.params.serverId), {
      ...(body.alias !== undefined ? { alias: String(body.alias) } : {}),
      ...(body.name !== undefined ? { name: String(body.name) } : {}),
      ...(body.group_name !== undefined ? { groupName: body.group_name as string | null } : {}),
      ...(body.description !== undefined ? { description: body.description as string | null } : {}),
      ...(body.address !== undefined ? { address: body.address as string | null } : {}),
      ...(body.ssh_user !== undefined ? { sshUser: body.ssh_user as string | null } : {}),
      ...(body.ssh_port !== undefined ? { sshPort: Number(body.ssh_port) } : {}),
      ...(body.identity_file !== undefined
        ? { identityFile: body.identity_file as string | null }
        : {}),
      ...(body.auth_method !== undefined ? { authMethod: body.auth_method as string | null } : {}),
      ...(passwordCiphertext ? { passwordCiphertext } : {}),
      ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
    })
    if (!server) throw new HttpError(404, '服务器不存在')
    return serverDetailView(db, server)
  })

  app.delete('/api/settings/servers/:serverId', async (request: any) => {
    const id = String(request.params.serverId)
    if (!deleteServerTarget(db, id)) throw new HttpError(404, '服务器不存在')
    return { id, deleted: true }
  })

  app.get('/api/settings/access-nodes', async () => accessNodeViews(db, settings.accessNodes()))

  app.post('/api/settings/access-nodes', async (request: any, reply: any) => {
    const body = bodyOf(request)
    const passwordCiphertext = encryptedPassword(body.password)
    try {
      const node = createAccessNode(db, {
        name: required(body, 'name'),
        ...(body.kind !== undefined ? { kind: body.kind as string | null } : {}),
        ...(body.group_name !== undefined ? { groupName: body.group_name as string | null } : {}),
        ...(body.description !== undefined
          ? { description: body.description as string | null }
          : {}),
        ...(body.address !== undefined ? { address: body.address as string | null } : {}),
        ...(body.ssh_user !== undefined ? { sshUser: body.ssh_user as string | null } : {}),
        ...(body.ssh_port !== undefined ? { sshPort: Number(body.ssh_port) } : {}),
        ...(body.identity_file !== undefined
          ? { identityFile: body.identity_file as string | null }
          : {}),
        ...(body.auth_method !== undefined
          ? { authMethod: body.auth_method as string | null }
          : {}),
        ...(passwordCiphertext ? { passwordCiphertext } : {}),
        ...(body.flow !== undefined ? { flow: body.flow as Record<string, unknown> } : {}),
        ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
      })
      reply.code(201)
      return nodeView(node)
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(409, error instanceof Error ? error.message : String(error))
    }
  })

  app.put('/api/settings/access-nodes/:nodeId', async (request: any) => {
    const body = bodyOf(request)
    const node = updateAccessNode(db, String(request.params.nodeId), {
      ...(body.name !== undefined ? { name: String(body.name) } : {}),
      ...(body.kind !== undefined ? { kind: body.kind as string | null } : {}),
      ...(body.group_name !== undefined ? { groupName: body.group_name as string | null } : {}),
      ...(body.description !== undefined ? { description: body.description as string | null } : {}),
      ...(body.address !== undefined ? { address: body.address as string | null } : {}),
      ...(body.ssh_user !== undefined ? { sshUser: body.ssh_user as string | null } : {}),
      ...(body.ssh_port !== undefined ? { sshPort: Number(body.ssh_port) } : {}),
      ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
    })
    if (!node) throw new HttpError(404, '接入节点不存在')
    return nodeView(node)
  })

  app.delete('/api/settings/access-nodes/:nodeId', async (request: any) => {
    const id = String(request.params.nodeId)
    if (!deleteAccessNode(db, id)) throw new HttpError(404, '接入节点不存在')
    return { id, deleted: true }
  })

  app.get('/api/settings/connection-groups', async () => listConnectionGroupInfos(db))

  app.post('/api/settings/connection-groups/rename', async (request: any) => {
    const body = bodyOf(request)
    const from = required(body, 'from')
    const to = required(body, 'to')
    renameGroup(db, from, to)
    return { from, to }
  })

  app.post('/api/settings/connection-groups/delete', async (request: any) => {
    const name = required(bodyOf(request), 'name')
    deleteGroup(db, name)
    return { name, deleted: true }
  })
}
