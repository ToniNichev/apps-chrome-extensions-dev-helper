# Privacy Policy — SwissDev.tools Dev Helper

> **Canonical version:** https://swissdev.tools/privacy/ — this file is kept for developers browsing the source, but the hosted page is the one linked from the Chrome Web Store listing and is authoritative if the two ever drift.

_Last updated: 2026-12-15_

SwissDev.tools Dev Helper is a developer tool for profiling network requests, and configuring proxy, rewrite, mock, and script-injection rules while you browse. This policy explains what the extension does and does not do with your data.

## What SwissDev.tools Dev Helper does not do

- It does not collect, transmit, sell, or share any browsing data, personal information, or extension configuration with the developer or any third party.
- It does not use analytics, telemetry, crash reporting, or any remote server operated by the developer.
- It does not run or fetch any remote code. All JavaScript executed by the extension is bundled inside the extension package and reviewed as part of the Chrome Web Store submission.

## What SwissDev.tools Dev Helper stores, and where

All configuration you create (rewrite rules, proxy rules, mock rules, script rules) is stored using `chrome.storage.local`, which keeps it **only on your own device**, tied to your Chrome profile. Nothing in that storage is synced to Google, uploaded to a server, or accessible to the developer.

Profiling data (request URLs, methods, status codes, and timings, plus each request's headers as sent — cookies and `Authorization` included — and its body, up to 256 KB) is held in memory in the extension's background service worker only while Chrome keeps it running, and is cleared when you clear the profile, restart profiling, or close the browser. It is never written to a file, and it leaves that memory only when you ask: **cURL** copies one request to your clipboard, and **HTTP tool** opens it on swissdev.tools (see below).

The **SwissDev panel in Chrome DevTools** shows the requests of the tab DevTools is open on, with their headers and bodies — responses included. It reads them through Chrome's DevTools API (`chrome.devtools.network`), which needs no permission and works only while DevTools is open. A response body is read only when you select that request. Everything stays in the panel's memory and is gone when DevTools closes; nothing is written to a file or sent anywhere unless you press one of its buttons: **Copy cURL** copies the request to your clipboard, and **HTTP tool**, **JSON**, **JWT** and **Diff with A** open it on swissdev.tools (see below). The panel's **Health** view checks those same requests for problems (repeated calls, slow or failing endpoints, large payloads, tokens in URLs and the like) with code that runs in the panel itself: no request, finding or report is sent to any server. **Copy report** puts the findings on your clipboard, with token values left out. **AI review** opens a tab of the extension with the findings (never the requests themselves: no headers, bodies, query values or ids). There you choose: **Explain** asks Chrome's built-in model (Gemini Nano, through Chrome's Prompt API), which runs on your computer, so nothing leaves it; **Ask SwissDev.tools AI** opens swissdev.tools and asks its AI about the findings, with host names replaced by stand-ins like `app.example` first. That tab shows exactly what each one reads. The extension itself never sends them to a server; the swissdev.tools page does, only after that click, and its [website privacy policy](https://swissdev.tools/privacy/site/) covers what happens there (not stored or logged).

## How each permission is used

| Permission | What it's for |
|---|---|
| `storage` | Save your rules and settings locally via `chrome.storage.local`, as described above. |
| `webRequest` | Read request metadata (URL, method, timing, status), and while Profiling is on each request's headers and body, to power the Profiling tab and its Copy as cURL / Open in HTTP tool buttons, and the `Set-Cookie` header of responses to requests you send through the swissdev.tools relay (see below). Used read-only; SwissDev.tools Dev Helper does not use `webRequest` to block or modify traffic. |
| `declarativeNetRequest` | Apply the URL-rewrite and header-override rules you define, using Chrome's built-in rule engine (no request bodies are altered by the extension itself), and the Mock rules you set to "Every request", which answer a matching request with the response you wrote. Also attaches a `Cookie` header you entered on swissdev.tools to that one relayed request, via a temporary rule removed as soon as the request completes. |
| `proxy` | Apply the proxy configuration you define in the Proxy Rules tab. |
| `tabs` | Identify which tab a rule applies to, and deliver script/mock rules to the right page. |
| `notifications` | Show a desktop notification when a Watchdog rule you defined matches a completed request, so you don't have to keep the Network tab open. |
| `host_permissions: <all_urls>` | SwissDev.tools Dev Helper's whole purpose is letting you apply rules to any site you choose to debug — this permission lets your rules run on whichever site you point them at, rather than a fixed list. |

## Proxy rules and third-party servers

If you configure a proxy rule, SwissDev.tools Dev Helper routes matching traffic through the proxy server **you specify**. That server is chosen and controlled by you, not the developer — SwissDev.tools Dev Helper does not operate, route through, or have visibility into any proxy server of its own.

## The swissdev.tools relay

swissdev.tools (`https://swissdev.tools/*`, and no other site) can ask the extension to make a network request on its behalf, and to be told which theme it's currently displaying so the extension's own popup can match it. This exists so swissdev.tools's own browser-based tools can reach `localhost` and other CORS-restricted servers you're developing against — the request is made directly from the extension to the URL swissdev.tools provides, with no third-party server in between, and the response is returned straight back to the page. That includes the response's `Set-Cookie` headers, which browsers hide from ordinary requests — the extension reads them via `webRequest` only for requests made through this relay, so the page can show you the full response. Nothing about this exchange is logged, stored, or sent anywhere else.

The other direction: when you click **HTTP tool** on a captured request in the extension's popup, the extension opens `https://swissdev.tools/http/` in a new tab with a random one-time code, and that page asks the extension for the request (as a curl command) with it. The request goes from the extension to that page inside your own browser — it is not sent to any server, and it is not put in the address bar. The code works once and expires after 5 minutes. The HTTP tool then keeps the request like any request you type there: in your browser's local storage. A request sent from the DevTools panel's **HTTP tool** button goes the same way.

The panel's **JSON**, **JWT** and **Diff with A** buttons work the same way: the extension opens `https://swissdev.tools/json/`, `/jwt/` or `/diff/` with a one-time code, and that page asks the extension for the body (up to 3 MB), the token, or the two bodies to compare. Each code works only on the tool it was made for. Those tools then keep what they received like anything you paste into them: in your browser's local storage.

## Mock rules

Mock rules intercept `fetch()` and XHR calls made by pages you visit and return a response you define, entirely inside your browser. A rule set to "Every request" uses Chrome's declarativeNetRequest instead, so it can also answer scripts, stylesheets, images and fonts. Either way no network request is made for a matched call, and the mock rule data never leaves your device.

## Changes to this policy

If this policy changes, the "Last updated" date above will change accordingly. Material changes will also be reflected in the extension's Chrome Web Store listing notes.

## Contact

Questions about this policy can be sent to the developer via the contact details listed on the Chrome Web Store listing.
