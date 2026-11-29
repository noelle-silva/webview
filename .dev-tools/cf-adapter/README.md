# cf-adapter（webview 契约 3 适配器）

基于 v5 Tauri 桌面应用统一契约 3 模板：提供依赖缓存隔离、正式产物构建与清理、隐藏式隔离实例启停与全量回归测试。

## 子命令一览

在 `EUCLI_CF_*` 运行环境内调用 `node .dev-tools/cf-adapter/index.mjs <子命令>`：

| 子命令 | 作用 | stdout 契约 |
|---|---|---|
| `deps` | 按锁文件准备 npm / Go / Rust 依赖共享缓存 | `{"status":"ok"}` |
| `build` | 正式构建并把成品装配到 `EUCLI_CF_BUILD_DIR` | `{"status":"ok","data":{...}}` |
| `start` / `health` / `stop` | 隐藏式隔离实例启停与探活 | `{"status":"ok",...}` |
| `seed` | 无常驻数据，返回不适用 | `{"status":"not-applicable"}` |
| `test` | 版本一致性、类型检查、单元测试与全量回归 | `{"status":"ok"}` |
| `package` | **真实 Release 编译并打出原始 ZIP** | 见下方「package 输出契约」 |

### `package` 输出契约

`package` 面向 `eucli-run`，**不包 `{ status: 'ok', data }` 信封**：成功时 stdout 仅写一行紧凑 JSON（所有日志走 stderr），失败时错误写 stderr 并以退出码 `1` 结束。

```json
{"appId":"webview","version":"<x.y.z>","zipName":"<zip>","zipPath":"<绝对路径>","sha256":"<64位小写hex>","sizeBytes":12345,"stageDir":"<绝对路径>"}
```

构建产物全部落在当前分支自己的 `EUCLI_CF_BUILD_DIR` 内（`release-cargo-target/`、`release-stage/package/`、`release-out/`），与 `verify` 的快速档位彻底隔离；`finally` 中统一清理工作树中间产物并恢复行尾差异。

## run-ephemeral.mjs（eucli-run 隔离调度）

面向仓库根 `eucli-run.json` 的极薄调度脚本，仅使用 Node 内置模块，不依赖 `node_modules`，不写任何磁盘文件。它通过 `eucli-cf` 开出 `000-ephemeral/` 前缀的临时分支，在临时分支工作树内完成构建或测试，再把结果交回调用方。

```text
node .dev-tools/cf-adapter/run-ephemeral.mjs package
node .dev-tools/cf-adapter/run-ephemeral.mjs package-cleanup [branch]
node .dev-tools/cf-adapter/run-ephemeral.mjs test
```

### `package`

1. 以 `000-ephemeral/pkg-<ts36>-<pid>` 开出临时分支并等待依赖就绪；
2. 在临时分支内执行 `node .dev-tools/cf-adapter/index.mjs package`（stderr 实时转发、stdout 缓冲）；
3. 成功时**保留**临时分支，把 `branch` 字段合并进结果并单行输出到 stdout；
4. 任一步失败时立刻退役临时分支，错误写 stderr 并以退出码 `1` 结束。

### `package-cleanup [branch]`

发布流程收尾动作，无论成功失败都会由上层调用：

- 传入 `branch`：校验其以 `000-ephemeral/pkg-` 开头后退役该分支（防止误退役普通开发分支）；
- 不传参数：从 `eucli-cf status` 找出所有 `000-ephemeral/pkg-` 分支逐一退役；
- 成功时 stdout 输出单行 `{"status":"ok","retired":[...]}`。

### `test`

开出 `000-ephemeral/test-<ts36>-<pid>` 临时分支并在其中执行 `npm run test`（stdout/stderr 实时透传），`finally` 中无条件退役该分支，按测试退出码退出。
