/* 顶部业务弹窗聚合：完全访问高危二次确认、重命名会话、删除会话。 */

import { Input, Modal } from 'antd'
import {
  CodeOutlined,
  FolderOpenOutlined,
  GlobalOutlined,
  WarningOutlined,
} from '@ant-design/icons'

import type { SessionInfo } from '../api'

export interface AppModalsProps {
  projectAlias: string
  fullAccessConfirmOpen: boolean
  cancelFullAccess: () => void
  confirmFullAccess: () => Promise<void> | void
  renameTarget: SessionInfo | null
  renameValue: string
  renaming: boolean
  setRenameTarget: (session: SessionInfo | null) => void
  setRenameValue: (value: string) => void
  submitRename: () => Promise<void> | void
  deleteTarget: SessionInfo | null
  deleting: boolean
  setDeleteTarget: (session: SessionInfo | null) => void
  confirmDelete: () => Promise<void> | void
}

export function AppModals({
  projectAlias,
  fullAccessConfirmOpen,
  cancelFullAccess,
  confirmFullAccess,
  renameTarget,
  renameValue,
  renaming,
  setRenameTarget,
  setRenameValue,
  submitRename,
  deleteTarget,
  deleting,
  setDeleteTarget,
  confirmDelete,
}: AppModalsProps) {
  return (
    <>
      <Modal
        open={fullAccessConfirmOpen}
        onCancel={cancelFullAccess}
        onOk={() => void confirmFullAccess()}
        okText="确认开启"
        cancelText="取消"
        okButtonProps={{ danger: true }}
        width={560}
        destroyOnHidden
        title={
          <span className="full-access-title">
            <WarningOutlined />
            允许YOUJI使用完全访问？
          </span>
        }
      >
        <div className="full-access-modal">
          <p className="full-access-lead">
            开启后，Agent 可以在 <strong>{projectAlias || '全部已授权环境'}</strong>{' '}
            上直接执行高权限操作，不再逐项审批：
          </p>
          <div className="full-access-option">
            <FolderOpenOutlined className="full-access-option-icon" />
            <div>
              <div className="full-access-option-title">文件和目录</div>
              <div className="full-access-option-desc">
                读取、创建、修改、上传和删除主机文件（受 SSH 用户权限限制）
              </div>
            </div>
          </div>
          <div className="full-access-option">
            <CodeOutlined className="full-access-option-icon" />
            <div>
              <div className="full-access-option-title">终端命令</div>
              <div className="full-access-option-desc">
                任意 Shell、管道、重定向、后台服务操作和 sudo -n
              </div>
            </div>
          </div>
          <div className="full-access-option">
            <GlobalOutlined className="full-access-option-icon" />
            <div>
              <div className="full-access-option-title">互联网和已连接的应用</div>
              <div className="full-access-option-desc">
                联网命令和已启用的扩展；MCP 工具和第三方写操作仍会请求审批
              </div>
            </div>
          </div>
          <div className="full-access-warning">
            仅在你信任当前任务、主机和上下文时开启。确认后将同时记住为后续新建会话的默认权限模式，之后无需重复选择（随时可在输入框左下角或设置中切回）。
            灾难性命令（如 rm -rf /、格式化磁盘、关机）仍会二次确认；未审核的 MCP 工具、第三方写操作和提权命令仍会请求审批。
          </div>
        </div>
      </Modal>

      <Modal
        open={Boolean(renameTarget)}
        onCancel={() => setRenameTarget(null)}
        onOk={() => void submitRename()}
        okText="保存"
        cancelText="取消"
        confirmLoading={renaming}
        title="重命名会话"
        destroyOnHidden
      >
        <Input
          value={renameValue}
          onChange={(event) => setRenameValue(event.target.value)}
          onPressEnter={() => void submitRename()}
          maxLength={200}
          showCount
          autoFocus
          placeholder="例如：MySQL 3306 暴露排查"
        />
      </Modal>

      <Modal
        open={Boolean(deleteTarget)}
        onCancel={() => setDeleteTarget(null)}
        onOk={() => void confirmDelete()}
        okText="永久删除"
        cancelText="取消"
        okButtonProps={{ danger: true }}
        confirmLoading={deleting}
        title="删除会话"
        destroyOnHidden
      >
        <div className="session-delete-modal">
          <p>
            确定永久删除「
            <strong>{deleteTarget?.title || '未命名会话'}</strong>
            」吗？
          </p>
          <div className="session-delete-warning">
            该会话的消息、运行记录、工具执行结果和附件将一并删除，且无法恢复。
          </div>
        </div>
      </Modal>
    </>
  )
}
