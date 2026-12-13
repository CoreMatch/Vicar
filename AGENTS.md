# Vicar 工作规则

- 此仓维护共享的 `bridge/`、`bridgeapi/`、`monitor/` 和跨仓发布脚本。各服务和适配器位于独立仓库，入口见 [README](README.md)。
- 公共接口以 [MC-Contract 的 OpenAPI](https://github.com/CoreMatch/MC-Contract/blob/main/docs/api/openapi/vicar-v1.yaml)为准，设计背景见 [Vicar v1 规范](https://github.com/CoreMatch/MC-Contract/blob/main/docs/dev/Vicar/Vicar-v1-Draft.md)。涉及公共接口时先读 MC-Contract 的规则，并核查受影响的调用方和适配器。会破坏兼容性的改动须先取得 owner 确认。
- 公共库测试用 `go test -race ./...`，准备 Go 和 C 编译器。跨仓集成构建按 README 使用 [build-local-candidate.sh](scripts/build-local-candidate.sh)，把 Armorial 和 MC 的实际检出路径作为参数传入。
- [deploy-production.sh](scripts/deploy-production.sh)的 `--check` 会连接生产。正式发布从脚本指定的上游分支选取版本，发布前核对对应提交。生产模式与范围以脚本和 SP 工作区规则为准。

## 适配器

- 适用于 QQ、Discord 和 Telegram。先读各仓 README 和 `config/vicar.example.json`。核对该仓 `go.mod` 固定的 Vicar 与 Vicar-Armorial 版本。共同的桥接行为在公共库处理，平台事件、消息格式和投递差异在对应适配器处理。
- 在适配器仓运行 `go test -race ./...` 并按 README 构建 `cmd/vicar-*`。跨仓候选使用公共库的本地构建脚本，提交前检查依赖配置是否包含本机路径。
