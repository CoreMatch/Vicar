import { readFileSync } from 'node:fs';
import { destinationPattern } from './http.js';
import { defaultLocale, supportedLocale } from './i18n.js';

function locale(value = defaultLocale) {
  if (!supportedLocale(value)) throw new Error('Expected locale zh-CN or en');
  return value;
}

function required(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.trim() !== value) throw new Error(`Invalid ${label}`);
  return value;
}

function environment(name, label) {
  return required(process.env[required(name, `${label} environment variable`)], label);
}

function token(name) {
  const value = environment(name, 'bearer credential');
  if (value.length < 32 || !/^[A-Za-z0-9._~+/-]+=*$/u.test(value)) throw new Error('Expected a bearer credential of at least 32 safe characters');
  return value;
}

function url(value, localOnly = false) {
  const parsed = new URL(required(value, 'service URL'));
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  if ((localOnly && !loopback) || (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback))
    || parsed.username || parsed.password || parsed.hash || parsed.search) throw new Error('Invalid service URL');
  return parsed.href.replace(/\/$/u, '');
}

function port(value) {
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error('Invalid port');
  return value;
}

export function loadConfig(role, path) {
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  const tls = raw.tls ? { key: readFileSync(raw.tls.key), cert: readFileSync(raw.tls.cert) } : undefined;
  const host = raw.host ?? '127.0.0.1';
  if (!tls && !['127.0.0.1', '::1'].includes(host)) throw new Error('Configure TLS before exposing the private listener beyond loopback');
  const common = { role, database: required(raw.database, 'database path'), tls, host, port: port(raw.port) };
  if (role === 'bridge') {
    if (Object.keys(raw.services).some(name => name.startsWith('chat:'))) throw new Error('Reserved service name prefix');
    let accounts;
    if (raw.accounts) {
      const panelURL = url(raw.accounts.panelURL);
      if (!['/vicar', '/botbridge'].includes(new URL(panelURL).pathname)) throw new Error('Set the Armorial panel URL to /vicar');
      const redisURL = raw.accounts.redisURLEnv ? environment(raw.accounts.redisURLEnv, 'Redis URL') : undefined;
      if (redisURL && !['redis:', 'rediss:'].includes(new URL(redisURL).protocol)) throw new Error('Invalid Redis URL');
      const lookup = raw.accounts.profileLookup;
      const profileLookup = lookup && {
        clientId: environment(lookup.clientIdEnv, 'profile lookup client ID'),
        clientSecret: environment(lookup.clientSecretEnv, 'profile lookup client secret'),
      };
      accounts = { panelURL, redisURL, profileLookup, armorialURL: url(raw.accounts.armorialURL), yggdrasilURL: url(raw.accounts.yggdrasilURL) };
    }
    const services = Object.fromEntries(Object.entries(raw.services).map(([name, service]) => [name, {
      producerToken: token(service.producerTokenEnv), commandToken: token(service.commandTokenEnv),
      commandURL: url(service.commandURL), destinations: service.destinations,
    }]));
    const groups = Object.fromEntries(Object.entries(raw.groups).map(([name, group]) => {
      if (!destinationPattern.test(name)) throw new Error('Invalid destination alias');
      for (const [command, service] of Object.entries(group.routes)) {
        if (!['mc.status', 'ha.status'].includes(command) || !Object.hasOwn(services, service)
          || !services[service].destinations.includes(name)) throw new Error('Invalid command route');
      }
      if (group.chat !== undefined && typeof group.chat?.enabled !== 'boolean') throw new Error('Expected an explicit chat enabled flag');
      if (group.chat?.enabled && !accounts) throw new Error('Chat relay needs Armorial account binding');
      const chat = group.chat?.enabled ? { enabled: true, token: token(group.chat.tokenEnv) } : undefined;
      return [name, { routes: group.routes, externalId: environment(group.externalIdEnv, 'QQ group OpenID'), chat, locale: locale(group.locale) }];
    }));
    const ids = Object.values(groups).map(group => group.externalId);
    if (!ids.length || new Set(ids).size !== ids.length) throw new Error('Configure unique QQ groups');
    const secrets = Object.values(services).flatMap(service => {
      if (!Array.isArray(service.destinations) || service.destinations.some(name => !Object.hasOwn(groups, name))) throw new Error('Invalid producer destination');
      return [service.producerToken, service.commandToken];
    });
    for (const group of Object.values(groups)) if (group.chat) secrets.push(group.chat.token);
    if (!secrets.length || new Set(secrets).size !== secrets.length) throw new Error('Configure independent directional credentials');
    const source = new URL(required(raw.source, 'CloudEvent source')).href;
    const qq = { appId: environment(raw.qq.appIdEnv, 'QQ app ID'), appSecret: environment(raw.qq.appSecretEnv, 'QQ app secret') };
    return { ...common, qq, services, groups, source, accounts };
  }
  const destination = required(raw.destination, 'destination alias');
  if (!destinationPattern.test(destination)) throw new Error('Invalid destination alias');
  const commandToken = token(raw.commandTokenEnv);
  const producerToken = token(raw.producerTokenEnv);
  if (commandToken === producerToken) throw new Error('Configure independent directional credentials');
  const target = role === 'mc' ? { host: required(raw.target.host, 'Minecraft host'), port: port(raw.target.port) }
    : Object.fromEntries(['armorial', 'profile', 'join', 'skins', 'compat'].map(name => [name, url(raw.targets[name], true)]));
  return { ...common, target, commandToken, producerToken, destination, locale: locale(raw.locale), bridgeURL: url(raw.bridgeURL) };
}
