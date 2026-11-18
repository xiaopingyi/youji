import {
  getAppSettings,
  listAccessNodes,
  listConnectionLinks,
  listInteractionProfiles,
  listModelProviders,
  listServerTargets,
  type AccessNodeRow,
  type AppSettingsRow,
  type ConnectionLinkRow,
  type InteractionProfileRow,
  type ModelProviderRow,
  type OpsDatabase,
  type ServerTargetRow,
} from '@ops-agent/core-db'

export interface SettingsService {
  servers(): ServerTargetRow[]
  accessNodes(): AccessNodeRow[]
  connections(): ConnectionLinkRow[]
  interactionProfiles(): InteractionProfileRow[]
  modelProviders(): ModelProviderRow[]
  appSettings(): AppSettingsRow
}

export function createSettingsService(db: OpsDatabase): SettingsService {
  return {
    servers: () => listServerTargets(db),
    accessNodes: () => listAccessNodes(db),
    connections: () => listConnectionLinks(db),
    interactionProfiles: () => listInteractionProfiles(db),
    modelProviders: () => listModelProviders(db),
    appSettings: () => getAppSettings(db),
  }
}
