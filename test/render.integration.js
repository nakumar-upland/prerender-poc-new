import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { on, once } from 'node:events';
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';

const fixture = `<!doctype html><main id="app"></main><script>
  setTimeout(() => {
    const heading = document.createElement('h1');
    heading.textContent = ['Rendered', 'by JavaScript'].join(' ');
    heading.dataset.ready = 'true';
    document.querySelector('#app').append(heading);
  }, 80);
</script>`;

test('renders client-side content and preserves upstream status on Node.js 22', async (t) => {
  const proxy = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://fixture.example');
    if (pathname === '/blocked') return res.writeHead(403, { 'X-Renderer-Blocked': '1' }).end();
    if (pathname === '/redirect') {
      return res.writeHead(302, { Location: 'http://fixture.example/blocked' }).end();
    }
    res.writeHead(pathname === '/missing' ? 404 : 200, {
      'Content-Type': 'text/html',
      'Set-Cookie': 'seen=1',
    }).end(req.headers.cookie ? 'Cookie leaked across renders' : fixture);
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const api = spawn(process.execPath, ['server.js'], {
    env: { ...process.env, RENDER_PROXY: `http://127.0.0.1:${proxy.address().port}` },
    stdio: 'inherit',
  });
  const exited = once(api, 'exit');
  t.after(async () => {
    api.kill();
    await exited;
    await new Promise((resolve) => proxy.close(resolve));
  });
  const endpoint = 'http://127.0.0.1:3000';
  let ready = false;
  for (let attempt = 0; attempt < 50 && !ready && api.exitCode === null; attempt++) {
    try {
      ready = (await fetch(`${endpoint}/health`)).ok;
    } catch (error) {
      if (error.cause?.code !== 'ECONNREFUSED') throw error;
      await sleep(100);
    }
  }
  assert.ok(ready, 'renderer must start');
  const render = (path, readySelector) => fetch(`${endpoint}/render`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: `http://fixture.example${path}`, readySelector }),
  });
  const plain = await fetch(`http://127.0.0.1:${proxy.address().port}/`);
  assert.doesNotMatch(await plain.text(), /Rendered by JavaScript/);
  const result = await render('/missing', '[data-ready]');
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  const page = await result.json();
  assert.equal(page.finalUrl, 'http://fixture.example/missing');
  assert.equal(page.status, 404);
  assert.match(page.html, /<h1 data-ready="true">Rendered by JavaScript<\/h1>/);
  assert.match((await (await render('/')).json()).html, /<h1 data-ready="true">Rendered by JavaScript<\/h1>/);
  assert.equal((await render('/redirect')).status, 403);
  assert.equal((await render('/', '[')).status, 400);
  const first = render('/slot1', '[never-present]');
  const second = render('/slot2', '[never-present]');
  const slots = new Set();
  for await (const [req] of on(proxy, 'request', { signal: AbortSignal.timeout(6000) })) {
    if (/\/slot[12]$/.test(req.url)) slots.add(req.url);
    if (slots.size === 2) break;
  }
  assert.equal((await render('/')).status, 429);
  assert.deepEqual((await Promise.all([first, second])).map((response) => response.status), [504, 504]);
});
