# SwissDev.tools Dev Helper

A Manifest V3 Chrome extension for profiling network requests and defining rewrite, proxy, mock, CSS-injection, and watchdog-notification rules while you develop. All configuration and captured data stay local to your device — see [`PRIVACY.md`](./PRIVACY.md). Also includes a relay, scoped only to swissdev.tools, that lets that site's own browser-based tools bypass CORS and mixed-content restrictions.

## App layout

- `manifest.json`: MV3 entrypoints, including the two content scripts (isolated-world `injector.js` and a MAIN-world `mock-interceptor.js`).
- `app/background/service-worker.js`: runtime state, profiling capture, proxy enforcement, DNR rule sync, and popup/content-script messaging.
- `app/background/dnr.js`: compiles rewrite rules and header overrides into `declarativeNetRequest` dynamic rules.
- `app/popup/`: popup UI for profiling, rewrite rules, proxy rules, mock rules, CSS rules, and watchdog rules.
- `app/devtools/`: the "SwissDev" DevTools panel. `devtools.js` (the hidden DevTools page) collects `chrome.devtools.network` requests from the moment DevTools opens; `panel.js` lists them, reads a response body when a request is selected, and sends requests, bodies and tokens on to the swissdev.tools tools; its Health view runs `health.js`.
- `app/shared/`: shared schema, storage, and validation helpers used by both the background and the popup, and `theme.css`, the theme tokens the popup and the panel share.
- `app/content/injector.js`: applies active CSS rules on matching pages, and bridges mock rules into the page.
- `app/injected/mock-interceptor.js`: MAIN-world script that intercepts `fetch()` and returns mocked responses for matching rules.

## Feature status

- **Profiling**: a per-domain cumulative request-time chart, and a Requests list (headers and body as sent, memory only) where each request can be copied as cURL or opened in the swissdev.tools HTTP tool (`#dh=<one-time token>`, taken back with `DEV_HELPER_TAKE_REQUEST`; relay API 3). (Trimmed from an earlier version that also had a stats grid, waterfall timeline, and per-request table — those were redundant with Chrome's own Network tab; see git history if they're ever worth reviving.)
- **DevTools panel**: requests with request and response bodies (no `debugger` permission: `chrome.devtools.network` gives bodies while DevTools is open). Buttons: HTTP tool, Copy cURL, Response/Request body → JSON, Set as Diff A / Diff with A, and JWT (every token found in the headers, URL and bodies). Each opens the tool through `RUNTIME_SEND_TO_TOOL`: the service worker stores the data under a one-time token (`chrome.storage.session`, 5 min, 3 MB cap) and opens `swissdev.tools/<tool>/#dh=<token>`; `DEV_HELPER_TAKE_REQUEST` answers with `{ tool, curl, data }` and the page refuses a token meant for another tool (relay API 4). Only the extension's own pages may send `RUNTIME_SEND_TO_TOOL` — content scripts reach the same listener.
- **Health checks** (`app/devtools/health.js`, the panel's Health view): fixed rules over the captured HAR entries, no server and no bodies needed — tokens in URLs / Authorization sent to another site / credentials over plain HTTP, failing endpoints, duplicate calls (same request within 2 s), N+1 (one endpoint shape with id segments, 5+ distinct URLs within 3 s), slow endpoints (median TTFB), big or uncompressed payloads, heavy Cookie headers, sequential "waterfall" chains, CORS preflights, static files with no caching, and API redirects. Thresholds are in `LIMITS`. `SDTHealth.run(entries, { pageUrl })` is pure, so it can be tested in Node; `SDTHealth.report()` gives Markdown with secrets redacted (`safeUrl`). `SDTHealth.aiInput()` is the shorter input for the AI review (endpoint shapes only, cut to ~5.5k chars; `hideHosts` swaps host names for stand-ins).
- **AI review** (`app/devtools/ai.html`, `ai-page.js`, `ai.js`): the panel hands the findings to the service worker (tool `ai`), which opens the extension's own `ai.html#dh=<token>`; only extension pages may take that entry (`RUNTIME_TAKE_HANDOFF`). It runs Chrome's built-in model (`LanguageModel`, Chrome 138+) there, in a top-level tab, because DevTools panels are cross-origin frames where the Prompt API isn't allowed. "Ask SwissDev.tools AI" hands the host-less input to swissdev.tools (tool `ask`, relay API 5), whose home page opens it in the command palette's Ask AI.
- **Proxy rules**: every active rule is compiled into one PAC script (`FindProxyForURL`), applied once via `chrome.proxy.settings`. Chrome evaluates it per-connection, so only requests matching a rule's pattern actually go through that rule's proxy; everything else falls through to `DIRECT`. (Replaced an earlier design that called `chrome.proxy.settings.set()`/`.clear()` reactively from `onBeforeRequest` — that only ever flipped one global setting on/off based on whichever request fired most recently, so on any page with a realistic mix of matching and non-matching traffic, whether your target request actually got proxied came down to request-ordering luck. PAC evaluation is Chrome's own per-request mechanism, so there's no such race.)
- **Rewrite rules & header overrides**: compiled into MV3 dynamic `declarativeNetRequest` rules.
- **Mock rules**: intercepts a page's own `fetch()` and `XMLHttpRequest` calls and returns a locally-defined response — no backend involved. A rule set to "Every request" is instead a declarativeNetRequest session rule redirecting to a `data:` URL, so it also answers scripts, stylesheets, images and fonts (status always 200, only `content-type` kept).
- **CSS rules**: injects a stylesheet into matching pages via a `<link>` tag — an absolute URL or a bundled extension asset. (Used to also support bundled-JS injection under an "Asset Type" choice; dropped since MV3's remote-code restriction meant JS could only ever be a pre-bundled extension file, never a paste-a-URL rule like everything else here, and it saw barely any real use.)
- **Watchdog rules**: matches on URL regex + method + a status filter (`ANY`, an exact code, or a class like `4xx`) against every completed request, independent of whether Profiling is on. A match logs to a capped in-memory list, sets a toolbar badge count, and fires a desktop notification (throttled per-rule to once per 5s).

## Packaging & Chrome Web Store submission

- `scripts/build-store-zip.sh` builds the **manual-install** zip served from swissdev.tools/extension/ — its manifest keeps the `key` field (see the script's own header comment for why). `scripts/build-cws-submission-zip.sh` builds the file to actually upload to the Chrome Web Store Developer Dashboard, with that field stripped — **the Store rejects a manifest that has it.** See `STORE_LISTING.md`'s "Packaging" section for the full story.
- `STORE_LISTING.md` has the single-purpose statement, per-permission justifications, and data-disclosure answers for the Developer Dashboard.
- `PRIVACY.md` is the extension's privacy policy.

## Legacy reference (MV2)

`assets/`, `markups/`, and `background.html` are the original pre-MV3 extension files, kept only as behavioral reference for the rewrite above. They are not part of the MV3 manifest and are excluded from the Chrome Web Store package.

## Next steps

1. Add automated test coverage — the repo currently has none; the DNR compiler and validation logic in `app/shared/validation.js` are the highest-value places to start.
2. Add an options/debug surface for deeper troubleshooting.
