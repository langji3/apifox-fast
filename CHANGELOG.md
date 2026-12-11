# Changelog

## [0.1.0]

- 首个版本：`probe`、`snapshot`、`validate`、`apply`、`proxy` 五个命令
- Windows 物理网卡直连代理（`IP_UNICAST_IF` + DoH），绕开 TUN / Fake-IP
- 按 CLI 版本缓存 `cli-schema`，进程内批量校验
- 依赖分层并发写入，写前基线比对，写后批量回读
