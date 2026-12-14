local config = require('config')
local commands = require('commands')
local discovery = require('discovery')

local lifecycles = {}

local function cancel_all_timers(device)
  if device.thread and device.thread.timers then
    for timer in pairs(device.thread.timers) do
      device.thread:cancel_timer(timer)
    end
  end
end

local function ensure_bridge_fields(device)
  if not device:get_field('bridge_host') and discovery.last_discovered_host then
    device:set_field('bridge_host', discovery.last_discovered_host, { persist = true })
  end
  if not device:get_field('bridge_port') and discovery.last_discovered_port then
    device:set_field('bridge_port', discovery.last_discovered_port, { persist = true })
  end
end

local function schedule_poll(device)
  local prefs = device.preferences or {}
  local interval = tonumber(prefs.pollIntervalSec) or config.DEFAULT_POLL_INTERVAL_SEC
  interval = math.max(60, math.min(3600, math.floor(interval)))

  device.thread:call_on_schedule(
    interval,
    function()
      return commands.poll(nil, device)
    end,
    'Tesla Poll'
  )
end

function lifecycles.init(_, device)
  ensure_bridge_fields(device)
  cancel_all_timers(device)
  schedule_poll(device)
  device.thread:call_with_delay(1, function()
    if not device:get_field('bridge_host') and (not device.preferences or device.preferences.bridgeHost == '' or device.preferences.bridgeHost == nil) then
      local _, host, port = discovery.find_bridge()
      if host then
        device:set_field('bridge_host', host, { persist = true })
      end
      if port then
        device:set_field('bridge_port', port, { persist = true })
      end
    end
    commands.poll(nil, device)
  end, 'Initial Tesla Poll')
end

function lifecycles.added(_, device)
  ensure_bridge_fields(device)
  commands.poll(nil, device)
end

function lifecycles.infoChanged(_, device, _, _)
  cancel_all_timers(device)
  schedule_poll(device)
  commands.poll(nil, device)
end

function lifecycles.removed(_, device)
  cancel_all_timers(device)
end

return lifecycles
