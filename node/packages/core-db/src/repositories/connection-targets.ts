import { randomUUID } from 'node:crypto'
import { asc, eq } from 'drizzle-orm'

import type { OpsDatabase } from '../client'
import { serverTargets } from '../schema'
import { accessNodes } from '../schema.generated'
import { sqliteNow } from './runs'

export type ServerTargetRow = typeof serverTargets.$inferSelect
export type AccessNodeRow = typeof accessNodes.$inferSelect

export interface ServerTargetInput {
  alias: string
  name: string
  groupName?: string | null
  description?: string | null
  configAlias?: string | null
  interactionProfileId?: string | null
  interactionVars?: Record<string, unknown> | null
  address?: string | null
  sshUser?: string | null
  sshPort?: number | null
  identityFile?: string | null
  authMethod?: string | null
  passwordCiphertext?: string | null
  otpCredentialId?: string | null
  otpMode?: string | null
  jumpTargetId?: string | null
  jumpOnly?: boolean | null
  compatMode?: string | null
  compatMenuPattern?: string | null
  compatMenuChoice?: string | null
  compatOtpPattern?: string | null
  compatTsshPath?: string | null
  compatPostSteps?: string | null
  compatUser?: string | null
  compatPasswordCiphertext?: string | null
  restartableServices?: string[] | null
  readRoots?: string[] | null
  enabled?: boolean | null
}

export function listServerTargets(db: OpsDatabase): ServerTargetRow[] {
  return db.select().from(serverTargets).orderBy(asc(serverTargets.name)).all() as ServerTargetRow[]
}

export function getServerTarget(db: OpsDatabase, id: string): ServerTargetRow | null {
  return (
    (db.select().from(serverTargets).where(eq(serverTargets.id, id)).get() as
      ServerTargetRow | undefined) ?? null
  )
}

export function getServerTargetByAlias(db: OpsDatabase, alias: string): ServerTargetRow | null {
  return (
    (db.select().from(serverTargets).where(eq(serverTargets.alias, alias)).get() as
      ServerTargetRow | undefined) ?? null
  )
}

export function createServerTarget(db: OpsDatabase, input: ServerTargetInput): ServerTargetRow {
  const id = randomUUID()
  db.insert(serverTargets)
    .values({
      id,
      alias: input.alias,
      name: input.name,
      groupName: input.groupName ?? null,
      description: input.description ?? null,
      configAlias: input.configAlias ?? null,
      interactionProfileId: input.interactionProfileId ?? null,
      interactionVars: input.interactionVars ?? {},
      address: input.address ?? null,
      sshUser: input.sshUser ?? null,
      sshPort: input.sshPort ?? 22,
      identityFile: input.identityFile ?? null,
      authMethod: input.authMethod ?? 'key',
      passwordCiphertext: input.passwordCiphertext ?? null,
      otpCredentialId: input.otpCredentialId ?? null,
      otpMode: input.otpMode ?? 'interactive',
      jumpTargetId: input.jumpTargetId ?? null,
      jumpOnly: input.jumpOnly ?? false,
      compatMode: input.compatMode ?? 'native',
      compatMenuPattern: input.compatMenuPattern ?? 'OTP',
      compatMenuChoice: input.compatMenuChoice ?? '1',
      compatOtpPattern: input.compatOtpPattern ?? 'OTP',
      compatTsshPath: input.compatTsshPath ?? null,
      compatPostSteps: input.compatPostSteps ?? '',
      compatUser: input.compatUser ?? null,
      compatPasswordCiphertext: input.compatPasswordCiphertext ?? null,
      restartableServices: input.restartableServices ?? [],
      readRoots: input.readRoots ?? [],
      enabled: input.enabled ?? true,
      updatedAt: sqliteNow(),
    })
    .run()
  return getServerTarget(db, id) as ServerTargetRow
}

export function updateServerTarget(
  db: OpsDatabase,
  id: string,
  patch: Partial<ServerTargetInput>,
): ServerTargetRow | null {
  const existing = getServerTarget(db, id)
  if (!existing) return null
  db.update(serverTargets)
    .set({
      ...(patch.alias !== undefined ? { alias: patch.alias } : {}),
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.groupName !== undefined ? { groupName: patch.groupName } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.configAlias !== undefined ? { configAlias: patch.configAlias } : {}),
      ...(patch.interactionProfileId !== undefined
        ? { interactionProfileId: patch.interactionProfileId }
        : {}),
      ...(patch.interactionVars !== undefined
        ? { interactionVars: patch.interactionVars ?? {} }
        : {}),
      ...(patch.address !== undefined ? { address: patch.address } : {}),
      ...(patch.sshUser !== undefined ? { sshUser: patch.sshUser } : {}),
      ...(patch.sshPort !== undefined ? { sshPort: patch.sshPort ?? 22 } : {}),
      ...(patch.identityFile !== undefined ? { identityFile: patch.identityFile } : {}),
      ...(patch.authMethod !== undefined ? { authMethod: patch.authMethod ?? 'key' } : {}),
      ...(patch.passwordCiphertext !== undefined
        ? { passwordCiphertext: patch.passwordCiphertext }
        : {}),
      ...(patch.otpCredentialId !== undefined ? { otpCredentialId: patch.otpCredentialId } : {}),
      ...(patch.otpMode !== undefined ? { otpMode: patch.otpMode ?? 'none' } : {}),
      ...(patch.jumpTargetId !== undefined ? { jumpTargetId: patch.jumpTargetId } : {}),
      ...(patch.jumpOnly !== undefined ? { jumpOnly: Boolean(patch.jumpOnly) } : {}),
      ...(patch.compatMode !== undefined ? { compatMode: patch.compatMode ?? 'native' } : {}),
      ...(patch.compatMenuPattern !== undefined
        ? { compatMenuPattern: patch.compatMenuPattern ?? 'OTP' }
        : {}),
      ...(patch.compatMenuChoice !== undefined
        ? { compatMenuChoice: patch.compatMenuChoice ?? '1' }
        : {}),
      ...(patch.compatOtpPattern !== undefined
        ? { compatOtpPattern: patch.compatOtpPattern ?? 'OTP' }
        : {}),
      ...(patch.compatTsshPath !== undefined ? { compatTsshPath: patch.compatTsshPath } : {}),
      ...(patch.compatPostSteps !== undefined
        ? { compatPostSteps: patch.compatPostSteps ?? '' }
        : {}),
      ...(patch.compatUser !== undefined ? { compatUser: patch.compatUser } : {}),
      ...(patch.compatPasswordCiphertext !== undefined
        ? { compatPasswordCiphertext: patch.compatPasswordCiphertext }
        : {}),
      ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
      ...(patch.restartableServices !== undefined
        ? { restartableServices: patch.restartableServices ?? [] }
        : {}),
      ...(patch.readRoots !== undefined ? { readRoots: patch.readRoots ?? [] } : {}),
      updatedAt: sqliteNow(),
    })
    .where(eq(serverTargets.id, id))
    .run()
  return getServerTarget(db, id)
}

export function deleteServerTarget(db: OpsDatabase, id: string): boolean {
  return db.delete(serverTargets).where(eq(serverTargets.id, id)).run().changes > 0
}

export interface AccessNodeInput {
  name: string
  kind?: string | null
  groupName?: string | null
  description?: string | null
  configAlias?: string | null
  address?: string | null
  sshUser?: string | null
  sshPort?: number | null
  identityFile?: string | null
  authMethod?: string | null
  passwordCiphertext?: string | null
  otpCredentialId?: string | null
  flow?: Record<string, unknown> | null
  enabled?: boolean | null
}

export function listAccessNodes(db: OpsDatabase): AccessNodeRow[] {
  return db.select().from(accessNodes).orderBy(asc(accessNodes.name)).all() as AccessNodeRow[]
}

export function getAccessNode(db: OpsDatabase, id: string): AccessNodeRow | null {
  return (
    (db.select().from(accessNodes).where(eq(accessNodes.id, id)).get() as
      AccessNodeRow | undefined) ?? null
  )
}

export function createAccessNode(db: OpsDatabase, input: AccessNodeInput): AccessNodeRow {
  const id = randomUUID()
  db.insert(accessNodes)
    .values({
      id,
      name: input.name,
      kind: input.kind ?? 'jump',
      groupName: input.groupName ?? null,
      description: input.description ?? null,
      configAlias: input.configAlias ?? null,
      address: input.address ?? null,
      sshUser: input.sshUser ?? null,
      sshPort: input.sshPort ?? 22,
      identityFile: input.identityFile ?? null,
      authMethod: input.authMethod ?? 'key',
      passwordCiphertext: input.passwordCiphertext ?? null,
      otpCredentialId: input.otpCredentialId ?? null,
      flow: input.flow ?? {},
      enabled: input.enabled ?? true,
      updatedAt: sqliteNow(),
    })
    .run()
  return getAccessNode(db, id) as AccessNodeRow
}

export function updateAccessNode(
  db: OpsDatabase,
  id: string,
  patch: Partial<AccessNodeInput>,
): AccessNodeRow | null {
  const existing = getAccessNode(db, id)
  if (!existing) return null
  db.update(accessNodes)
    .set({
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.kind !== undefined ? { kind: patch.kind ?? 'jump' } : {}),
      ...(patch.groupName !== undefined ? { groupName: patch.groupName } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.configAlias !== undefined ? { configAlias: patch.configAlias } : {}),
      ...(patch.address !== undefined ? { address: patch.address } : {}),
      ...(patch.sshUser !== undefined ? { sshUser: patch.sshUser } : {}),
      ...(patch.sshPort !== undefined ? { sshPort: patch.sshPort ?? 22 } : {}),
      ...(patch.identityFile !== undefined ? { identityFile: patch.identityFile } : {}),
      ...(patch.authMethod !== undefined ? { authMethod: patch.authMethod ?? 'key' } : {}),
      ...(patch.passwordCiphertext !== undefined
        ? { passwordCiphertext: patch.passwordCiphertext }
        : {}),
      ...(patch.otpCredentialId !== undefined ? { otpCredentialId: patch.otpCredentialId } : {}),
      ...(patch.flow !== undefined ? { flow: patch.flow ?? {} } : {}),
      ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
      updatedAt: sqliteNow(),
    })
    .where(eq(accessNodes.id, id))
    .run()
  return getAccessNode(db, id)
}

export function deleteAccessNode(db: OpsDatabase, id: string): boolean {
  return db.delete(accessNodes).where(eq(accessNodes.id, id)).run().changes > 0
}

export function listGroupNames(db: OpsDatabase): string[] {
  const names = new Set<string>()
  for (const row of listServerTargets(db)) if (row.groupName) names.add(row.groupName)
  for (const row of listAccessNodes(db)) if (row.groupName) names.add(row.groupName)
  return [...names].sort()
}

export function renameGroup(db: OpsDatabase, from: string, to: string): void {
  db.transaction((tx: any) => {
    tx.update(serverTargets).set({ groupName: to }).where(eq(serverTargets.groupName, from)).run()
    tx.update(accessNodes).set({ groupName: to }).where(eq(accessNodes.groupName, from)).run()
  })
}

export function deleteGroup(db: OpsDatabase, name: string): void {
  db.transaction((tx: any) => {
    tx.update(serverTargets).set({ groupName: null }).where(eq(serverTargets.groupName, name)).run()
    tx.update(accessNodes).set({ groupName: null }).where(eq(accessNodes.groupName, name)).run()
  })
}
