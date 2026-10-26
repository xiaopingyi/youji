"""Docker 与 Kubernetes 结构化工具。

所有命令由代码模板 + 白名单参数拼装，不接受任意 Shell。
"""

from __future__ import annotations

import re
import shlex
from typing import Any

from ops_agent.config import Settings
from ops_agent.servers import find_target, run_remote
from ops_agent.tools import Tool

_CONTAINER_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$")
_DNS_LABEL_RE = re.compile(r"^[a-z0-9]([-a-z0-9]*[a-z0-9])?$")
_DNS_NAME_RE = re.compile(r"^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$")
_SELECTOR_RE = re.compile(r"^[A-Za-z0-9_.\-/=!, ]{1,200}$")

_K8S_KINDS = {
    "pods": "pods",
    "deployments": "deployments",
    "services": "services",
    "nodes": "nodes",
    "events": "events",
    "namespaces": "namespaces",
}
_NAMESPACED_KINDS = {"pods", "deployments", "services", "events"}


def _host(arguments: dict[str, Any], settings: Settings) -> str:
    host = str(arguments.get("host") or "")
    if not host:
        raise ValueError("host 不能为空")
    if host not in settings.target_hosts:
        raise ValueError(f"主机 {host} 不在授权列表")
    return host


def _run(host: str, argv: list[str], settings: Settings, timeout: int = 40) -> str:
    return run_remote(
        find_target(settings, host),
        host,
        shlex.join(argv),
        timeout=timeout,
        max_output_chars=20000,
    )


def _container(arguments: dict[str, Any]) -> str:
    value = str(arguments.get("container") or "").strip()
    if not _CONTAINER_RE.match(value):
        raise ValueError("容器名格式不合法")
    return value


def _namespace(arguments: dict[str, Any], *, default: str = "default") -> str:
    value = str(arguments.get("namespace") or default).strip()
    if not _DNS_LABEL_RE.match(value) or len(value) > 63:
        raise ValueError("命名空间格式不合法")
    return value


def _k8s_name(arguments: dict[str, Any], field: str) -> str:
    value = str(arguments.get(field) or "").strip()
    if not _DNS_NAME_RE.match(value) or len(value) > 253:
        raise ValueError(f"{field} 格式不合法")
    return value


def _docker_ps(arguments: dict[str, Any], settings: Settings) -> str:
    host = _host(arguments, settings)
    limit = int(arguments.get("limit") or 50)
    if not 1 <= limit <= 200:
        raise ValueError("limit 必须在 1-200 之间")
    argv = [
        "docker",
        "ps",
        "--no-trunc",
        "--format",
        "{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}",
    ]
    if bool(arguments.get("all")):
        argv.append("-a")
    else:
        argv.extend(["--last", str(limit)])
    return _run(host, argv, settings)


def _docker_logs(arguments: dict[str, Any], settings: Settings) -> str:
    host = _host(arguments, settings)
    container = _container(arguments)
    lines = int(arguments.get("lines") or 200)
    if not 1 <= lines <= 500:
        raise ValueError("lines 必须在 1-500 之间")
    argv = ["docker", "logs", "--tail", str(lines)]
    if bool(arguments.get("timestamps")):
        argv.append("--timestamps")
    argv.append(container)
    return _run(host, argv, settings)


def _docker_container_action(arguments: dict[str, Any], settings: Settings) -> str:
    host = _host(arguments, settings)
    container = _container(arguments)
    action = str(arguments.get("action") or "").strip().lower()
    if action not in {"start", "stop", "restart", "remove"}:
        raise ValueError("action 必须是 start/stop/restart/remove")
    command = "rm" if action == "remove" else action
    return _run(host, ["docker", command, container], settings)


def _k8s_get(arguments: dict[str, Any], settings: Settings) -> str:
    host = _host(arguments, settings)
    kind = str(arguments.get("kind") or "pods").strip().lower()
    if kind not in _K8S_KINDS:
        raise ValueError("kind 必须是 pods/deployments/services/nodes/events/namespaces")
    argv = ["kubectl", "get", _K8S_KINDS[kind]]
    if kind in _NAMESPACED_KINDS:
        argv.extend(["-n", _namespace(arguments)])
    name = str(arguments.get("name") or "").strip()
    if name:
        argv.append(_k8s_name(arguments, "name"))
    selector = str(arguments.get("label_selector") or "").strip()
    if selector:
        if not _SELECTOR_RE.match(selector):
            raise ValueError("label_selector 格式不合法")
        argv.extend(["-l", selector])
    argv.extend(["-o", "wide"])
    return _run(host, argv, settings)


def _k8s_logs(arguments: dict[str, Any], settings: Settings) -> str:
    host = _host(arguments, settings)
    namespace = _namespace(arguments)
    pod = _k8s_name(arguments, "pod")
    lines = int(arguments.get("lines") or 200)
    if not 1 <= lines <= 1000:
        raise ValueError("lines 必须在 1-1000 之间")
    argv = ["kubectl", "logs", "-n", namespace, pod, "--tail", str(lines)]
    container = str(arguments.get("container") or "").strip()
    if container:
        if not _CONTAINER_RE.match(container):
            raise ValueError("container 格式不合法")
        argv.extend(["-c", container])
    if bool(arguments.get("previous")):
        argv.append("--previous")
    return _run(host, argv, settings)


def _k8s_rollout(arguments: dict[str, Any], settings: Settings) -> str:
    host = _host(arguments, settings)
    namespace = _namespace(arguments)
    deployment = _k8s_name(arguments, "deployment")
    action = str(arguments.get("action") or "restart").strip().lower()
    if action == "restart":
        argv = [
            "kubectl",
            "rollout",
            "restart",
            f"deployment/{deployment}",
            "-n",
            namespace,
        ]
    elif action == "scale":
        if "replicas" not in arguments or arguments.get("replicas") is None:
            raise ValueError("scale 必须提供 replicas")
        replicas = int(arguments.get("replicas"))
        if not 0 <= replicas <= 100:
            raise ValueError("replicas 必须在 0-100 之间")
        argv = [
            "kubectl",
            "scale",
            f"deployment/{deployment}",
            f"--replicas={replicas}",
            "-n",
            namespace,
        ]
    else:
        raise ValueError("action 必须是 restart 或 scale")
    return _run(host, argv, settings, timeout=60)


def _k8s_delete_pod(arguments: dict[str, Any], settings: Settings) -> str:
    host = _host(arguments, settings)
    namespace = _namespace(arguments)
    pod = _k8s_name(arguments, "pod")
    return _run(
        host,
        ["kubectl", "delete", "pod", pod, "-n", namespace, "--wait=false"],
        settings,
        timeout=60,
    )


def _docker_action_summary(arguments: dict[str, Any]) -> str:
    return (
        f"Docker {arguments.get('action')} 容器 {arguments.get('container')}"
        f"（主机 {arguments.get('host')}）"
    )


def _k8s_rollout_summary(arguments: dict[str, Any]) -> str:
    return (
        f"Kubernetes {arguments.get('action')} Deployment "
        f"{arguments.get('deployment')}（命名空间 {arguments.get('namespace') or 'default'}）"
    )


def _k8s_delete_pod_summary(arguments: dict[str, Any]) -> str:
    return (
        f"删除 Pod {arguments.get('pod')}"
        f"（命名空间 {arguments.get('namespace') or 'default'}，主机 {arguments.get('host')}）"
    )


def build_container_tools() -> dict[str, Tool]:
    return {
        "docker_ps": Tool(
            name="docker_ps",
            description="列出目标主机上的 Docker 容器（只读）。",
            parameters={
                "type": "object",
                "properties": {
                    "host": {"type": "string", "description": "目标主机别名"},
                    "all": {"type": "boolean", "description": "是否包含已停止容器"},
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 200,
                        "description": "最多返回容器数，默认 50",
                    },
                },
                "required": ["host"],
            },
            runner=_docker_ps,
            policy_driven=True,
            domain="container",
            tags=("docker", "container", "readonly"),
        ),
        "docker_logs": Tool(
            name="docker_logs",
            description="读取指定 Docker 容器日志（只读）。",
            parameters={
                "type": "object",
                "properties": {
                    "host": {"type": "string", "description": "目标主机别名"},
                    "container": {"type": "string", "description": "容器名或 ID"},
                    "lines": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 500,
                        "description": "日志行数，默认 200",
                    },
                    "timestamps": {"type": "boolean", "description": "是否显示时间戳"},
                },
                "required": ["host", "container"],
            },
            runner=_docker_logs,
            policy_driven=True,
            domain="container",
            tags=("docker", "logs", "readonly"),
            content_trust="untrusted",
        ),
        "docker_container_action": Tool(
            name="docker_container_action",
            description="对 Docker 容器执行 start/stop/restart/remove（写操作，需要审批）。",
            parameters={
                "type": "object",
                "properties": {
                    "host": {"type": "string", "description": "目标主机别名"},
                    "container": {"type": "string", "description": "容器名或 ID"},
                    "action": {
                        "type": "string",
                        "enum": ["start", "stop", "restart", "remove"],
                        "description": "容器操作",
                    },
                },
                "required": ["host", "container", "action"],
            },
            runner=_docker_container_action,
            requires_approval=True,
            read_only=False,
            destructive=True,
            policy_driven=True,
            approval_summary=_docker_action_summary,
            domain="container",
            tags=("docker", "container", "write"),
        ),
        "k8s_get": Tool(
            name="k8s_get",
            description="查询 Kubernetes 资源（只读），支持 pods/deployments/services/nodes/events。",
            parameters={
                "type": "object",
                "properties": {
                    "host": {"type": "string", "description": "执行 kubectl 的主机别名"},
                    "kind": {
                        "type": "string",
                        "enum": [
                            "pods",
                            "deployments",
                            "services",
                            "nodes",
                            "events",
                            "namespaces",
                        ],
                        "description": "资源类型，默认 pods",
                    },
                    "namespace": {
                        "type": "string",
                        "description": "命名空间，默认 default；集群级资源忽略",
                    },
                    "name": {"type": "string", "description": "可选，单个资源名"},
                    "label_selector": {
                        "type": "string",
                        "description": "可选，标签选择器，例如 app=web",
                    },
                },
                "required": ["host"],
            },
            runner=_k8s_get,
            policy_driven=True,
            domain="kubernetes",
            tags=("k8s", "kubernetes", "readonly"),
            content_trust="untrusted",
        ),
        "k8s_logs": Tool(
            name="k8s_logs",
            description="读取 Kubernetes Pod 日志（只读）。",
            parameters={
                "type": "object",
                "properties": {
                    "host": {"type": "string", "description": "执行 kubectl 的主机别名"},
                    "pod": {"type": "string", "description": "Pod 名称"},
                    "namespace": {
                        "type": "string",
                        "description": "命名空间，默认 default",
                    },
                    "container": {
                        "type": "string",
                        "description": "可选，Pod 内的容器名",
                    },
                    "lines": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 1000,
                        "description": "日志行数，默认 200",
                    },
                    "previous": {
                        "type": "boolean",
                        "description": "是否读取上一次实例的日志",
                    },
                },
                "required": ["host", "pod"],
            },
            runner=_k8s_logs,
            policy_driven=True,
            domain="kubernetes",
            tags=("k8s", "logs", "readonly"),
            content_trust="untrusted",
        ),
        "k8s_rollout": Tool(
            name="k8s_rollout",
            description="重启或扩缩 Kubernetes Deployment（写操作，需要审批）。",
            parameters={
                "type": "object",
                "properties": {
                    "host": {"type": "string", "description": "执行 kubectl 的主机别名"},
                    "deployment": {"type": "string", "description": "Deployment 名称"},
                    "namespace": {
                        "type": "string",
                        "description": "命名空间，默认 default",
                    },
                    "action": {
                        "type": "string",
                        "enum": ["restart", "scale"],
                        "description": "restart 或 scale",
                    },
                    "replicas": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": 100,
                        "description": "scale 时的副本数",
                    },
                },
                "required": ["host", "deployment", "action"],
            },
            runner=_k8s_rollout,
            requires_approval=True,
            read_only=False,
            policy_driven=True,
            approval_summary=_k8s_rollout_summary,
            domain="kubernetes",
            tags=("k8s", "deployment", "write"),
        ),
        "k8s_delete_pod": Tool(
            name="k8s_delete_pod",
            description="删除 Kubernetes Pod（写操作，需要审批）。",
            parameters={
                "type": "object",
                "properties": {
                    "host": {"type": "string", "description": "执行 kubectl 的主机别名"},
                    "pod": {"type": "string", "description": "Pod 名称"},
                    "namespace": {
                        "type": "string",
                        "description": "命名空间，默认 default",
                    },
                },
                "required": ["host", "pod"],
            },
            runner=_k8s_delete_pod,
            requires_approval=True,
            read_only=False,
            destructive=True,
            policy_driven=True,
            approval_summary=_k8s_delete_pod_summary,
            domain="kubernetes",
            tags=("k8s", "pod", "write", "destructive"),
        ),
    }
