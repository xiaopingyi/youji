import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { FileTextOutlined } from '@ant-design/icons'

import { MarkdownPre } from './MarkdownCodeBlock'

interface Props {
  children: string
  linkNewTab?: boolean
}

function MarkdownLink({
  href,
  children,
  ...rest
}: {
  href?: string
  children?: React.ReactNode
}) {
  if (href && href.startsWith('file://')) {
    return (
      <a
        className="md-file-link"
        href={href}
        title={href}
        target="_blank"
        rel="noreferrer"
      >
        <FileTextOutlined />
        <span>{children}</span>
      </a>
    )
  }
  return (
    <a {...rest} href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
  )
}

function MarkdownTable(props: React.TableHTMLAttributes<HTMLTableElement>) {
  return (
    <div className="md-table-wrap">
      <table {...props} />
    </div>
  )
}

const LINK_COMPONENTS: Components = {
  a: (props) => <MarkdownLink {...props} />,
  pre: MarkdownPre,
  table: (props) => <MarkdownTable {...props} />,
}

const PLAIN_COMPONENTS: Components = {
  a: (props) => <MarkdownLink {...props} />,
  pre: MarkdownPre,
  table: (props) => <MarkdownTable {...props} />,
}

export function MarkdownBody({ children, linkNewTab = false }: Props) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={linkNewTab ? LINK_COMPONENTS : PLAIN_COMPONENTS}
    >
      {children}
    </ReactMarkdown>
  )
}
