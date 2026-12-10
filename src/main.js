import { loadConfig } from './config.js';
import { createBridge } from './bridge.js';
import { createQQAdapter } from './qq.js';
import { createIntegration } from './integration.js';
import { haChecks, minecraftChecks } from './probes.js';

const [role, path] = process.argv.slice(2);
let app;
try {
  if (!['bridge', 'mc', 'ha'].includes(role) || !path) throw new Error('Usage: npm start -- <bridge|mc|ha> <config.json>');
  const config = loadConfig(role, path);
  const adapter = role === 'bridge' ? createQQAdapter(config.qq, state => app?.log.info({ state }, 'QQ connection')) : undefined;
  const options = { config, logger: true };
  app = adapter ? createBridge({ ...options, adapter })
    : createIntegration({ ...options, checks: role === 'mc' ? minecraftChecks(config.target) : haChecks(config.target) });
  await app.listen({ port: config.port, host: config.host });
  const shutdown = () => { app.close().catch(() => { process.exitCode = 1; }); };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  adapter?.start().catch(error => {
    app.log.error({ error_type: error.name }, 'QQ startup failed');
    process.exitCode = 1;
    shutdown();
  });
} catch (error) {
  console.error(error.message);
  await app?.close();
  process.exitCode = 1;
}
