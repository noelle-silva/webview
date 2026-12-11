import { createRoot } from 'react-dom/client'
import { CssBaseline, ThemeProvider } from '@mui/material'
import { WebviewWindow } from '@tauri-apps/api/webviewWindow'
import BrowserBarApp from './BrowserBarApp'
import MainApp from './App'
import { foldersTheme } from './collections/theme'
import { isTauriRuntime } from './tauriRuntime'
import './styles.css'
import './collections/styles.css'

const root = document.getElementById('root')

if (!root) {
  throw new Error('webview app root is missing')
}

const currentWindowLabel = isTauriRuntime() ? WebviewWindow.getCurrent().label : ''
const isBrowserBar = currentWindowLabel === 'browser_bar'

if (isBrowserBar) {
  document.documentElement.classList.add('browser-bar-shell')
  document.body.classList.add('browser-bar-shell')
}

createRoot(root).render(isBrowserBar ? (
  <BrowserBarApp />
) : (
  <ThemeProvider theme={foldersTheme}>
    <CssBaseline />
    <MainApp />
  </ThemeProvider>
))
