import { Component, type ReactNode } from 'react'
import { Button } from 'antd'

interface Props {
  children: ReactNode
}

interface State {
  error: Error | null
}

// 懒加载分块失败（常见于开发服务器重启后旧页面）时，Suspense 会一直空着
export class LazyBoundary extends Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  render() {
    if (!this.state.error) return this.props.children
    return (
      <div className="page-loading">
        <div className="page-loading-error">
          <span>页面资源加载失败，开发服务器可能刚重启。</span>
          <Button type="primary" size="small" onClick={() => window.location.reload()}>
            重新加载
          </Button>
        </div>
      </div>
    )
  }
}
