import dgram from 'node:dgram';

export const SSDP_ADDRESS = '239.255.255.250';
export const SSDP_PORT = 1900;
export const SEARCH_TARGET = 'urn:schemas-smartthings-tesla:device:TeslaBridge:1';
export const LEGACY_SEARCH_TARGET = 'urn:schemas-stephan905:device:TeslaBridge:1';
export const DEFAULT_USN = 'uuid:smartthings-tesla-local-bridge::urn:schemas-smartthings-tesla:device:TeslaBridge:1';

export function parseSsdpRequest(buf) {
  const text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf || '');
  const lines = text.split(/\r?\n/);
  const requestLine = (lines[0] || '').trim();
  if (!requestLine.toUpperCase().startsWith('M-SEARCH ')) {
    return null;
  }
  const headers = {};
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    const colon = line.indexOf(':');
    if (colon <= 0) {
      continue;
    }
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    headers[key] = val;
  }
  return {
    method: 'M-SEARCH',
    st: headers.st || '',
    man: headers.man || '',
    mx: headers.mx || ''
  };
}

export function isMatchingSearchTarget(st) {
  const normalized = String(st || '').trim();
  return (
    normalized === SEARCH_TARGET ||
    normalized === LEGACY_SEARCH_TARGET ||
    normalized === 'upnp:rootdevice' ||
    normalized === 'ssdp:all'
  );
}

export function buildSsdpResponse({
  location,
  st = SEARCH_TARGET,
  usn = DEFAULT_USN,
  server = 'Linux UPnP/1.0 SmartThingsTeslaBridge/1.0'
}) {
  return [
    'HTTP/1.1 200 OK',
    'CACHE-CONTROL: max-age=1800',
    'EXT:',
    `LOCATION: ${location}`,
    `SERVER: ${server}`,
    `ST: ${st}`,
    `USN: ${usn}`,
    '',
    ''
  ].join('\r\n');
}

export function startSsdpServer({ advertiseHost, bridgePort, usn = DEFAULT_USN, logger = null }) {
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  const location = `http://${advertiseHost}:${bridgePort}/ssdp/description.xml`;

  socket.on('message', (msg, rinfo) => {
    const parsed = parseSsdpRequest(msg);
    if (!parsed || !isMatchingSearchTarget(parsed.st)) {
      return;
    }
    const reply = buildSsdpResponse({
      location,
      st: parsed.st === 'ssdp:all' ? SEARCH_TARGET : parsed.st,
      usn
    });
    const payload = Buffer.from(reply, 'utf8');
    socket.send(payload, 0, payload.length, rinfo.port, rinfo.address, (err) => {
      if (err) {
        logger?.warn('Failed to send SSDP reply', { address: rinfo.address, error: err.message });
      }
    });
  });

  socket.on('error', (err) => {
    logger?.warn('SSDP socket error', { error: err.message });
  });

  return new Promise((resolve, reject) => {
    socket.bind(SSDP_PORT, () => {
      try {
        socket.addMembership(SSDP_ADDRESS);
      } catch (err) {
        logger?.warn('SSDP addMembership failed (non-fatal if multicast unsupported)', { error: err.message });
      }
      logger?.info(`SSDP responder listening on ${SSDP_ADDRESS}:${SSDP_PORT} -> ${location}`);
      resolve({
        location,
        close: () =>
          new Promise((resClose) => {
            try {
              socket.close(() => resClose());
            } catch {
              resClose();
            }
          })
      });
    });

    socket.once('error', (err) => {
      reject(err);
    });
  });
}
