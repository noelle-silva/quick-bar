# cf-adapter（quick-bar 契约 3 适配器）

基于 v5 Tauri 桌面应用统一契约 3 模板：提供依赖缓存隔离、正式产物构建与清理、隐藏式隔离实例启停与全量回归测试。

## 子命令一览

| 子命令 | 调用方 | 说明 |
|---|---|---|
| `deps` / `build` / `start` / `health` / `stop` / `seed` / `test` | `eucli-cf`（契约 3） | 原有契约命令，stdout 固定输出 `{"status":"ok"}` 回执 |
| `package` | `eucli-run` → `run-ephemeral.mjs` | 在临时分支内执行真实 Release 编译并打原始 ZIP，stdout 只输出单行产物清单 JSON |

## `package`：临时分支隔离打包

`node .dev-tools/cf-adapter/index.mjs package` 由 `eucli-cf exec` 注入环境变量后在**临时分支工作树**内运行：

1. 复用共享依赖仓确认 `node_modules` 就绪（`EUCLI_CF_DEPS_STORE` / `EUCLI_CF_DEPS_DIR`）。
2. 使用**真实 Release 参数**（`fastVerify: false`，无任何 `CARGO_PROFILE_RELEASE_*` 降级）编译：
   - `npm run build:ui`；
   - `cargo build --release --manifest-path src-tauri/Cargo.toml`。
   全部产物落到**本分支自己的** `EUCLI_CF_BUILD_DIR`（`release-cargo-target/`），与 `verify` 的快速档位彻底隔离。
3. 复用仓内 v5 打包库装配 `release-stage/package/`、写出运行时 `fw-app.json`、校验 exe 元数据，并打包出 `release-out/<appId>-<version>-windows.zip`。
4. `finally` 中清理工作树中间产物并还原行尾，确保工作树零残留。

stdout 契约（面向 `eucli-run`，**不包 `{ status: 'ok', data: ... }`**）：

```json
{"appId":"quick-bar","version":"0.1.4","zipName":"quick-bar-0.1.4-windows.zip","zipPath":"<绝对路径>","sha256":"<64位小写hex>","sizeBytes":12345,"stageDir":"<绝对路径>"}
```

失败时错误写 `stderr` 并退出码 `1`。

## `run-ephemeral.mjs`：`eucli-run.json` 的隔离调度胶水

只依赖 Node 内置模块，不写任何磁盘文件。三个子命令：

| 子命令 | 行为 |
|---|---|
| `package` | 开临时分支 `000-ephemeral/pkg-<ts>-<pid>` → `eucli-cf exec --branch <branch> -- node .dev-tools/cf-adapter/index.mjs package` → 成功时**保留分支**并把 `branch` 合并进单行 JSON 输出；失败时立即退役该分支并退出码 `1` |
| `package-cleanup [branch]` | 传入分支时校验前缀为 `000-ephemeral/pkg-` 后退役；未传时扫描 `eucli-cf status` 中全部 `000-ephemeral/pkg-` 分支逐一退役；输出 `{"status":"ok","retired":[...]}` |
| `test` | 开临时分支 `000-ephemeral/test-<ts>-<pid>` → `eucli-cf exec --branch <branch> -- npm run test`（实时透传）→ **无条件**退役该分支并按测试退出码退出 |

`eucli-run.json` 中的 `package` 动作声明了产物字段映射（`zipPath` / `zipName` / `sha256` / `branch`），`fw-release-protocol publish --app quick-bar --build` 据此封装商店包，发布结束后自动调用 `package-cleanup <branch>` 收尾。

典型手动链路：

```text
eucli-run run quick-bar package            # 输出含 branch 的产物清单
eucli-run run quick-bar package-cleanup -- <branch>   # 按分支收尾退役
```

Windows 下 `eucli-cf` 只有 `.cmd` shim，`run-ephemeral.mjs` 统一通过 `cmd.exe /d /s /c` 调用，避免 `ENOENT`。
