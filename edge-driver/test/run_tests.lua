local script_dir = debug.getinfo(1, 'S').source:match('^@(.*/)') or './'
local edge_root = script_dir .. '../'
package.path = edge_root .. 'src/?.lua;' .. package.path

-- Minimal JSON encoder/decoder sufficient for SmartThings Edge unit tests
local json = {}
local function encode_val(v)
  local t = type(v)
  if t == 'nil' then
    return 'null'
  elseif t == 'boolean' then
    return v and 'true' or 'false'
  elseif t == 'number' then
    return tostring(v)
  elseif t == 'string' then
    return string.format('%q', v)
  elseif t == 'table' then
    local is_array = (#v > 0)
    local parts = {}
    if is_array then
      for i = 1, #v do
        parts[#parts + 1] = encode_val(v[i])
      end
      return '[' .. table.concat(parts, ',') .. ']'
    else
      for k, val in pairs(v) do
        parts[#parts + 1] = string.format('%q:%s', tostring(k), encode_val(val))
      end
      return '{' .. table.concat(parts, ',') .. '}'
    end
  end
  error('Unsupported type: ' .. t)
end
json.encode = encode_val

local function parse_json(str)
  local pos = 1
  local function skip_ws()
    while pos <= #str and str:sub(pos, pos):match('%s') do
      pos = pos + 1
    end
  end
  local parse_val
  local function parse_str()
    pos = pos + 1
    local start = pos
    while pos <= #str do
      local c = str:sub(pos, pos)
      if c == '\\' then
        pos = pos + 2
      elseif c == '"' then
        local out = str:sub(start, pos - 1)
        pos = pos + 1
        return out
      else
        pos = pos + 1
      end
    end
    error('Unterminated string')
  end
  local function parse_arr()
    pos = pos + 1
    local arr = {}
    skip_ws()
    if str:sub(pos, pos) == ']' then
      pos = pos + 1
      return arr
    end
    while true do
      arr[#arr + 1] = parse_val()
      skip_ws()
      local c = str:sub(pos, pos)
      if c == ']' then
        pos = pos + 1
        return arr
      end
      assert(c == ',', 'Expected comma in array')
      pos = pos + 1
    end
  end
  local function parse_obj()
    pos = pos + 1
    local obj = {}
    skip_ws()
    if str:sub(pos, pos) == '}' then
      pos = pos + 1
      return obj
    end
    while true do
      skip_ws()
      local k = parse_str()
      skip_ws()
      assert(str:sub(pos, pos) == ':', 'Expected colon')
      pos = pos + 1
      obj[k] = parse_val()
      skip_ws()
      local c = str:sub(pos, pos)
      if c == '}' then
        pos = pos + 1
        return obj
      end
      assert(c == ',', 'Expected comma in object')
      pos = pos + 1
    end
  end
  parse_val = function()
    skip_ws()
    local c = str:sub(pos, pos)
    if c == '"' then return parse_str() end
    if c == '{' then return parse_obj() end
    if c == '[' then return parse_arr() end
    if str:sub(pos, pos + 3) == 'true' then pos = pos + 4; return true end
    if str:sub(pos, pos + 4) == 'false' then pos = pos + 5; return false end
    if str:sub(pos, pos + 3) == 'null' then pos = pos + 4; return nil end
    local num = str:match('^%-?%d+%.?%d*', pos)
    assert(num, 'Unexpected JSON token at ' .. pos)
    pos = pos + #num
    return tonumber(num)
  end
  return parse_val()
end
json.decode = parse_json

-- Stubs for SmartThings Edge runtime modules
local logs = {}
package.preload['log'] = function()
  return {
    trace = function(m) logs[#logs + 1] = m end,
    debug = function(m) logs[#logs + 1] = m end,
    info = function(m) logs[#logs + 1] = m end,
    warn = function(m) logs[#logs + 1] = m end,
    error = function(m) logs[#logs + 1] = m end
  }
end

package.preload['st.json'] = function()
  return json
end

local function make_cap_event(cap, attr, val)
  return { capability = cap, attribute = attr, value = val }
end

package.preload['st.capabilities'] = function()
  return {
    switch = {
      ID = 'switch',
      switch = {
        on = function() return make_cap_event('switch', 'switch', 'on') end,
        off = function() return make_cap_event('switch', 'switch', 'off') end
      },
      commands = { on = { NAME = 'on' }, off = { NAME = 'off' } }
    },
    temperatureMeasurement = {
      ID = 'temperatureMeasurement',
      temperature = function(arg) return make_cap_event('temperatureMeasurement', 'temperature', arg) end
    },
    thermostatHeatingSetpoint = {
      ID = 'thermostatHeatingSetpoint',
      heatingSetpoint = function(arg) return make_cap_event('thermostatHeatingSetpoint', 'heatingSetpoint', arg) end,
      commands = { setHeatingSetpoint = { NAME = 'setHeatingSetpoint' } }
    },
    lock = {
      ID = 'lock',
      lock = {
        locked = function() return make_cap_event('lock', 'lock', 'locked') end,
        unlocked = function() return make_cap_event('lock', 'lock', 'unlocked') end
      },
      commands = { lock = { NAME = 'lock' }, unlock = { NAME = 'unlock' } }
    },
    battery = {
      ID = 'battery',
      battery = function(val) return make_cap_event('battery', 'battery', val) end
    },
    switchLevel = {
      ID = 'switchLevel',
      level = function(val) return make_cap_event('switchLevel', 'level', val) end,
      commands = { setLevel = { NAME = 'setLevel' } }
    },
    refresh = {
      ID = 'refresh',
      commands = { refresh = { NAME = 'refresh' } }
    }
  }
end

package.preload['ltn12'] = function()
  return {
    source = {
      string = function(s)
        local sent = false
        return function()
          if sent then return nil end
          sent = true
          return s
        end
      end
    },
    sink = {
      table = function(t)
        return function(chunk)
          if chunk then t[#t + 1] = chunk end
          return 1
        end
      end
    }
  }
end

local mock_http_handler = nil
local mock_udp_response = nil
local mock_time = 0

local fake_socket = {
  udp = function()
    return {
      setsockname = function() end,
      settimeout = function() end,
      sendto = function() return 1 end,
      receivefrom = function()
        local r = mock_udp_response
        mock_udp_response = nil
        return r, '192.168.1.100', 1900
      end,
      close = function() end
    }
  end,
  gettime = function()
    mock_time = mock_time + 1
    return mock_time
  end,
  sleep = function() end
}

package.preload['cosock.socket'] = function()
  return fake_socket
end

package.preload['cosock'] = function()
  return {
    socket = fake_socket,
    asyncify = function(mod_name)
      assert(mod_name == 'socket.http')
      return {
        request = function(opts)
          local body_str = ''
          if opts.source then
            local c = opts.source()
            if c then body_str = c end
          end
          local ok, status, resp_json = mock_http_handler(opts.method, opts.url, opts.headers, body_str)
          if not ok then
            return nil, status
          end
          if resp_json and opts.sink then
            opts.sink(json.encode(resp_json))
          end
          return 1, status
        end
      }
    end
  }
end

local created_driver_args = nil
package.preload['st.driver'] = function()
  return function(name, template)
    created_driver_args = { name = name, template = template }
    return {
      run = function() end
    }
  end
end

local function make_device(overrides)
  local events = {}
  local comp_events = {}
  local fields = {}
  local timers = {}
  local next_timer = 1
  local online_state = nil

  local dev = {
    device_network_id = 'tesla:VIN123',
    vendor_provided_label = 'VIN123',
    preferences = {
      bridgeHost = '192.168.1.100',
      bridgePort = 8787,
      pollIntervalSec = 300,
      bridgeToken = ''
    },
    profile = {
      components = {
        main = { id = 'main' },
        defrost = { id = 'defrost' },
        charging = { id = 'charging' },
        sentry = { id = 'sentry' }
      }
    },
    events = events,
    comp_events = comp_events,
    online_calls = 0,
    offline_calls = 0,
    set_field = function(_, k, v) fields[k] = v end,
    get_field = function(_, k) return fields[k] end,
    emit_event = function(_, ev) events[#events + 1] = ev end,
    emit_component_event = function(_, comp, ev)
      comp_events[#comp_events + 1] = { component = comp.id, event = ev }
    end,
    online = function(self) self.online_calls = self.online_calls + 1; online_state = true end,
    offline = function(self) self.offline_calls = self.offline_calls + 1; online_state = false end,
    is_online = function() return online_state end,
    thread = {
      timers = timers,
      call_on_schedule = function(_, interval, fn, name)
        local id = 't' .. tostring(next_timer)
        next_timer = next_timer + 1
        timers[id] = { interval = interval, fn = fn, name = name }
        return id
      end,
      call_with_delay = function(_, delay, fn, name)
        local id = 'd' .. tostring(next_timer)
        next_timer = next_timer + 1
        timers[id] = { delay = delay, fn = fn, name = name }
        return id
      end,
      cancel_timer = function(_, id)
        timers[id] = nil
      end
    }
  }
  if overrides then
    for k, v in pairs(overrides) do
      dev[k] = v
    end
  end
  return dev
end

-- Load driver entrypoint & modules
require('init')
local discovery = require('discovery')
local commands = require('commands')
local lifecycles = require('lifecycles')
local bridge_api = require('bridge_api')

assert(created_driver_args ~= nil, 'Driver should initialize')
assert(created_driver_args.name == 'smartthings-tesla-local-bridge')

-- Test 1: SSDP parsing & discovery fallback
local url, host, port = discovery.parse_ssdp_location('HTTP/1.1 200 OK\r\nlocation: http://192.168.1.100:8787/ssdp/description.xml\r\n')
assert(url == 'http://192.168.1.100:8787' and host == '192.168.1.100' and port == 8787)

local created_devices = {}
local fake_driver = {
  get_devices = function()
    return { { device_network_id = 'tesla:EXISTING_VIN' } }
  end,
  try_create_device = function(_, meta)
    created_devices[#created_devices + 1] = meta
  end
}

local recorded_calls = {}
mock_http_handler = function(method, req_url, headers, body_str)
  recorded_calls[#recorded_calls + 1] = { method = method, url = req_url, headers = headers, body = body_str }
  if req_url:match('/api/vehicles$') then
    return true, 200, {
      ok = true,
      vehicles = {
        { vin = 'EXISTING_VIN', display_name = 'Old' },
        { vin = '5YJ3E1EA7MF000001', display_name = 'Model 3' }
      }
    }
  end
  return false, 404, nil
end

mock_time = 0
mock_udp_response = nil -- test fallback to 192.168.1.100:8787
discovery.start(fake_driver, {}, function() return false end)
assert(#created_devices == 1, 'Should create only the new vehicle')
assert(created_devices[1].device_network_id == 'tesla:5YJ3E1EA7MF000001')
assert(created_devices[1].profile == 'tesla-vehicle.v1')
assert(recorded_calls[1].url == 'http://192.168.1.100:8787/api/vehicles')

-- Test 2: Temperature F->C conversion & clamping
assert(commands.to_celsius(72) == 22.0)
assert(commands.to_celsius(21.4) == 21.5)
assert(commands.to_celsius(10) == 15.0)
assert(commands.to_celsius(35) == 28.0)

-- Test 3: Switch component routing, heating setpoint, level clamping, lock, refresh, and token header
local dev = make_device({
  preferences = {
    bridgeHost = '192.168.1.100',
    bridgePort = 8787,
    pollIntervalSec = 180,
    bridgeToken = 'my-lan-secret'
  }
})

local sent_actions = {}
mock_http_handler = function(method, req_url, headers, body_str)
  assert(headers['Authorization'] == 'Bearer my-lan-secret', 'Bearer token should be sent')
  if req_url:match('/command$') then
    local payload = json.decode(body_str)
    sent_actions[#sent_actions + 1] = payload
    return true, 200, {
      ok = true,
      state = {
        vin = 'VIN123',
        climate_on = true,
        defrost_on = (payload.action == 'defrost_on'),
        inside_temp_c = 20.5,
        target_temp_c = payload.temp_c or 22.0,
        locked = (payload.action == 'lock'),
        battery_level = 84,
        charging_active = (payload.action == 'charge_start'),
        charge_limit_soc = payload.percent or 80,
        sentry_mode = (payload.action == 'sentry_on')
      }
    }
  elseif req_url:match('/state%?refresh=true$') then
    return true, 200, {
      ok = true,
      vehicle = {
        vin = 'VIN123',
        asleep = true,
        climate_on = false,
        defrost_on = false,
        inside_temp_c = 19.0,
        target_temp_c = 21.0,
        locked = true,
        battery_level = 80,
        charging_active = false,
        charge_limit_soc = 80,
        sentry_mode = false
      }
    }
  end
  return false, 'timeout', nil
end

commands.handle_switch(nil, dev, { component = 'main', command = 'on' })
commands.handle_switch(nil, dev, { component = 'defrost', command = 'on' })
commands.handle_switch(nil, dev, { component = 'charging', command = 'on' })
commands.handle_switch(nil, dev, { component = 'sentry', command = 'on' })
commands.handle_set_heating_setpoint(nil, dev, { component = 'main', args = { setpoint = 72 } })
commands.handle_set_level(nil, dev, { component = 'charging', args = { level = 30 } })
commands.handle_lock(nil, dev, { component = 'main', command = 'lock' })

assert(sent_actions[1].action == 'climate_on')
assert(sent_actions[2].action == 'defrost_on')
assert(sent_actions[3].action == 'charge_start')
assert(sent_actions[4].action == 'sentry_on')
assert(sent_actions[5].action == 'set_temperature' and sent_actions[5].temp_c == 22)
assert(sent_actions[6].action == 'set_charge_limit' and sent_actions[6].percent == 50)
assert(sent_actions[7].action == 'lock')

-- Refresh sleeps-safe (wake=false) and keeps device online even when asleep=true
commands.handle_refresh(nil, dev, {})
assert(dev.is_online() == true)

-- Network unreachable marks device offline
mock_http_handler = function() return false, 'connection refused', nil end
commands.handle_refresh(nil, dev, {})
assert(dev.is_online() == false)

-- Test 4: Lifecycles schedule & clean up timers
mock_http_handler = function()
  return true, 200, { ok = true, vehicle = { vin = 'VIN123', climate_on = false } }
end
lifecycles.init(nil, dev)
local count = 0
for _ in pairs(dev.thread.timers) do count = count + 1 end
assert(count == 2, 'init should register periodic poll and initial delay poll')

lifecycles.removed(nil, dev)
local remaining = 0
for _ in pairs(dev.thread.timers) do remaining = remaining + 1 end
assert(remaining == 0, 'removed should cancel all timers')

print('All SmartThings Edge driver Lua tests passed!')
