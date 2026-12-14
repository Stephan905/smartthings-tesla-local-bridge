local cosock = require('cosock')
local socket = require('cosock.socket')
local log = require('log')
local config = require('config')
local bridge_api = require('bridge_api')

local discovery = {
  last_discovered_host = nil,
  last_discovered_port = nil
}

function discovery.parse_ssdp_location(raw_msg)
  if type(raw_msg) ~= 'string' then
    return nil
  end
  for line in raw_msg:gmatch('[^\r\n]+') do
    local key, val = line:match('^([^:]+):%s*(.+)$')
    if key and key:lower() == 'location' then
      local url = val:gsub('%s+$', '')
      local host, port = url:match('^https?://([^:/]+):(%d+)')
      if host and port then
        return string.format('http://%s:%s', host, port), host, tonumber(port)
      end
      local host_only = url:match('^https?://([^:/]+)')
      if host_only then
        return string.format('http://%s:%d', host_only, config.DEFAULT_BRIDGE_PORT), host_only, config.DEFAULT_BRIDGE_PORT
      end
    end
  end
  return nil
end

function discovery.find_bridge()
  local udp = socket.udp()
  if udp then
    local ok_setup = pcall(function()
      udp:setsockname('*', 0)
      udp:settimeout(config.SSDP_TIMEOUT)
    end)

    if ok_setup then
      local msearch = table.concat({
        'M-SEARCH * HTTP/1.1',
        string.format('HOST: %s:%d', config.SSDP_ADDRESS, config.SSDP_PORT),
        'MAN: "ssdp:discover"',
        string.format('MX: %d', config.SSDP_MX),
        string.format('ST: %s', config.SSDP_ST),
        '',
        ''
      }, '\r\n')

      log.info(string.format('Sending SSDP M-SEARCH for %s', config.SSDP_ST))
      pcall(function()
        udp:sendto(msearch, config.SSDP_ADDRESS, config.SSDP_PORT)
      end)

      local deadline = socket.gettime() + config.SSDP_TIMEOUT
      while socket.gettime() < deadline do
        local msg = udp:receivefrom()
        if not msg then
          break
        end
        local base_url, host, port = discovery.parse_ssdp_location(msg)
        if base_url then
          pcall(function() udp:close() end)
          log.info(string.format('Discovered Tesla bridge via SSDP at %s', base_url))
          discovery.last_discovered_host = host
          discovery.last_discovered_port = port
          return base_url, host, port
        end
      end
    end
    pcall(function() udp:close() end)
  end

  local fallback_host = discovery.last_discovered_host or config.DEFAULT_BRIDGE_HOST
  local fallback_port = discovery.last_discovered_port or config.DEFAULT_BRIDGE_PORT
  local fallback_url = string.format('http://%s:%d', fallback_host, fallback_port)
  log.info(string.format('No SSDP reply; falling back to %s', fallback_url))
  return fallback_url, fallback_host, fallback_port
end

function discovery.start(driver, opts, should_continue)
  local existing_dnis = {}
  for _, dev in ipairs(driver:get_devices()) do
    if dev.device_network_id then
      existing_dnis[dev.device_network_id] = true
    end
  end

  local base_url, host, port = discovery.find_bridge()
  discovery.last_discovered_host = host
  discovery.last_discovered_port = port
  local attempts = 0

  while attempts < 3 do
    attempts = attempts + 1
    local ok, data = bridge_api.get_vehicles(base_url)
    if ok and data and type(data.vehicles) == 'table' then
      local created_any = false
      for _, vehicle in ipairs(data.vehicles) do
        if vehicle.vin and vehicle.vin ~= '' then
          local dni = 'tesla:' .. vehicle.vin
          if not existing_dnis[dni] then
            local label = vehicle.display_name or ('Tesla ' .. vehicle.vin:sub(-6))
            log.info(string.format('Creating SmartThings LAN device for %s (%s)', label, dni))
            driver:try_create_device({
              type = config.DEVICE_TYPE,
              device_network_id = dni,
              label = label,
              profile = config.DEVICE_PROFILE,
              manufacturer = config.DEVICE_MANUFACTURER,
              model = config.DEVICE_MODEL,
              vendor_provided_label = vehicle.vin
            })
            existing_dnis[dni] = true
            created_any = true
          else
            log.debug(string.format('Device %s already exists; skipping', dni))
          end
        end
      end
      if created_any or #data.vehicles > 0 then
        return
      end
    end

    if should_continue and not should_continue() then
      return
    end
    cosock.socket.sleep(2)
  end
end

return discovery
