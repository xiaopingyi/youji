import {
  registerNavEntry,
  registerResourcePicker,
  registerUiExtension,
  type ResourceOption,
} from './registry'

registerUiExtension({
  id: 'ops',
  displayName: '运维领域包',
  settingsSections: [
    'connections',
    'servers',
    'nodes',
    'links',
    'otp',
    'interaction',
    'external',
    'policy',
  ],
  toolLabels: {
    check_disk_usage: '磁盘检查',
    check_service_status: '服务状态',
    list_running_services: '运行服务',
    run_diagnostic: '只读诊断',
    run_command: '受控命令',
    run_shell: 'Shell 命令',
    restart_service: '重启服务',
    docker_ps: 'Docker 列表',
    docker_logs: 'Docker 日志',
    docker_container_action: 'Docker 操作',
    k8s_get: 'K8s 查询',
    k8s_logs: 'K8s 日志',
    k8s_rollout: 'K8s 发布',
    k8s_delete_pod: '删除 Pod',
  },
})

registerNavEntry({
  id: 'ops-connections',
  extensionId: 'ops',
  label: '服务器与连接',
  settingsSection: 'connections',
})

registerNavEntry({
  id: 'ops-wiki',
  extensionId: 'ops',
  label: '运维 Wiki',
  page: 'ops',
})

registerNavEntry({
  id: 'ops-command-policy',
  extensionId: 'ops',
  label: '命令执行策略',
  settingsSection: 'policy',
})

registerResourcePicker({
  extensionId: 'ops',
  kind: 'server',
  label: '环境',
  options(resources, current) {
    const options: ResourceOption[] = [{ value: '', label: '全部环境' }]
    if (current && !resources.some((item) => item.alias === current)) {
      options.push({ value: current, label: `未知环境 · ${current}` })
    }
    for (const item of resources) {
      if (item.enabled === false || item.jump_only) continue
      options.push({
        value: item.alias,
        label:
          item.name && item.name !== item.alias
            ? `${item.name} · ${item.alias}`
            : item.alias,
        group: item.group_name ?? null,
      })
    }
    return options
  },
})
