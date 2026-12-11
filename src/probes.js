import minecraft from 'minecraft-protocol';
import { boundedJSON } from './http.js';

export function minecraftChecks({ host, port }) {
  return [{ id: 'mc.health', interval: 30_000, async probe() {
    const result = await minecraft.ping({ host, port, closeTimeout: 2200, noPongTimeout: 250 });
    const online = result.players?.online;
    return { ok: true, ...(Number.isSafeInteger(online) && online >= 0 ? { online } : {}) };
  } }];
}

export const haCapabilities = [
  ['armorial', 'Armorial 进程'], ['profile', '游戏档案查询'], ['join', '进服查询'],
  ['skins', '皮肤库'], ['compat', '皮肤兼容接口'],
];

const smoke = {
  profile: ['/sessionserver/session/minecraft/profile/00000000-0000-0000-0000-000000000000', 404,
    body => body?.error === 'ProfileNotFoundException'],
  join: ['/sessionserver/session/minecraft/hasJoined?username=ha_smoke_probe_zz9999&server=ha-smoke', 204],
  skins: ['/texture/listpreview', 200, body => body?.success === true && (Array.isArray(body.data) || Array.isArray(body.data?.items))],
  compat: ['/ha_smoke_probe_zz9999.json', 404, body => body?.error === 'user not found'],
};

function check(id, base, path, status, interval, verify) {
  return { id, interval, async probe() {
    const result = await fetch(new URL(path, base), { redirect: 'error', signal: AbortSignal.timeout(3500) });
    if (verify && result.status === status) return { ok: verify(await boundedJSON(result, 512_000)) };
    await result.body?.cancel();
    return { ok: result.status === status };
  } };
}

export function haChecks(targets) {
  return haCapabilities.flatMap(([id]) => {
    const bare = id === 'join' || id === 'compat';
    const liveness = check(`${id}.health`, targets[id], '/health', 200, 30_000,
      body => bare ? body?.status === 'ok' : body?.success === true && body.data?.status === 'ok');
    const definition = smoke[id];
    if (!definition) return [liveness];
    const [path, status, verify] = definition;
    return [liveness, check(`${id}.smoke`, targets[id], path, status, 60_000, verify)];
  });
}
