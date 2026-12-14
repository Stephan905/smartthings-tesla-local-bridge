local caps = require('st.capabilities')
local log = require('log')
local bridge_api = require('bridge_api')

local commands = {}

function commands.extract_vin(device)
  if device.vendor_provided_label and device.vendor_provided_label ~= '' then
    return device.vendor_provided_label
  end
  local dni = device.device_network_id or ''
  return (dni:gsub('^tesla:', ''))
end

function commands.to_celsius(raw_temp)
  local val = tonumber(raw_temp)
  if not val then
    return nil
  end
  local c = val
  if val >= 40 then
    c = (val - 32) * 5 / 9
  end
  c = math.max(15.0, math.min(28.0, c))
  return math.floor(c * 2 + 0.5) / 2
end

local function emit_component_switch(device, comp_id, is_on)
  local event = is_on and caps.switch.switch.on() or caps.switch.switch.off()
  if comp_id == 'main' then
    device:emit_event(event)
    return
  end
  local comp = device.profile and device.profile.components and device.profile.components[comp_id]
  if comp then
    device:emit_component_event(comp, event)
  end
end

local function emit_component_level(device, comp_id, level)
  local comp = device.profile and device.profile.components and device.profile.components[comp_id]
  if comp then
    device:emit_component_event(comp, caps.switchLevel.level(level))
  end
end

function commands.emit_state(device, state)
  if type(state) ~= 'table' then
    return
  end

  device:online()

  if state.climate_on ~= nil then
    emit_component_switch(device, 'main', state.climate_on == true)
  end

  if type(state.inside_temp_c) == 'number' then
    device:emit_event(caps.temperatureMeasurement.temperature({ value = state.inside_temp_c, unit = 'C' }))
  end

  if type(state.target_temp_c) == 'number' then
    device:emit_event(caps.thermostatHeatingSetpoint.heatingSetpoint({ value = state.target_temp_c, unit = 'C' }))
  end

  if type(state.locked) == 'boolean' then
    if state.locked then
      device:emit_event(caps.lock.lock.locked())
    else
      device:emit_event(caps.lock.lock.unlocked())
    end
  end

  if type(state.battery_level) == 'number' then
    local pct = math.max(0, math.min(100, math.floor(state.battery_level + 0.5)))
    device:emit_event(caps.battery.battery(pct))
  end

  if state.defrost_on ~= nil then
    emit_component_switch(device, 'defrost', state.defrost_on == true)
  end

  if state.charging_active ~= nil then
    emit_component_switch(device, 'charging', state.charging_active == true)
  end

  if type(state.charge_limit_soc) == 'number' then
    local soc = math.max(50, math.min(100, math.floor(state.charge_limit_soc + 0.5)))
    emit_component_level(device, 'charging', soc)
  end

  if state.sentry_mode ~= nil then
    emit_component_switch(device, 'sentry', state.sentry_mode == true)
  end
end

function commands.poll(_, device)
  local cfg = bridge_api.resolve_device_config(device)
  local vin = commands.extract_vin(device)
  if vin == '' then
    log.error('Cannot poll device with empty VIN')
    return
  end

  local ok, data = bridge_api.get_state(cfg.base_url, vin, { refresh = true, wake = false }, cfg.token)
  if ok and data and data.vehicle then
    commands.emit_state(device, data.vehicle)
  else
    device:offline()
  end
end

function commands.handle_refresh(driver, device, _)
  return commands.poll(driver, device)
end

function commands.handle_switch(_, device, command)
  local cfg = bridge_api.resolve_device_config(device)
  local vin = commands.extract_vin(device)
  local comp = command.component or 'main'
  local is_on = command.command == 'on'

  local action
  if comp == 'main' then
    action = is_on and 'climate_on' or 'climate_off'
  elseif comp == 'defrost' then
    action = is_on and 'defrost_on' or 'defrost_off'
  elseif comp == 'charging' then
    action = is_on and 'charge_start' or 'charge_stop'
  elseif comp == 'sentry' then
    action = is_on and 'sentry_on' or 'sentry_off'
  else
    log.warn('Ignoring switch command for unknown component: ' .. tostring(comp))
    return
  end

  local ok, data = bridge_api.send_command(cfg.base_url, vin, { action = action }, cfg.token)
  if ok and data and data.state then
    commands.emit_state(device, data.state)
  elseif ok then
    emit_component_switch(device, comp, is_on)
  else
    log.error(string.format('Switch command %s failed for %s', action, vin))
  end
end

function commands.handle_set_heating_setpoint(_, device, command)
  local cfg = bridge_api.resolve_device_config(device)
  local vin = commands.extract_vin(device)
  local setpoint = command.args and command.args.setpoint
  local temp_c = commands.to_celsius(setpoint)
  if not temp_c then
    log.warn('Invalid heating setpoint argument')
    return
  end

  local ok, data = bridge_api.send_command(
    cfg.base_url,
    vin,
    { action = 'set_temperature', temp_c = temp_c },
    cfg.token
  )
  if ok and data and data.state then
    commands.emit_state(device, data.state)
  elseif ok then
    device:emit_event(caps.thermostatHeatingSetpoint.heatingSetpoint({ value = temp_c, unit = 'C' }))
  end
end

function commands.handle_set_level(_, device, command)
  local cfg = bridge_api.resolve_device_config(device)
  local vin = commands.extract_vin(device)
  local raw = tonumber(command.args and command.args.level)
  if not raw then
    return
  end
  local pct = math.max(50, math.min(100, math.floor(raw + 0.5)))

  local ok, data = bridge_api.send_command(
    cfg.base_url,
    vin,
    { action = 'set_charge_limit', percent = pct },
    cfg.token
  )
  if ok and data and data.state then
    commands.emit_state(device, data.state)
  elseif ok then
    emit_component_level(device, command.component or 'charging', pct)
  end
end

function commands.handle_lock(_, device, command)
  local cfg = bridge_api.resolve_device_config(device)
  local vin = commands.extract_vin(device)
  local action = command.command == 'lock' and 'lock' or 'unlock'

  local ok, data = bridge_api.send_command(cfg.base_url, vin, { action = action }, cfg.token)
  if ok and data and data.state then
    commands.emit_state(device, data.state)
  elseif ok then
    if action == 'lock' then
      device:emit_event(caps.lock.lock.locked())
    else
      device:emit_event(caps.lock.lock.unlocked())
    end
  end
end

return commands
