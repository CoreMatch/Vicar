# Vicar

This Go module provides the bot bridge and shared service monitor. The runnable components live in their own repositories.

| Repository | Component |
| --- | --- |
| [Vicar-QQ](https://github.com/CoreMatch/Vicar-QQ) | QQ adapter and Go bridge executable |
| [Vicar-Discord](https://github.com/CoreMatch/Vicar-Discord) | Discord adapter and Go bridge executable |
| [Vicar-Telegram](https://github.com/CoreMatch/Vicar-Telegram) | Telegram adapter and Go bridge executable |
| [Vicar-MC](https://github.com/CoreMatch/Vicar-MC) | Go Minecraft status service and Java Velocity plugin |
| [Vicar-Armorial](https://github.com/CoreMatch/Vicar-Armorial) | Go HA status service, shared community and Portal Chat features, and Armorial WebUI SDK |

Run the shared Go tests with Go 1.26 and a C compiler.

```sh
go test -race ./...
```

Build a local Linux amd64 candidate from the six checkouts using cached Go dependencies. The QQ, Discord, and Telegram checkouts sit beside this repository. Pass the Armorial and Minecraft checkout paths explicitly.

```sh
./scripts/build-local-candidate.sh /tmp/vicar-candidate ../Vicar-Armorial ../Vicar-MC
(cd /tmp/vicar-candidate && sha256sum --check SHA256SUMS)
```

The new directory contains the five service binaries, example configs, the WebUI SDK archive, and the checkout provenance for the build.

Check the production release environment from this repository.

```sh
./scripts/deploy-production.sh --check
```

[Usage and deployment](https://wiki.mcnb.dev/deploy/vicar) · [Vicar v1 specification](https://github.com/CoreMatch/MC-Contract/blob/main/docs/dev/Vicar/Vicar-v1-Draft.md) · [OpenAPI](https://github.com/CoreMatch/MC-Contract/blob/main/docs/api/openapi/vicar-v1.yaml)

Licensed under [AGPL-3.0](LICENSE).
