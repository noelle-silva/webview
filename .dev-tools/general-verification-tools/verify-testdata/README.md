> 归属：[长期验证原子](../README.md)

# verify-testdata：测试数据生成器真机端到端验收

把 `eucli-testdata` 生成的数据灌入 `eucli-inst` 命名租约，拉起真实编译的 `webview-backend.exe` 与 Vite 开发收藏桥接，经真实 WebSocket IPC 与开发桥接 HTTP 接口逐项核验收藏、设置与 PNG 素材；再用冻结异常样本对真实侧车与开发桥接做反证，最后验证 `clean` 的安全回收与源码零污染。

## 前置条件

- Node 22+（使用原生全局 `WebSocket`）；
- Go 工具链可执行 `go -C backend-go build`；
- `eucli-inst-server` 正在运行，`eucli-inst` 已在 PATH 中；
- 仓库依赖已安装（`dev-web` 托管需要 `node_modules/vite`）；
- 工作树必须完全干净：清单声明了 `[protect] git_clean = true`。

## 运行方式

在仓库根执行：

```text
node .dev-tools/general-verification-tools/verify-testdata/run.mjs
```

全部检查通过时退出码为 `0`，逐项打印 `PASS` 与最终汇总；任一失败以 `1` 退出并打印失败原因。

## 场景 A：命名租约 + 真实侧车 IPC + 开发收藏桥接

1. 现场编译最新 `backend-go` 侧车到系统临时目录（`os.tmpdir()` 下独立目录，结束时彻底清理）。
2. 以唯一命名租约申请 `eucli-inst` 隔离目录，向 `dirs.data` 写入两批测试数据：
   - `--preset showcase`；
   - `--append --topics custom-inject --custom-json` 注入 `settings.message = "verified-ok"` 与自定义分组 / 条目。
3. 开发收藏桥接的真实存储文件是 `scripts/lib/dev-collections-bridge.mjs` 约定的 `dev-collections-workspace.json`；其文档结构与 Rust `CollectionsDoc` 完全一致，因此把生成的 `collections.json` 按桥接存储契约落一份副本，保证桥接读取到真实生成内容。
4. 通过 `eucli-inst up` 拉起 `dev-web` 轻量托管实例，读取 `http://127.0.0.1:<port.web>/__webview_dev_endpoint` 取得侧车 WebSocket 地址、会话令牌与 `dataDir`。
5. 按 `backend-go/main.go` 的真实帧协议逐项断言：
   - `reference.health`：`ok === true`，且 `dataDir` 与租约隔离目录一致；
   - `reference.settings.get`：`schemaVersion` / `dataVersion` 与生成器解析的 Go 契约一致，`message === "verified-ok"`；
   - `POST /__webview_dev_collections` 的 `collections.workspace.get`：收藏版本与 Rust 契约一致，showcase 分组 / 条目与 custom-inject 分组 / 条目齐全，`uiState.groupId` 有效，壁纸预设与 `activeId` 自洽；
   - `assets/` 下壁纸与图片图标全部存在且 PNG 文件头合法。
6. `eucli-inst down` 后断言 `protectReport.clean === true`，释放租约后断言 `eucli-inst ls --json` 不含本次租约。

## 场景 B：冻结异常样本反证与 `clean` 回收

1. 在系统临时目录运行 `eucli-testdata generate --topics corrupt-and-legacy --json`。
2. `future-collections`：真实开发收藏桥接加载时必须显式拒绝高版本数据（`dataVersion = 999`）。
3. `corrupt-collections`：真实开发收藏桥接加载时必须显式报告 JSON 不可用。
4. `legacy-bookmarks`：按 `migration.rs` 语义核验 3 条旧书签中 2 条可迁移、1 条非法网址被跳过。
5. `corrupt-settings`：以 `FW_APP_DATA_DIR=<tmp>/corrupt-settings` 启动真实侧车，`reference.health` 正常后 `reference.settings.get` 必须显式返回 JSON 解析错误，且 `settings.json` 的原损坏字节未被静默覆盖。
6. 执行 `eucli-testdata clean --out <tmp> --json`，断言 `ok: true`、`removed: true` 且目录彻底消失；再对普通目录执行 `clean`，断言非零退出且原文件完好。

## 收尾与零污染

- 命名租约在 `finally` 中保证 `down` 与 `lease release`，即使中途失败也不残留实例；
- 临时侧车与临时样本目录全部落在 `os.tmpdir()`，`finally` 中递归删除；
- 运行前后比对 `git status --porcelain=v1 --untracked-files=all`，断言源码工作区零变化。

## 单测

```text
node --test ".dev-tools/eucli-testdata/tests/**/*.test.mjs" ".dev-tools/general-verification-tools/verify-testdata/**/*.test.mjs"
```

`run.test.mjs` 覆盖 `run.mjs` 导出的输出解析与载荷断言纯函数：JSON 解析、健康 / 设置 / 收藏工作区载荷、PNG 资产文件头与旧版书签迁移语义。
