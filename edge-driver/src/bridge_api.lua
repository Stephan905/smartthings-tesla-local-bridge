local cosock = require('cosock')
local http = cosock.asyncify('socket.http')
local ltn12 = require('ltn12')
local json = require('st.json')
local log = require('log')
local config = require('config')

local bridge_api = {}

local function url_encode(str)
  return tostring(str):gsub('([^%w%-_%.~])', function(c)
    return string.format('%%%02X', string.byte(c))
  end)
end

function bridge_api.resolve_device_config(device)
  local prefs = device and device.preferences or {}
  local host = prefs.bridgeHost
  if type(host) ~= 'string' or host == '' then
    host = (device and device:get_field('bridge_host')) or config.DEFAULT_BRIDGE_HOST
  end

  local port = tonumber(prefs.bridgePort)
  if not port or port <= 0 then
    port = tonumber(device and device:get_field('bridge_port')) or config.DEFAULT_BRIDGE_PORT
  end

  local token = prefs.bridgeToken
  if type(token) ~= 'string' or token == '' then
    token = nil
  end

  return {
    host = host,
    port = math.floor(port),
    token = token,
    base_url = string.format('http://%s:%d', host, math.floor(port))
  }
end

function bridge_api.request(base_url, method, path, body_table, token)
  local url = base_url .. path
  local resp_chunks = {}
  local headers = {
    ['Accept'] = 'application/json'
  }
  if token and token ~= '' then
    headers['Authorization'] = 'Bearer ' .. token
  end

  local source = nil
  if body_table ~= nil then
    local encoded = json.encode(body_table)
    headers['Content-Type'] = 'application/json'
    headers['Content-Length'] = tostring(#encoded)
    source = ltn12.source.string(encoded)
  end

  http.TIMEOUT = config.HTTP_TIMEOUT

  local ok_req, code = http.request({
    url = url,
    method = method,
    headers = headers,
    source = source,
    sink = ltn12.sink.table(resp_chunks)
  })

  if not ok_req then
    log.warn(string.format('Bridge HTTP %s %s failed: %s', method, url, tostring(code)))
    return false, { error = tostring(code) }, 0
  end

  local status = tonumber(code) or 0
  local raw = table.concat(resp_chunks)
  local decoded = nil
  if raw ~= '' then
    local ok_json, parsed = pcall(json.decode, raw)
    if ok_json then
      decoded = parsed
    else
      decoded = { raw = raw }
    end
  end

  if status >= 200 and status < 300 then
    return true, decoded or {}, status
  end

  log.warn(string.format('Bridge HTTP %s %s returned %d: %s', method, url, status, raw))
  return false, decoded or { error = 'HTTP ' .. tostring(status) }, status
end

function bridge_api.get_vehicles(base_url, token)
  return bridge_api.request(base_url, 'GET', '/api/vehicles', nil, token)
end

function bridge_api.get_state(base_url, vin, opts, token)
  local query = ''
  if opts and opts.refresh then
    query = '?refresh=true'
    if opts.wake then
      query = query .. '&wake=true'
    end
  elseif opts and opts.wake then
    query = '?wake=true'
  end
  local path = string.format('/api/vehicles/%s/state%s', url_encode(vin), query)
  return bridge_api.request(base_url, 'GET', path, nil, token)
end

function bridge_api.send_command(base_url, vin, payload, token)
  local path = string.format('/api/vehicles/%s/command', url_encode(vin))
  return bridge_api.request(base_url, 'POST', path, payload, token)
end

return bridge_api
