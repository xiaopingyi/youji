import { describe, expect, it } from 'vitest'

import { createBuiltinTools } from '../src/builtins'
import { createContainerTools } from '../src/container-tools'

function harness(result: { stdout?: string; stderr?: string; code?: number } = {}) {
  const calls: Array<{ host: string; command: string }> = []
  const tools = createContainerTools({
    exec: async (host, command) => {
      calls.push({ host, command })
      return {
        stdout: result.stdout ?? 'ok\n',
        stderr: result.stderr ?? '',
        code: result.code ?? 0,
      }
    },
  })
  return { tools, calls }
}

describe('docker tools', () => {
  it('lists containers with -a when all is set', async () => {
    const { tools, calls } = harness()
    await tools.docker_ps.execute({ host: 'web-1', all: true, limit: 5 })
    expect(calls[0]?.command).toBe(
      "docker ps --no-trunc --format '{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}' -a",
    )
  })

  it('lists the last N containers by default', async () => {
    const { tools, calls } = harness()
    await tools.docker_ps.execute({ host: 'web-1' })
    expect(calls[0]?.command).toContain('--last 50')
    expect(calls[0]?.command).toContain('--no-trunc')
  })

  it('rejects an out-of-range container limit', async () => {
    const { tools, calls } = harness()
    await expect(tools.docker_ps.execute({ host: 'web-1', limit: 201 })).rejects.toThrow(
      'limit 必须在 1-200 之间',
    )
    expect(calls).toHaveLength(0)
  })

  it('clamps docker logs to the default tail of 200', async () => {
    const { tools, calls } = harness({ stdout: 'line\n' })
    expect(await tools.docker_logs.execute({ host: 'web-1', container: 'web' })).toBe('line')
    expect(calls[0]?.command).toBe('docker logs --tail 200 web')
  })

  it('passes timestamps through before the container name', async () => {
    const { tools, calls } = harness()
    await tools.docker_logs.execute({
      host: 'web-1',
      container: 'web',
      lines: 500,
      timestamps: true,
    })
    expect(calls[0]?.command).toBe('docker logs --tail 500 --timestamps web')
  })

  it('rejects docker logs tails outside 1-500', async () => {
    const { tools, calls } = harness()
    for (const lines of [-1, 501]) {
      await expect(
        tools.docker_logs.execute({ host: 'web-1', container: 'web', lines }),
      ).rejects.toThrow('lines 必须在 1-500 之间')
    }
    expect(calls).toHaveLength(0)
  })

  it('treats a zero tail as absent, matching Python 0 or default', async () => {
    const { tools, calls } = harness()
    await tools.docker_logs.execute({ host: 'web-1', container: 'web', lines: 0 })
    expect(calls[0]?.command).toBe('docker logs --tail 200 web')
  })

  it('rejects container names containing shell metacharacters', async () => {
    const { tools, calls } = harness()
    await expect(
      tools.docker_logs.execute({ host: 'web-1', container: 'web; rm -rf /' }),
    ).rejects.toThrow('容器名格式不合法')
    expect(calls).toHaveLength(0)
  })

  it('maps the remove action to docker rm', async () => {
    const { tools, calls } = harness()
    await tools.docker_container_action.execute({
      host: 'web-1',
      container: 'web',
      action: 'remove',
    })
    expect(calls[0]?.command).toBe('docker rm web')
  })

  it('only permits the container action allow-list', async () => {
    const { tools, calls } = harness()
    for (const action of ['pause', 'exec', 'rm']) {
      await expect(
        tools.docker_container_action.execute({ host: 'web-1', container: 'web', action }),
      ).rejects.toThrow('action 必须是 start/stop/restart/remove')
    }
    expect(calls).toHaveLength(0)
  })
})

describe('kubectl tools', () => {
  it('queries namespaced pods with -o wide by default', async () => {
    const { tools, calls } = harness()
    await tools.k8s_get.execute({ host: 'k8s-1' })
    expect(calls[0]?.command).toBe('kubectl get pods -n default -o wide')
  })

  it('ignores the namespace for cluster-scoped kinds', async () => {
    const { tools, calls } = harness()
    await tools.k8s_get.execute({ host: 'k8s-1', kind: 'nodes', namespace: 'Bad Namespace' })
    expect(calls[0]?.command).toBe('kubectl get nodes -o wide')
  })

  it('appends the resource name and label selector', async () => {
    const { tools, calls } = harness()
    await tools.k8s_get.execute({
      host: 'k8s-1',
      kind: 'deployments',
      namespace: 'prod',
      name: 'web',
      label_selector: 'app=web,tier!=db',
    })
    expect(calls[0]?.command).toBe(
      "kubectl get deployments -n prod web -l 'app=web,tier!=db' -o wide",
    )
  })

  it('rejects unknown kinds', async () => {
    const { tools, calls } = harness()
    await expect(tools.k8s_get.execute({ host: 'k8s-1', kind: 'secrets' })).rejects.toThrow(
      'kind 必须是 pods/deployments/services/nodes/events/namespaces',
    )
    expect(calls).toHaveLength(0)
  })

  it('rejects invalid namespaces and resource names', async () => {
    const { tools, calls } = harness()
    await expect(
      tools.k8s_get.execute({ host: 'k8s-1', namespace: 'Bad_Namespace' }),
    ).rejects.toThrow('命名空间格式不合法')
    await expect(
      tools.k8s_get.execute({ host: 'k8s-1', namespace: 'a'.repeat(64) }),
    ).rejects.toThrow('命名空间格式不合法')
    await expect(tools.k8s_get.execute({ host: 'k8s-1', name: 'web;id' })).rejects.toThrow(
      'name 格式不合法',
    )
    await expect(
      tools.k8s_get.execute({ host: 'k8s-1', label_selector: 'app=$(id)' }),
    ).rejects.toThrow('label_selector 格式不合法')
    expect(calls).toHaveLength(0)
  })

  it('builds kubectl logs with container and previous flags', async () => {
    const { tools, calls } = harness()
    await tools.k8s_logs.execute({
      host: 'k8s-1',
      pod: 'web-0',
      namespace: 'prod',
      container: 'app',
      lines: 1000,
      previous: true,
    })
    expect(calls[0]?.command).toBe('kubectl logs -n prod web-0 --tail 1000 -c app --previous')
  })

  it('rejects bad pod names and log tails', async () => {
    const { tools, calls } = harness()
    await expect(tools.k8s_logs.execute({ host: 'k8s-1', pod: 'web; rm -rf /' })).rejects.toThrow(
      'pod 格式不合法',
    )
    await expect(
      tools.k8s_logs.execute({ host: 'k8s-1', pod: 'web-0', lines: 1001 }),
    ).rejects.toThrow('lines 必须在 1-1000 之间')
    await expect(
      tools.k8s_logs.execute({ host: 'k8s-1', pod: 'web-0', container: 'app;id' }),
    ).rejects.toThrow('container 格式不合法')
    expect(calls).toHaveLength(0)
  })

  it('restarts a deployment by default', async () => {
    const { tools, calls } = harness()
    await tools.k8s_rollout.execute({ host: 'k8s-1', deployment: 'web' })
    expect(calls[0]?.command).toBe('kubectl rollout restart deployment/web -n default')
  })

  it('scales a deployment and allows zero replicas', async () => {
    const { tools, calls } = harness()
    await tools.k8s_rollout.execute({
      host: 'k8s-1',
      deployment: 'web',
      namespace: 'prod',
      action: 'scale',
      replicas: 0,
    })
    expect(calls[0]?.command).toBe('kubectl scale deployment/web --replicas=0 -n prod')
  })

  it('validates scale replicas and rollout actions', async () => {
    const { tools, calls } = harness()
    await expect(
      tools.k8s_rollout.execute({ host: 'k8s-1', deployment: 'web', action: 'scale' }),
    ).rejects.toThrow('scale 必须提供 replicas')
    await expect(
      tools.k8s_rollout.execute({
        host: 'k8s-1',
        deployment: 'web',
        action: 'scale',
        replicas: 101,
      }),
    ).rejects.toThrow('replicas 必须在 0-100 之间')
    await expect(
      tools.k8s_rollout.execute({ host: 'k8s-1', deployment: 'web', action: 'undo' }),
    ).rejects.toThrow('action 必须是 restart 或 scale')
    expect(calls).toHaveLength(0)
  })

  it('deletes a pod without waiting', async () => {
    const { tools, calls } = harness()
    await tools.k8s_delete_pod.execute({ host: 'k8s-1', pod: 'web-0', namespace: 'prod' })
    expect(calls[0]?.command).toBe('kubectl delete pod web-0 -n prod --wait=false')
  })

  it('refuses to delete pods in system namespaces', async () => {
    const { tools, calls } = harness()
    for (const namespace of ['kube-system', 'kube-public', 'kube-node-lease']) {
      await expect(
        tools.k8s_delete_pod.execute({ host: 'k8s-1', pod: 'web-0', namespace }),
      ).rejects.toThrow(`禁止删除系统命名空间 ${namespace} 中的 Pod：web-0`)
    }
    expect(calls).toHaveLength(0)
  })
})

describe('container tool contract', () => {
  it('combines stdout and stderr and reports empty output', async () => {
    const noisy = harness({ stdout: 'out\n', stderr: 'warn\n' })
    expect(await noisy.tools.docker_ps.execute({ host: 'web-1' })).toBe('out\nwarn')

    const silent = harness({ stdout: '', stderr: '' })
    expect(await silent.tools.docker_ps.execute({ host: 'web-1' })).toBe('(无输出)')
  })

  it('非零退出码按命令失败抛出，而不是伪装成无输出', async () => {
    const { tools } = harness({
      stderr: 'ssh: Could not resolve hostname nas: nodename nor servname provided',
      code: 255,
    })
    await expect(tools.docker_ps.execute({ host: 'nas' })).rejects.toThrow('命令失败（255）')
    await expect(tools.docker_ps.execute({ host: 'nas' })).rejects.toThrow(
      'Could not resolve hostname nas',
    )
  })

  it('truncates oversized output with the Python marker', async () => {
    const { tools } = harness({ stdout: 'x'.repeat(25_000) })
    const output = await tools.docker_logs.execute({ host: 'web-1', container: 'web' })
    expect(output).toHaveLength(20_000)
    expect(output.endsWith('...[输出已截断]')).toBe(true)
  })

  it('marks write tools as destructive and approval-gated', () => {
    const { tools } = harness()
    expect(tools.docker_container_action).toMatchObject({
      read_only: false,
      destructive: true,
      requires_approval: true,
      policy_driven: true,
    })
    expect(tools.k8s_rollout).toMatchObject({
      read_only: false,
      destructive: false,
      requires_approval: true,
    })
    expect(tools.k8s_delete_pod).toMatchObject({
      read_only: false,
      destructive: true,
      requires_approval: true,
    })
    expect(
      tools.k8s_delete_pod.approval_summary?.({ pod: 'p', namespace: 'prod', host: 'h' }),
    ).toBe('删除 Pod p（命名空间 prod，主机 h）')
    expect(tools.k8s_rollout.approval_summary?.({ action: 'scale', deployment: 'web' })).toBe(
      'Kubernetes scale Deployment web（命名空间 default）',
    )
  })

  it('enforces the optional host allow-list', async () => {
    const calls: string[] = []
    const tools = createContainerTools({
      exec: async (host) => {
        calls.push(host)
        return { stdout: 'ok', stderr: '', code: 0 }
      },
      allowedHosts: ['web-1'],
    })
    await expect(tools.docker_ps.execute({ host: 'db-1' })).rejects.toThrow(
      '主机 db-1 不在授权列表',
    )
    await expect(tools.docker_ps.execute({})).rejects.toThrow('host 不能为空')
    expect(calls).toHaveLength(0)
  })

  it('is merged into createBuiltinTools', async () => {
    const tools = createBuiltinTools({ exec: async () => ({ stdout: 'ok', stderr: '', code: 0 }) })
    for (const name of [
      'docker_ps',
      'docker_logs',
      'docker_container_action',
      'k8s_get',
      'k8s_logs',
      'k8s_rollout',
      'k8s_delete_pod',
    ]) {
      expect(tools[name]?.name).toBe(name)
    }
    expect(tools.docker_container_action?.requires_approval).toBe(true)
    expect(tools.k8s_get?.read_only).toBe(true)
  })
})
