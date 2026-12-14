import test from 'node:test';
import assert from 'node:assert/strict';
import { createBridgeServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { TeslaApiError } from '../src/teslaClient.js';

function startServer(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

test('Bridge HTTP server handles health, SSDP XML, optional auth, and vehicle routes', async () => {
  const calls = [];
  const vehicleManager = {
    async listVehicles() {
      return [{ vin: 'VIN123', display_name: 'Model Y', state: 'online', asleep: false }];
    },
    async getVehicleState(vin, opts) {
      calls.push({ type: 'state', vin, opts });
      return {
        vin,
        display_name: 'Model Y',
        state: 'online',
        asleep: false,
        stale: false,
        climate_on: true,
        inside_temp_c: 21,
        target_temp_c: 21,
        battery_level: 82
      };
    },
    async executeCommand(vin, action, params) {
      calls.push({ type: 'cmd', vin, action, params });
      if (action === 'bad') {
        throw new TeslaApiError(400, 'UNSUPPORTED_ACTION', 'bad action');
      }
      return { ok: true, action, state: { vin, climate_on: true } };
    }
  };

  const config = loadConfig(
    {
      BRIDGE_API_TOKEN: 'secret-lan-token',
      BRIDGE_ADVERTISE_HOST: '192.168.1.50',
      BRIDGE_PORT: '8787',
      TESLA_DOMAIN: 'example.github.io'
    },
    { skipDotEnv: true }
  );

  const server = createBridgeServer({
    config,
    vehicleManager,
    teslaClient: { metrics: { fleetReadCalls: 2, proxyCommandCalls: 1 } }
  });

  const baseUrl = await startServer(server);
  try {
    const health = await fetch(`${baseUrl}/health`);
    assert.equal(health.status, 200);
    const healthJson = await health.json();
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.advertise_host, '192.168.1.50');

    const xmlRes = await fetch(`${baseUrl}/ssdp/description.xml`);
    assert.equal(xmlRes.status, 200);
    const xmlText = await xmlRes.text();
    assert.match(xmlText, /urn:schemas-smartthings-tesla:device:TeslaBridge:1/);
    assert.match(xmlText, /http:\/\/192\.168\.1\.50:8787/);

    const unauth = await fetch(`${baseUrl}/api/vehicles`);
    assert.equal(unauth.status, 401);

    const authHeaders = { Authorization: 'Bearer secret-lan-token' };
    const vehiclesRes = await fetch(`${baseUrl}/api/vehicles`, { headers: authHeaders });
    assert.equal(vehiclesRes.status, 200);
    const vehiclesJson = await vehiclesRes.json();
    assert.equal(vehiclesJson.vehicles[0].vin, 'VIN123');

    const stateRes = await fetch(`${baseUrl}/api/vehicles/VIN123/state?refresh=true`, { headers: authHeaders });
    assert.equal(stateRes.status, 200);
    assert.deepEqual(calls[0], { type: 'state', vin: 'VIN123', opts: { refresh: true, wake: false } });

    const cmdRes = await fetch(`${baseUrl}/api/vehicles/VIN123/command`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'climate_on' })
    });
    assert.equal(cmdRes.status, 200);
    assert.equal((await cmdRes.json()).ok, true);

    const badJson = await fetch(`${baseUrl}/api/vehicles/VIN123/command`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: '{bad'
    });
    assert.equal(badJson.status, 400);

    const tooBig = await fetch(`${baseUrl}/api/vehicles/VIN123/command`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: 'x'.repeat(70_000)
    });
    assert.equal(tooBig.status, 413);

    const missing = await fetch(`${baseUrl}/nope`);
    assert.equal(missing.status, 404);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
