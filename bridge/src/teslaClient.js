import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';

export class TeslaApiError extends Error {
  constructor(statusCode, code, message, details = null) {
    super(message);
    this.name = 'TeslaApiError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function clampNumber(value, min, max) {
  if (!Number.isFinite(value)) {
    throw new TeslaApiError(400, 'INVALID_NUMBER', 'Numeric parameter is required.');
  }
  return Math.min(max, Math.max(min, value));
}

export function fahrenheitToCelsius(tempF) {
  return ((tempF - 32) * 5) / 9;
}

export function normalizeTeslaTempC(params = {}) {
  let tempC;
  if (params.temp_c !== undefined && params.temp_c !== null) {
    tempC = Number(params.temp_c);
  } else if (params.temp_f !== undefined && params.temp_f !== null) {
    tempC = fahrenheitToCelsius(Number(params.temp_f));
  } else if (params.temperature !== undefined && params.temperature !== null) {
    const raw = Number(params.temperature);
    const unit = String(params.unit || '').toUpperCase();
    tempC = unit === 'F' || (!unit && raw >= 40) ? fahrenheitToCelsius(raw) : raw;
  } else {
    throw new TeslaApiError(400, 'MISSING_TEMPERATURE', 'Provide temp_c or temp_f for set_temperature.');
  }

  const clamped = clampNumber(tempC, 15.0, 28.0);
  return Math.round(clamped * 2) / 2;
}

export function mapActionToTeslaCommand(action, params = {}) {
  switch (action) {
    case 'climate_on':
      return { type: 'command', command: 'auto_conditioning_start', body: {} };
    case 'climate_off':
      return { type: 'command', command: 'auto_conditioning_stop', body: {} };
    case 'set_temperature': {
      const driverTemp = normalizeTeslaTempC(params);
      return {
        type: 'command',
        command: 'set_temps',
        body: { driver_temp: driverTemp, passenger_temp: driverTemp }
      };
    }
    case 'defrost_on':
      return {
        type: 'command',
        command: 'set_preconditioning_max',
        body: { on: true, manual_override: true }
      };
    case 'defrost_off':
      return {
        type: 'command',
        command: 'set_preconditioning_max',
        body: { on: false, manual_override: true }
      };
    case 'lock':
      return { type: 'command', command: 'door_lock', body: {} };
    case 'unlock':
      return { type: 'command', command: 'door_unlock', body: {} };
    case 'charge_start':
      return { type: 'command', command: 'charge_start', body: {} };
    case 'charge_stop':
      return { type: 'command', command: 'charge_stop', body: {} };
    case 'set_charge_limit': {
      const percent = Math.round(clampNumber(Number(params.percent ?? params.level), 50, 100));
      return {
        type: 'command',
        command: 'set_charge_limit',
        body: { percent }
      };
    }
    case 'sentry_on':
      return { type: 'command', command: 'set_sentry_mode', body: { on: true } };
    case 'sentry_off':
      return { type: 'command', command: 'set_sentry_mode', body: { on: false } };
    case 'wake':
      return { type: 'wake' };
    default:
      throw new TeslaApiError(400, 'UNSUPPORTED_ACTION', `Unsupported vehicle action: ${action}`);
  }
}

export class TeslaClient {
  constructor(config, tokenStore, opts = {}) {
    this.config = config;
    this.tokenStore = tokenStore;
    this.logger = opts.logger || null;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 20_000;
    this.sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.metrics = {
      fleetReadCalls: 0,
      proxyCommandCalls: 0,
      wakeCalls: 0,
      tokenRefreshCalls: 0,
      startedAt: new Date().toISOString()
    };

    const caPem = opts.proxyCaPem ?? this._readOptionalFile(config.teslaProxyCaFile);
    this.proxyAgent =
      caPem && config.teslaProxyUrl.startsWith('https://')
        ? new https.Agent({ ca: caPem, rejectUnauthorized: true })
        : undefined;
  }

  _readOptionalFile(filePath) {
    if (!filePath) {
      return null;
    }
    try {
      return fs.readFileSync(filePath, 'utf8');
    } catch {
      return null;
    }
  }

  async _rawRequest(urlString, { method = 'GET', headers = {}, body = null, agent = undefined } = {}) {
    const parsed = new URL(urlString);
    const transport = parsed.protocol === 'https:' ? https : http;

    return new Promise((resolve, reject) => {
      const req = transport.request(
        parsed,
        {
          method,
          headers,
          agent,
          timeout: this.requestTimeoutMs
        },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            const rawText = Buffer.concat(chunks).toString('utf8');
            let json = null;
            if (rawText) {
              try {
                json = JSON.parse(rawText);
              } catch {
                json = null;
              }
            }
            resolve({ status: res.statusCode || 500, headers: res.headers, text: rawText, json });
          });
        }
      );

      req.on('timeout', () => {
        req.destroy(new TeslaApiError(504, 'UPSTREAM_TIMEOUT', `Upstream request timed out: ${parsed.pathname}`));
      });
      req.on('error', (err) => {
        if (err instanceof TeslaApiError) {
          reject(err);
        } else {
          reject(new TeslaApiError(502, 'UPSTREAM_NETWORK_ERROR', err.message));
        }
      });

      if (body !== null && body !== undefined) {
        req.write(body);
      }
      req.end();
    });
  }

  async _formTokenRequest(params) {
    const form = new URLSearchParams(params);
    const payload = form.toString();
    const res = await this._rawRequest(this.config.teslaFleetAuthUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': String(Buffer.byteLength(payload))
      },
      body: payload
    });

    if (res.status < 200 || res.status >= 300) {
      const msg = res.json?.error_description || res.json?.error || res.text || `HTTP ${res.status}`;
      throw new TeslaApiError(res.status, 'OAUTH_ERROR', `Tesla OAuth error: ${msg}`, res.json);
    }
    return res.json;
  }

  async requestPartnerToken() {
    if (!this.config.teslaClientId || !this.config.teslaClientSecret) {
      throw new TeslaApiError(400, 'MISSING_CREDENTIALS', 'TESLA_CLIENT_ID and TESLA_CLIENT_SECRET are required.');
    }
    const partnerScopes = String(this.config.teslaScopes || '')
      .split(/\s+/)
      .filter((s) => s && s !== 'offline_access')
      .join(' ') || 'openid';
    return this._formTokenRequest({
      grant_type: 'client_credentials',
      client_id: this.config.teslaClientId,
      client_secret: this.config.teslaClientSecret,
      scope: partnerScopes,
      audience: this.config.teslaFleetBaseUrl
    });
  }

  async registerPartnerAccount(domain = this.config.teslaDomain) {
    const tokenRes = await this.requestPartnerToken();
    const payload = JSON.stringify({ domain });
    const res = await this._rawRequest(`${this.config.teslaFleetBaseUrl}/api/1/partner_accounts`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenRes.access_token}`,
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(payload))
      },
      body: payload
    });
    if (res.status < 200 || res.status >= 300) {
      const msg = res.json?.error || res.text || `HTTP ${res.status}`;
      throw new TeslaApiError(res.status, 'PARTNER_REGISTER_ERROR', `Partner registration failed: ${msg}`, res.json);
    }
    return res.json;
  }

  async exchangeAuthorizationCode({ code, redirectUri = this.config.teslaRedirectUri }) {
    if (!this.config.teslaClientId || !this.config.teslaClientSecret) {
      throw new TeslaApiError(400, 'MISSING_CREDENTIALS', 'TESLA_CLIENT_ID and TESLA_CLIENT_SECRET are required.');
    }
    return this._formTokenRequest({
      grant_type: 'authorization_code',
      client_id: this.config.teslaClientId,
      client_secret: this.config.teslaClientSecret,
      code,
      redirect_uri: redirectUri,
      audience: this.config.teslaFleetBaseUrl
    });
  }

  async refreshAccessToken(refreshToken) {
    if (!this.config.teslaClientId) {
      throw new TeslaApiError(400, 'MISSING_CREDENTIALS', 'TESLA_CLIENT_ID is required to refresh tokens.');
    }
    this.metrics.tokenRefreshCalls += 1;
    const params = {
      grant_type: 'refresh_token',
      client_id: this.config.teslaClientId,
      refresh_token: refreshToken
    };
    if (this.config.teslaClientSecret) {
      params.client_secret = this.config.teslaClientSecret;
    }
    return this._formTokenRequest(params);
  }

  async _getAccessToken(force = false) {
    const refreshFn = (rt) => this.refreshAccessToken(rt);
    if (force) {
      return this.tokenStore.forceRefresh(refreshFn);
    }
    return this.tokenStore.getValidAccessToken(refreshFn);
  }

  async _authedRequest(baseUrl, path, { method = 'GET', jsonBody = undefined, agent = undefined } = {}) {
    const payload = jsonBody !== undefined ? JSON.stringify(jsonBody) : null;

    const doCall = async (token) => {
      const headers = {
        Authorization: `Bearer ${token}`
      };
      if (payload !== null) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = String(Buffer.byteLength(payload));
      }
      return this._rawRequest(`${baseUrl}${path}`, { method, headers, body: payload, agent });
    };

    let token = await this._getAccessToken(false);
    let res = await doCall(token);
    if (res.status === 401) {
      this.logger?.warn('Tesla API returned 401; attempting token refresh');
      token = await this._getAccessToken(true);
      res = await doCall(token);
    }

    if (res.status === 408) {
      throw new TeslaApiError(408, 'VEHICLE_ASLEEP', 'Vehicle is asleep or unreachable.', res.json);
    }
    if (res.status < 200 || res.status >= 300) {
      const msg = res.json?.error || res.json?.message || res.text || `HTTP ${res.status}`;
      throw new TeslaApiError(res.status, 'TESLA_API_ERROR', msg, res.json);
    }
    return res.json;
  }

  async listVehicles() {
    this.metrics.fleetReadCalls += 1;
    const data = await this._authedRequest(this.config.teslaFleetBaseUrl, '/api/1/vehicles');
    return Array.isArray(data?.response) ? data.response : [];
  }

  async getVehicle(vin) {
    this.metrics.fleetReadCalls += 1;
    const data = await this._authedRequest(
      this.config.teslaFleetBaseUrl,
      `/api/1/vehicles/${encodeURIComponent(vin)}`
    );
    return data?.response || null;
  }

  async getVehicleData(vin) {
    this.metrics.fleetReadCalls += 1;
    const data = await this._authedRequest(
      this.config.teslaFleetBaseUrl,
      `/api/1/vehicles/${encodeURIComponent(vin)}/vehicle_data?endpoints=charge_state%3Bclimate_state%3Bvehicle_state`
    );
    return data?.response || null;
  }

  async wakeUp(vin) {
    this.metrics.wakeCalls += 1;
    const data = await this._authedRequest(
      this.config.teslaFleetBaseUrl,
      `/api/1/vehicles/${encodeURIComponent(vin)}/wake_up`,
      { method: 'POST', jsonBody: {} }
    );
    return data?.response || null;
  }

  async ensureAwake(vin, opts = {}) {
    const timeoutMs = opts.timeoutMs ?? this.config.wakeTimeoutMs ?? 45_000;
    const pollIntervalMs = opts.pollIntervalMs ?? 2_000;

    const current = await this.getVehicle(vin);
    if (current?.state === 'online') {
      return current;
    }

    const deadline = Date.now() + timeoutMs;
    let latest = await this.wakeUp(vin);
    if (latest?.state === 'online') {
      return latest;
    }

    while (Date.now() < deadline) {
      await this.sleep(pollIntervalMs);
      latest = await this.getVehicle(vin);
      if (latest?.state === 'online') {
        return latest;
      }
    }

    throw new TeslaApiError(504, 'WAKE_TIMEOUT', `Vehicle ${vin} did not wake within ${Math.round(timeoutMs / 1000)}s`);
  }

  async sendCommand(vin, commandName, body = {}) {
    this.metrics.proxyCommandCalls += 1;
    const data = await this._authedRequest(
      this.config.teslaProxyUrl,
      `/api/1/vehicles/${encodeURIComponent(vin)}/command/${encodeURIComponent(commandName)}`,
      {
        method: 'POST',
        jsonBody: body,
        agent: this.proxyAgent
      }
    );

    if (data?.response && data.response.result === false) {
      throw new TeslaApiError(
        502,
        'COMMAND_REJECTED',
        data.response.reason || `Tesla rejected command ${commandName}`,
        data.response
      );
    }
    return data?.response || { result: true };
  }
}
