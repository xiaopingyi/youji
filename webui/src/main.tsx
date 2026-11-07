import ReactDOM from 'react-dom/client'

import 'antd/dist/reset.css'
import './styles/index.css'
import './extensions'
import App from './App'
import { applyDisplayPrefs, readDisplayPrefs } from './app/displayPrefs'

applyDisplayPrefs(readDisplayPrefs())

ReactDOM.createRoot(document.getElementById('root')!).render(<App />)
