# Apifox Fast

让官方 `apifox` CLI 更快：批量导出快照、进程内批量校验、按依赖分层并发写入，以及在 Windows 上绕开 TUN / Fake-IP 虚拟网关的直连代理。

本插件不新增 Apifox 能力，只是让同样的读写更快、更安全。不依赖任何具体项目。

## 解决什么问题

| 痛点 | 做法 |
| --- | --- |
| 逐条 `endpoint get` / `schema get` 很慢 | 一次 `export` 拿全量或指定接口，并给出每项的 `contractDigest` |
| 每次 `cli-schema validate` 都冷启动 21MB 的 CLI | 按 CLI 版本缓存 schema，进程内 Ajv 批量校验 |
| 写入串行、写前写后重复读 | 依赖分层并发写入，写前基线一次比对，写后一次批量回读 |
| FlClash 等 TUN 代理下偶发 21.5 秒超时 | 绑定物理网卡并用 DoH 解析的本地直连代理（Windows，无需管理员） |

## 安装

需要 Node 18+ 和已登录的 `apifox` CLI（`apifox auth login`）。Windows 直连加速还需要安装 Go（首次自动编译，没有 Go 则自动退回普通网络）。

插件由 [Langji AI Marketplace](https://github.com/langji3/langji-ai-marketplace) 分发。

- Codex：在插件页面添加 GitHub 市场 `langji3/langji-ai-marketplace`，找到 **Apifox Fast** 并安装。
- Claude Code：运行 `/plugin marketplace add langji3/langji-ai-marketplace`，再运行 `/plugin install apifox-fast@langji-ai-marketplace`。

如果已取得源码，也可以从插件目录直接运行脚本：

```powershell
node skills/apifox-fast/scripts/apifox-batch.mjs probe
```

## 常用命令

```powershell
$b = "skills/apifox-fast/scripts/apifox-batch.mjs"
node $b probe
node $b snapshot --project <id> --index tmp/index.json
node $b validate --manifest tmp/manifest.json
node $b apply --manifest tmp/manifest.json --dry-run
node $b apply --manifest tmp/manifest.json --concurrency 5 --record tmp/record.json
```

清单格式见 [manifest.md](skills/apifox-fast/references/manifest.md)，使用约定见 [SKILL.md](skills/apifox-fast/SKILL.md)。

## 安全

- 不读取、不打印、不保存 Apifox 令牌
- 写入必须先由用户授权具体的项目、分支和操作清单
- 写操作不自动重试；超时记为 `unknown`
- 不删除、不合并分支、不覆盖导入，除非另行明确授权

## 缓存位置

`~/.apifox/batch-cache/`：编译好的 `direct-proxy-*.exe`、Node 编译缓存、按 CLI 版本分的 schema 缓存。可随时删除，下次自动重建。

## 许可

Apache-2.0
