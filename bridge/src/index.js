import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { TokenStore } from './tokenStore.js';
import { TeslaClient } from './teslaClient.js';
import { VehicleManager } from './vehicleManager.js';
import { createBridgeServer } from './server.js';
import { startSsdpServer } from './ssdp.js';

async function main() {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  const tokenStore = new TokenStore(config.tokensFile);
  const teslaClient = new TeslaClient(config, tokenStore, { logger });
  const vehicleManager = new VehicleManager({
    teslaClient,
    cacheTtlMs: config.cacheTtlMs,
    postCommandPollMs: config.postCommandPollMs,
    wakeTimeoutMs: config.wakeTimeoutMs,
    logger
  });

  const httpServer = createBridgeServer({ config, vehicleManager, teslaClient, logger });

  await new Promise((resolve) => {
    httpServer.listen(config.bridgePort, config.bridgeHost, () => {
      logger.info(`HTTP bridge listening on http://${config.bridgeHost}:${config.bridgePort} (advertise ${config.bridgeAdvertiseHost}:${config.bridgePort})`);
      resolve();
    });
  });

  let ssdpHandle = null;
  if (config.ssdpEnabled) {
    try {
      ssdpHandle = await startSsdpServer({
        advertiseHost: config.bridgeAdvertiseHost,
        bridgePort: config.bridgePort,
        logger
      });
    } catch (err) {
      logger.warn('SSDP failed to start; SmartThings fallback IP will be used', { error: err.message });
    }
  }

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info(`Received ${signal}, shutting down cleanly...`);
    vehicleManager.dispose();
    if (ssdpHandle) {
      await ssdpHandle.close();
    }
    await new Promise((resolve) => httpServer.close(() => resolve()));
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('Fatal bridge startup error:', err);
  process.exit(1);
});
