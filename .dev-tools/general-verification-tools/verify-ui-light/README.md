> 归属：[长期验证原子](../README.md)

# verify-ui-light：轻量快检档界面验收

以 `launch/eucli-inst.toml` 为唯一运行清单，在 eucli-inst 租约内拉起真实 Go 侧车与 Vite 开发服务器，再用无头 `playwright-cli` 驱动真实页面完成核心交互与持久化回环。

## 用法

```text
node .dev-tools/general-verification-tools/verify-ui-light/run.mjs [--backend-exe <path>]
```

- 未传 `--backend-exe` 时，在 `os.tmpdir()` 现场执行 `go -C backend-go build` 编译最新侧车，并在 `finally` 清理；
- 外层经 `eucli-inst run --manifest launch/eucli-inst.toml --var backend_exe=... -- node <本脚本> --inner` 托管；
- 内层（`--inner`）由 eucli-inst 注入 `EUCLI_INST_*` 环境变量，在 `EUCLI_INST_EVIDENCE_DIR` 内工作；
- 需要干净的 Git 工作树：清单声明了 `[protect] git_clean = true`。

## 验收项

1. `GET /__webview_dev_endpoint` 返回 200、`Cache-Control: no-store`、`ws://127.0.0.1:` 地址、非空令牌，且 `dataDir` 与 `EUCLI_INST_DATA_DIR` 同址；
2. 直接经本机 WebSocket 向 `webview-backend.exe` 发送 `reference.health`，断言鉴权通过且数据目录一致；
3. 无头 `playwright-cli` 以 1280×800 打开页面，安装 `error` / `unhandledrejection` 监听；
4. `MainTopbar` 就绪，收藏页面进入 `ready`，无加载失败提示；
5. 创建分组 `烟测分组-01`，添加网址收藏 `示例站点`（`https://example.com`），断言桌面网格渲染；
6. 刷新页面后两组数据仍在，证明租约隔离目录持久化生效；
7. `console error` 与未捕获异常均为 0，保存 `ui-light-verified.png`（> 1KB）与 `verify-ui-light.report.json`。

外层结束后核验 `protect: clean`、`eucli-inst ls --json` 中本次租约已回收，以及截图与报告文件。所有等待均为条件轮询，不使用盲目休眠。
