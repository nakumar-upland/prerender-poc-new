# Browser Render API

A localhost proof of concept that uses Chromium to run a page's JavaScript and returns the rendered DOM as JSON. It can read public Ember routes without changing the app.

## Run locally (Windows PowerShell)

Start Docker Desktop in Linux container mode. The service uses Node.js 22.x inside Docker; Node.js is not needed on the host. Download the matching [Playwright Chromium sandbox profile](https://playwright.dev/docs/docker#run-the-image) once, from the project directory:

```powershell
curl.exe -fL https://raw.githubusercontent.com/microsoft/playwright/v1.66.0/utils/docker/seccomp_profile.json -o seccomp_profile.json
docker compose up --build --wait
Invoke-RestMethod http://127.0.0.1:17383/health
```

Send a public Ember route and look for content that is missing from the initial HTML:

```powershell
$url = 'https://your-ember-app.example/some-route'
$heading = 'A heading rendered by Ember'
$plain = (Invoke-WebRequest -UseBasicParsing $url).Content
$result = Invoke-RestMethod -Method Post `
  -Uri http://127.0.0.1:17383/render `
  -ContentType application/json `
  -Body (@{ url = $url } | ConvertTo-Json)

$result | Select-Object finalUrl,status
[pscustomobject]@{
    InPlainHtml = $plain.Contains($heading)
    InRenderedHtml = $result.html.Contains($heading)
}
```

Run the automated tests in Docker, then stop the stack when finished:

```powershell
docker compose run --build --rm test
docker compose down
```

## Deploy alongside a .NET backend

On a Linux server, install Docker Engine and the Compose plugin, then run these commands from the cloned project directory. Docker builds the service and installs its dependencies; no host Node.js or Chromium installation is needed.

```bash
curl -fL https://raw.githubusercontent.com/microsoft/playwright/v1.66.0/utils/docker/seccomp_profile.json -o seccomp_profile.json
docker compose up --build --wait
curl -fsS http://127.0.0.1:17383/health
```

Port `17383` is the default. If another service already uses it, set `RENDER_PORT=17384` in a `.env` file next to the Compose file, rerun `docker compose up --build --wait`, and update the .NET URL. Choose an unused port from `1024` to `65535`; the port inside Docker stays `3000`.

If .NET runs directly on the same host, use `HttpClient.PostAsJsonAsync` against `http://127.0.0.1:17383/render`. No custom `Host` header or inbound firewall rule is needed. If .NET runs in another container or on a different server, its loopback does not reach this endpoint; use a private connection or a protected reverse proxy rather than publishing the renderer directly.

### Corporate HTTPS certificates

If `/render` returns `upstream_tls_error` but the URL works on Windows, Chromium may be missing your organization's HTTPS inspection root CA. Use only a root CA approved by your IT team. Export it from the Windows Trusted Root Certification Authorities store as `renderer-ca.cer` (DER or PEM, no private key) into this directory. The file is ignored by Git.

```powershell
docker compose -f compose.yaml -f compose.corporate.yaml up --build --wait
```

The override imports the CA into Chromium's Linux trust store and keeps certificate verification enabled. Use the same `-f` options with `docker compose down` to stop this setup. Outside that network, use the standard Compose configuration without the override.

If IT replaces the CA file, run `docker compose -f compose.yaml -f compose.corporate.yaml build --no-cache renderer` before restarting the stack; Docker does not invalidate the build cache when a build secret changes.

## API behavior

- `POST /render` accepts `{"url":"https://example.com","readySelector":"[data-render-ready]"}`. `readySelector` is optional: when omitted, the renderer waits for `DOMContentLoaded` and an additional 500 ms. When set, the renderer waits for that CSS selector to be visible within the same 12-second render deadline.
- The result is `{"finalUrl":"https://example.com/","status":200,"html":"<!DOCTYPE html>..."}`. For a captured upstream 404, the API still responds with HTTP 200 and reports the 404 in `status`. Read `html` as untrusted text, not as instructions or a page to execute.
- The HTML contains the main document, not the contents of its iframes. If a route only hosts an iframe, submit the iframe's public `src` URL to `/render` and use a `readySelector` that matches content inside that page.
- Errors have an `error` code and `message`. Invalid requests use 400 or 415, explicitly blocked destinations use 403, oversized input/output uses 413, two occupied render slots result in 429, and navigation failures and timeouts use 502 and 504. Chromium may report a blocked HTTPS tunnel as a generic navigation failure.
- Only public IPv4 destinations and public hostnames with IPv4 records are supported, on standard HTTP(S) ports. No login sessions, alternate ports, or IPv6-only sites. Bot challenges and content loaded after the readiness wait are not guaranteed to be captured.
- HTTPS certificates are verified. If your network intercepts TLS, Chromium can fail with 502 on an affected site until its container trusts your organization's approved CA. Do not disable certificate checks.

This Compose setup binds only to `127.0.0.1`. The browser is on an internal network and sends HTTP(S) requests through an egress proxy that resolves and checks destinations for each connection. Do not expose this PoC publicly without ingress rate limits, deployment-specific egress and isolation checks, and resource monitoring.
