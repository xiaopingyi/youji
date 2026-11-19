import type { OpsDatabase } from '@ops-agent/core-db'

import { writeObservationBatch } from './ops-observation-write'
import { redactText } from './redaction'

/** 部署面只读采集：中间件、部署脚本入口、Nginx 站点。与 Python deploy collector 的核心字段对齐。 */

export const DEPLOY_COMMAND = [
  'printf \'__OPS_VER__\\n\'; for b in nginx httpd apache2 mysql mysqld mariadbd redis-server redis-cli postgres psql mongod docker podman java node python3 php ruby go; do p=$(command -v "$b" 2>/dev/null) || continue; case "$b" in go) v=$("$b" version 2>&1 | head -n 1) ;; *) v=$("$b" --version 2>&1 | head -n 1) ;; esac; printf \'%s\\t%s\\n\' "$b" "$v"; done; ',
  'printf \'__OPS_BIN__\\n\'; for b in nginx httpd apache2 mysql mysqld mariadbd redis-server postgres mongod docker podman java node python3 php go; do p=$(command -v "$b" 2>/dev/null) || continue; printf \'%s\\t%s\\n\' "$b" "$p"; done; ',
  "printf '__OPS_DEPLOY_FILES__\\n'; find /opt /srv /root /home -maxdepth 4 -type f \\( -name '*.sh' -o -name 'docker-compose.yml' -o -name 'docker-compose.yaml' -o -name 'Dockerfile' -o -name 'Makefile' \\) -readable 2>/dev/null | head -n 20 | while read f; do printf '###FILE\\t%s\\n' \"$f\"; head -c 16384 \"$f\" 2>/dev/null | sed 's/\\r$//'; printf '\\n###END\\n'; done; ",
  "printf '__OPS_NGINX_FILES__\\n'; find /etc/nginx -maxdepth 3 -type f -readable 2>/dev/null | head -n 20 | while read f; do printf '###FILE\\t%s\\n' \"$f\"; grep -hE '^[[:space:]]*(server_name|listen|root|proxy_pass)[[:space:]]' \"$f\" 2>/dev/null | head -n 20; printf '###CONTENT\\n'; head -c 16384 \"$f\" 2>/dev/null | sed 's/\\r$//'; printf '\\n###END\\n'; done; ",
  "printf '__OPS_CONTAINERS__\\n'; (docker ps --format '{{.Names}}\\t{{.Image}}\\t{{.Status}}\\t{{.Ports}}' 2>/dev/null || podman ps --format '{{.Names}}\\t{{.Image}}\\t{{.Status}}\\t{{.Ports}}' 2>/dev/null) | head -n 40; ",
  'printf \'__OPS_CERTS__\\n\'; find /etc/letsencrypt/live /etc/ssl /etc/pki -maxdepth 3 -type f \\( -name \'*.pem\' -o -name \'*.crt\' \\) -readable 2>/dev/null | head -n 20 | while read f; do exp=$(openssl x509 -in "$f" -noout -enddate 2>/dev/null | cut -d= -f2); subj=$(openssl x509 -in "$f" -noout -subject 2>/dev/null | sed \'s/^subject=//\'); printf \'%s\\t%s\\t%s\\n\' "$f" "$exp" "$subj"; done; ',
  "printf '__OPS_STARTUP__\\n'; find /etc/init.d /etc/rc.d/init.d /etc/systemd/system -maxdepth 1 -type f \\( -name '*.service' -o -perm -u+x \\) -readable 2>/dev/null | head -n 40; ",
  "printf '__OPS_NGX__\\n'; (nginx -V 2>&1 | tr ' ' '\\n' | grep -E '^--(conf-path|prefix|pid-path|error-log-path|http-log-path)=') 2>/dev/null; find /etc/nginx /usr/local/nginx/conf /www/server/nginx/conf /www/server/panel/vhost/nginx -maxdepth 2 -name '*.conf' 2>/dev/null | head -n 40; ",
  "printf '__OPS_NGINX_T_FILES__\\n'; (nginx -T 2>/dev/null | sed -n 's/^# configuration file //p' | sed 's/:$//' | sort -u | head -n 24); ",
  "printf '__OPS_STARTUP_SCRIPTS__\\n'; for f in $(find /home /opt /srv /data /app /www -maxdepth 4 -type f \\( -name 'service.sh' -o -name 'start*.sh' -o -name 'stop*.sh' -o -name 'restart*.sh' -o -name 'deploy*.sh' -o -name 'setup.sh' -o -name 'backup.sh' \\) -readable 2>/dev/null | grep -v -E 'node_modules|/\\.git/|/\\.' | head -n 12); do printf '###FILE\\t%s\\n' \"$f\"; head -c 16384 \"$f\" 2>/dev/null | sed 's/\\r$//'; printf '\\n###END\\n'; done; ",
  "printf '__OPS_RC_LOCAL__\\n'; sed -n '1,120p' /etc/rc.local 2>/dev/null; ",
  "printf '__OPS_APP_FILES__\\n'; find /home /opt /srv /data /app -maxdepth 5 -type f \\( -name '*.jar' -o -name '*.war' \\) -printf '%p\\t%TY-%Tm-%Td %TH:%TM\\t%s\\n' 2>/dev/null | grep -v -E 'node_modules|/\\.git/' | head -n 30; ",
  'printf \'__OPS_UNIT__\\n\'; for u in $(systemctl list-units --type=service --state=running --no-pager --no-legend --plain 2>/dev/null | awk \'{print $1}\' | head -n 40); do ex=$(systemctl show -p ExecStart --value "$u" 2>/dev/null | sed -n \'s/.*path=\\([^ ;]*\\).*/\\1/p\' | head -n 1); wd=$(systemctl show -p WorkingDirectory --value "$u" 2>/dev/null | head -n 1); printf \'%s\\t%s\\t%s\\n\' "$u" "${ex:--}" "${wd:--}"; done; ',
  "printf '__OPS_PROC__\\n'; ps -eo args= 2>/dev/null | grep -v '^\\[' | head -n 120; ",
  "printf '__OPS_APP_PROC__\\n'; for p in $(ps -eo pid=,args= 2>/dev/null | grep -E 'java|node|python3|gunicorn|uwsgi|pm2' | grep -v grep | awk '{print $1}' | head -n 20); do printf '##%s\\n' \"$p\"; printf 'user=%s\\n' \"$(ps -o user= -p $p 2>/dev/null | tr -d ' ')\"; printf 'cwd=%s\\n' \"$(readlink /proc/$p/cwd 2>/dev/null)\"; printf 'exe=%s\\n' \"$(readlink /proc/$p/exe 2>/dev/null)\"; printf 'cmd=%s\\n' \"$(tr '\\0' ' ' < /proc/$p/cmdline 2>/dev/null)\"; done; ",
  'printf \'__OPS_CUSTOM_UNITS__\\n\'; for u in $(systemctl list-units --type=service --state=running --no-pager --no-legend --plain 2>/dev/null | awk \'{print $1}\'); do fp=$(systemctl show -p FragmentPath --value "$u" 2>/dev/null); case "$fp" in /usr/lib/*|/lib/*|"") continue;; esac; printf \'%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n\' "$u" "$fp" "$(systemctl show -p ExecStart --value "$u" 2>/dev/null | tr \'\\n\' \' \')" "$(systemctl show -p WorkingDirectory --value "$u" 2>/dev/null)" "$(systemctl show -p EnvironmentFiles --value "$u" 2>/dev/null | tr \'\\n\' \',\')" "$(systemctl show -p Description --value "$u" 2>/dev/null)"; done; ',
  "printf '__OPS_WWW_DIRS__\\n'; find /home /opt /srv /data /app -maxdepth 5 -type d \\( -name 'www' -o -name 'html' -o -name 'dist' \\) -printf '%p\\n' 2>/dev/null | grep -v node_modules | head -n 30; ",
  "printf '__OPS_SRC_DIRS__\\n'; for d in $(find /home /opt /srv /data /app -maxdepth 4 -type d -name src 2>/dev/null | head -n 5); do find \"$d\" -maxdepth 1 -mindepth 1 -type d -printf '%p\\n' 2>/dev/null | head -n 20; done; ",
  "printf '__OPS_CONTAINER_ENV__\\n'; if command -v docker >/dev/null 2>&1; then for c in $(docker ps --format '{{.Names}}' 2>/dev/null | head -n 15); do printf '###%s\\n' \"$c\"; docker inspect \"$c\" --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null | grep -Ei '^(DATABASE_URL|DB_HOST|DB_PORT|REDIS|REDIS_URL|MYSQL|POSTGRES|MONGO|RABBIT|KAFKA|AMQP|ELASTIC|MINIO|S3_)' | head -n 12; done; fi",
].join('')

export interface MiddlewareFact {
  name: string
  path: string
  version: string
}

export interface NginxSiteFact {
  path: string
  serverNames: string[]
  listens: string[]
  roots: string[]
  proxies: string[]
  content?: string
}

export interface ContainerFact {
  name: string
  image: string
  status: string
  ports: string
}

export interface CertFact {
  path: string
  expires: string
  subject: string
}

export interface DeployScriptFact {
  path: string
  content: string
}

export interface NginxUpstreamFact {
  name: string
  servers: string[]
}

export interface AppArtifactFact {
  path: string
  modifiedAt: string
  sizeBytes: number
}

export interface UnitFact {
  unit: string
  exec: string
  workdir: string
}

export interface CustomUnitFact extends UnitFact {
  fragmentPath: string
  environmentFiles: string
  description: string
}

export interface AppProcessFact {
  pid: string
  user: string
  cwd: string
  exe: string
  cmd: string
}

export interface ContainerEnvFact {
  container: string
  key: string
  value: string
}

export interface ComposeServiceFact {
  name: string
  file: string
  image: string
  ports: string[]
  dependsOn: string[]
  volumes: string[]
  healthcheck: boolean
}

export interface DeployFacts {
  middleware: MiddlewareFact[]
  deployScripts: DeployScriptFact[]
  deployScriptPaths: string[]
  nginxSites: NginxSiteFact[]
  nginxOptions: Record<string, string>
  nginxFiles: string[]
  nginxTFiles: string[]
  nginxUpstreams: NginxUpstreamFact[]
  containers: ContainerFact[]
  certs: CertFact[]
  startupScripts: DeployScriptFact[]
  startupScriptPaths: string[]
  rcLocal: string[]
  appArtifacts: AppArtifactFact[]
  units: UnitFact[]
  processes: string[]
  appProcesses: AppProcessFact[]
  customUnits: CustomUnitFact[]
  wwwDirs: string[]
  sourceDirs: string[]
  containerEnv: ContainerEnvFact[]
  composeServices: ComposeServiceFact[]
}

function parseFileRows(raw: string): DeployScriptFact[] {
  const rows: DeployScriptFact[] = []
  let current: { path: string; lines: string[] } | null = null
  const flush = (): void => {
    if (!current) return
    rows.push({
      path: current.path,
      content: redactText(current.lines.join('\n').trim()).slice(0, 16_384),
    })
    current = null
  }
  for (const line of lines(raw)) {
    if (line.startsWith('###FILE\t')) {
      flush()
      current = { path: line.slice('###FILE\t'.length).trim(), lines: [] }
      continue
    }
    if (line.trim() === '###END') {
      flush()
      continue
    }
    if (current) current.lines.push(line)
  }
  flush()
  return rows
}

function parseComposeServices(scripts: DeployScriptFact[]): ComposeServiceFact[] {
  const services: ComposeServiceFact[] = []
  for (const script of scripts) {
    if (!/compose/i.test(script.path) || !script.content) continue
    let inServices = false
    let current: ComposeServiceFact | null = null
    let section = ''
    const flush = (): void => {
      if (current) services.push(current)
      current = null
    }
    for (const rawLine of script.content.split(/\r?\n/)) {
      if (rawLine.trim() === '' || rawLine.trimStart().startsWith('#')) continue
      const indent = rawLine.length - rawLine.trimStart().length
      const text = rawLine.trim()
      if (indent === 0) {
        flush()
        inServices = text === 'services:'
        section = ''
        continue
      }
      if (!inServices) continue
      if (indent === 2) {
        const match = /^([A-Za-z0-9_.-]+):\s*$/.exec(text)
        if (match) {
          flush()
          current = {
            name: match[1] as string,
            file: script.path,
            image: '',
            ports: [],
            dependsOn: [],
            volumes: [],
            healthcheck: false,
          }
        }
        continue
      }
      if (!current) continue
      if (indent === 4) {
        const match = /^([A-Za-z0-9_.-]+):\s*(.*)$/.exec(text)
        if (!match) continue
        section = match[1] as string
        const value = (match[2] ?? '').replace(/^["']|["']$/g, '').trim()
        if (section === 'image') current.image = value
        else if (section === 'healthcheck') current.healthcheck = value !== '{}'
        continue
      }
      if (!text.startsWith('- ')) continue
      const value = text
        .slice(2)
        .replace(/^["']|["']$/g, '')
        .trim()
      if (!value) continue
      if (section === 'ports') current.ports.push(value)
      else if (section === 'depends_on') current.dependsOn.push(value)
      else if (section === 'volumes') current.volumes.push(value)
    }
    flush()
  }
  return services.slice(0, 40)
}

function parseUpstreams(sites: NginxSiteFact[]): NginxUpstreamFact[] {
  const upstreams: NginxUpstreamFact[] = []
  for (const site of sites) {
    if (!site.content) continue
    const blocks = site.content.matchAll(/upstream\s+([A-Za-z0-9_.-]+)\s*\{([\s\S]*?)\}/g)
    for (const block of blocks) {
      const name = block[1]?.trim()
      if (!name) continue
      const servers = [...(block[2] ?? '').matchAll(/server\s+([^;]+);/g)]
        .map((match) => (match[1] ?? '').trim())
        .filter(Boolean)
      const existing = upstreams.find((item) => item.name === name)
      if (existing) {
        for (const server of servers)
          if (!existing.servers.includes(server)) existing.servers.push(server)
      } else {
        upstreams.push({ name, servers })
      }
    }
  }
  return upstreams
}

function lines(value: string): string[] {
  return value
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== '')
}

function sections(raw: string): Record<string, string> {
  const result: Record<string, string[]> = {}
  let current = ''
  for (const line of raw.split(/\r?\n/)) {
    const match = /^__OPS_([A-Z_]+)__$/.exec(line.trim())
    if (match) {
      current = match[1] as string
      result[current] = []
      continue
    }
    if (current) result[current]?.push(line)
  }
  return Object.fromEntries(Object.entries(result).map(([key, value]) => [key, value.join('\n')]))
}

export function parseDeployOutput(raw: string): DeployFacts {
  const parts = sections(raw)
  const versions = new Map<string, string>()
  for (const line of lines(parts.VER ?? '')) {
    const [name, version] = line.split('\t')
    if (name?.trim() && version?.trim()) versions.set(name.trim(), version.trim().slice(0, 200))
  }
  const middleware: MiddlewareFact[] = []
  for (const line of lines(parts.BIN ?? '')) {
    const [name, path] = line.split('\t')
    if (!name?.trim() || !path?.trim()) continue
    middleware.push({
      name: name.trim(),
      path: path.trim(),
      version: versions.get(name.trim()) ?? '',
    })
  }
  const deployScripts: DeployScriptFact[] = []
  let currentFile: { path: string; lines: string[] } | null = null
  const flushFile = (): void => {
    if (!currentFile) return
    const content = redactText(currentFile.lines.join('\n').trim()).slice(0, 16_384)
    deployScripts.push({ path: currentFile.path, content })
    currentFile = null
  }
  for (const line of lines(parts.DEPLOY_FILES ?? '')) {
    if (line.startsWith('###FILE\t')) {
      flushFile()
      currentFile = { path: line.slice('###FILE\t'.length).trim(), lines: [] }
      continue
    }
    if (line.trim() === '###END') {
      flushFile()
      continue
    }
    if (currentFile) currentFile.lines.push(line)
  }
  flushFile()
  if (deployScripts.length === 0) {
    // 兼容旧输出：只有路径行时仍记录入口。
    for (const path of lines(parts.DEPLOY_FILES ?? '')) {
      if (path.startsWith('/')) deployScripts.push({ path, content: '' })
    }
  }
  const deployScriptPaths = deployScripts.map((item) => item.path).slice(0, 60)

  const sites: NginxSiteFact[] = []
  let current: (NginxSiteFact & { contentLines?: string[] }) | null = null
  let inContent = false
  for (const line of lines(parts.NGINX_FILES ?? '')) {
    if (line.startsWith('###FILE\t')) {
      current = {
        path: line.slice('###FILE\t'.length).trim(),
        serverNames: [],
        listens: [],
        roots: [],
        proxies: [],
      }
      sites.push(current)
      inContent = false
      continue
    }
    if (!current) continue
    if (line.trim() === '###CONTENT') {
      inContent = true
      current.contentLines = []
      continue
    }
    if (line.trim() === '###END') {
      if (current.contentLines && current.contentLines.length > 0) {
        current.content = redactText(current.contentLines.join('\n').trim()).slice(0, 16_384)
      }
      delete current.contentLines
      current = null
      inContent = false
      continue
    }
    if (inContent) {
      current.contentLines?.push(line)
      continue
    }
    const [directive, ...rest] = line.trim().split(/\s+/)
    const value = rest.join(' ').replace(/;.*$/, '').trim()
    if (!value) continue
    if (directive === 'server_name') current.serverNames.push(value)
    else if (directive === 'listen') current.listens.push(value)
    else if (directive === 'root') current.roots.push(value)
    else if (directive === 'proxy_pass') current.proxies.push(value)
  }
  const nginxSites = sites
    .filter(
      (site) =>
        site.serverNames.length + site.listens.length + site.roots.length + site.proxies.length >
          0 || Boolean(site.content),
    )
    .map((site) => ({
      path: site.path,
      serverNames: site.serverNames,
      listens: site.listens,
      roots: site.roots,
      proxies: site.proxies,
      ...(site.content ? { content: site.content } : {}),
    }))

  const nginxOptions: Record<string, string> = {}
  const nginxFiles: string[] = []
  for (const line of lines(parts.NGX ?? '')) {
    if (line.startsWith('--')) {
      const index = line.indexOf('=')
      const key = (index >= 0 ? line.slice(0, index) : line).replace(/^-+/, '')
      if (key) nginxOptions[key] = index >= 0 ? line.slice(index + 1).trim() : ''
    } else if (line.startsWith('/')) {
      nginxFiles.push(line)
    }
  }
  const nginxTFiles = lines(parts.NGINX_T_FILES ?? '')
    .map((line) => line.replace(/:$/, '').trim())
    .filter(Boolean)
    .slice(0, 24)

  const startupScripts = parseFileRows(parts.STARTUP_SCRIPTS ?? '')
  const startupScriptPaths =
    startupScripts.length > 0
      ? startupScripts.map((item) => item.path).slice(0, 40)
      : lines(parts.STARTUP ?? '').slice(0, 40)
  const rcLocal = lines(parts.RC_LOCAL ?? '')
    .filter((line) => !line.trim().startsWith('#'))
    .slice(0, 40)
  const appArtifacts: AppArtifactFact[] = lines(parts.APP_FILES ?? '')
    .map((line) => line.split('\t'))
    .filter((row) => row.length >= 1 && row[0]?.trim())
    .slice(0, 30)
    .map((row) => ({
      path: (row[0] as string).trim(),
      modifiedAt: (row[1] ?? '').trim(),
      sizeBytes: Math.max(0, Math.trunc(Number(row[2] ?? 0)) || 0),
    }))

  const units: UnitFact[] = lines(parts.UNIT ?? '')
    .map((line) => line.split('\t'))
    .filter((row) => row.length >= 1 && row[0]?.trim())
    .slice(0, 40)
    .map((row) => ({
      unit: (row[0] as string).trim(),
      exec: (row[1] ?? '-').trim(),
      workdir: (row[2] ?? '-').trim(),
    }))
  const processes = lines(parts.PROC ?? '').slice(0, 120)
  const appProcesses: AppProcessFact[] = []
  let currentProcess: Partial<AppProcessFact> | null = null
  const flushProcess = (): void => {
    if (currentProcess?.pid) {
      appProcesses.push({
        pid: currentProcess.pid,
        user: currentProcess.user ?? '',
        cwd: currentProcess.cwd ?? '',
        exe: currentProcess.exe ?? '',
        cmd: currentProcess.cmd ?? '',
      })
    }
    currentProcess = null
  }
  for (const line of lines(parts.APP_PROC ?? '')) {
    if (line.startsWith('##')) {
      flushProcess()
      currentProcess = { pid: line.slice(2).trim() }
      continue
    }
    if (!currentProcess) continue
    const [key, ...rest] = line.split('=')
    const value = rest.join('=').trim()
    if (key === 'user') currentProcess.user = value
    else if (key === 'cwd') currentProcess.cwd = value
    else if (key === 'exe') currentProcess.exe = value
    else if (key === 'cmd') currentProcess.cmd = value
  }
  flushProcess()
  const customUnits: CustomUnitFact[] = lines(parts.CUSTOM_UNITS ?? '')
    .map((line) => line.split('\t'))
    .filter((row) => row.length >= 2 && row[0]?.trim())
    .slice(0, 40)
    .map((row) => ({
      unit: (row[0] as string).trim(),
      fragmentPath: (row[1] ?? '').trim(),
      exec: (row[2] ?? '').trim(),
      workdir: (row[3] ?? '').trim(),
      environmentFiles: (row[4] ?? '').trim(),
      description: (row[5] ?? '').trim(),
    }))
  const wwwDirs = lines(parts.WWW_DIRS ?? '').slice(0, 30)
  const sourceDirs = lines(parts.SRC_DIRS ?? '').slice(0, 60)
  const containerEnv: ContainerEnvFact[] = []
  let currentContainer = ''
  for (const line of lines(parts.CONTAINER_ENV ?? '')) {
    if (line.startsWith('###')) {
      currentContainer = line.slice(3).trim()
      continue
    }
    const index = line.indexOf('=')
    if (index < 0) continue
    const key = line.slice(0, index).trim()
    if (!key) continue
    const redacted = redactText(`${key}=${line.slice(index + 1)}`)
    const value = redacted.includes('=') ? redacted.slice(redacted.indexOf('=') + 1) : redacted
    containerEnv.push({ container: currentContainer, key, value })
    if (containerEnv.length >= 60) break
  }

  return {
    middleware,
    deployScripts,
    deployScriptPaths,
    nginxSites,
    nginxOptions,
    nginxFiles: nginxFiles.slice(0, 40),
    nginxTFiles,
    nginxUpstreams: parseUpstreams(nginxSites),
    containers: lines(parts.CONTAINERS ?? '')
      .map((line) => line.split('\t'))
      .filter((parts) => parts.length >= 2 && parts[0]?.trim())
      .slice(0, 40)
      .map((parts) => ({
        name: (parts[0] as string).trim(),
        image: (parts[1] as string).trim(),
        status: (parts[2] ?? '').trim(),
        ports: (parts[3] ?? '').trim(),
      })),
    certs: lines(parts.CERTS ?? '')
      .map((line) => line.split('\t'))
      .filter((parts) => parts.length >= 1 && parts[0]?.trim())
      .slice(0, 20)
      .map((parts) => ({
        path: (parts[0] as string).trim(),
        expires: (parts[1] ?? '').trim(),
        subject: (parts[2] ?? '').trim(),
      })),
    startupScripts,
    startupScriptPaths,
    rcLocal,
    appArtifacts,
    units,
    processes,
    appProcesses,
    customUnits,
    wwwDirs,
    sourceDirs,
    containerEnv,
    composeServices: parseComposeServices(deployScripts),
  }
}

/** 写入/覆盖 deploy 类事实，不影响其他分类快照。 */
export function recordDeployFacts(
  db: OpsDatabase,
  input: {
    workspaceId: string
    serverId: string
    jobId: string
    facts: DeployFacts
    observedAt: Date
  },
): number {
  const observedAt = input.observedAt
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '')
  // 分类与页面投影保持一致；同一分类由巡检和部署共用，按 fact_key 替换避免互相清空。
  const groups: Array<[string, Array<[string, unknown]>]> = [
    [
      'runtime',
      [
        ['middleware', input.facts.middleware],
        ['middleware_count', input.facts.middleware.length],
        ['containers', input.facts.containers],
        ['compose_services', input.facts.composeServices],
        ['app_processes', input.facts.appProcesses],
        ['processes', input.facts.processes],
        ['container_env', input.facts.containerEnv],
      ],
    ],
    [
      'services',
      [
        ['units', input.facts.units],
        ['custom_units', input.facts.customUnits],
        ['nginx_sites', input.facts.nginxSites],
        ['nginx_options', input.facts.nginxOptions],
        ['nginx_files', input.facts.nginxFiles],
        ['nginx_t_files', input.facts.nginxTFiles],
        ['nginx_upstreams', input.facts.nginxUpstreams],
        [
          'nginx_configs',
          input.facts.nginxSites
            .filter((site) => site.content)
            .map((site) => ({ path: site.path, content: site.content })),
        ],
      ],
    ],
    ['network', [['certs', input.facts.certs]]],
    [
      'storage',
      [
        ['www_dirs', input.facts.wwwDirs],
        ['source_dirs', input.facts.sourceDirs],
      ],
    ],
    [
      'changes',
      [
        ['deploy_script_paths', input.facts.deployScriptPaths],
        ['deploy_scripts', input.facts.deployScripts],
        ['startup_scripts', input.facts.startupScripts],
        ['startup_script_paths', input.facts.startupScriptPaths],
        ['rc_local', input.facts.rcLocal],
        ['app_artifacts', input.facts.appArtifacts],
      ],
    ],
  ]
  const rows = groups.flatMap(([category, entries]) =>
    entries.map(([factKey, value]) => ({ category, factKey: String(factKey), value })),
  )
  return writeObservationBatch(db, {
    workspaceId: input.workspaceId,
    resourceId: input.serverId,
    jobId: input.jobId,
    mode: 'deploy_collect',
    collectorId: 'node-deploy-collect',
    collectorVersion: '1',
    observedAt,
    facts: rows,
    replaceCategories: ['deploy'],
    replaceFacts: rows.map((row) => ({ category: row.category, factKey: row.factKey })),
  }).count
}
