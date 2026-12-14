import test from 'node:test';
import assert from 'node:assert/strict';
import { VehicleManager } from '../src/vehicleManager.js';

function makeFakeClient(initialState = 'online') {
  const state = {
    vehicleState: initialState,
    wakeCalls: 0,
    dataCalls: 0,
    sentCommands: [],
    vehicleDataPayload: {
      vin: 'VIN123',
      display_name: 'My Tesla',
      state: 'online',
      climate_state: {
        is_climate_on: false,
        defrost_mode: 0,
        inside_temp: 20.5,
        outside_temp: 12.0,
        driver_temp_setting: 21.0
      },
      charge_state: {
        battery_level: 78,
        charging_state: 'Disconnected',
        charge_limit_soc: 80
      },
      vehicle_state: {
        locked: true,
        sentry_mode: false
      }
    }
  };

  const client = {
    async listVehicles() {
      return [{ vin: 'VIN123', display_name: 'My Tesla', state: state.vehicleState }];
    },
    async getVehicle(vin) {
      return { vin, display_name: 'My Tesla', state: state.vehicleState };
    },
    async getVehicleData() {
      state.dataCalls += 1;
      if (state.vehicleState !== 'online') {
        const err = new Error('asleep');
        err.statusCode = 408;
        throw err;
      }
      return state.vehicleDataPayload;
    },
    async ensureAwake(vin) {
      if (state.vehicleState !== 'online') {
        state.wakeCalls += 1;
        state.vehicleState = 'online';
      }
      return { vin, display_name: 'My Tesla', state: 'online' };
    },
    async sendCommand(vin, command, body) {
      state.sentCommands.push({ vin, command, body });
      return { result: true };
    }
  };

  return { client, state };
}

test('VehicleManager never wakes a sleeping vehicle on background refresh', async () => {
  const { client, state } = makeFakeClient('online');
  const manager = new VehicleManager({
    teslaClient: client,
    cacheTtlMs: 60_000,
    postCommandPollMs: 5000
  });

  try {
    const initial = await manager.getVehicleState('VIN123', { refresh: true, wake: false });
    assert.equal(initial.battery_level, 78);
    assert.equal(initial.stale, false);
    assert.equal(state.dataCalls, 1);

    // Car goes to sleep
    state.vehicleState = 'asleep';
    const asleepState = await manager.getVehicleState('VIN123', { refresh: true, wake: false });
    assert.equal(asleepState.asleep, true);
    assert.equal(asleepState.stale, true);
    assert.equal(asleepState.battery_level, 78);
    assert.equal(asleepState.locked, true);
    assert.equal(state.wakeCalls, 0);
    assert.equal(state.dataCalls, 1); // Did NOT call vehicle_data while asleep
  } finally {
    manager.dispose();
  }
});

test('VehicleManager wakes sleeping car on command, applies optimistic state, and converts temps', async () => {
  const { client, state } = makeFakeClient('asleep');
  const manager = new VehicleManager({
    teslaClient: client,
    cacheTtlMs: 60_000,
    postCommandPollMs: 10_000
  });

  try {
    const res = await manager.executeCommand('VIN123', 'climate_on');
    assert.equal(res.ok, true);
    assert.equal(state.wakeCalls, 1);
    assert.equal(state.sentCommands[0].command, 'auto_conditioning_start');
    assert.equal(res.state.climate_on, true);
    assert.equal(res.state.asleep, false);

    const tempRes = await manager.executeCommand('VIN123', 'set_temperature', { temp_f: 72 });
    assert.equal(tempRes.state.target_temp_c, 22);
    assert.deepEqual(state.sentCommands[1].body, { driver_temp: 22, passenger_temp: 22 });
  } finally {
    manager.dispose();
  }
});
