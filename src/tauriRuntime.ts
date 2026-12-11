/**
 * Tauri 运行时探测：判定当前页面是否由 Tauri 桌面外壳托管。
 *
 * 开发期浏览器（Vite 开发服务器）没有 `__TAURI_INTERNALS__`，
 * 受控适配文件据此跳过桌面能力调用，改用开发期隔离桥接。
 */
export function isTauriRuntime(): boolean {
  if (typeof window === 'undefined') return false
  return typeof (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ === 'object'
}
