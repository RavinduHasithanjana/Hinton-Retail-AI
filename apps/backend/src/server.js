import { pathToFileURL } from 'node:url';
import { createApp } from './app.js';
import { getConfig } from './config/env.js';
import { createLogger } from './config/logger.js';
import { getPool, closePool } from './database/pool.js';

const config = getConfig();
const logger = createLogger();
const app = createApp();

/** Only boot a listener when executed directly (node src/server.js). */
const isMain = process.argv[1] ? import.meta.url === pathToFileURL(process.argv[1]).href : false;

if (isMain) {
  const server = app.listen(config.PORT, () => {
    logger.info(
      { port: config.PORT, prefix: config.API_PREFIX, env: config.NODE_ENV },
      'Hinton backend listening',
    );
  });

  async function shutdown(signal) {
    logger.info({ signal }, 'shutting down');
    server.close(async () => {
      await closePool();
      process.exit(0);
    });
    // Force-exit if connections refuse to drain.
    setTimeout(() => process.exit(1), 10_000).unref();
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  // Fail fast if the database is unreachable at boot (still serves /health).
  getPool()
    .query('SELECT 1')
    .then(() => logger.info('database connection verified'))
    .catch((err) => logger.error({ err }, 'DATABASE UNREACHABLE at startup'));
}

export default app;
