import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseSsdpRequest,
  isMatchingSearchTarget,
  buildSsdpResponse,
  SEARCH_TARGET
} from '../src/ssdp.js';

test('parseSsdpRequest parses M-SEARCH packets case-insensitively', () => {
  const pkt = [
    'M-SEARCH * HTTP/1.1',
    'HOST: 239.255.255.250:1900',
    'MAN: "ssdp:discover"',
    'mx: 3',
    `st: ${SEARCH_TARGET}`,
    '',
    ''
  ].join('\r\n');

  const parsed = parseSsdpRequest(Buffer.from(pkt));
  assert.deepEqual(parsed, {
    method: 'M-SEARCH',
    st: SEARCH_TARGET,
    man: '"ssdp:discover"',
    mx: '3'
  });

  assert.equal(parseSsdpRequest('NOTIFY * HTTP/1.1\r\n\r\n'), null);
});

test('isMatchingSearchTarget and buildSsdpResponse format valid UPnP responses', () => {
  assert.equal(isMatchingSearchTarget(SEARCH_TARGET), true);
  assert.equal(isMatchingSearchTarget('ssdp:all'), true);
  assert.equal(isMatchingSearchTarget('upnp:rootdevice'), true);
  assert.equal(isMatchingSearchTarget('urn:other:device:1'), false);

  const response = buildSsdpResponse({
    location: 'http://192.168.1.50:8787/ssdp/description.xml',
    st: SEARCH_TARGET
  });
  assert.match(response, /^HTTP\/1\.1 200 OK\r\n/);
  assert.match(response, /LOCATION: http:\/\/192\.168\.1\.50:8787\/ssdp\/description\.xml\r\n/);
  assert.match(response, /ST: urn:schemas-smartthings-tesla:device:TeslaBridge:1\r\n/);
});
