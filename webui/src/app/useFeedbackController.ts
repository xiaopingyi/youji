/* 消息反馈：记录与取消。 */

import { useCallback, type Dispatch, type SetStateAction } from 'react'
import { message } from 'antd'

import { api, type MessageFeedbackInput, type MessageInfo } from '../api'

export function useFeedbackController(
  activeSessionId: string | null,
  setMessages: Dispatch<SetStateAction<MessageInfo[]>>,
) {
  const updateMessageFeedback = useCallback(
    async (messageId: number, payload: MessageFeedbackInput) => {
      if (!activeSessionId) return
      try {
        const feedback = await api.upsertMessageFeedback(
          activeSessionId,
          messageId,
          payload,
        )
        setMessages((prev) =>
          prev.map((item) =>
            item.id === messageId ? { ...item, feedback } : item,
          ),
        )
        message.success(
          payload.rating === 'up' ? '已记录：这个回答有帮助' : '已记录反馈，感谢',
        )
      } catch (error) {
        console.error(error)
        message.error('反馈提交失败，请稍后重试')
        throw error
      }
    },
    [activeSessionId],
  )

  const clearMessageFeedback = useCallback(
    async (messageId: number) => {
      if (!activeSessionId) return
      try {
        await api.deleteMessageFeedback(activeSessionId, messageId)
        setMessages((prev) =>
          prev.map((item) =>
            item.id === messageId ? { ...item, feedback: null } : item,
          ),
        )
        message.success('已取消反馈')
      } catch (error) {
        console.error(error)
        message.error('取消反馈失败，请稍后重试')
        throw error
      }
    },
    [activeSessionId],
  )

  return { updateMessageFeedback, clearMessageFeedback }
}
