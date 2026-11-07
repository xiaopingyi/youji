import { Suspense, lazy } from 'react'

const MarkdownBody = lazy(() =>
  import('./MarkdownBody').then((module) => ({ default: module.MarkdownBody })),
)

interface Props {
  children: string
  linkNewTab?: boolean
}

/* Markdown 解析链约 155KB，首屏先显示纯文本，等分块到位再替换 */
export function LazyMarkdown(props: Props) {
  return (
    <Suspense
      fallback={<div className="markdown-fallback">{props.children}</div>}
    >
      <MarkdownBody {...props} />
    </Suspense>
  )
}
