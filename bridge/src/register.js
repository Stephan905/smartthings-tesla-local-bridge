import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { TokenStore } from './tokenStore.js';
import { TeslaClient } from './teslaClient.js';

async function main() {
  const config = loadConfig();
  if (!config.teslaClientId || !config.teslaClientSecret) {
    console.error('Error: TESLA_CLIENT_ID and TESLA_CLIENT_SECRET must be set before running partner registration.');
    process.exit(1);
  }

  const tokenStore = new TokenStore(config.tokensFile);
  const teslaClient = new TeslaClient(config, tokenStore);

  console.log(`Registering Tesla partner domain "${config.teslaDomain}" in region "${config.teslaRegion}"...`);
  const result = await teslaClient.registerPartnerAccount(config.teslaDomain);
  const summary = {
    domain: result?.response?.domain || config.teslaDomain,
    name: result?.response?.name || null,
    ca: result?.response?.ca || null,
    created_at: result?.response?.created_at || null
  };
  console.log('Partner registration succeeded:', JSON.stringify(summary, null, 2));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`Partner registration failed: ${err.message}`);
    process.exit(1);
  });
}
