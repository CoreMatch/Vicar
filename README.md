# Vicar

Vicar connects QQ groups to Armorial accounts and Minecraft. It provides account linking, rotating skin GIFs, opt-in chat relay, and service status commands.

[Commands and deployment](https://wiki.mcnb.dev/deploy/vicar) · [Vicar v1 specification](https://github.com/CoreMatch/MC-Contract/blob/main/docs/dev/Vicar/Vicar-v1-Draft.md) · [OpenAPI](https://github.com/CoreMatch/MC-Contract/blob/main/docs/api/openapi/vicar-v1.yaml)

## Run

Install Node.js 24 and run `npm ci`. To exercise both directions without QQ credentials, run `npm test`.

Run each role with its own configuration file. The example files bind to loopback for local testing. For cross-host calls, configure `host`, `tls.cert`, `tls.key` and the peer HTTPS URLs. Use `NODE_EXTRA_CA_CERTS` for a privately issued certificate if necessary.

```sh
npm start -- bridge config/vicar.example.json
npm start -- mc config/mc.example.json
npm start -- ha config/ha.example.json
```

Set the environment variables named in each role's configuration before starting it. Use four independent bearer credentials, one per role and direction. The bridge also needs the QQ app credentials and the allowlisted group's OpenID. Enable full group message reception and proactive messages in the QQ test group, then check `/readyz` on the bridge. In that group, `/mc status` and `/ha status` each return a single reply.

## Armorial WebUI SDK

Run `npm run sdk:pack` to create `vicar-sdk.tar.gz`. To build and upload the package, provide an Armorial service token with `ops.sdk.write` in `ARMORIAL_SDK_TOKEN` and run `npm run sdk:upload -- <Armorial Core base URL>`. See the [deployment guide](https://wiki.mcnb.dev/deploy/vicar) for the required routing and rollout order.

Licensed under [AGPL-3.0](LICENSE).
