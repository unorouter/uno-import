> Scope is only what stops you breaking something or sends you down a wrong path for an hour. When a change makes a rule here wrong, fix the rule in the same commit.

Bun plus Elysia worker that turns a character site URL into a uniform card. ONE gluetun VPN, ONE real Chrome (`rebrowser-puppeteer-core`, headful on Xvfb, profile on the `/profile` volume, puppeteer-real-browser was dropped because sites detect it), ONE job at a time. Every rule below follows from those three.

## Debugging a job, in order

1. Egress. `{"public_ip":""}` plus `000` means the tunnel is up but carries nothing, and EVERY job fails with "navigation failed" while the pod looks Running and `/api/health` answers 200. `/api/diag` runs these checks from inside the pod (VPN exit IP, datacat status through the tunnel, the worker Chrome's open tabs), behind the API token and only through Teleport.

```bash
curl -s -H "Authorization: Bearer $(bao kv get -mount=secret -field=API_TOKEN uno-import-env)" http://127.0.0.1:14100/api/diag | jq
```

2. Starved, not broken. A job `queued` for minutes is usually behind someone else's job. Compare the character ids in the log with yours.

```bash
curl -s http://127.0.0.1:14100/api/health   # Teleport route `uno-import`, user unit tsh-uno-import
logcli query --since 30m --limit 20 '{namespace="uno-import", container="api"}'   # Loki, never kubectl logs
```

3. The live browser. `/api/diag` lists the worker Chrome's targets (`browser.targets`), which tells "datacat rejected us" from "our own page died".

`Inspected target navigated or closed` and `Runtime.evaluate timed out` ARE the bug. datacat's 18+ gate navigates the tab away when its Exit button is clicked. `evaluateOnNewDocument` presets `age_gate_ok` to stop it. If these errors return, check the site still reads that flag.

## Traps

- `datacat: not_found` is TRANSIENT (404 on one exit, 200 on another). Never add it to `PERMANENT`, that fails recoverable jobs instantly. The character page loading proves nothing, the API is a separate path.
- The URL in a `not_found` error is the PAGE the evaluate ran on, not the API path that 404d.
- Never shorten `HEALTH_VPN_DURATION_INITIAL`. 15s restarts OpenVPN mid negotiation and manufactures the outage.
- gluetun dials PIA through its `custom` provider, not the PIA provider, whose hardcoded server list went stale twice in November 2026 (`TLS handshake failed`, then `no egress`). `start.sh` in the `uno-import-pia` ConfigMap resolves `nl-amsterdam.privacy.network` on every start through cluster DNS by address (`10.43.0.10`, since gluetun points the pod's shared resolv.conf at its own 127.0.0.1, dead on a restart) and writes the IP into `netherlands.ovpn` (custom rejects a hostname on `remote`). If handshakes fail, check the hostname resolves and refresh from `https://www.privateinternetaccess.com/openvpn/openvpn-strong.zip`. A rotate (`PUT /v1/vpn/status`) reuses the server picked at container start.

## Invariants

- `/api/health` is READINESS, `/api/health/live` is LIVENESS, and they must stay different. Readiness stays 200 on a challenged exit, since failing it would stop the jobs that prove egress works. Liveness 503s after `DEAD_AFTER_CONSECUTIVE_JOB_FAILURES` so the kubelet restarts a dead tunnel, and when jobs wait while the loop made no progress for 25 minutes (a hung or never started loop fails no job, so the streaks alone stayed green for 16 hours on 2026-12-16). One endpoint for both once let a total outage run with the probe green.
- The tab is replaced after EVERY job and Chrome restarts between jobs past `BROWSER_RESTART_AT` of the cgroup limit. A reused tab OOM killed the container and dropped the in-memory queue (2026-11-04). A restart costs one JanitorAI relogin via `ensureJanitorLogin`.
- The streaks that restart the pod count exits that cannot load a page, never failed jobs. A dead or private link says nothing about egress, and counting it let one link restart the pod and drop everyone's queue. An answer that is not an `EXIT_FAULT` ends the job after `SAME_ANSWER_LIMIT` repeats, a 404 or 410 at once.
- Chrome runs in the `browser` container (`uno-import browser`, `src/worker/browser-host.ts`) as its own user, without any secret, and the worker connects over loopback (`BROWSER_URL`). Never give that container an env from the Secret, and never set `shareProcessNamespace`. Without `BROWSER_URL` the worker launches its own Chrome (dev).
- The job deadline depends on `queueDepth()`. Alone gets the long deadline. With others queued it gets `BUSY_JOB_DEADLINE_MS` and the failure is tagged `busy:` so the client says "try again", not "card missing".
- Health and debug routes are NOT exempt from the API token, except `/api/health` and `/api/health/live` for the kubelet. The echo routes record prompt text.
- Every fetch of a URL that comes from a card or a caller goes through `src/adapters/asset-fetch.ts`, our instance of `@unorouter/safe-fetch` (git dependency pinned by commit, shared with the website, https only, allowlisted hosts, public addresses pinned, redirects re-checked). Fix the guard in that repo and bump the pin. Bun's fetch reads `file://` and loopback, so one plain `fetch(url)` on a card supplied URL reads the pod. `bun run build` runs `scripts/check-fetch.ts`, which fails on any other fetch of a non-constant URL unless the line above says `// fetch-ok: <why it cannot carry user input>`. Assets (avatars, sprites, document images) are downloaded by the server with `fetchImage` and a host allowlist per source (`*_ASSET_HOSTS`), never inside the browser, whose Chrome reaches loopback and the cluster like any process in the pod. Only bytes that are a real PNG, JPEG, GIF, WebP or AVIF leave the importer. Chrome itself runs with the managed policy in the Dockerfile that blocks loopback and private addresses for every page. A refused local or private target logs `[asset] refused` and pages.
- The tunnel rule in `infra/cloudflared` routes only `/api/jobs*` and `/openapi/*` on `cards.unorouter.com`. Everything else is a deliberate 404. Gate a route before adding it there.

## JanitorAI

Characters import through the datacat adapter. `janitorai.ts` only handles standalone lorebooks and plugin scripts.

Two creator flags, readable from the page's `window.mbxM` SSR payload before any fetch, decide what is possible.

- `showdefinition: false` strips `personality`, `scenario` and `example_dialogs` from EVERY read path while still sending their `token_counts`. The import silently yields a name with no personality.
- `allow_proxy: false` means generation never routes anywhere the browser can read.

`showdefinition: false` with `allow_proxy: true` is recoverable. `/generateAlpha` in proxy mode returns the assembled prompt to its caller. `unorouter/public/janitor-extract.js.txt` does this in the user's browser and `janitorai-proxy.ts` through the importer's own session. Both flags false is not recoverable by anything we will build.

Private lorebooks come back the same way.

- One prompt is a random draw. Entries fire by keyword and chance under a per prompt cap, even with no keywords. Only many prompts separate the definition (in every prompt) from entries (lines that come and go together). Keys never reach the prompt, they are read off each entry's heading.
- Entries also land after `</example_dialogs>`, outside every block.
- Since late November 2026 `/generateAlpha` returns triggered entries in a separate `user` message starting `<context>`, not in the system prompt. Reading only the system message gives identical prompts and 0 entries. `janitorai-proxy.ts` reads every message and cuts the probe text out.
- `/generateAlpha` is rate limited per account (a burst of about 6, then one per 2s, then 429 `RATE_LIMIT_EXCEEDED`). Recovery paces at 2.1s. Never parallelize it.
- The prompt writes the account's persona name wherever the definition says `{{user}}`. Recovery sends a placeholder name and maps it back.
