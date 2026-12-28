import { cleanupExpiredContextRefs } from '@ops-agent/core-agent'
import { initBashParser } from '@ops-agent/core-safety'
import {
  closeAllRemoteSessions,
  closeMemoryRuntime,
  configureMemoryRuntime,
  importLegacyMemories,
  createNotificationService,
  createRemoteAgentTools,
  createRemoteToolExecutor,
  monitoringIntervalSeconds,
  notifyRunFinished,
  opsMonitoringEnabled,
  runBackupAutoCleanup,
  runCheckScan,
  sampleAllProjects,
} from '@ops-agent/core-app'
import {
  applySchema,
  clearDanglingModelReferences,
  countTables,
  ensureSchemaTables,
  migrateCommandPolicyGroups,
  migrateMemoryMetadata,
  migrateModelProviderProxy,
  migrateOpsMonitoring,
  migrateProxyDefaults,
  migrateRetiredFeatures,
  migrateSessionSettings,
  migrateWikiVersionStructuredColumns,
  openDatabase,
  readSchemaFile,
  recoverInterruptedChanges,
  resetStaleMemoryJobs,
} from '@ops-agent/core-db'
import {
  buildRunRuntime,
  loadMcpTools,
  closeMcpPool,
  processMemoryEmbeddingJobs,
  processMemoryJobs,
  startApprovalSweeper,
  startScheduler,
  startStaleRunWatchdog,
  startWorker,
  type WorkerHandle,
} from '@ops-agent/worker'
import { join, resolve } from 'node:path'

import { buildApp } from './app'
import {
  installGlobalProxyFetch,
  pumpQueuedCheckScans,
  resumeQueuedCheckScans,
  seedBuiltinExperts,
} from '@ops-agent/core-app'

import { applyEnvFile, backfillApprovalDecidedEvents, bootstrapModelProvider, bootstrapSeeds, recoverInterruptedRuns } from './bootstrap'
import { applyServerEnvGuard, describeServerEnv } from './env'
import { installGracefulShutdown } from './shutdown'
import { countActiveDevices, loadOrCreateBootstrapToken } from './device-auth'
import { dataDir } from './auth'
import { startParentPortRpc } from './rpc-parent-port'
import { resolveStorageTarget } from './storage'
import { decryptSecret, encryptSecret } from './secret-box'
import { resolveWebuiDir } from './webui'

// 入口刻意不使用顶层 await：esbuild 打包后 bundle 里仍有 pino/ssh2 的
// __dirname 引用，同时出现顶层 await 时 Node 会拒绝判断模块格式。
async function main(): Promise<void> {
  applyEnvFile()
  // 配置契约：先校验环境变量组合，危险配置直接拒绝启动（如容器内关闭认证）。
  const serverEnv = applyServerEnvGuard()
  const bashAstReady = await initBashParser()
  if (!bashAstReady) {
    console.warn('[safety] web-tree-sitter Bash AST 初始化失败，命令解析已降级为保守扫描器')
  }
  const port = serverEnv.port
  const host = serverEnv.host
  const databasePath = resolveStorageTarget(process.env, {
    defaultPath: resolve(process.cwd(), '.data/ops-agent.db'),
  }).databasePath
  const schemaPath =
    process.env.OPS_AGENT_SCHEMA ?? resolve(process.cwd(), '..', 'contracts', 'schema.sql')

  const { sqlite, db } = openDatabase(databasePath)
  let memoryRuntime: ReturnType<typeof configureMemoryRuntime> | null = null
  try {
    memoryRuntime = configureMemoryRuntime({ databasePath })
    memoryRuntime.core.queueMissingEmbeddings(memoryRuntime.ctx, 200)
  } catch (error) {
    console.warn('[memory] 独立 memory.db 初始化失败，记忆功能不可用', error)
  }
  const schemaDdl = readSchemaFile(schemaPath)
  if (countTables(sqlite) === 0) {
    applySchema(sqlite, schemaDdl)
  } else {
    ensureSchemaTables(sqlite, schemaDdl)
  }
  const migrated = migrateSessionSettings(sqlite)
  if (migrated.length > 0) {
    console.log(`[db] 会话设置列已补齐：${migrated.join(', ')}`)
  }
  const monitoringMigrated = migrateOpsMonitoring(sqlite)
  if (monitoringMigrated.length > 0) {
    console.log(`[db] 监控开关列已补齐：${monitoringMigrated.join(', ')}`)
  }
  const providerProxyMigrated = migrateModelProviderProxy(sqlite)
  if (providerProxyMigrated.length > 0) {
    console.log(`[db] 模型服务代理模式列已补齐：${providerProxyMigrated.join(', ')}`)
  }
  const proxyDefaultsMigrated = migrateProxyDefaults(sqlite)
  if (proxyDefaultsMigrated.length > 0) {
    console.log(`[db] 出站代理默认值已迁移：${proxyDefaultsMigrated.join(', ')}`)
  }
  const wikiVersionMigrated = migrateWikiVersionStructuredColumns(sqlite)
  if (wikiVersionMigrated.length > 0) {
    console.log(`[db] Wiki 版本结构化列已补齐：${wikiVersionMigrated.join(', ')}`)
  }
  const policyGroupMigrated = migrateCommandPolicyGroups(sqlite)
  if (policyGroupMigrated.length > 0) {
    console.log(`[db] 命令规则组列已补齐：${policyGroupMigrated.join(', ')}`)
  }
  const memoryMigrated = migrateMemoryMetadata(sqlite)
  if (memoryMigrated.length > 0) {
    console.log(`[db] 记忆元数据列已补齐：${memoryMigrated.join(', ')}`)
  }
  if (memoryRuntime) {
    try {
      const imported = importLegacyMemories(sqlite)
      if (imported) {
        console.log(
          `[memory] 已把旧记忆表导入 memory.db：长期 ${imported.entries.longTerm} 条、任务总结 ${imported.entries.shortTerm} 条、跳过 ${imported.entries.skipped} 条`,
        )
      }
    } catch (error) {
      console.warn('[memory] 旧记忆导入失败，旧数据仍保留在 ops-agent.db', error)
    }
  }
  const retired = migrateRetiredFeatures(sqlite)
  if (retired.length > 0) {
    console.log(`[db] 已清理下线功能：${retired.join(', ')}`)
  }
  clearDanglingModelReferences(db)

  const remoteExecutor = createRemoteToolExecutor({
    db,
    encrypt: encryptSecret,
    decrypt: decryptSecret,
  })
  const app = buildApp({ db, logger: true, remoteExecutor })
  installGlobalProxyFetch(db, decryptSecret)
  seedBuiltinExperts(db)
  bootstrapSeeds(db)
  const recovered = recoverInterruptedRuns(db)
  if (recovered > 0) app.log.warn({ recovered }, '已标记重启前的进行中运行')
  const recoveredChanges = recoverInterruptedChanges(db)
  if (recoveredChanges > 0) app.log.warn({ recoveredChanges }, '已恢复重启前中断的变更记录')
  const backfilled = backfillApprovalDecidedEvents(db)
  if (backfilled > 0) app.log.info({ backfilled }, '已补记历史审批决策事件')
  const bootstrapped = bootstrapModelProvider(db, { encrypt: encryptSecret })
  if (bootstrapped.created) {
    app.log.info(
      { provider: bootstrapped.providerId, model: bootstrapped.model },
      '已从环境变量创建默认模型 provider',
    )
  }

  let worker: WorkerHandle | null = null
  let approvalSweeper: WorkerHandle | null = null
  let scheduler: WorkerHandle | null = null
  let watchdog: WorkerHandle | null = null
  let retryTimer: NodeJS.Timeout | null = null
  let memoryTimer: NodeJS.Timeout | null = null
  let memoryEmbeddingTimer: NodeJS.Timeout | null = null
  let backupCleanupTimer: NodeJS.Timeout | null = null
  let contextCleanupTimer: NodeJS.Timeout | null = null
  let monitoringTimer: NodeJS.Timeout | null = null
  let housekeepingTimer: NodeJS.Timeout | null = null
  let memoryBusy = false
  const notifications = createNotificationService(db, { decrypt: decryptSecret })
  const remoteTools = createRemoteAgentTools(remoteExecutor)
  // 巡检按后台任务执行：启动时恢复未完成任务，之后周期兜底拉起排队任务。
  const pumpCheckScans = () => {
    try {
      pumpQueuedCheckScans(db, remoteExecutor)
    } catch (error) {
      app.log.warn({ error }, '巡检后台任务拉起失败')
    }
  }
  try {
    const resumed = resumeQueuedCheckScans(db, remoteExecutor)
    if (resumed > 0) app.log.info({ resumed }, '已恢复排队的巡检任务')
  } catch (error) {
    app.log.warn({ error }, '巡检任务恢复失败')
  }
  const checkScanTimer = setInterval(pumpCheckScans, 15_000)
  checkScanTimer.unref()
  if (process.env.OPS_AGENT_WORKER !== '0') {
    try {
      const runtime = buildRunRuntime({
        db,
        encrypt: encryptSecret,
        decrypt: decryptSecret,
        systemPrompt: process.env.OPS_AGENT_SYSTEM_PROMPT,
        // 内置诊断/容器工具也走服务器配置表：别名、端口、用户和密码/OTP 认证
        // 都由 remoteExecutor 解析，避免直接把别名交给系统 ssh。
        exec: async (host, command, execOptions) => {
          const result = await remoteExecutor.exec(
            host,
            command,
            execOptions?.timeoutMs,
            execOptions?.jumpHosts,
          )
          return { stdout: result.stdout, stderr: result.stderr, code: result.code ?? -1 }
        },
        remoteTools,
        mcpTools: (options) => loadMcpTools(db, { decrypt: decryptSecret, ...options }),
        scanWorkspace: (input) => runCheckScan(db, remoteExecutor, input),
        ...(memoryRuntime ? { memory: memoryRuntime } : {}),
      })
      worker = startWorker({
        db,
        execute: runtime.execute,
        concurrency: Number(process.env.OPS_AGENT_WORKER_CONCURRENCY ?? 2),
        onError: (error, run) => {
          app.log.error({ error, run }, '运行执行失败')
        },
        onRunFinished: async (runId) => {
          await notifyRunFinished(db, notifications, runId).catch((error) => {
            app.log.warn({ error, runId }, '运行结束通知发送失败')
          })
        },
      })
      approvalSweeper = startApprovalSweeper({
        db,
        resume: runtime.resume,
        intervalMs: 5000,
        concurrency: Number(process.env.OPS_AGENT_WORKER_CONCURRENCY ?? 2),
        onError: (error, approvalId) => {
          app.log.error({ error, approvalId }, '审批恢复失败')
        },
        onRunFinished: async (runId) => {
          await notifyRunFinished(db, notifications, runId).catch((error) => {
            app.log.warn({ error, runId }, '审批恢复运行结束通知发送失败')
          })
        },
      })
      scheduler = startScheduler({
        db,
        intervalMs: 15_000,
        onError: (error) => {
          app.log.error({ error }, '定时任务扫描失败')
        },
      })
      // 每 5s 轮询一次开关：从关闭切到打开时无需重启，首次采样尽快执行。
      const monitoringIntervalMs = monitoringIntervalSeconds() * 1000
      const monitoringCooldownMinutes =
        Number(process.env.OPS_AGENT_MONITORING_NOTIFICATION_COOLDOWN_MINUTES ?? 30) || 30
      let monitoringBusy = false
      let monitoringDue = true
      let monitoringLastAt = 0
      const tickMonitoring = (): void => {
        if (monitoringBusy) return
        if (!opsMonitoringEnabled(db)) {
          monitoringDue = true
          return
        }
        if (!monitoringDue && Date.now() - monitoringLastAt < monitoringIntervalMs) return
        monitoringBusy = true
        monitoringDue = false
        monitoringLastAt = Date.now()
        void sampleAllProjects(db, remoteExecutor, {
          notifications,
          cooldownMinutes: monitoringCooldownMinutes,
        })
          .then((result) => {
            if (result.servers || result.errors.length) {
              app.log.info(
                {
                  projects: result.projects,
                  servers: result.servers,
                  samples: result.sample_count,
                  transitions: result.transitions,
                  errors: result.errors.length,
                },
                '监控采样完成',
              )
            }
          })
          .catch((error) => app.log.warn({ error }, '监控采样失败'))
          .finally(() => {
            monitoringBusy = false
          })
      }
      monitoringTimer = setInterval(tickMonitoring, 5_000)
      monitoringTimer.unref?.()
      tickMonitoring()
      // 失败投递按 60s 起的指数退避自动重试，最多 5 次。
      retryTimer = setInterval(() => {
        void notifications
          .retryPending()
          .then((count) => {
            if (count > 0) app.log.info({ count }, '通知投递已重试')
          })
          .catch((error) => app.log.warn({ error }, '通知重试失败'))
      }, 30_000)
      retryTimer.unref?.()
      watchdog = startStaleRunWatchdog({
        db,
        staleSeconds: Number(process.env.OPS_AGENT_RUN_STALL_SECONDS ?? 600) || 600,
        onError: (error) => app.log.warn({ error }, '卡死运行检查失败'),
      })
      resetStaleMemoryJobs(db)
      const memoryIntervalMs = Number(process.env.OPS_AGENT_MEMORY_INTERVAL_MS ?? 30_000) || 30_000
      memoryTimer = setInterval(() => {
        if (memoryBusy) return
        memoryBusy = true
        try {
          memoryRuntime?.core.resetStaleTasks(30)
        } catch {
          // 任务重置失败不阻塞旧记忆任务
        }
        void processMemoryJobs({
          db,
          model: runtime.model,
          ...(memoryRuntime ? { memory: memoryRuntime } : {}),
        })
          .catch((error) => app.log.warn({ error }, '项目记忆整理失败'))
          .finally(() => {
            memoryBusy = false
          })
      }, memoryIntervalMs)
      memoryTimer.unref?.()
      if (memoryRuntime) {
        memoryEmbeddingTimer = setInterval(() => {
          if (memoryBusy) return
          try {
            memoryRuntime.core.queueMissingEmbeddings(memoryRuntime.ctx)
          } catch {
            // 忽略补队异常，继续处理已有回填任务。
          }
          void processMemoryEmbeddingJobs({ db, memory: memoryRuntime }).catch((error) =>
            app.log.warn({ error }, '记忆向量回填失败'),
          )
        }, 60_000)
        memoryEmbeddingTimer.unref?.()
      }
      if (/^(1|true|yes|on)$/i.test(process.env.OPS_AGENT_BACKUP_AUTO_CLEANUP ?? '')) {
        const intervalHours = Math.max(
          1,
          Number(process.env.OPS_AGENT_BACKUP_AUTO_CLEANUP_INTERVAL_HOURS ?? 24) || 24,
        )
        let lastBucket = -1
        const tick = (): void => {
          const bucket = Math.floor(Date.now() / (intervalHours * 3_600_000))
          if (bucket === lastBucket) return
          lastBucket = bucket
          void runBackupAutoCleanup(db, remoteTools)
            .then((result) => {
              if (result.cleaned + result.failed > 0) {
                app.log.info(result, '备份自动清理完成')
              }
            })
            .catch((error) => app.log.warn({ error }, '备份自动清理失败'))
        }
        tick()
        backupCleanupTimer = setInterval(tick, 3_600_000)
        backupCleanupTimer.unref?.()
      }
      const cleanupContext = (): void => {
        try {
          const removed = cleanupExpiredContextRefs(db)
          if (removed > 0) app.log.info({ removed }, '已清理过期上下文引用')
        } catch (error) {
          app.log.warn({ error }, '清理上下文引用失败')
        }
      }
      cleanupContext()
      contextCleanupTimer = setInterval(cleanupContext, 3_600_000)
      contextCleanupTimer.unref?.()
      const runHousekeeping = (): void => {
        try {
          // 清理 30 天前的监控采样并做被动 WAL checkpoint，防止 SQLite 与 -wal 文件无限膨胀。
          const deleted = sqlite
            .prepare("DELETE FROM metric_samples WHERE sampled_at < datetime('now', '-30 days')")
            .run()
          if (deleted.changes > 0) {
            app.log.info({ deleted: deleted.changes }, '已清理过期监控采样记录')
          }
          sqlite.pragma('wal_checkpoint(PASSIVE)')
        } catch (error) {
          app.log.warn({ error }, '数据库例行维护失败')
        }
        if (memoryRuntime) {
          try {
            memoryRuntime.core.dedupe(memoryRuntime.ctx, 'global')
          } catch {
            // 记忆去重失败不影响主流程。
          }
        }
      }
      housekeepingTimer = setInterval(runHousekeeping, 1_800_000)
      housekeepingTimer.unref?.()
      app.log.info('Node worker 已启动')
    } catch (error) {
      app.log.warn({ error }, 'Node worker 未启动：模型或配置缺失')
    }
  }

  const shutdown = installGracefulShutdown({
    db,
    log: (message) => console.log(message),
    cleanup: async () => {
      if (retryTimer) clearInterval(retryTimer)
      if (memoryTimer) clearInterval(memoryTimer)
      if (memoryEmbeddingTimer) clearInterval(memoryEmbeddingTimer)
      if (backupCleanupTimer) clearInterval(backupCleanupTimer)
      if (contextCleanupTimer) clearInterval(contextCleanupTimer)
      if (monitoringTimer) clearInterval(monitoringTimer)
      if (housekeepingTimer) clearInterval(housekeepingTimer)
      clearInterval(checkScanTimer)
      const stopWorker = Promise.all([
        approvalSweeper?.stop(),
        scheduler?.stop(),
        watchdog?.stop(),
        worker?.stop(),
      ])
      // 容器里给 Docker 留出余量：总超时 8s，这里最多等 4s。
      await Promise.race([stopWorker, new Promise((resolve) => setTimeout(resolve, 4000))])
      closeMcpPool(db)
      closeAllRemoteSessions()
      await remoteExecutor.close().catch(() => undefined)
      await app.close().catch(() => undefined)
      try {
        closeMemoryRuntime()
      } catch {
        // memory.db 已关闭时忽略。
      }
      try {
        sqlite.close()
      } catch {
        // 已关闭时忽略。
      }
    },
  })
  // 保留引用：测试与父进程消息可主动触发关闭。
  void shutdown

  const parentPort = (
    process as unknown as { parentPort?: Parameters<typeof startParentPortRpc>[0] }
  ).parentPort
  if (parentPort) {
    startParentPortRpc(parentPort, db, remoteExecutor)
    app.log.info('MessagePort RPC 已启用')
  }

  if ((process.env.OPS_AGENT_API ?? '1') !== '0') {
    await app.listen({ port, host })
    // 启动摘要放到监听成功之后，确保用户看到的日志是"真正生效"的配置。
    app.log.info(`Youji 已启动（${serverEnv.mode}${serverEnv.container ? ' / 容器' : ''}）`)
    for (const line of describeServerEnv(serverEnv)) {
      app.log.info(`  ${line}`)
    }
    const webuiDir = resolveWebuiDir()
    app.log.info(
      webuiDir
        ? `  Web 界面      http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}/（${webuiDir}）`
        : '  Web 界面      未找到 webui/dist，仅提供 API（构建 webui 或设置 OPS_AGENT_WEBUI_DIR）',
    )
    // 零设备时预生成 bootstrap 令牌并打印，用户无需去翻数据目录。
    if (countActiveDevices(db) === 0) {
      const token = loadOrCreateBootstrapToken()
      app.log.info('')
      app.log.info('  尚未绑定任何设备。用下面的令牌完成首次绑定：')
      app.log.info(`    ${token}`)
      app.log.info(`    文件位置：${join(dataDir(), 'bootstrap-token')}`)
      app.log.info('  绑定后该令牌立即作废。')
      app.log.info('')
    }
  } else {
    app.log.info('API 已关闭（worker-only 模式）')
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
