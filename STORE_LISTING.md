# Chrome Web Store submission notes

Working notes for the Developer Dashboard fields. Not shipped in the extension package — reference only.

## Single purpose

> SwissDev.tools Dev Helper is a web development debugging toolkit: it lets developers see which domains are consuming request time, define rules to rewrite/redirect URLs, override headers, route traffic through a proxy, mock API responses, inject CSS, and get notified the moment a matching request completes (a watchdog rule), and inspect a page's API requests in a DevTools panel that checks them for common problems (repeated calls, N+1, slow or failing endpoints, leaked tokens) — all for pages they are actively developing or testing against. It also includes a small relay, scoped only to swissdev.tools (the free browser-based dev-tool site from the same developer), that lets that site's own tools bypass CORS and mixed-content restrictions when the user is testing against their own local/dev servers.

Everything in the extension serves that one purpose (inspecting and locally modifying network behavior for development/debugging). If a reviewer pushes back on "single purpose" because of the number of features, the fallback framing is: all four rule types, profiling, the DevTools panel with its Health checks and AI review of those findings, and the swissdev.tools relay are different facets of the same activity — controlling and observing network requests during development — not unrelated features bolted together. If a reviewer questions the swissdev.tools branding on an otherwise general-purpose extension: the extension is built by the same developer as swissdev.tools and works standalone on any site without it — the name and relay are a deliberate cross-promotion between two tools from the same author, not a restriction of scope.

## Permission justifications

Paste one of these into the corresponding field in the dashboard's Permissions tab.

**storage**
> Used to save the user's rewrite/proxy/mock/script rules and settings locally via `chrome.storage.local`, so their configuration persists across browser sessions. Nothing is synced or transmitted off-device.

**webRequest**
> Used read-only to capture request timing, method, type, and status for the extension's network profiling feature — and, while the user has Profiling on, each request's headers and body, kept in memory so the user can copy a request as a curl command or open it in the swissdev.tools HTTP client to edit and resend (only when they click to) — and to read the Set-Cookie response header of requests the user sends through the swissdev.tools relay (fetch() hides that header, so it's the only way to show the user the full response they asked for). The extension does not use webRequest to block, redirect, or modify requests — that's handled separately via declarativeNetRequest.

**declarativeNetRequest**
> Used to apply the URL-rewrite and header-override rules the user defines, via Chrome's built-in declarative rule engine, so live traffic can be redirected or have headers modified for testing, and Mock rules the user sets to "Every request", which answer a matching script, stylesheet, image or API call with the response they wrote (a redirect to a data: URL). Also used to attach a Cookie header the user entered to a request they send through the swissdev.tools relay (fetch() can't set that header itself), via a short-lived session rule scoped to that single request and removed as soon as it completes.

**proxy**
> Used to apply a PAC script compiled from the user's Proxy Rules, so requests matching a rule's URL pattern are routed through the proxy server they configured for that rule, while everything else continues direct.

**tabs** — no longer requested (since 3.8.1). The extension only reads a tab's URL to pick which script/mock rules apply, and `<all_urls>` host access already allows that; opening a tab, querying tabs by URL and messaging a content script need no permission. If the Dashboard still lists a justification field for it, it's from the previous version's manifest and disappears with this upload.

**notifications**
> Used to show a desktop notification when a user-defined Watchdog rule matches a completed request (e.g. an error status code, or a specific endpoint), so they don't have to keep the Network tab open and watch it themselves.

**host_permissions: `<all_urls>`**
> The extension's core purpose is letting the user apply their own rewrite/proxy/mock/script rules to any site they choose to debug against, rather than a fixed set of domains. Because the target site is user-selected and unpredictable ahead of time (any site a developer might be testing), broad host access is required for the rules to be able to run wherever the user points them.

**DevTools panel (`devtools_page`, no permission to justify)**
> Not a permission, but worth a line in the reviewer notes if asked: since 3.6 the extension adds a "SwissDev" panel to Chrome DevTools. It lists the inspected tab's requests with their response bodies, read through `chrome.devtools.network` only while DevTools is open, kept in the panel's memory, and handed to a swissdev.tools tool (HTTP, JSON, JWT, Diff) only when the user clicks one of its buttons, inside the browser, with a one-time code. Since 3.7 its Health view also runs fixed checks over those requests, locally in the panel; nothing is sent anywhere. Since 3.8 an "AI review" button opens an extension page with the findings (no headers, bodies or query values), where the user can run Chrome's built-in on-device model (Prompt API, no permission needed), or choose to open swissdev.tools, whose own AI (covered by the website's privacy policy) is then asked about them with host names replaced. The extension makes no request to any server for this.

**Remote code**
> No — Dev Helper does not execute or fetch any remote code. All JavaScript is bundled in the extension package (including the mock-interception asset), and Chrome Web Store review covers 100% of the code that runs. (An earlier version let a rule inject a bundled JS asset onto a page; that was dropped for being high-friction and rarely used, so this is now even more straightforwardly true.)

## Data disclosure (Privacy practices tab)

- Does the extension collect user data? **No.**
- All categories (personally identifiable info, health info, financial info, authentication info, personal communications, location, web history, user activity, website content) — mark **not collected**.
- Privacy policy URL: `https://swissdev.tools/privacy/` — a real page on the extension's own associated site, styled to match it. `PRIVACY.md` in this repo keeps a copy for developers browsing the source and now points back at that page as canonical.
- Certify: "I do not sell or transfer user data to third parties" and "I do not use or transfer user data for purposes unrelated to the item's single purpose" — both true here.

## Listing description drafts

**Short description** (132 char max — the original draft here was 146 and would have failed the same way the manifest description did; verify length before pasting anything into a Dashboard field with a hard cap):
> Rewrite, proxy, and mock requests, watch for matches, and profile per-domain time — plus a CORS-bypass relay for swissdev.tools.

**Detailed description** (draft — expand as needed):
> SwissDev.tools Dev Helper is a network debugging toolkit for developers. It lets you:
>
> - **Rewrite** URLs and override request/response headers, compiled into Chrome's declarativeNetRequest engine.
> - **Proxy** matching traffic through a server you configure.
> - **Mock** API responses locally by intercepting fetch() and XHR calls — or any script, stylesheet or image — with no backend required to test error states, empty states, or unreleased API shapes.
> - **Inject** a CSS stylesheet into matching pages — an absolute URL or a bundled extension asset.
> - **Watch** for a matching request completing — a webhook landing, an intermittent error — and get a desktop notification the moment it happens, without babysitting the Network tab.
> - **Profile** which domains are consuming the most cumulative request time, and copy any captured request as cURL or open it in the swissdev.tools HTTP client to edit and resend.
> - **Inspect** requests and their response bodies in a SwissDev panel in Chrome DevTools, and send a request to the HTTP client, a body to the JSON viewer, a token to the JWT decoder, or two responses to the Diff tool in one click.
> - **Check** an app's API traffic for common problems — the same call made twice, one call per item (N+1), calls that wait for each other, slow or failing endpoints, large or uncompressed payloads, missing caching, CORS preflights, and tokens in URLs or sent to other sites — each with the requests behind it and how to fix it. Runs entirely in your browser.
>
> Works standalone on any site you're developing against. It also pairs with [swissdev.tools](https://swissdev.tools) — a free collection of browser-based dev tools (JSON, JWT, HTTP client, and more) from the same developer — relaying that site's requests past CORS and mixed-content restrictions when you're testing against your own local or dev servers.
>
> All rules and captured data stay on your device — this extension doesn't collect, transmit, or sell any data. See the privacy policy for details.

## Listing copy v2 (draft, Nov 2026) — leads with the CORS-free API client

Why: the most searched-for thing this extension does is let a browser page call any API without CORS errors — together with the swissdev.tools HTTP client that's "a Postman-like client in a tab, no account". v1 led with rewrite/proxy/mock rules, which few people search for. Every claim below stays inside the permission justifications above (reviewers compare them). Paste into the Dashboard after checking lengths.

**Short description** (132 max — this one is 129):
> Call any API from your browser without CORS errors, and rewrite, mock or proxy requests while you debug. No account, no tracking.

**Detailed description:**
> **Test any API from your browser — no CORS errors, no account.**
>
> Dev Helper pairs with the free HTTP client at swissdev.tools: a Postman-like tool that runs in a browser tab, with tabs, environments ({{variables}}), GraphQL, tests and "Run all". Browsers block a web page from reading another site's API unless that API allows it (CORS); with Dev Helper installed, swissdev.tools sends your request through the extension instead — so any API works, including localhost and internal dev servers, and cookies and Set-Cookie headers come through too.
>
> On any site you're developing against, it also lets you:
>
> - **Rewrite** URLs and override request/response headers (Chrome's declarativeNetRequest engine).
> - **Mock** API responses locally — test error states, empty states or an unreleased API shape without a backend.
> - **Proxy** matching traffic through a server you choose.
> - **Inject** a CSS stylesheet into matching pages.
> - **Watch** for a matching request — a webhook landing, an intermittent 500 — and get a desktop notification.
> - **Profile** which domains are taking the most request time.
> - **Inspect** a page's API requests and responses in a SwissDev panel in Chrome DevTools, and open any of them in the swissdev.tools HTTP client, JSON viewer, JWT decoder or Diff in one click.
> - **Check** that traffic for common problems — the same call made twice, one call per item (N+1), slow or failing endpoints, large or uncompressed payloads, tokens in URLs or sent to other sites — each with the requests behind it and how to fix it. **AI review** explains the findings with Chrome's built-in on-device model, or, if you choose, with the swissdev.tools AI.
>
> **Private by design:** your rules and captured data stay on your device. The extension collects, transmits and sells nothing, has no account, and runs no remote code. The swissdev.tools relay only answers swissdev.tools itself.

Length check before pasting: `printf %s "<text>" | wc -m`.

## Reviewer notes for 3.8.3 (paste into "Notes for the reviewer" if the form has one)

> What changed since 3.3.0 (the last version submitted):
> - A "SwissDev" panel in Chrome DevTools (devtools_page): the inspected tab's requests and responses, read through chrome.devtools.network only while DevTools is open, kept in memory. Buttons open a request in a swissdev.tools tool (HTTP client, JSON viewer, JWT decoder, Diff) with a one-time code; nothing is sent until the user clicks.
> - A "Health" view in that panel: fixed checks over those requests (duplicate calls, N+1, slow/failing endpoints, large payloads, missing caching, tokens in URLs). Runs locally; no network requests.
> - "AI review": opens an extension page with the findings (no headers, bodies or query values). "Explain" uses Chrome's built-in Prompt API (Gemini Nano, on device). "Ask SwissDev.tools AI" opens swissdev.tools, which asks its own AI with host names replaced; the extension itself makes no request for this.
> - The "tabs" permission was removed; it was not needed with the existing host access.
> - No remote code; no new permissions.
>
> To try it: install, open any site, open DevTools → "SwissDev" tab, reload the page, click a request, then "Health" and "AI review".

## Assets still needed before submission

- [x] Screenshot, 1280×800, 24-bit PNG (no alpha): `store-assets/screenshot-mock-rules.png`. Rendered from the real, currently-shipping `popup.html`/`popup.css`/`popup.js` (a `chrome.*` shim feeds it sample Mock Rules data — see the render pipeline for how) — replaces an earlier version made before several restyle commits, which had drifted out of sync with the actual UI. Still not a live capture, so swap for one once you've clicked through the extension yourself, or add more (e.g. Profiling tab with live data) alongside it.
- [x] Screenshots of the DevTools features (3.6–3.8), same pipeline (real `panel.html`/`ai.html` code, sample traffic for a made-up `example.com` app, headless Chrome, 1280×800 RGB): `store-assets/screenshot-devtools-requests.png` (Requests view with a JSON response), `screenshot-devtools-health.png` (Health findings), `screenshot-ai-review.png` (AI review tab with an answer). Suggested Store order: DevTools requests, Health, AI review, swissdev integration, mock rules, profiling — the first one is the listing's thumbnail.
- [ ] Optional small promo tile (440×280) and marquee (1400×560) if you want better placement.
- [ ] A Chrome Web Store developer account ($5 one-time registration fee if not already registered) — requires payment details, so this has to be done by you directly.
- [ ] Fill out the Developer Dashboard fields using the text above — requires your Google account login, so this also has to be done by you directly.
- [ ] Decide the contact email shown on the listing (separate from the privacy policy contact).

## Packaging

Two different zips, for two different destinations — do not swap them:

- `scripts/build-store-zip.sh` builds `dist/swissdev-tools-dev-helper-v<version>.zip`, the **manual-install** file linked from swissdev.tools/extension/. Its manifest keeps the `key` field, which is what pins every "Load unpacked" install (of this zip, or of the repo itself) to the same fixed extension id (`mfdphgpfndgjojkpmmppglgkfmiilgbh`) — `assets/dev-helper-relay.js` on swissdev.tools talks to that id as well as the Store's (since Dec 2026; before that only the Store's, so manual installs never reached the relay), which is also how a build is tested against the live site before Store review.
- `scripts/build-cws-submission-zip.sh` builds `dist/swissdev-tools-dev-helper-v<version>-cws-submission.zip` — **this is the one to upload to the Chrome Web Store Developer Dashboard.** The Store rejects any manifest containing a `key` field outright ("key field is not allowed in manifest"), so this script copies `manifest.json`, strips just that field with `jq`, and zips the result; everything else is identical to the manual-install zip.

Once the Store listing is live, `dev-helper-relay.js`'s `EXTENSION_ID` should move to whatever id the Store assigns at publish, and the manual-install flow (and the `key` field itself) can retire.
