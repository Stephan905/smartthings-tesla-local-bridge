import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(BRIDGE_ROOT, '..');

export const REGION_BASE_URLS = {
  na: 'https://fleet-api.prd.na.vn.cloud.tesla.com',
  eu: 'https://fleet-api.prd.eu.vn.cloud.tesla.com',
  cn: 'https://fleet-api.prd.cn.vn.cloud.tesla.cn'
};

export const DEFAULT_AUTH_HOST = 'https://auth.tesla.com';
export const DEFAULT_FLEET_AUTH_URL = 'https://fleet-auth.prd.vn.cloud.tesla.com/oauth2/v3/token';

export function parseEnvFile(content) {
  const parsed = {};
  for (const rawLine of String(content).split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const line = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const key = line.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      continue;
    }
    let val = line.slice(eqIndex + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    } else {
      const commentIdx = val.indexOf(' #');
      if (commentIdx >= 0) {
        val = val.slice(0, commentIdx).trim();
      }
    }
    parsed[key] = val;
  }
  return parsed;
}

export function loadDotEnv(explicitPath) {
  const candidates = explicitPath
    ? [explicitPath]
    : [
        path.join(process.cwd(), '.env'),
        path.join(BRIDGE_ROOT, '.env'),
        path.join(REPO_ROOT, '.env')
      ];

  for (const candidate of candidates) {
    if (!candidate || !fs.existsSync(candidate)) {
      continue;
    }
    const content = fs.readFileSync(candidate, 'utf8');
    const vars = parseEnvFile(content);
    for (const [k, v] of Object.entries(vars)) {
      if (process.env[k] === undefined) {
        process.env[k] = v;
      }
    }
    return candidate;
  }
  return null;
}

function parsePositiveInt(val, fallback) {
  const n = Number.parseInt(String(val ?? ''), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function loadConfig(env = process.env, opts = {}) {
  if (!opts.skipDotEnv) {
    loadDotEnv(opts.envFile);
  }

  const teslaRegion = (env.TESLA_REGION || 'na').trim().toLowerCase();
  const defaultFleetUrl = REGION_BASE_URLS[teslaRegion] || REGION_BASE_URLS.na;

  const resolveLocalPath = (rawPath, defaultRelativeToBridge) => {
    const chosen = (rawPath || '').trim() || defaultRelativeToBridge;
    return path.isAbsolute(chosen) ? chosen : path.resolve(BRIDGE_ROOT, chosen);
  };

  return {
    teslaClientId: (env.TESLA_CLIENT_ID || '').trim(),
    teslaClientSecret: (env.TESLA_CLIENT_SECRET || '').trim(),
    teslaDomain: (env.TESLA_DOMAIN || 'example.github.io').trim(),
    teslaRedirectUri: (env.TESLA_REDIRECT_URI || 'http://localhost:8080/callback').trim(),
    teslaRegion,
    teslaFleetBaseUrl: (env.TESLA_FLEET_BASE_URL || defaultFleetUrl).trim().replace(/\/+$/, ''),
    teslaAuthHost: (env.TESLA_AUTH_HOST || DEFAULT_AUTH_HOST).trim().replace(/\/+$/, ''),
    teslaFleetAuthUrl: (env.TESLA_FLEET_AUTH_URL || DEFAULT_FLEET_AUTH_URL).trim(),
    teslaScopes: (
      env.TESLA_SCOPES ||
      'openid offline_access vehicle_device_data vehicle_cmds vehicle_charging_cmds'
    ).trim(),
    teslaProxyUrl: (env.TESLA_PROXY_URL || 'https://127.0.0.1:4443').trim().replace(/\/+$/, ''),
    teslaProxyCaFile: resolveLocalPath(env.TESLA_PROXY_CA_FILE, '../proxy-certs/tls-cert.pem'),
    tokensFile: resolveLocalPath(env.TOKENS_FILE, './data/tokens.json'),
    bridgeHost: (env.BRIDGE_HOST || '0.0.0.0').trim(),
    bridgePort: parsePositiveInt(env.BRIDGE_PORT, 8787),
    bridgeAdvertiseHost: (env.BRIDGE_ADVERTISE_HOST || '127.0.0.1').trim(),
    bridgeApiToken: (env.BRIDGE_API_TOKEN || '').trim(),
    pollIntervalMs: parsePositiveInt(env.POLL_INTERVAL_SECONDS, 300) * 1000,
    postCommandPollMs: parsePositiveInt(env.POST_COMMAND_POLL_SECONDS, 15) * 1000,
    cacheTtlMs: parsePositiveInt(env.CACHE_TTL_SECONDS, 60) * 1000,
    wakeTimeoutMs: parsePositiveInt(env.WAKE_TIMEOUT_SECONDS, 45) * 1000,
    ssdpEnabled: String(env.SSDP_ENABLED ?? 'true').trim().toLowerCase() !== 'false',
    logLevel: (env.LOG_LEVEL || 'info').trim().toLowerCase()
  };
}
