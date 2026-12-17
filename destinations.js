import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

const blocked = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10],
  ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
]) {
  blocked.addSubnet(address, prefix);
}

export class DestinationError extends Error {}

export function parseTarget(value) {
  if (typeof value !== 'string' || value.length > 4096) {
    throw new TypeError('Provide an absolute HTTP or HTTPS URL (up to 4096 characters).');
  }
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) {
    throw new DestinationError('Only HTTP and HTTPS on their default ports, without credentials, are allowed.');
  }
  const host = url.hostname.replace(/\.$/, '');
  if (!host.includes('.') || /\.(localhost|local|internal|home\.arpa)$/i.test(host)
    || (isIP(host) === 4 && blocked.check(host))) {
    throw new DestinationError('The destination must be a public IPv4 address or public hostname.');
  }
  return url;
}

export async function resolvePublicAddress(url) {
  const answers = await lookup(url.hostname, { family: 4, all: true });
  if (!answers.length || answers.some(({ address }) => blocked.check(address))) {
    throw new DestinationError('The hostname does not resolve exclusively to public IPv4 addresses.');
  }
  return answers[0].address;
}
