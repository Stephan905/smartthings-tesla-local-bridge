import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadConfig } from '../src/config.js';
import { TokenStore } from '../src/tokenStore.js';
import { TeslaClient, TeslaApiError, mapActionToTeslaCommand } from '../src/teslaClient.js';

function startServer(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function startHttpsServer(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`https://127.0.0.1:${addr.port}`);
    });
  });
}

test('mapActionToTeslaCommand validates, converts F to C, rounds 0.5, and clamps', () => {
  assert.deepEqual(mapActionToTeslaCommand('climate_on'), {
    type: 'command',
    command: 'auto_conditioning_start',
    body: {}
  });
  assert.deepEqual(mapActionToTeslaCommand('set_temperature', { temp_f: 72 }), {
    type: 'command',
    command: 'set_temps',
    body: { driver_temp: 22, passenger_temp: 22 }
  });
  assert.deepEqual(mapActionToTeslaCommand('set_temperature', { temp_c: 10 }), {
    type: 'command',
    command: 'set_temps',
    body: { driver_temp: 15, passenger_temp: 15 }
  });
  assert.deepEqual(mapActionToTeslaCommand('set_temperature', { temp_c: 35 }), {
    type: 'command',
    command: 'set_temps',
    body: { driver_temp: 28, passenger_temp: 28 }
  });
  assert.deepEqual(mapActionToTeslaCommand('set_charge_limit', { percent: 25 }), {
    type: 'command',
    command: 'set_charge_limit',
    body: { percent: 50 }
  });
  assert.deepEqual(mapActionToTeslaCommand('defrost_on'), {
    type: 'command',
    command: 'set_preconditioning_max',
    body: { on: true, manual_override: true }
  });
  assert.throws(() => mapActionToTeslaCommand('bogus_action'), (err) => {
    assert.equal(err instanceof TeslaApiError, true);
    assert.equal(err.statusCode, 400);
    return true;
  });
});

test('TeslaClient performs OAuth, partner registration, 401 refresh, wake polling, and TLS-verified proxy commands', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tesla-client-'));
  const certPath = path.join(tmpDir, 'tls-cert.pem');
  const keyPath = path.join(tmpDir, 'tls-key.pem');

  execFileSync('openssl', [
    'req',
    '-x509',
    '-nodes',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:secp384r1',
    '-pkeyopt',
    'ec_param_enc:named_curve',
    '-subj',
    '/CN=127.0.0.1',
    '-addext',
    'subjectAltName = IP:127.0.0.1, DNS:localhost',
    '-keyout',
    keyPath,
    '-out',
    certPath,
    '-days',
    '1'
  ]);

  const [tlsKey, tlsCert] = await Promise.all([fs.readFile(keyPath, 'utf8'), fs.readFile(certPath, 'utf8')]);

  const proxyRequests = [];
  const proxyServer = https.createServer({ key: tlsKey, cert: tlsCert }, (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      proxyRequests.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ response: { result: true, reason: '' } }));
    });
  });

  let vehicleGetCount = 0;
  let force401Once = true;
  const fleetCalls = [];
  const fleetServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      fleetCalls.push({ method: req.method, url: req.url, auth: req.headers.authorization, raw });

      if (req.url === '/oauth2/v3/token') {
        const params = new URLSearchParams(raw);
        const gt = params.get('grant_type');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (gt === 'client_credentials') {
          const scopes = (params.get('scope') || '').split(/\s+/);
          assert.equal(scopes.includes('offline_access'), false);
          assert.equal(scopes.includes('openid'), true);
          res.end(JSON.stringify({ access_token: 'partner-tok', expires_in: 3600 }));
        } else if (gt === 'refresh_token') {
          res.end(JSON.stringify({ access_token: 'fresh-user-tok', refresh_token: 'ref-2', expires_in: 3600 }));
        } else {
          res.end(JSON.stringify({ access_token: 'init-user-tok', refresh_token: 'ref-1', expires_in: 3600 }));
        }
        return;
      }

      if (req.url === '/api/1/partner_accounts') {
        assert.equal(req.headers.authorization, 'Bearer partner-tok');
        assert.deepEqual(JSON.parse(raw), { domain: 'example.github.io' });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ response: { domain: 'example.github.io' } }));
        return;
      }

      if (force401Once && req.url === '/api/1/vehicles') {
        force401Once = false;
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'token expired' }));
        return;
      }

      if (req.url === '/api/1/vehicles') {
        assert.equal(req.headers.authorization, 'Bearer fresh-user-tok');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ response: [{ vin: '5YJ3E1EA7MF000001', display_name: 'Model 3', state: 'asleep' }] }));
        return;
      }

      if (req.url === '/api/1/vehicles/5YJ3E1EA7MF000001') {
        vehicleGetCount += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        const state = vehicleGetCount >= 2 ? 'online' : 'asleep';
        res.end(JSON.stringify({ response: { vin: '5YJ3E1EA7MF000001', state } }));
        return;
      }

      if (req.url === '/api/1/vehicles/5YJ3E1EA7MF000001/wake_up') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ response: { vin: '5YJ3E1EA7MF000001', state: 'asleep' } }));
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  try {
    const fleetUrl = await startServer(fleetServer);
    const proxyUrl = await startHttpsServer(proxyServer);

    const cfg = loadConfig(
      {
        TESLA_CLIENT_ID: 'cid-123',
        TESLA_CLIENT_SECRET: 'csec-456',
        TESLA_DOMAIN: 'example.github.io',
        TESLA_FLEET_BASE_URL: fleetUrl,
        TESLA_FLEET_AUTH_URL: `${fleetUrl}/oauth2/v3/token`,
        TESLA_PROXY_URL: proxyUrl,
        TESLA_PROXY_CA_FILE: certPath,
        TOKENS_FILE: path.join(tmpDir, 'tokens.json')
      },
      { skipDotEnv: true }
    );

    const tokenStore = new TokenStore(cfg.tokensFile);
    await tokenStore.save({ access_token: 'stale-user-tok', refresh_token: 'ref-1', expires_in: 3600 });

    const client = new TeslaClient(cfg, tokenStore, { sleep: async () => {} });

    const reg = await client.registerPartnerAccount();
    assert.equal(reg.response.domain, 'example.github.io');

    const vehicles = await client.listVehicles();
    assert.equal(vehicles.length, 1);
    assert.equal(client.metrics.tokenRefreshCalls, 1);

    const awake = await client.ensureAwake('5YJ3E1EA7MF000001', { timeoutMs: 2000, pollIntervalMs: 1 });
    assert.equal(awake.state, 'online');
    assert.equal(client.metrics.wakeCalls, 1);

    const cmdRes = await client.sendCommand('5YJ3E1EA7MF000001', 'auto_conditioning_start', {});
    assert.equal(cmdRes.result, true);
    assert.equal(proxyRequests.length, 1);
    assert.equal(proxyRequests[0].url, '/api/1/vehicles/5YJ3E1EA7MF000001/command/auto_conditioning_start');
    assert.equal(proxyRequests[0].auth, 'Bearer fresh-user-tok');
    assert.equal(client.metrics.proxyCommandCalls, 1);
  } finally {
    proxyServer.close();
    fleetServer.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
