import { Worker } from 'node:worker_threads';
import { createClient } from 'redis';
import { boundedBody, boundedJSON } from './http.js';
import { message } from './i18n.js';

function render(png, model, cape) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./skin-render.js', import.meta.url), { workerData: { png, model, cape } });
    const timer = setTimeout(() => { void worker.terminate(); }, 5000);
    worker.once('message', bytes => resolve(Buffer.from(bytes)));
    worker.once('error', reject);
    worker.once('exit', code => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error('Skin renderer stopped'));
    });
  });
}

function textureHash(texture) {
  return /\/textures\/([a-f0-9]{64})$/u.exec(URL.parse(texture?.url)?.pathname ?? '')?.[1];
}

export function createSkins(config, log) {
  const redis = config.redisURL && createClient({
    url: config.redisURL, disableOfflineQueue: true, socket: { connectTimeout: 2000 },
  });
  if (redis) {
    redis.on('error', () => {});
    void redis.connect().catch(() => {});
  }
  const inFlight = new Map();

  async function request(path) {
    return fetch(config.yggdrasilURL + path, { redirect: 'error', signal: AbortSignal.timeout(4000) });
  }

  async function download(hash) {
    const texture = await request('/textures/' + hash);
    if (!texture.ok) {
      await texture.body?.cancel();
      if (texture.status === 404) return null;
      throw new Error('Texture unavailable');
    }
    return boundedBody(texture, 1024 * 1024);
  }

  async function generate(key, hash, model, capeHash) {
    if (redis?.isReady) {
      const cached = await redis.withCommandOptions({ timeout: 400 }).get(key).catch(() => null);
      if (cached) return Buffer.from(cached, 'base64');
    }
    const [skin, cape] = await Promise.all([download(hash), capeHash && download(capeHash).catch(() => undefined)]);
    if (skin === null) return null;
    const gif = await render(skin, model, cape);
    if (redis?.isReady && (!capeHash || cape)) {
      void redis.withCommandOptions({ timeout: 400 }).set(key, gif.toString('base64'), { EX: 86400 }).catch(() => {});
    }
    return gif;
  }

  return {
    async preview(profile) {
      let textures;
      try {
        const response = await request('/sessionserver/session/minecraft/profile/' + profile);
        if (response.status === 404 || response.status === 204) {
          await response.body?.cancel();
          return message('profileNotFound');
        }
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error('Profile unavailable');
        }
        const data = await boundedJSON(response, 32_768);
        if (!data || typeof data !== 'object' || Array.isArray(data)
          || (data.properties != null && !Array.isArray(data.properties))) throw new Error('Invalid Minecraft profile properties');
        const value = data.properties?.find(property => property?.name === 'textures')?.value;
        textures = value && JSON.parse(Buffer.from(value, 'base64').toString('utf8'))?.textures;
      } catch (error) {
        log.warn({ error_type: error.name }, 'Skin profile lookup failed');
        return message('skinProfileFailed');
      }
      const skin = textures?.SKIN;
      if (!skin) return message('noSkin');
      // Resolve only a texture ID from the profile; all downloads use the configured service.
      const hash = textureHash(skin);
      if (!hash) return message('invalidSkinURL');
      const hint = skin.metadata?.model;
      const model = hint === 'slim' || hint === 'default' ? hint : 'auto';
      const capeHash = textureHash(textures.CAPE);
      const key = `vicar:skin:v3:${hash}:${model}:${capeHash ?? 'none'}`;
      if (!inFlight.has(key)) inFlight.set(key, generate(key, hash, model, capeHash).finally(() => inFlight.delete(key)));
      try {
        const gif = await inFlight.get(key);
        if (gif === null) return message('missingSkin');
        return { gif };
      } catch (error) {
        log.warn({ error_type: error.name }, 'Skin preview generation failed');
        return message('previewFailed');
      }
    },
    close() { if (redis?.isOpen) redis.destroy(); },
  };
}
