export interface SshTarget {
  host: string
  user?: string | null
  port?: number | null
  identityFile?: string | null
  proxyJump?: string | null
  knownHostsFile?: string | null
  strictHostKeyChecking?: 'yes' | 'no' | 'accept-new' | null
  connectTimeoutSeconds?: number | null
  batchMode?: boolean
  tty?: boolean
}

export interface SshCommand {
  file: string
  args: string[]
  display: string
}
