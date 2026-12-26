export type ParseStatus = 'parsed' | 'partial' | 'unresolved' | 'invalid'

export interface CommandNode {
  raw: string
  argv: string[]
  executable: string | null
  subcommand: string | null
  subcommand_state: 'known' | 'none' | 'unresolved'
  flags: Set<string>
  paths: string[]
  path_unresolved: boolean
  redirects: string[]
  redirect_unresolved: boolean
  redirect_writes: string[]
  redirect_reads: string[]
  children: CommandNode[]
  kind: string
  opaque_reason: string | null
}

export interface ParsedCommand {
  status: ParseStatus
  nodes: CommandNode[]
  diagnostics: string[]
  normalized: string
  fingerprint: string
  parser_version: string
}

export interface ReadonlyOptions {
  allowSudo?: boolean
  allowedRoots?: string[]
}

export const PARSER_VERSION = 'ts-bash-1'

export function emptyNode(raw: string, overrides: Partial<CommandNode> = {}): CommandNode {
  return {
    raw,
    argv: [],
    executable: null,
    subcommand: null,
    subcommand_state: 'none',
    flags: new Set(),
    paths: [],
    path_unresolved: false,
    redirects: [],
    redirect_unresolved: false,
    redirect_writes: [],
    redirect_reads: [],
    children: [],
    kind: 'simple',
    opaque_reason: null,
    ...overrides,
  }
}
