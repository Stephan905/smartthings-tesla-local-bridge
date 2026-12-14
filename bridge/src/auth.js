import crypto from 'node:crypto';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { TokenStore } from './tokenStore.js';
import { TeslaClient } from './teslaClient.js';

export function buildAuthorizeUrl(config, state) {
  const params = new URLSearchParams({
    client_id: config.teslaClientId,
    locale: 'en-US',
    prompt: 'login',
    prompt_missing_scopes: 'true',
    redirect_uri: config.teslaRedirectUri,
    response_type: 'code',
    scope: config.teslaScopes,
    state
  });
  return `${config.teslaAuthHost}/oauth2/v3/authorize?${params.toString()}`;
}

export function extractCodeAndState(userInput) {
  const raw = String(userInput || '').trim();
  if (!raw) {
    throw new Error('Authorization code or redirect URL cannot be empty.');
  }
  if (raw.startsWith('http://') || raw.startsWith('https://')) {
    const parsed = new URL(raw);
    const code = parsed.searchParams.get('code');
    const state = parsed.searchParams.get('state');
    const err = parsed.searchParams.get('error');
    if (err) {
      throw new Error(`Tesla OAuth returned error: ${err}`);
    }
    if (!code) {
      throw new Error('No "code" query parameter found in redirect URL.');
    }
    return { code, state };
  }
  return { code: raw, state: null };
}

async function main() {
  const config = loadConfig();
  if (!config.teslaClientId || !config.teslaClientSecret) {
    console.error('Error: TESLA_CLIENT_ID and TESLA_CLIENT_SECRET must be set in .env before running auth.');
    process.exit(1);
  }

  const state = crypto.randomBytes(16).toString('hex');
  const authUrl = buildAuthorizeUrl(config, state);

  console.log('\n=== Tesla Fleet API One-Time OAuth Setup ===');
  console.log('1. Open this URL in your browser and sign in with your Tesla account:\n');
  console.log(authUrl);
  console.log(`\n2. After approving permissions, Tesla redirects to ${config.teslaRedirectUri}?code=...&state=...`);
  console.log('3. Copy the FULL redirected URL (or just the "code" value) and paste it below.\n');

  const rl = readline.createInterface({ input, output });
  let pasted;
  try {
    pasted = await rl.question('Paste redirect URL or authorization code: ');
  } finally {
    rl.close();
  }

  const { code, state: returnedState } = extractCodeAndState(pasted);
  if (returnedState && returnedState !== state) {
    throw new Error('OAuth state mismatch. Please restart npm run auth and try again.');
  }

  const tokenStore = new TokenStore(config.tokensFile);
  const teslaClient = new TeslaClient(config, tokenStore);

  console.log('Exchanging authorization code for OAuth tokens...');
  const tokenResponse = await teslaClient.exchangeAuthorizationCode({
    code,
    redirectUri: config.teslaRedirectUri
  });
  await tokenStore.save(tokenResponse);
  console.log(`Saved OAuth tokens securely (0600) to ${config.tokensFile}`);

  const vehicles = await teslaClient.listVehicles();
  console.log(`Connected! Found ${vehicles.length} vehicle(s):`);
  for (const v of vehicles) {
    console.log(` - ${v.display_name || 'Tesla'} (VIN: ${v.vin}, state: ${v.state})`);
  }
  console.log(`\nNext: open https://tesla.com/_ak/${config.teslaDomain} on your phone to pair the virtual key.`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`Auth failed: ${err.message}`);
    process.exit(1);
  });
}
