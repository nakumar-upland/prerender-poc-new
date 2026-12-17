import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium, errors } from 'playwright';
import { DestinationError, parseTarget } from './destinations.js';

const timeout = 12000;
const bodyLimit = 8192;
const outputLimit = 2 * 1024 * 1024;
const concurrency = 2;
let active = 0;

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const browser = await chromium.launch({
  chromiumSandbox: true,
  proxy: { server: process.env.RENDER_PROXY ?? 'http://egress:3128', bypass: '<-loopback>' },
  args: ['--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
});

function json(res, status, data) {
  if (!res.destroyed) {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    }).end(JSON.stringify(data));
  }
}

async function readInput(req) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new ApiError(415, 'content_type', 'Send an application/json body.');
  }
  if (Number(req.headers['content-length']) > bodyLimit) {
    throw new ApiError(413, 'body_too_large', 'The request body exceeds 8 KiB.');
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > bodyLimit) {
      req.resume();
      throw new ApiError(413, 'body_too_large', 'The request body exceeds 8 KiB.');
    }
    chunks.push(chunk);
  }
  let input;
  try {
    input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new ApiError(400, 'invalid_json', 'The request body is not valid JSON.');
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ApiError(400, 'invalid_input', 'Provide a JSON object with a URL.');
  }
  const { url, readySelector } = input;
  if (readySelector !== undefined && (typeof readySelector !== 'string'
    || !readySelector.trim() || readySelector.length > 256)) {
    throw new ApiError(400, 'invalid_selector', 'Provide a non-empty CSS selector up to 256 characters.');
  }
  try {
    return { url: parseTarget(url).href, readySelector };
  } catch (error) {
    if (error instanceof DestinationError) throw new ApiError(403, 'blocked_destination', error.message);
    if (error instanceof TypeError) throw new ApiError(400, 'invalid_url', 'Provide a valid absolute URL.');
    throw error;
  }
}

async function render({ url, readySelector }, res) {
  const deadline = AbortSignal.timeout(timeout);
  const disconnect = new AbortController();
  const disconnected = () => disconnect.abort();
  res.once('close', disconnected);
  if (res.destroyed) disconnected();
  const signal = AbortSignal.any([deadline, disconnect.signal]);
  let context;
  let closing;
  const closeContext = () => closing ??= context.close();
  const abort = () => {
    closeContext().catch((error) => console.error('Browser context cleanup failed:', error.name));
  };
  try {
    signal.throwIfAborted();
    context = await browser.newContext({ acceptDownloads: false, serviceWorkers: 'block' });
    signal.throwIfAborted();
    signal.addEventListener('abort', abort, { once: true });
    const page = await context.newPage();
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
    if (!response) throw new ApiError(502, 'upstream_error', 'The browser did not receive an HTTP response.');
    const headers = response.headers();
    if (response.status() === 403 && headers['x-renderer-blocked'] === '1') {
      throw new ApiError(403, 'blocked_destination', 'The egress proxy rejected the destination.');
    }
    if (response.status() === 502 && headers['x-renderer-upstream-error'] === '1') {
      throw new ApiError(502, 'upstream_error', 'The egress proxy could not reach the page.');
    }
    if (readySelector !== undefined) {
      const valid = await page.evaluate((selector) => {
        try {
          document.querySelector(selector);
          return true;
        } catch (error) {
          if (error.name !== 'SyntaxError') throw error;
          return false;
        }
      }, readySelector);
      if (!valid) throw new ApiError(400, 'invalid_selector', 'Provide a valid CSS selector.');
      await page.locator(`css=${readySelector}`).first().waitFor({ state: 'visible', timeout });
    } else {
      await sleep(500, undefined, { signal });
    }
    const html = await page.content();
    signal.throwIfAborted();
    if (Buffer.byteLength(html) > outputLimit) {
      throw new ApiError(413, 'html_too_large', 'The rendered HTML exceeds 2 MiB.');
    }
    return { finalUrl: page.url(), status: response.status(), html };
  } catch (error) {
    if (deadline.aborted || error instanceof errors.TimeoutError) {
      throw new ApiError(504, 'render_timeout', 'The page did not become ready within 12 seconds.');
    }
    if (disconnect.signal.aborted || error instanceof ApiError) throw error;
    if (error instanceof Error && /^page\.goto: net::ERR_CERT_[A-Z_]+ /.test(error.message)) {
      throw new ApiError(502, 'upstream_tls_error', 'Chromium could not verify the site certificate. If your network intercepts HTTPS, configure the renderer to trust your approved root CA.');
    }
    console.error('Browser render failed:', error.name);
    throw new ApiError(502, 'upstream_error', 'The browser could not render the page.');
  } finally {
    res.off('close', disconnected);
    signal.removeEventListener('abort', abort);
    if (context) await closeContext();
  }
}

const server = http.createServer({
  requestTimeout: 5000,
  headersTimeout: 5000,
  connectionsCheckingInterval: 1000,
}, async (req, res) => {
  try {
    if (req.method === 'GET' && req.url === '/health') {
      const ready = browser.isConnected();
      return json(res, ready ? 200 : 503, { status: ready ? 'ok' : 'unavailable' });
    }
    if (req.url !== '/render') throw new ApiError(404, 'not_found', 'Use POST /render.');
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      throw new ApiError(405, 'method_not_allowed', 'Use POST /render.');
    }
    if (active >= concurrency) {
      res.setHeader('Retry-After', '1');
      throw new ApiError(429, 'busy', 'Both render slots are occupied. Try again shortly.');
    }
    active++;
    try {
      json(res, 200, await render(await readInput(req), res));
    } finally {
      active--;
    }
  } catch (error) {
    if (res.destroyed) return;
    req.resume();
    if (error instanceof ApiError) return json(res, error.status, { error: error.code, message: error.message });
    console.error('Unexpected API failure:', error.name);
    return json(res, 500, { error: 'internal_error', message: 'Unexpected renderer failure.' });
  }
});
server.listen(3000, '0.0.0.0');
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    server.close();
    browser.close().catch((error) => {
      console.error('Browser shutdown failed:', error.name);
      process.exitCode = 1;
    });
  });
}
