> 归属：[长期验证原子](../README.md)

# verify-desktop-silent：完整静默实机档验收

以 `launch/eucli-inst-desktop.toml` 为唯一运行清单，在租约临时目录组装独立桌面副本，注入合法 `launch.local.json`，以 `--fw-launched --fw-action hide` 静默启动真实 Tauri 客户端，并接入 WebView2 远程调试端口完成全栈验收。

## 用法

```text
node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs [--app-dir <dir>] [--build-if-missing]
```

- 未传 `--app-dir` 时依次探测 `dist-app/v5-windows/package`、`dist-app/v5-windows-dev/package`；
- 均缺失且传入 `--build-if-missing` 时执行 `pnpm run build:app:dev`；
- 外层经 `eucli-inst run --manifest launch/eucli-inst-desktop.toml --var app_dir=... -- node <本脚本> --inner` 托管；
- 需要干净的 Git 工作树：清单声明了 `[protect] git_clean = true`。

## 前提应用包

应用包目录必须包含 `webview.exe`（以及 `webview-backend.exe` 与前端静态资源）。`scripts/launch-desktop-silent.mjs` 只复制源目录到 `<tempDir>/app`，源目录始终保持原样；`launch.local.json` 由 `JSON.stringify` 直接写出，避免 Windows 路径转义破坏。

## 验收项

1. `/json/version` 与 `/json/list` 出现应用页面目标（`http://tauri.localhost` 或 `http://127.0.0.1`）；
2. PowerShell + `user32.dll` 枚举运行中的 `webview.exe` 顶层窗口：可见应用窗口数为 0，`Tauri Window` 不可见，`MainWindowHandle` 为 0 或仅指向 `Tao Thread Event Target` / `IME` / `MSCTFIME UI` 基础设施窗口；
3. `msedgewebview2.exe` 进程命令行指向本次租约 `EUCLI_INST_DATA_DIR`；
4. 优先 `playwright-cli attach --cdp` 接入真机 WebView2，失败时自动回退 `chrome-devtools`，结束后释放连接；
5. `window.__TAURI_INTERNALS__` 为对象，`MainTopbar` 与收藏页面进入 `ready`，`console error` 与未捕获异常均为 0；
6. 保存 `desktop-silent-verified.png` 与 `verify-desktop-silent.report.json`。

外层结束后硬核验：`protect: clean`；路径位于 `<leaseTempDir>\app\` 或命令行含 `<leaseDataDir>` 的残留进程数为 0；`127.0.0.1:<cdpPort>` 已关闭不可建连；`eucli-inst ls --json` 中本次租约已回收。
