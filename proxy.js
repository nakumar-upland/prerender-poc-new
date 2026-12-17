import http from 'node:http';
import net from 'node:net';
import { DestinationError, parseTarget, resolvePublicAddress } from './destinations.js';

const hostPort = Number(process.env.RENDER_PORT ?? 17383);
if (!Number.isInteger(hostPort) || hostPort < 1024 || hostPort > 65535) {
  throw new Error('RENDER_PORT must be an integer between 1024 and 65535.');
}
const localHosts = new Set([`127.0.0.1:${hostPort}`, `localhost:${hostPort}`]);

function headersForForwarding(headers) {
  const result = { ...headers };
  for (const name of [
    ...(headers.connection ?? '').split(',').map((header) => header.trim().toLowerCase()),
    'connection', 'keep-alive', 'proxy-connection', 'proxy-authorization',
    'proxy-authenticate', 'transfer-encoding', 'te', 'trailer', 'upgrade',
  ]) {
    delete result[name];
  }
  return result;
}

async function forward(req, res) {
  const url = parseTarget(req.url);
  if (url.protocol !== 'http:') throw new DestinationError('HTTPS requires a tunnel.');
  const address = await resolvePublicAddress(url);
  if (res.destroyed) return;
  const upstream = http.request({
    hostname: address,
    port: 80,
    path: `${url.pathname}${url.search}`,
    method: req.method,
    headers: { ...headersForForwarding(req.headers), host: url.host },
    agent: false,
  }, (response) => {
    res.writeHead(response.statusCode, headersForForwarding(response.headers));
    response.on('error', () => res.destroy());
    response.pipe(res);
  });
  upstream.setTimeout(15000, () => upstream.destroy(new Error('Upstream timed out')));
  upstream.on('error', () => {
    if (res.headersSent) res.destroy();
    else res.writeHead(502).end();
  });
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
}

async function tunnel(req, client, head) {
  if (!/^[a-z0-9.-]+:443$/i.test(req.url)) {
    throw new DestinationError('Only HTTPS tunnels on port 443 are allowed.');
  }
  const address = await resolvePublicAddress(parseTarget(`https://${req.url}`));
  if (client.destroyed) return;
  const upstream = net.connect(443, address);
  upstream.setTimeout(15000, () => upstream.destroy(new Error('Upstream timed out')));
  client.once('close', () => upstream.destroy());
  let connected = false;
  upstream.once('error', () => {
    if (connected) client.destroy();
    else client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
  });
  upstream.once('close', () => {
    if (connected) client.end();
  });
  upstream.once('connect', () => {
    connected = true;
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) upstream.write(head);
    client.pipe(upstream).pipe(client);
  });
}

const proxy = http.createServer({ requestTimeout: 15000 }, (req, res) => {
  forward(req, res).catch((error) => {
    if (error instanceof DestinationError || error instanceof TypeError) {
      res.writeHead(403, { 'X-Renderer-Blocked': '1' }).end();
    } else {
      res.writeHead(502, { 'X-Renderer-Upstream-Error': '1' }).end();
    }
  });
});
proxy.on('connect', (req, client, head) => {
  client.on('error', () => client.destroy());
  tunnel(req, client, head).catch((error) => {
    const status = error instanceof DestinationError ? '403 Forbidden' : '502 Bad Gateway';
    client.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
  });
});
proxy.listen(3128, '0.0.0.0');

const ingress = http.createServer({
  requestTimeout: 5000,
  headersTimeout: 5000,
  connectionsCheckingInterval: 1000,
}, (req, res) => {
  if (!localHosts.has(req.headers.host)) {
    req.resume();
    return res.writeHead(403, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    }).end(JSON.stringify({ error: 'invalid_host', message: 'Use the local renderer address.' }));
  }
  const upstream = http.request({
    hostname: 'renderer',
    port: 3000,
    path: req.url,
    method: req.method,
    headers: headersForForwarding(req.headers),
    agent: false,
  }, (response) => {
    res.writeHead(response.statusCode, headersForForwarding(response.headers));
    response.on('error', () => res.destroy());
    response.pipe(res);
  });
  upstream.setTimeout(18000, () => upstream.destroy(new Error('Renderer timed out')));
  upstream.on('error', () => {
    if (res.headersSent) res.destroy();
    else res.writeHead(502, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    }).end(JSON.stringify({ error: 'renderer_unavailable', message: 'The renderer is not responding.' }));
  });
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
});
ingress.listen(3000, '0.0.0.0');
