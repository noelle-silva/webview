> 归属：[文档总索引](README.md)

# 开发、构建与测试

本应用采用 Tauri v2（Rust）+ React/Vite（pnpm）+ Go sidecar 架构。完整脚本清单以 `package.json` 为准，应用声明以 `fw-app.json` 为准。

如需自定义输出目录或多实例并行调试，先看 [dev/README.md](../dev/README.md) 与 [launch/README.md](../launch/README.md)。

## 常用开发与构建入口

```powershell
pnpm run tauri:dev           # 开发启动（前端端口按 launch/launch.local.json 对齐）
pnpm run build:backend       # 编译 Go sidecar
pnpm run build:ui            # backend + vite + resources
pnpm run build:app:dev       # 装配开发态程序目录
pnpm run build:app           # 装配正式态程序目录
pnpm run apps:version:check  # 校验版本号一致性
```

## 自动化验证

在仓库根通过统一的 `eucli-run` 动作入口执行验证：

| 命令 | 用途 |
| --- | --- |
| `eucli-run run webview verify-fast` | 快速闭环：静态检查 + 属性单测 + 轻量界面验收 |
| `eucli-run run webview verify-all` | 整仓全量验收：静态 + 全部单测 + 界面快检 + 测试数据真机 + 桌面静默实机 |
| `eucli-run run webview testdata-list` | 查看测试数据生成器预设与主题清单 |

底层 `atom-*` 原子与上层 `verify-*` 自由叠层封装的真实契约以 `eucli-run.json` 为准；各原子职责、参数与测试数据生成器的完整用法见：

- [开发工具入口](../.dev-tools/README.md)
- [长期验证原子](../.dev-tools/general-verification-tools/README.md)
- [测试数据生成器](../.dev-tools/eucli-testdata/README.md)

<!-- edm-dep: package.json @ 1cbc67543402 -->
<!-- edm-dep: fw-app.json @ 9cf09f299151 -->
<!-- edm-dep: eucli-run.json @ e48d4a3c5dbc -->
