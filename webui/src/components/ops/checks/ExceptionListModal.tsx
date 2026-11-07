import { memo } from 'react'
import { Button, Modal, Popconfirm, Table } from 'antd'

import type { OpsFindingExceptionInfo } from '../../../api'
import { formatTime } from '../../../status'

interface Props {
  open: boolean
  items: OpsFindingExceptionInfo[]
  onClose: () => void
  onRemove: (exception: OpsFindingExceptionInfo) => void
}

export const ExceptionListModal = memo(function ExceptionListModal({
  open,
  items,
  onClose,
  onRemove,
}: Props) {
  return (
      <Modal
        title="隐患例外"
        open={open}
        onCancel={onClose}
        footer={null}
        width={1000}
      >
        <Table<OpsFindingExceptionInfo>
          size="small"
          rowKey="id"
          dataSource={items}
          pagination={false}
          locale={{ emptyText: '还没有例外' }}
          columns={[
            { title: '服务器', dataIndex: 'server_id', width: 130 },
            { title: '规则', dataIndex: 'rule_id', width: 220, ellipsis: true },
            { title: '指纹', dataIndex: 'fingerprint', ellipsis: true },
            { title: '原因', dataIndex: 'reason', ellipsis: true },
            {
              title: '到期',
              dataIndex: 'expires_at',
              width: 170,
              render: (value) => (value ? formatTime(value) : '长期'),
            },
            {
              title: '操作',
              width: 90,
              render: (_, record) => (
                <Popconfirm
                  title="删除例外"
                  description="删除后该隐患会在下一次巡检重新打开。"
                  okText="删除"
                  cancelText="取消"
                  okButtonProps={{ danger: true }}
                  onConfirm={() => onRemove(record)}
                >
                  <Button size="small" type="link" danger>
                    删除
                  </Button>
                </Popconfirm>
              ),
            },
          ]}
        />
      </Modal>
  )
})
