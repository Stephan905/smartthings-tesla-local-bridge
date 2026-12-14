import crypto from 'node:crypto';
import http from 'node:http';
import { TeslaApiError } from './teslaClient.js';
import { SEARCH_TARGET } from './ssdp.js';

const MAX_BODY_BYTES = 64 * 1024;
const HARD_ABORT_BYTES = 1024 * 1024;

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(body)),
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(body);
}

function sendXml(res, statusCode, xml) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/xml; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(xml))
  });
  res.end(xml);
}

function constantTimeTokenMatch(provided, expected) {
  const digestA = crypto.createHash('sha256').update(String(provided || '')).digest();
  const digestB = crypto.createHash('sha256').update(String(expected || '')).digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let tooLarge = false;

    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > HARD_ABORT_BYTES) {
        req.destroy();
        reject(new TeslaApiError(413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds 64KB limit.'));
        return;
      }
      if (totalBytes > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (tooLarge) {
        reject(new TeslaApiError(413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds 64KB limit.'));
        return;
      }
      if (totalBytes === 0) {
        resolve({});
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new TeslaApiError(400, 'INVALID_JSON', 'Request body must be valid JSON.'));
      }
    });

    req.on('error', (err) => {
      reject(new TeslaApiError(400, 'BODY_READ_ERROR', err.message));
    });
  });
}

function escapeXml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

export function buildDescriptionXml(config) {
  const baseUrl = `http://${escapeXml(config.bridgeAdvertiseHost)}:${config.bridgePort}`;
  return `<?xml version="1.0" encoding="utf-8"?>
<root xmlns="urn:schemas-upnp-org:device-1-0">
  <specVersion>
    <major>1</major>
    <minor>0</minor>
  </specVersion>
  <URLBase>${baseUrl}</URLBase>
  <device>
    <deviceType>${SEARCH_TARGET}</deviceType>
    <friendlyName>SmartThings Tesla Local Bridge</friendlyName>
    <manufacturer>SmartThings Tesla Community</manufacturer>
    <modelName>SmartThings Tesla Bridge</modelName>
    <modelNumber>1.0</modelNumber>
    <UDN>uuid:smartthings-tesla-local-bridge</UDN>
  </device>
</root>
`;
}

export function createBridgeServer({ config, vehicleManager, teslaClient, logger = null }) {
  const server = http.createServer(async (req, res) => {
    const method = req.method || 'GET';
    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;

    try {
      if (method === 'GET' && pathname === '/health') {
        sendJson(res, 200, {
          ok: true,
          service: 'smartthings-tesla-bridge',
          domain: config.teslaDomain,
          advertise_host: config.bridgeAdvertiseHost,
          port: config.bridgePort,
          metrics: teslaClient?.metrics || {}
        });
        return;
      }

      if (method === 'GET' && pathname === '/ssdp/description.xml') {
        sendXml(res, 200, buildDescriptionXml(config));
        return;
      }

      if (pathname.startsWith('/api/')) {
        if (config.bridgeApiToken) {
          const authHeader = req.headers.authorization || '';
          const provided = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
          if (!provided || !constantTimeTokenMatch(provided, config.bridgeApiToken)) {
            sendJson(res, 401, { ok: false, error: 'UNAUTHORIZED', message: 'Invalid or missing bearer token.' });
            return;
          }
        }

        if (method === 'GET' && pathname === '/api/vehicles') {
          const vehicles = await vehicleManager.listVehicles();
          sendJson(res, 200, { ok: true, vehicles });
          return;
        }

        const stateMatch = pathname.match(/^\/api\/vehicles\/([^/]+)\/state$/);
        if (method === 'GET' && stateMatch) {
          const vin = decodeURIComponent(stateMatch[1]);
          const refresh = parsedUrl.searchParams.get('refresh') === 'true';
          const wake = parsedUrl.searchParams.get('wake') === 'true';
          const vehicle = await vehicleManager.getVehicleState(vin, { refresh, wake });
          sendJson(res, 200, { ok: true, vehicle });
          return;
        }

        const refreshMatch = pathname.match(/^\/api\/vehicles\/([^/]+)\/refresh$/);
        if (method === 'POST' && refreshMatch) {
          const vin = decodeURIComponent(refreshMatch[1]);
          const body = await readJsonBody(req);
          const vehicle = await vehicleManager.getVehicleState(vin, {
            refresh: true,
            wake: Boolean(body?.wake)
          });
          sendJson(res, 200, { ok: true, vehicle });
          return;
        }

        const commandMatch = pathname.match(/^\/api\/vehicles\/([^/]+)\/command$/);
        if (method === 'POST' && commandMatch) {
          const vin = decodeURIComponent(commandMatch[1]);
          const body = await readJsonBody(req);
          const action = typeof body?.action === 'string' ? body.action.trim() : '';
          if (!action) {
            throw new TeslaApiError(400, 'MISSING_ACTION', 'JSON body must include an "action" field.');
          }
          const result = await vehicleManager.executeCommand(vin, action, body);
          sendJson(res, 200, result);
          return;
        }
      }

      sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: `Route not found: ${method} ${pathname}` });
    } catch (err) {
      const status = Number.isInteger(err?.statusCode) ? err.statusCode : err?.code === 'NO_TOKENS' ? 503 : 500;
      const code = err?.code || 'INTERNAL_ERROR';
      logger?.error('HTTP request error', { method, pathname, status, code, message: err?.message });
      sendJson(res, status, {
        ok: false,
        error: code,
        message: err?.message || 'Internal server error'
      });
    }
  });

  return server;
}
