> 归属：[仓库总入口](../README.md)

# launch：启动配置

让同一个 App 在一台机器上同时跑多份、互不干扰。

## 文件

- `launch.example.json`：示例，进 git。花括号里的是占位，开分支时由 eucli-cf 替换成这个分支的值。
- `launch.local.json`：真正生效的那份，不进 git。开分支时自动生成；手工使用时把示例复制过来，把占位换成实际的值。

## 配置项

| 项 | 作用 | 不写时 |
|---|---|---|
| `instance` | 实例名，追加到程序标识后，单实例锁按它区分 | 用默认标识 |
| `dataDir` | 实例根目录（绝对路径），其下放 `data`（应用数据）与 `webview2`（内嵌浏览器内核数据） | 程序本体旁边 |
| `devServerPort` | 开发时前端开发服务器的端口 | 1440 |

三项都可省略；整个文件不存在时，App 按默认方式启动。

## 生效路径

- `pnpm run build:resources`（开发启动与开发构建都会执行）把 `launch.local.json` 复制到开发程序本体旁边；本地没有这份文件时，同时清掉本体旁边残留的旧副本。
- App 启动时只读本体旁边的这一份，与从哪里启动无关。
- `pnpm run dev`（vite 配置）与 `pnpm run tauri:dev` 都按 `devServerPort` 对齐前端开发服务器端口。
- 正式发版包从不包含这份文件。

## 隔离验收托管（eucli-inst）

`eucli-inst.toml` 与 `eucli-inst-desktop.toml` 把应用放进 eucli-inst 租约：命名端口由租约统一分配，`data`、`temp`、`logs`、`user_data`、`evidence` 全部落在租约隔离目录，进程树由 Windows Job Object 托管并在退出后清零。

| 清单 | 用途 | 验收原子 |
|---|---|---|
| `eucli-inst.toml` | 轻量快检档：真实 Go 侧车 + Vite 开发服务器 + 开发期收藏桥接 | [`verify-ui-light`](../.dev-tools/general-verification-tools/verify-ui-light/README.md) |
| `eucli-inst-desktop.toml` | 完整静默实机档：复制应用包并以隐藏动作启动真实桌面客户端 | [`verify-desktop-silent`](../.dev-tools/general-verification-tools/verify-desktop-silent/README.md) |

清单模板变量由 eucli-inst 渲染，拼错或未声明会直接报错：

- `{{port.<名称>}}`：租约分配的命名端口；
- `{{dir.root|data|temp|logs|user_data|evidence}}`：租约隔离目录；
- `{{instance}}`：本次租约实例名；
- `{{var.backend_exe}}`、`{{var.app_dir}}`：由验收脚本经 `--var` 传入的侧车或应用包路径。

两份清单都声明 `[protect] git_clean = true`：启动前后的受保护目录与 Git 工作区状态必须保持一致，越权改写会以退出码 6 失败，差异写入证据目录。

<!-- edm-dep: launch/launch.example.json @ ac25fc38bc7d -->
