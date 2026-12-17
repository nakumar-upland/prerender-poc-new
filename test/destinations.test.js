import assert from 'node:assert/strict';
import test from 'node:test';
import { DestinationError, parseTarget, resolvePublicAddress } from '../destinations.js';

test('rejects private, reserved, credentialed, and unsupported destinations', () => {
  for (const url of [
    'http://127.1', 'http://0x7f000001', 'http://169.254.169.254',
    'http://192.168.10.1', 'http://198.18.0.1', 'http://[::ffff:127.0.0.1]',
    'http://[2606:4700:4700::1111]', 'http://localhost.', 'http://printer.local.',
    'http://user:pass@example.com', 'http://example.com:8080', 'file:///etc/passwd',
  ]) {
    assert.throws(() => parseTarget(url), DestinationError, url);
  }
});

test('allows the default ports and connects to the validated IPv4 address', async () => {
  const url = parseTarget('https://1.1.1.1:443/path');
  assert.equal(url.href, 'https://1.1.1.1/path');
  assert.equal(await resolvePublicAddress(url), '1.1.1.1');
});
