/** 子进程只继承运行所需的系统变量，避免把 API Token、模型 Key 等本进程密钥带给第三方程序。 */

const PASSTHROUGH_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LANGUAGE',
  'TERM',
  'TZ',
  'TMPDIR',
  'TMP',
  'TEMP',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  // Windows 运行时必需
  'SystemRoot',
  'windir',
  'ComSpec',
  'PATHEXT',
  'APPDATA',
  'LOCALAPPDATA',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'ProgramData',
  'ProgramFiles',
  'ProgramFiles(x86)',
])

const PASSTHROUGH_PREFIXES = ['LC_', 'XDG_']

export interface ChildEnvOptions {
  /** 允许子进程使用本机 SSH Agent（只适用于用户逐条审批的本地命令）。 */
  allowSshAgent?: boolean
  source?: NodeJS.ProcessEnv
}

export function childProcessEnv(
  extra: Record<string, string> = {},
  options: ChildEnvOptions = {},
): Record<string, string> {
  const source = options.source ?? process.env
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue
    if (
      PASSTHROUGH_KEYS.has(key) ||
      PASSTHROUGH_PREFIXES.some((prefix) => key.startsWith(prefix)) ||
      (options.allowSshAgent && key === 'SSH_AUTH_SOCK')
    ) {
      env[key] = value
    }
  }
  return { ...env, ...extra }
}
