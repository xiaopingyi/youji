import { useEffect, useMemo, useRef, useState } from 'react'
import { Button, Input, Tag } from 'antd'
import {
  ArrowLeftOutlined,
  ArrowRightOutlined,
  CheckOutlined,
  LoadingOutlined,
  QuestionCircleOutlined,
} from '@ant-design/icons'

import { api } from '../api'
import type { AskQuestion } from '../askQuestion'

interface Props {
  runId: string
  callId: string
  questions: AskQuestion[]
  onSubmitted: () => void
}

function initialAnswers(questions: AskQuestion[]) {
  const next: Record<number, string[]> = {}
  questions.forEach((question, index) => {
    next[index] = question.multiSelect
      ? []
      : question.options[0]
        ? [question.options[0].label]
        : []
  })
  return next
}

function answerValues(
  question: AskQuestion,
  selected: string[] | undefined,
  custom: string | undefined,
): string[] {
  const typed = (custom ?? '').trim()
  if (question.multiSelect) {
    const values = [...(selected ?? [])]
    if (typed) values.push(typed)
    return values
  }
  return typed ? [typed] : [...(selected ?? [])]
}

function formatAnswers(questions: AskQuestion[], values: string[][]): string {
  const lines = ['用户回答：']
  questions.forEach((question, index) => {
    const answer = values[index] ?? []
    lines.push(`${index + 1}. ${question.question}`)
    lines.push(`   回答：${answer.length > 0 ? answer.join('、') : '（未回答）'}`)
  })
  return lines.join('\n')
}

export function AskUserQuestionCard({
  runId,
  callId,
  questions,
  onSubmitted,
}: Props) {
  const questionsKey = useMemo(
    () => questions.map((question) => question.question).join('\u0000'),
    [questions],
  )
  const [active, setActive] = useState(0)
  const [answers, setAnswers] = useState<Record<number, string[]>>(() =>
    initialAnswers(questions),
  )
  const [custom, setCustom] = useState<Record<number, string>>({})
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const optionRefs = useRef<Array<Array<HTMLButtonElement | null>>>([])
  const advanceTimer = useRef<number | null>(null)

  useEffect(() => {
    setActive(0)
    setAnswers(initialAnswers(questions))
    setCustom({})
    setSubmitting(false)
    setError(null)
    optionRefs.current = []
    if (advanceTimer.current !== null) {
      window.clearTimeout(advanceTimer.current)
      advanceTimer.current = null
    }
    // questions 由调用方按事件重建，用内容 key 防止重复重置
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [callId, questionsKey])

  useEffect(
    () => () => {
      if (advanceTimer.current !== null) {
        window.clearTimeout(advanceTimer.current)
      }
    },
    [],
  )

  const current = questions[active] ?? questions[0]
  const values = useMemo(
    () =>
      questions.map((question, index) =>
        answerValues(question, answers[index], custom[index]),
      ),
    [answers, custom, questions],
  )
  const missingCount = values.filter((answer) => answer.length === 0).length
  const allComplete = missingCount === 0
  const hasNext = active < questions.length - 1
  const currentComplete = (values[active]?.length ?? 0) > 0
  const selected = new Set(answers[active] ?? [])
  const typed = (custom[active] ?? '').trim()

  const selectOption = (questionIndex: number, label: string) => {
    const question = questions[questionIndex]
    if (!question) return
    setError(null)
    if (question.multiSelect) {
      setAnswers((previous) => {
        const list = previous[questionIndex] ?? []
        return {
          ...previous,
          [questionIndex]: list.includes(label)
            ? list.filter((item) => item !== label)
            : [...list, label],
        }
      })
      return
    }
    setAnswers((previous) => ({ ...previous, [questionIndex]: [label] }))
    setCustom((previous) => ({ ...previous, [questionIndex]: '' }))
    if (questionIndex < questions.length - 1) {
      if (advanceTimer.current !== null) {
        window.clearTimeout(advanceTimer.current)
      }
      advanceTimer.current = window.setTimeout(() => {
        setActive(questionIndex + 1)
        advanceTimer.current = null
      }, 140)
    }
  }

  const changeCustom = (questionIndex: number, value: string) => {
    setError(null)
    setCustom((previous) => ({ ...previous, [questionIndex]: value }))
    if (!questions[questionIndex]?.multiSelect && value.trim()) {
      setAnswers((previous) => ({ ...previous, [questionIndex]: [] }))
    }
  }

  const submit = async (skip: boolean) => {
    if (submitting) return
    if (!skip && !allComplete) return
    setSubmitting(true)
    setError(null)
    const content = skip
      ? '用户跳过了本次提问（无偏好）。请基于合理默认继续，并在结论中说明所用假设。'
      : formatAnswers(questions, values)
    try {
      await api.submitClientToolResult(runId, callId, {
        content,
        is_error: false,
      })
      onSubmitted()
    } catch (submitError) {
      setError(
        submitError instanceof Error ? submitError.message : String(submitError),
      )
    } finally {
      setSubmitting(false)
    }
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || !current) return
    const target = event.target as HTMLElement
    const editable =
      target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.isContentEditable
    if (editable) return
    const digit = Number(event.key)
    if (
      Number.isInteger(digit) &&
      digit >= 1 &&
      digit <= current.options.length
    ) {
      event.preventDefault()
      selectOption(active, current.options[digit - 1].label)
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const refs = optionRefs.current[active] ?? []
      if (refs.length === 0) return
      event.preventDefault()
      const currentIndex = refs.findIndex(
        (item) => item === document.activeElement,
      )
      const delta = event.key === 'ArrowDown' ? 1 : -1
      const nextIndex =
        currentIndex < 0
          ? 0
          : (currentIndex + delta + refs.length) % refs.length
      refs[nextIndex]?.focus()
    }
  }

  const handleCustomKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
    event.preventDefault()
    if (hasNext) {
      setActive((index) => Math.min(index + 1, questions.length - 1))
      return
    }
    if (allComplete) void submit(false)
  }

  if (!current) return null

  return (
    <div
      className="ask-user-question"
      role="form"
      aria-label="需要你确认"
      onKeyDown={handleKeyDown}
    >
      <div className="ask-user-question-header">
        <span className="ask-user-question-icon">
          <QuestionCircleOutlined />
        </span>
        <strong>需要你确认</strong>
        <Tag>
          {current.options.length === 0
            ? '自由回答'
            : current.multiSelect
              ? '可多选'
              : '单选'}
        </Tag>
        {questions.length > 1 && (
          <div className="ask-user-question-pager">
            <Button
              type="text"
              size="small"
              aria-label="上一题"
              disabled={active === 0 || submitting}
              icon={<ArrowLeftOutlined />}
              onClick={() => setActive((index) => Math.max(0, index - 1))}
            />
            <span>
              {active + 1} / {questions.length}
            </span>
            <Button
              type="text"
              size="small"
              aria-label="下一题"
              disabled={!hasNext || submitting}
              icon={<ArrowRightOutlined />}
              onClick={() =>
                setActive((index) =>
                  Math.min(index + 1, questions.length - 1),
                )
              }
            />
          </div>
        )}
      </div>
      <div className="ask-user-question-body">
        {current.header && (
          <div className="ask-user-question-kicker">{current.header}</div>
        )}
        <div className="ask-user-question-text">{current.question}</div>
        <div className="ask-user-question-options">
          {current.options.map((option, index) => {
            const active_ = selected.has(option.label) && !typed
            if (!optionRefs.current[active]) optionRefs.current[active] = []
            return (
              <button
                key={`${option.label}-${index}`}
                ref={(node) => {
                  // 重置时旧选项的 ref 清理可能晚于 optionRefs 清空
                  if (!optionRefs.current[active]) optionRefs.current[active] = []
                  optionRefs.current[active][index] = node
                }}
                type="button"
                className={`ask-user-option${
                  active_ ? ' is-selected' : ''
                }${current.multiSelect ? ' is-multi' : ''}`}
                aria-pressed={active_}
                onClick={() => selectOption(active, option.label)}
              >
                <span className="ask-user-option-index">
                  {current.multiSelect ? (
                    active_ ? (
                      <CheckOutlined />
                    ) : null
                  ) : (
                    index + 1
                  )}
                </span>
                <span className="ask-user-option-copy">
                  <span className="ask-user-option-label">{option.label}</span>
                  {option.description && (
                    <span className="ask-user-option-desc">
                      {option.description}
                    </span>
                  )}
                </span>
              </button>
            )
          })}
        </div>
        <Input
          className="ask-user-question-custom"
          value={custom[active] ?? ''}
          placeholder={
            current.options.length === 0
              ? '输入你的回答'
              : current.multiSelect
                ? '输入其他答案（可多选补充）'
                : '输入其他答案'
          }
          aria-label="输入其他答案"
          disabled={submitting}
          onChange={(event) => changeCustom(active, event.target.value)}
          onKeyDown={handleCustomKeyDown}
        />
        {!current.multiSelect && typed && (
          <div className="ask-user-question-typed">已使用自定义答案</div>
        )}
      </div>
      {error && (
        <div className="ask-user-question-error" role="alert">
          {error}
        </div>
      )}
      <div className="ask-user-question-footer">
        <Button
          type="text"
          size="small"
          disabled={submitting}
          onClick={() => void submit(true)}
        >
          跳过
        </Button>
        <span className="ask-user-question-hint">
          {submitting ? (
            <>
              <LoadingOutlined spin /> 正在提交…
            </>
          ) : allComplete ? (
            ''
          ) : (
            `还有 ${missingCount} 个问题未回答`
          )}
        </span>
        {hasNext ? (
          <Button
            type="primary"
            size="small"
            disabled={!currentComplete || submitting}
            onClick={() => setActive((index) => index + 1)}
          >
            下一题
          </Button>
        ) : (
          <Button
            type="primary"
            size="small"
            loading={submitting}
            disabled={!allComplete}
            onClick={() => void submit(false)}
          >
            提交
          </Button>
        )}
      </div>
    </div>
  )
}
