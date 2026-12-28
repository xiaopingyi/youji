import { useCallback, useState } from 'react'
import { Modal, Spin, message } from 'antd'

export type ConnectionSwitchTarget =
  | { kind: 'local'; label: string; probe?: DesktopConnectionProbeResult | null }
  | {
      kind: 'profile'
      profileId: string
      label: string
      probe?: DesktopConnectionProbeResult | null
    }

function switchNotes(runningCount: number, target: ConnectionSwitchTarget): string[] {
  const notes: string[] = []
  if (runningCount > 0) {
    notes.push(
      `当前有 ${runningCount} 个任务正在运行。切换后页面会重新加载：远程服务器上的任务会继续运行，本机任务会保留在本机后端，切回后仍可查看。`,
    )
  }
  if (target.probe?.state === 'unauthorized') {
    notes.push('该服务器的设备凭证已失效，切换后需要重新授权。')
  } else if (target.probe?.state === 'unreachable') {
    notes.push('该服务器当前无法连接，切换后可能停留在离线页。')
  } else if (target.probe?.state === 'invalid') {
    notes.push('该地址不是可用的 YOUJI 服务器，切换后可能无法打开。')
  }
  return notes
}

export function useConnectionSwitch(runningCount: number) {
  const [modal, contextHolder] = Modal.useModal()
  const [switchingLabel, setSwitchingLabel] = useState<string | null>(null)

  const confirm = useCallback(
    (target: ConnectionSwitchTarget, onConfirm: () => void | Promise<void>) => {
      const notes = switchNotes(runningCount, target)
      if (notes.length === 0) {
        void onConfirm()
        return
      }
      modal.confirm({
        title: `切换到「${target.label}」？`,
        content: (
          <div className="connection-switch-confirm">
            {notes.map((note) => (
              <p key={note}>{note}</p>
            ))}
          </div>
        ),
        okText: '切换',
        cancelText: '取消',
        onOk: () => {
          void onConfirm()
        },
      })
    },
    [modal, runningCount],
  )

  const switchTo = useCallback(
    (target: ConnectionSwitchTarget) => {
      confirm(target, async () => {
        setSwitchingLabel(target.label)
        try {
          const bridge = typeof window === 'undefined' ? undefined : window.opsDesktop
          let result: DesktopConnectionSaveResult | undefined
          if (bridge?.activateConnection) {
            result = await bridge.activateConnection(
              target.kind === 'local' ? null : target.profileId,
            )
          } else if (bridge?.saveConnection) {
            result = await bridge.saveConnection(
              target.kind === 'local'
                ? { mode: 'local', relaunch: true }
                : { mode: 'remote', profileId: target.profileId, relaunch: true },
            )
          } else {
            result = { ok: false, error: '当前环境不支持切换连接' }
          }
          if (!result?.ok) {
            setSwitchingLabel(null)
            message.error(result?.error ?? '切换失败')
          }
        } catch (error) {
          setSwitchingLabel(null)
          message.error(error instanceof Error ? error.message : String(error))
        }
      })
    },
    [confirm],
  )

  return { switchTo, confirm, switchingLabel, setSwitchingLabel, contextHolder }
}

export function ConnectionSwitchingOverlay({ label }: { label: string | null }) {
  if (!label) return null
  return (
    <div className="connection-switching-overlay" role="status" aria-live="polite">
      <div className="connection-switching-card">
        <Spin />
        <div className="connection-switching-title">正在切换到「{label}」…</div>
        <div className="connection-switching-desc">
          页面会自动重新加载，本机与服务器数据不会丢失。
        </div>
      </div>
    </div>
  )
}
