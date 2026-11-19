import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createWorkspace,
  listPages,
  openDatabase,
  opsFacts,
  readSchemaFile,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import { parseCheckOutput } from '../src/services/ops-checks-scan'
import { parseDeployOutput, recordDeployFacts } from '../src/services/ops-deploy-collect'
import { recordFactsFromContext, refreshServerWikiPage } from '../src/services/ops-wiki-refresh'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-wiki-accuracy-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const CHECK_OUTPUT = [
  '__OPS_CHECK_ID__',
  '0',
  '6.1.0',
  'PRETTY_NAME="Ubuntu 20.04.6 LTS"',
  '__OPS_CHECK_UPTIME__',
  '12345690.12 0.00',
  '__OPS_CHECK_SSH__',
  '/etc/ssh/sshd_config:PermitRootLogin yes',
  '/etc/ssh/sshd_config:PasswordAuthentication yes',
  '__OPS_CHECK_SUDOERS__',
  '__OPS_CHECK_AUTHKEYS__',
  '__OPS_CHECK_PORTS__',
  'tcp LISTEN 0 128 0.0.0.0:22 0.0.0.0:*',
  '__OPS_CHECK_SYSCTL__',
  '__OPS_CHECK_FIREWALL__',
  '__OPS_CHECK_SERVICES__',
  'auditd=inactive',
  '__OPS_CHECK_DISK__',
  'Filesystem     Type 1K-blocks      Used Available Capacity Mounted on',
  '/dev/sda1      ext4 203034800  90884108 112134308      45% /',
  'tmpfs         tmpfs   2456468      2312   2454156       1% /run',
  '__OPS_CHECK_INODE__',
  'Filesystem      Inodes  IUsed   IFree IUse% Mounted on',
  '/dev/sda1      1280000 12000 1268000    1% /',
  'tmpfs           600000   100  599900    1% /run',
  '__OPS_CHECK_MEM__',
  'mem 23988 1745',
  'swap 0 0',
  '__OPS_CHECK_LOAD__',
  '0.42 0.13 0.03 1/884 1650141',
  '4',
  '__OPS_CHECK_RO__',
  '/sys/fs/cgroup',
  '/snap/core20/2924',
  '/data',
  '__OPS_CHECK_SELINUX__',
  '__OPS_CHECK_FAILED__',
].join('\n')

describe('巡检采集准确性', () => {
  it('解析内存、负载与 CPU 核数，忽略 tmpfs 磁盘', () => {
    const ctx = parseCheckOutput(CHECK_OUTPUT)
    expect(ctx.memory).toEqual({ total: 23988, used: 1745 })
    expect(ctx.load).toEqual([0.42, 0.13, 0.03])
    expect(ctx.cpu_count).toBe(4)
    expect(ctx.ssh).toMatchObject({ permitrootlogin: 'yes' })
    expect(ctx.disks.map((disk) => disk.mount)).toEqual(['/'])
    expect(ctx.disks[0]).toMatchObject({ total: '203034800', size: '203034800' })
    expect(ctx.inodes.map((disk) => disk.mount)).toEqual(['/'])
    expect(ctx.missing_sections ?? []).toEqual([])
    // 系统自带的只读挂载不算风险，只保留真实数据盘。
    expect(ctx.readonly_mounts).toEqual(['/data'])
  })

  it('段落被截断时标记 missing，页面不再当成“未发现”', () => {
    const truncated = CHECK_OUTPUT.split('__OPS_CHECK_MEM__')[0]!
    const ctx = parseCheckOutput(truncated)
    expect(ctx.memory.total).toBe(0)
    expect(ctx.missing_sections).toEqual(
      expect.arrayContaining(['__OPS_CHECK_MEM__', '__OPS_CHECK_LOAD__']),
    )

    const db = createDatabase()
    const workspace = createWorkspace(db, { name: '截断项目' })
    recordFactsFromContext(db, {
      workspaceId: workspace.id,
      serverId: 'srv-a',
      jobId: 'job-1',
      context: ctx,
      observedAt: new Date('2026-11-19T01:00:00Z'),
    })
    const facts = db.select().from(opsFacts).all()
    expect(
      facts.find((row) => row.category === 'runtime' && row.factKey === 'memory')
        ?.collectionStatus,
    ).toBe('missing')

    refreshServerWikiPage(db, workspace.id, 'srv-a')
    const runtime = listPages(db, { workspaceId: workspace.id }).find(
      (page) => page.category === 'runtime',
    )
    expect(runtime?.contentMd).toContain('未采集（权限不足或命令不可用）')
  })
})

describe('Wiki 渲染准确性', () => {
  it('页面读取新分类：SSH 小写键、磁盘容量、运行时资源与部署事实', () => {
    // 历史测试数据用原始大小写，解析器输出小写；两种都要能渲染。
    const ctx = parseCheckOutput(CHECK_OUTPUT)
    ctx.ssh = { permitrootlogin: 'yes', passwordauthentication: 'yes' }
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: '渲染项目' })
    const observedAt = new Date('2026-11-19T01:00:00Z')
    recordFactsFromContext(db, {
      workspaceId: workspace.id,
      serverId: 'srv-a',
      jobId: 'job-1',
      context: ctx,
      observedAt,
    })
    recordDeployFacts(db, {
      workspaceId: workspace.id,
      serverId: 'srv-a',
      jobId: 'job-1',
      observedAt,
      facts: parseDeployOutput(
        [
          '__OPS_VER__',
          'go\tgo version go1.23.4 linux/arm64',
          '__OPS_BIN__',
          'go\t/usr/local/bin/go',
          '__OPS_CONTAINERS__',
          '__OPS_UNITS__',
        ].join('\n'),
      ),
    })
    refreshServerWikiPage(db, workspace.id, 'srv-a')
    const pages = listPages(db, { workspaceId: workspace.id })
    const content = (category: string) =>
      pages.find((page) => page.category === category)?.contentMd ?? ''

    expect(content('identity')).toContain('PermitRootLogin：yes')
    expect(content('identity')).toContain('Ubuntu 20.04.6 LTS')
    expect(content('storage')).toContain('87GB / 194GB')
    expect(content('storage')).not.toContain('tmpfs')
    expect(content('runtime')).toContain('CPU 核数：4')
    expect(content('runtime')).toContain('1745 / 23988 MB')
    expect(content('runtime')).toContain('go version go1.23.4')
    // 部署事实写入投影读取的分类，不再挂在孤立的 deploy 分类下。
    const categories = new Set(db.select().from(opsFacts).all().map((row) => row.category))
    expect(categories.has('deploy')).toBe(false)
    expect(categories.has('runtime')).toBe(true)
  })
})
