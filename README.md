# Vicar

This Go module provides the bot bridge and shared service monitor. The runnable components live in their own repositories.

| Repository | Component |
| --- | --- |
| [Vicar-QQ](https://github.com/CoreMatch/Vicar-QQ) | QQ adapter and Go bridge executable |
| [Vicar-MC](https://github.com/CoreMatch/Vicar-MC) | Go Minecraft status service and Java Velocity plugin |
| [Vicar-Armorial](https://github.com/CoreMatch/Vicar-Armorial) | Go HA status service, account linking, community features and Armorial WebUI SDK |

Run the shared Go tests with Go 1.26 and a C compiler.

```sh
go test -race ./...
```

Check the production release environment from this repository.

```sh
./scripts/deploy-production.sh --check
```

[Usage and deployment](https://wiki.mcnb.dev/deploy/vicar) · [Vicar v1 specification](https://github.com/CoreMatch/MC-Contract/blob/main/docs/dev/Vicar/Vicar-v1-Draft.md) · [OpenAPI](https://github.com/CoreMatch/MC-Contract/blob/main/docs/api/openapi/vicar-v1.yaml)

Licensed under [AGPL-3.0](LICENSE).
