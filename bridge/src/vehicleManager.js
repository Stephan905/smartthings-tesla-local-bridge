import { mapActionToTeslaCommand } from './teslaClient.js';

export function normalizeVehicleState(vehicleSummary = {}, vehicleData = null, prevState = null) {
  const source = vehicleData || {};
  const climate = source.climate_state || {};
  const charge = source.charge_state || {};
  const vstate = source.vehicle_state || {};

  const vin = vehicleSummary.vin || source.vin || prevState?.vin || '';
  const displayName =
    vehicleSummary.display_name || source.display_name || prevState?.display_name || (vin ? `Tesla ${vin.slice(-6)}` : 'Tesla');
  const state = vehicleSummary.state || source.state || prevState?.state || 'unknown';
  const asleep = state !== 'online';

  const hasTelemetry = Boolean(vehicleData && (vehicleData.climate_state || vehicleData.charge_state || vehicleData.vehicle_state));
  const stale = asleep || !hasTelemetry;

  const climateOn =
    climate.is_climate_on !== undefined || climate.is_preconditioning !== undefined
      ? Boolean(climate.is_climate_on || climate.is_preconditioning)
      : Boolean(prevState?.climate_on ?? false);

  const defrostOn =
    climate.defrost_mode !== undefined ? Number(climate.defrost_mode) > 0 : Boolean(prevState?.defrost_on ?? false);

  const chargingState = charge.charging_state ?? prevState?.charging_state ?? null;

  return {
    vin,
    display_name: displayName,
    state,
    asleep,
    stale,
    climate_on: climateOn,
    defrost_on: defrostOn,
    inside_temp_c: climate.inside_temp ?? prevState?.inside_temp_c ?? null,
    outside_temp_c: climate.outside_temp ?? prevState?.outside_temp_c ?? null,
    target_temp_c: climate.driver_temp_setting ?? prevState?.target_temp_c ?? 21.0,
    locked: vstate.locked ?? prevState?.locked ?? null,
    battery_level: charge.battery_level ?? prevState?.battery_level ?? null,
    charging_state: chargingState,
    charging_active: chargingState === 'Charging',
    charge_limit_soc: charge.charge_limit_soc ?? prevState?.charge_limit_soc ?? null,
    sentry_mode: vstate.sentry_mode !== undefined ? Boolean(vstate.sentry_mode) : Boolean(prevState?.sentry_mode ?? false),
    updated_at: new Date().toISOString()
  };
}

export class VehicleManager {
  constructor({ teslaClient, cacheTtlMs = 60_000, postCommandPollMs = 15_000, wakeTimeoutMs = 45_000, logger = null }) {
    this.teslaClient = teslaClient;
    this.cacheTtlMs = cacheTtlMs;
    this.postCommandPollMs = postCommandPollMs;
    this.wakeTimeoutMs = wakeTimeoutMs;
    this.logger = logger;
    this._cache = new Map();
    this._postCommandTimers = new Map();
  }

  async listVehicles() {
    const vehicles = await this.teslaClient.listVehicles();
    return vehicles.map((v) => {
      const prev = this._cache.get(v.vin);
      const normalized = normalizeVehicleState(v, null, prev?.state || null);
      if (!prev) {
        this._cache.set(v.vin, { state: normalized, fetchedAt: 0 });
      } else {
        this._cache.set(v.vin, { ...prev, state: { ...prev.state, state: v.state, asleep: v.state !== 'online', display_name: normalized.display_name } });
      }
      return {
        vin: normalized.vin,
        display_name: normalized.display_name,
        state: normalized.state,
        asleep: normalized.asleep
      };
    });
  }

  async getVehicleState(vin, { refresh = false, wake = false } = {}) {
    const cached = this._cache.get(vin);
    const now = Date.now();
    if (!refresh && !wake && cached && cached.fetchedAt > 0 && now - cached.fetchedAt < this.cacheTtlMs) {
      return cached.state;
    }

    let summary = await this.teslaClient.getVehicle(vin);
    if (summary?.state !== 'online') {
      if (!wake) {
        const sleepState = normalizeVehicleState(summary || { vin, state: 'asleep' }, null, cached?.state || null);
        this._cache.set(vin, { state: sleepState, fetchedAt: now });
        return sleepState;
      }
      summary = await this.teslaClient.ensureAwake(vin, { timeoutMs: this.wakeTimeoutMs });
    }

    try {
      const data = await this.teslaClient.getVehicleData(vin);
      const freshState = normalizeVehicleState(summary, data, cached?.state || null);
      this._cache.set(vin, { state: freshState, fetchedAt: Date.now() });
      return freshState;
    } catch (err) {
      if (err?.statusCode === 408 && !wake) {
        const sleepState = normalizeVehicleState({ ...(summary || { vin }), state: 'asleep' }, null, cached?.state || null);
        this._cache.set(vin, { state: sleepState, fetchedAt: Date.now() });
        return sleepState;
      }
      throw err;
    }
  }

  _applyOptimisticUpdate(vin, action, mappedBody) {
    const prev = this._cache.get(vin)?.state || {
      vin,
      display_name: `Tesla ${vin.slice(-6)}`,
      state: 'online',
      asleep: false,
      stale: false
    };

    const next = {
      ...prev,
      state: 'online',
      asleep: false,
      stale: false,
      updated_at: new Date().toISOString()
    };

    switch (action) {
      case 'climate_on':
        next.climate_on = true;
        break;
      case 'climate_off':
        next.climate_on = false;
        next.defrost_on = false;
        break;
      case 'set_temperature':
        next.target_temp_c = mappedBody.driver_temp;
        break;
      case 'defrost_on':
        next.defrost_on = true;
        next.climate_on = true;
        break;
      case 'defrost_off':
        next.defrost_on = false;
        break;
      case 'lock':
        next.locked = true;
        break;
      case 'unlock':
        next.locked = false;
        break;
      case 'charge_start':
        next.charging_active = true;
        next.charging_state = 'Charging';
        break;
      case 'charge_stop':
        next.charging_active = false;
        next.charging_state = 'Stopped';
        break;
      case 'set_charge_limit':
        next.charge_limit_soc = mappedBody.percent;
        break;
      case 'sentry_on':
        next.sentry_mode = true;
        break;
      case 'sentry_off':
        next.sentry_mode = false;
        break;
      default:
        break;
    }

    this._cache.set(vin, { state: next, fetchedAt: Date.now() });
    return next;
  }

  _scheduleConfirmationPoll(vin) {
    const existing = this._postCommandTimers.get(vin);
    if (existing) {
      clearTimeout(existing);
    }
    if (this.postCommandPollMs <= 0) {
      return;
    }
    const timer = setTimeout(async () => {
      this._postCommandTimers.delete(vin);
      try {
        await this.getVehicleState(vin, { refresh: true, wake: false });
      } catch (err) {
        this.logger?.warn('Post-command confirmation poll failed', { vin, error: err.message });
      }
    }, this.postCommandPollMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    this._postCommandTimers.set(vin, timer);
  }

  async executeCommand(vin, action, params = {}) {
    const mapped = mapActionToTeslaCommand(action, params);
    if (mapped.type === 'wake') {
      const summary = await this.teslaClient.ensureAwake(vin, { timeoutMs: this.wakeTimeoutMs });
      const data = await this.teslaClient.getVehicleData(vin);
      const state = normalizeVehicleState(summary, data, this._cache.get(vin)?.state || null);
      this._cache.set(vin, { state, fetchedAt: Date.now() });
      return { ok: true, action, state };
    }

    await this.teslaClient.ensureAwake(vin, { timeoutMs: this.wakeTimeoutMs });
    await this.teslaClient.sendCommand(vin, mapped.command, mapped.body);
    const optimistic = this._applyOptimisticUpdate(vin, action, mapped.body);
    this._scheduleConfirmationPoll(vin);
    return {
      ok: true,
      action,
      command: mapped.command,
      state: optimistic
    };
  }

  dispose() {
    for (const timer of this._postCommandTimers.values()) {
      clearTimeout(timer);
    }
    this._postCommandTimers.clear();
  }
}
