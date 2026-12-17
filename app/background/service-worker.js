import { CAPABILITIES, STORAGE_KEY, createDefaultState } from "../shared/schema.js";
import { syncDynamicRules } from "./dnr.js";
import { ensureState, getState, setState } from "../shared/storage.js";
import { statusFilterMatches } from "../shared/validation.js";

let cachedState = createDefaultState();
let requestsById = {};
let lastRequestId = "";
let dnrStatus = {
	lastSyncedAt: null,
	ruleCount: 0,
	skippedRules: [],
	lastError: null
};
let capabilityWarnings = {
	scripts: false
};
let compiledScriptMatchers = [];
let compiledMockMatchers = [];
let compiledWatchdogMatchers = [];

/* Surfaced in the popup's Runtime Health card so a PAC apply failure (e.g.
   chrome.proxy.settings.set rejecting a malformed config) is visible
   instead of silently leaving proxying in whatever state it was in before. */
let proxyStatus = {
	active: false,
	ruleCount: 0,
	lastAppliedAt: null,
	lastError: null
};

/* Watchdog match log — same in-memory-only tradeoff as requestsById (see
   the comment on buildRuntimeState): lost on service worker eviction, but
   this is a "did something notable just happen" glance, not a durable
   record. Capped like requestsById to bound memory. */
const WATCHDOG_MAX_MATCHES = 50;
let watchdogMatches = [];
let watchdogMatchCount = 0;
const watchdogLastFiredAt = new Map(); // rule id -> timestamp, for the per-rule notification cooldown below
const WATCHDOG_NOTIFY_COOLDOWN_MS = 5000;

/* 2 = relayed requests carry a Cookie header (see withRelayCookie()) and
   return Set-Cookie. swissdev.tools reads this from DEV_HELPER_PING to
   tell users whether the cookies they entered will actually be sent.
   3 = a captured request can be handed to the HTTP tool
   (DEV_HELPER_TAKE_REQUEST, see openInHttpTool()).
   4 = the DevTools panel can also hand a body or token to the JSON, JWT
   and Diff tools; DEV_HELPER_TAKE_REQUEST then answers with the tool it
   was meant for and its data (see sendToTool()).
   5 = the panel's AI review can hand its findings to the site's Ask AI
   (tool "ask", taken on the home page). */
const EXTERNAL_API_VERSION = 5;
const ALLOWED_EXTERNAL_ORIGINS = ["https://swissdev.tools"];
const THEME_STORAGE_KEY = "sdtTheme";
const ALLOWED_THEMES = ["dark", "terminal", "light", "nord", "gruvbox", "synthwave", "slate", "solarized-light", "github-light", "one-light", "high-contrast", "paper"];

/* Toolbar only: the red glyph, purple while relaying. The dark tile (icons/iconN.png) is the
   Store / extensions-page icon. Sources: store-assets/icon-src/. */
const NORMAL_ICON = { "16": "icons/toolbar-16.png", "32": "icons/toolbar-32.png" };
const ACTIVE_ICON = { "16": "icons/toolbar-active-16.png", "32": "icons/toolbar-active-32.png" };
let activeProxyRequestCount = 0;

/* Set-Cookie captured for relayed requests, keyed by webRequest requestId
   -> { method, url, values, at }. fetch() strips Set-Cookie from response.headers in every
   context, extension service workers included (it's a "forbidden response
   header name"), so swissdev.tools's HTTP tool could never show it — while
   Postman, not being a browser, does. webRequest with "extraHeaders" is the
   one place Chrome still exposes it; see the onHeadersReceived listener
   below and takeRelaySetCookies(). */
const relaySetCookies = new Map();

/* Session-rule ids for withRelayCookie() — well above anything
   buildDynamicRules() in dnr.js hands out, though session and dynamic rule
   ids don't actually share a namespace; this just keeps them unambiguous
   when reading getSessionRules() output while debugging. */
const RELAY_COOKIE_RULE_BASE_ID = 900000;
let relayCookieRuleSeq = 0;
const RELAY_SET_COOKIE_TTL_MS = 60000;

/* "Open in HTTP tool": the popup asks for a captured request to be opened
   at swissdev.tools/http/#dh=<token>; that page then takes the request
   (as a curl command) with DEV_HELPER_TAKE_REQUEST. Kept in
   chrome.storage.session — memory only, never on disk, and it survives
   this worker being stopped between the click and the page asking. Each
   token works once and expires after HANDOFF_TTL_MS. The request itself
   is never put in the URL: it can carry cookies and tokens. */
const HTTP_TOOL_URL = "https://swissdev.tools/http/";
const HANDOFF_PREFIX = "handoff:";
const HANDOFF_TTL_MS = 5 * 60 * 1000;

/* Where the DevTools panel's "Send to" buttons go (see sendToTool()). The
   page named in the token's entry is the only one that accepts it, so a
   JSON body can't turn up in the Diff tool by a mistyped hash. */
const TOOL_URLS = {
	http: HTTP_TOOL_URL,
	json: "https://swissdev.tools/json/",
	jwt: "https://swissdev.tools/jwt/",
	diff: "https://swissdev.tools/diff/",
	ask: "https://swissdev.tools/",
	ai: chrome.runtime.getURL("app/devtools/ai.html")
};
/* What the site's /ai/ask reads at most: more would be cut off there. */
const ASK_TEXT_MAX = 6000;
const ASK_QUESTION_MAX = 1000;
/* chrome.storage.session holds 10 MB in all; a few handoffs waiting at
   once must still fit, and anything bigger would make the site's editors
   crawl anyway. Counted in characters, which is close enough. */
const HANDOFF_TEXT_MAX = 3 * 1024 * 1024;

/* Request bodies kept for "Open in HTTP tool" / "Copy as cURL" while
   Profiling is on — bigger ones are dropped rather than cut, since half a
   JSON body is no use to resend. */
const CAPTURE_BODY_MAX = 256 * 1024;

/* Headers the browser adds on its own: resending them from the HTTP tool
   is either impossible (fetch() refuses to set them) or just noise. The
   DevTools panel's requests also carry HTTP/2 pseudo-headers (:authority,
   :path…), which are no header at all. */
const CURL_SKIP_HEADERS = /^(:.*|host|connection|content-length|accept-encoding|origin|referer|user-agent|priority|upgrade-insecure-requests|keep-alive|te|trailer|transfer-encoding|sec-.*|proxy-.*)$/i;

/* Mock rules with scope "network" are declarativeNetRequest session rules
   that redirect a match to a data: URL, so they answer any request —
   scripts, stylesheets, images, fonts — not only the page's fetch()/XHR.
   Session rules, apart from the dynamic ones in dnr.js, so a mock Chrome
   refuses can't stop the rewrite rules from applying. Rebuilt on every
   start (bootstrap) since Chrome drops session rules on restart. */
const NETWORK_MOCK_RULE_BASE_ID = 5000000;
const NETWORK_MOCK_TYPES = ["sub_frame", "stylesheet", "script", "image", "font", "object", "xmlhttprequest", "media", "other"];
let networkMockStatus = { ruleCount: 0, skippedRules: [], lastError: null };

bootstrap();

chrome.runtime.onInstalled.addListener(function() {
	bootstrap();
});

chrome.runtime.onStartup.addListener(function() {
	bootstrap();
});

chrome.storage.onChanged.addListener(function(changes, areaName) {
	if (areaName !== "local" || !changes[STORAGE_KEY]) {
		return;
	}

	cachedState = changes[STORAGE_KEY].newValue || createDefaultState();
	recompileMatchers(cachedState);
	applyProxyPacScript(cachedState.proxyRules);
	syncAndStoreDynamicRules(cachedState).catch(function(error) {
		console.error("Failed to sync dynamic rules after storage change", error);
	});
	syncNetworkMockRules(cachedState);
	pushMockRulesToOpenTabs();
});

chrome.runtime.onMessage.addListener(function(message, sender, sendResponse) {
	handleMessage(message, sender).then(function(response) {
		sendResponse(response);
	}).catch(function(error) {
		sendResponse({
			ok: false,
			error: error && error.message ? error.message : "Unknown background error"
		});
	});

	return true;
});

chrome.runtime.onMessageExternal.addListener(function(message, sender, sendResponse) {
	if (!isAllowedExternalSender(sender)) {
		sendResponse({ ok: false, error: "This site is not allowed to use the SwissDev.tools Dev Helper relay." });
		return false;
	}

	if (!message || !message.type) {
		sendResponse({ ok: false, error: "Missing message type." });
		return false;
	}

	if (message.type === "DEV_HELPER_PING") {
		sendResponse({ ok: true, version: EXTERNAL_API_VERSION });
		return false;
	}

	if (message.type === "DEV_HELPER_PROXY_FETCH") {
		handleProxyFetch(message).then(sendResponse).catch(function(error) {
			sendResponse({
				ok: false,
				error: error && error.message ? error.message : "Proxy fetch failed."
			});
		});
		return true;
	}

	if (message.type === "DEV_HELPER_TAKE_REQUEST") {
		takeHandoff(message.token, ["http", "json", "jwt", "diff", "ask"]).then(sendResponse).catch(function(error) {
			sendResponse({
				ok: false,
				error: error && error.message ? error.message : "Could not hand the request over."
			});
		});
		return true;
	}

	if (message.type === "DEV_HELPER_THEME") {
		handleThemeSync(message).then(sendResponse).catch(function(error) {
			sendResponse({
				ok: false,
				error: error && error.message ? error.message : "Theme sync failed."
			});
		});
		return true;
	}

	sendResponse({ ok: false, error: "Unsupported message type." });
	return false;
});

/* Caches whichever theme swissdev.tools is currently showing, so the
   popup can match it on open — see app/popup/popup.js's applySyncedTheme().
   Stored under its own key, deliberately separate from STORAGE_KEY/
   normalizeState (the rule-schema state), since this isn't part of that
   schema and validating it through normalizeState would risk it being
   silently stripped by a future schema change. */
async function handleThemeSync(message) {
	const theme = ALLOWED_THEMES.indexOf(message.theme) !== -1 ? message.theme : "dark";
	await new Promise(function(resolve, reject) {
		chrome.storage.local.set({ [THEME_STORAGE_KEY]: theme }, function() {
			if (chrome.runtime.lastError) {
				reject(chrome.runtime.lastError);
				return;
			}
			resolve();
		});
	});
	return { ok: true };
}

function isAllowedExternalSender(sender) {
	return Boolean(sender && ALLOWED_EXTERNAL_ORIGINS.indexOf(sender.origin) !== -1);
}

async function handleProxyFetch(message) {
	const url = String(message.url || "");
	if (!/^https?:\/\//i.test(url)) {
		return { ok: false, error: "URL must start with http:// or https://." };
	}

	const method = String(message.method || "GET").toUpperCase();
	const headers = Object.assign({}, message.headers && typeof message.headers === "object" ? message.headers : {});
	const body = (method === "GET" || method === "HEAD") ? undefined : message.body;

	// fetch() would silently drop it anyway (a forbidden request header).
	let cookie = "";
	Object.keys(headers).forEach(function(name) {
		if (name.toLowerCase() === "cookie") {
			cookie = cookie ? cookie + "; " + headers[name] : String(headers[name]);
			delete headers[name];
		}
	});

	beginProxyActivity();
	try {
		const t0 = Date.now();
		const response = await withRelayCookie(url, method, cookie, function() {
			return fetch(url, {
				method: method,
				headers: headers,
				body: body || undefined
			});
		});
		const text = await response.text();
		const responseHeaders = Array.from(response.headers.entries());
		takeRelaySetCookies(method, response.url || url).forEach(function(value) {
			responseHeaders.push(["set-cookie", value]);
		});

		return {
			ok: true,
			status: response.status,
			statusText: response.statusText,
			headers: responseHeaders,
			body: text,
			elapsedMs: Date.now() - t0
		};
	} finally {
		endProxyActivity();
	}
}

/* Cookie is a forbidden request header, so fetch() drops it without error —
   but declarativeNetRequest can still set it at the network layer. A
   session rule scoped to exactly this request (this extension as
   initiator, no tab, this method and URL) is added just before the fetch
   and removed right after, so it can't leak onto the user's own browsing
   or onto a concurrent relay to a different URL. Two limits, both
   acceptable for a dev tool: a redirect to a different URL doesn't carry
   the cookie, and two in-flight relays to the exact same URL with
   different cookies would both get the later one. */
async function withRelayCookie(url, method, cookie, doFetch) {
	if (!cookie) {
		return doFetch();
	}

	const ruleId = RELAY_COOKIE_RULE_BASE_ID + (relayCookieRuleSeq = (relayCookieRuleSeq + 1) % 100000);
	await chrome.declarativeNetRequest.updateSessionRules({
		removeRuleIds: [ruleId],
		addRules: [{
			id: ruleId,
			priority: 1000, // above any header-override rule the user defined (dnr.js uses 1)
			action: {
				type: "modifyHeaders",
				requestHeaders: [{ header: "cookie", operation: "set", value: cookie }]
			},
			condition: {
				// "|...|" anchors both ends; new URL() matches the canonical form Chrome compares against.
				urlFilter: "|" + new URL(url).href + "|",
				tabIds: [chrome.tabs.TAB_ID_NONE],
				initiatorDomains: [chrome.runtime.id],
				requestMethods: [method.toLowerCase()]
			}
		}]
	});
	try {
		return await doFetch();
	} finally {
		chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] }).catch(function(error) {
			console.error("Failed to remove relay cookie rule", error);
		});
	}
}

/* Swaps the toolbar icon to a glowing (accent-ringed) variant for as long
   as at least one relayed fetch is in flight — a visible cue that
   swissdev.tools is actively using the extension right now, distinct from
   it just being installed. Counted rather than a plain boolean so
   overlapping requests (e.g. several tabs, or the HTTP tool firing two
   requests close together) don't have an earlier finish turn the glow off
   while a later one is still running; setIcon only actually fires on the
   0→1 and 1→0 transitions. Errors from setIcon (e.g. a transient timing
   issue during service-worker suspend/resume) are swallowed — a missed
   icon update is cosmetic, never worth surfacing as a relay failure. */
function beginProxyActivity() {
	activeProxyRequestCount += 1;
	if (activeProxyRequestCount === 1) {
		chrome.action.setIcon({ path: ACTIVE_ICON }, function() { void chrome.runtime.lastError; });
	}
}

function endProxyActivity() {
	activeProxyRequestCount = Math.max(0, activeProxyRequestCount - 1);
	if (activeProxyRequestCount === 0) {
		chrome.action.setIcon({ path: NORMAL_ICON }, function() { void chrome.runtime.lastError; });
	}
}

/* Only relayed fetches: tabId -1 (no tab — this service worker's own
   requests) narrows the filter itself, so this never runs for page traffic;
   the initiator check then excludes other extensions' background requests,
   and activeProxyRequestCount excludes anything this worker fetches for its
   own reasons. Only Set-Cookie is kept — every other header already comes
   through fetch() itself. Keyed by requestId, which Chrome keeps the same
   across redirect hops, so each hop overwrites the previous one and only
   the final response's cookies remain. Recorded even when a hop has none:
   keying by URL instead once let a redirect's first-hop cookies linger and
   get attached to a later, cookie-less request to that same URL. */
chrome.webRequest.onHeadersReceived.addListener(function(details) {
	if (activeProxyRequestCount === 0 || details.initiator !== "chrome-extension://" + chrome.runtime.id) {
		return;
	}

	const values = (details.responseHeaders || []).filter(function(h) {
		return h.name.toLowerCase() === "set-cookie";
	}).map(function(h) { return h.value || ""; });

	// Orphans (e.g. a relay whose fetch() then failed) are never taken.
	const now = Date.now();
	relaySetCookies.forEach(function(entry, requestId) {
		if (now - entry.at >= RELAY_SET_COOKIE_TTL_MS) relaySetCookies.delete(requestId);
	});

	relaySetCookies.set(details.requestId, { method: details.method, url: details.url, values: values, at: now });
}, {
	urls: ["<all_urls>"],
	tabId: -1
}, ["responseHeaders", "extraHeaders"]);

/* fetch() doesn't expose its requestId, so this matches on method + final
   URL, oldest first (Map keeps insertion order). Two concurrent relays of
   the exact same request are indistinguishable here, but their Set-Cookie
   lists are almost always identical anyway. */
function takeRelaySetCookies(method, url) {
	let found = null;
	relaySetCookies.forEach(function(entry, requestId) {
		if (!found && entry.method === method && entry.url === url) found = requestId;
	});
	if (found === null) {
		return [];
	}
	const values = relaySetCookies.get(found).values;
	relaySetCookies.delete(found);
	return values;
}

chrome.webRequest.onBeforeRequest.addListener(function(details) {
	if (details.tabId === -1) {
		return;
	}

	trackRequestStart(details);
}, {
	urls: ["<all_urls>"]
}, ["requestBody"]);

/* The headers as sent, Cookie included ("extraHeaders"), so a captured
   request can be resent as it was. Only while Profiling is on, and only in
   memory, like the rest of the capture. */
chrome.webRequest.onSendHeaders.addListener(function(details) {
	if (details.tabId === -1 || !cachedState.config.profilingEnabled || !requestsById[details.requestId]) {
		return;
	}

	requestsById[details.requestId].requestHeaders = (details.requestHeaders || []).map(function(h) {
		return [h.name, h.value || ""];
	});
}, {
	urls: ["<all_urls>"]
}, ["requestHeaders", "extraHeaders"]);

chrome.webRequest.onResponseStarted.addListener(function(details) {
	if (details.tabId === -1 || !cachedState.config.profilingEnabled) {
		return;
	}

	if (requestsById[details.requestId]) {
		requestsById[details.requestId].timeStampFirstByte = details.timeStamp;
	}
}, {
	urls: ["<all_urls>"]
}, ["responseHeaders"]);

chrome.webRequest.onCompleted.addListener(function(details) {
	if (details.tabId === -1 || !cachedState.config.profilingEnabled) {
		return;
	}

	if (!requestsById[details.requestId]) {
		return;
	}

	requestsById[details.requestId].timeStampEnd = details.timeStamp;
	requestsById[details.requestId].statusCode = details.statusCode;
	requestsById[details.requestId].blocking = details.requestId === lastRequestId ? "yes" : "no";
	delete requestsById[details.requestId].timeStamp;
}, {
	urls: ["<all_urls>"]
});

/* Deliberately its own listener, not folded into the profiling one above —
   watchdog alerts should fire whether or not Profiling capture is turned
   on; they're a separate feature that happens to also read webRequest. */
chrome.webRequest.onCompleted.addListener(function(details) {
	if (details.tabId === -1) {
		return;
	}

	checkWatchdogRules(details);
}, {
	urls: ["<all_urls>"]
});

chrome.tabs.onUpdated.addListener(function(tabId, changeInfo, tab) {
	if (changeInfo.status !== "complete" || tabId === -1) {
		return;
	}

	const rules = getActiveScriptRulesForUrl(tab && tab.url ? tab.url : "");
	if (!rules.length) {
		return;
	}

	chrome.tabs.sendMessage(tabId, {
		type: "INJECT_SCRIPT_RULES",
		rules: rules
	}, function() {
		if (chrome.runtime.lastError && !capabilityWarnings.scripts) {
			capabilityWarnings.scripts = true;
			console.warn("Script injection message could not be delivered to a tab.", chrome.runtime.lastError.message);
		}
	});
});

async function bootstrap() {
	cachedState = await ensureState();
	recompileMatchers(cachedState);
	applyProxyPacScript(cachedState.proxyRules);
	await syncAndStoreDynamicRules(cachedState);
	await syncNetworkMockRules(cachedState);
	// watchdogMatches/matchCount reset to empty on every service worker
	// restart (in-memory only, like requestsById) — resync the toolbar
	// badge so it doesn't keep showing a stale count from before the
	// restart when nothing has actually matched yet this time around.
	updateWatchdogBadge();
}

async function handleMessage(message, sender) {
	switch (message && message.type) {
		case "RUNTIME_GET_STATE":
			return {
				ok: true,
				data: buildRuntimeState()
			};

		case "RUNTIME_SET_PROFILING":
			return setProfilingEnabled(Boolean(message.enabled));

		case "RUNTIME_CLEAR_PROFILE":
			requestsById = {};
			lastRequestId = "";
			return {
				ok: true,
				data: buildRuntimeState()
			};

		case "RUNTIME_CLEAR_WATCHDOG_MATCHES":
			watchdogMatches = [];
			watchdogMatchCount = 0;
			updateWatchdogBadge();
			return {
				ok: true,
				data: buildRuntimeState()
			};

		case "RUNTIME_OPEN_IN_HTTP_TOOL":
			return openInHttpTool(message);

		case "RUNTIME_SEND_TO_TOOL":
			return sendToTool(message, sender);

		case "RUNTIME_TAKE_HANDOFF":
			return fromOwnPage(sender) ? takeHandoff(message.token, ["ai"]) : { ok: false, error: "Not allowed." };

		case "RUNTIME_GET_CURL": {
			const curl = buildCurl(capturedRequest(message));
			return curl ? { ok: true, curl: curl } : { ok: false, error: "That request is no longer captured." };
		}

		case "RUNTIME_GET_MOCK_RULES":
			return {
				ok: true,
				data: getActiveMockRulesForUrl(message.url || "")
			};

		default:
			return {
				ok: false,
				error: "Unsupported message type"
			};
	}
}

function buildRuntimeState() {
	return {
		state: cachedState,
		capabilities: CAPABILITIES,
		dnrStatus: Object.assign({}, dnrStatus, {
			skippedRules: (dnrStatus.skippedRules || []).concat(networkMockStatus.skippedRules)
		}),
		proxyStatus: proxyStatus,
		networkMockStatus: networkMockStatus,
		profile: {
			enabled: cachedState.config.profilingEnabled,
			requests: profileForPopup()
		},
		watchdog: {
			matches: watchdogMatches,
			matchCount: watchdogMatchCount
		}
	};
}

async function syncAndStoreDynamicRules(state) {
	try {
		const compilation = await syncDynamicRules(state);
		dnrStatus = {
			lastSyncedAt: new Date().toISOString(),
			ruleCount: compilation.rules.length,
			skippedRules: compilation.skippedRules,
			lastError: null
		};
	} catch (error) {
		updateDnrStatusError(error);
		throw error;
	}
}

function updateDnrStatusError(error) {
	dnrStatus = {
		lastSyncedAt: dnrStatus.lastSyncedAt,
		ruleCount: dnrStatus.ruleCount,
		skippedRules: dnrStatus.skippedRules,
		lastError: error && error.message ? error.message : "Unknown DNR sync error"
	};
}

async function setProfilingEnabled(enabled) {
	const nextState = await getState();
	nextState.config.profilingEnabled = enabled;
	await setState(nextState);
	cachedState = nextState;

	if (enabled) {
		requestsById = {};
		lastRequestId = "";
	}

	return {
		ok: true,
		data: buildRuntimeState()
	};
}

function trackRequestStart(details) {
	if (!cachedState.config.profilingEnabled) {
		return;
	}

	lastRequestId = details.requestId;
	requestsById[details.requestId] = {
		requestId: details.requestId,
		url: details.url,
		method: details.method,
		type: details.type,
		tabId: details.tabId,
		timeStampStart: details.timeStamp,
		requestBody: readRequestBody(details.requestBody)
	};

	trimProfileRecords();
}

function trimProfileRecords() {
	const maxRecords = cachedState.config.maxProfileRecords || 5000;
	const keys = Object.keys(requestsById);

	while (keys.length > maxRecords) {
		delete requestsById[keys.shift()];
	}
}

function getActiveScriptRulesForUrl(url) {
	return compiledScriptMatchers.filter(function(entry) {
		return entry.matches(url);
	}).map(function(entry) {
		return entry.rule;
	});
}

function recompileMatchers(state) {
	compiledScriptMatchers = compileMatchers(state.scriptRules);
	// network-scoped mocks are declarativeNetRequest rules (syncNetworkMockRules), not the page interceptor's
	compiledMockMatchers = compileMatchers((state.mockRules || []).filter(function(rule) {
		return rule.scope !== "network";
	}));
	compiledWatchdogMatchers = compileMatchers(state.watchdogRules);
}

/* Replaces the old reactive approach (flip chrome.proxy.settings on/off as
   each request's onBeforeRequest fires) with a single PAC script covering
   every active rule at once. PAC's FindProxyForURL is evaluated by Chrome's
   network stack synchronously, per connection, before that connection opens
   — the actual per-URL granularity a "match this pattern, proxy just that"
   rule needs, and not something the old per-request settings.set()/clear()
   toggling could ever reliably deliver (see the git history / commit
   message for the race this replaced). */
function applyProxyPacScript(rules) {
	const activeRules = (rules || []).filter(function(rule) {
		return rule.active && rule.proxyLocation;
	});

	if (!activeRules.length) {
		proxyStatus = { active: false, ruleCount: 0, lastAppliedAt: new Date().toISOString(), lastError: null };
		chrome.proxy.settings.clear({ scope: "regular" }, function() {
			void chrome.runtime.lastError;
		});
		return;
	}

	chrome.proxy.settings.set({
		value: { mode: "pac_script", pacScript: { data: buildProxyPacScript(activeRules) } },
		scope: "regular"
	}, function() {
		proxyStatus = {
			active: !chrome.runtime.lastError,
			ruleCount: activeRules.length,
			lastAppliedAt: new Date().toISOString(),
			lastError: chrome.runtime.lastError ? chrome.runtime.lastError.message : null
		};
	});
}

/* Each active rule becomes one branch; the first whose pattern matches
   wins (same "first match wins" semantics the old .find()-based dispatch
   had), falling through to DIRECT if nothing matches. An empty matchUrl
   means "match everything" — consistent with compileMatcher() below, used
   by every other rule type — so it skips the regex test entirely rather
   than compiling `new RegExp("")` (which would also match everything, but
   less obviously so on re-reading the generated script). The try/catch
   per branch means one rule with a pattern that fails to compile can't
   take down routing for every other rule (or, worse, for all browsing —
   an uncaught PAC script exception is treated as unusable and can leave
   Chrome unable to reach the network at all). */
function buildProxyPacScript(rules) {
	const lines = ["function FindProxyForURL(url, host) {"];

	rules.forEach(function(rule) {
		const directive = JSON.stringify(proxyDirectiveFor(rule));
		if (!rule.matchUrl) {
			lines.push("  return " + directive + ";");
			return;
		}

		const pattern = JSON.stringify(rule.matchUrl);
		const flags = JSON.stringify(rule.regexFlags || "");
		lines.push("  try { if (new RegExp(" + pattern + ", " + flags + ").test(url)) return " + directive + "; } catch (e) {}");
	});

	lines.push("  return \"DIRECT\";");
	lines.push("}");
	return lines.join("\n");
}

function proxyDirectiveFor(rule) {
	const port = parseInt(rule.proxyPort, 10);
	const resolvedPort = Number.isNaN(port) ? (rule.proxyScheme === "https" ? 443 : 80) : port;
	const keyword = rule.proxyScheme === "https" ? "HTTPS" : "PROXY";
	return keyword + " " + rule.proxyLocation + ":" + resolvedPort;
}

/* Checks a just-completed request against every active watchdog rule.
   Independent of compileMatchers()'s URL/active filtering, method and
   status still need checking per rule since compileMatchers only compiles
   the URL regex — see compileMatcher() below. */
function checkWatchdogRules(details) {
	compiledWatchdogMatchers.filter(function(entry) {
		return entry.matches(details.url)
			&& (entry.rule.method === "ANY" || entry.rule.method === details.method)
			&& statusFilterMatches(entry.rule.status, details.statusCode);
	}).forEach(function(entry) {
		recordWatchdogMatch(entry.rule, details);
	});
}

let watchdogMatchSequence = 0;

function recordWatchdogMatch(rule, details) {
	watchdogMatchSequence += 1;
	const match = {
		id: Date.now() + "_" + watchdogMatchSequence,
		ruleId: rule.id,
		ruleName: rule.name || "Untitled rule",
		method: details.method,
		statusCode: details.statusCode,
		url: details.url,
		timeStamp: details.timeStamp,
		requestId: details.requestId // to open it in the HTTP tool, with its headers if Profiling captured them
	};

	watchdogMatches.unshift(match);
	if (watchdogMatches.length > WATCHDOG_MAX_MATCHES) {
		watchdogMatches.length = WATCHDOG_MAX_MATCHES;
	}
	watchdogMatchCount += 1;
	updateWatchdogBadge();

	// Per-rule cooldown so a chatty endpoint (e.g. a rule matching a polling
	// request) can't flood notifications — it still logs every match above,
	// just doesn't necessarily alert for every single one.
	const now = Date.now();
	const lastFired = watchdogLastFiredAt.get(rule.id) || 0;
	if (now - lastFired >= WATCHDOG_NOTIFY_COOLDOWN_MS) {
		watchdogLastFiredAt.set(rule.id, now);
		fireWatchdogNotification(match);
	}
}

function updateWatchdogBadge() {
	chrome.action.setBadgeBackgroundColor({ color: "#f38ba8" });
	chrome.action.setBadgeText({ text: watchdogMatchCount > 0 ? String(Math.min(watchdogMatchCount, 99)) : "" });
}

function fireWatchdogNotification(match) {
	chrome.notifications.create("watchdog_" + match.id, {
		type: "basic",
		iconUrl: "icons/icon128.png",
		title: "Watchdog: " + match.ruleName,
		message: match.method + " " + match.statusCode + " — " + match.url,
		priority: 1
	}, function() {
		void chrome.runtime.lastError;
	});
}

function getActiveMockRulesForUrl(url) {
	return compiledMockMatchers.map(function(entry) {
		return entry.rule;
	});
}

function pushMockRulesToOpenTabs() {
	chrome.tabs.query({ url: ["http://*/*", "https://*/*"] }, function(tabs) {
		tabs.forEach(function(tab) {
			chrome.tabs.sendMessage(tab.id, {
				type: "SYNC_MOCK_RULES",
				rules: getActiveMockRulesForUrl(tab.url || "")
			}, function() {
				chrome.runtime.lastError;
			});
		});
	});
}

function compileMatchers(rules) {
	return (rules || []).filter(function(rule) {
		return rule.active;
	}).map(function(rule) {
		return {
			rule: rule,
			matches: compileMatcher(rule.matchUrl, rule.regexFlags)
		};
	});
}

function compileMatcher(pattern, flags) {
	if (!pattern) {
		return function() {
			return true;
		};
	}

	let regex;
	try {
		// g/y dropped: test() would resume from the last match and miss every other URL
		regex = new RegExp(pattern, String(flags || "").replace(/[gy]/g, ""));
	} catch (error) {
		console.warn("Invalid rule regex", pattern, error);
		return function() {
			return false;
		};
	}

	return function(value) {
		return regex.test(value);
	};
}


/* ── Captured requests: Copy as cURL, Open in HTTP tool ── */

/* The popup redraws from RUNTIME_GET_STATE every second or so; headers and
   bodies stay here and only travel when a request is actually opened. */
function profileForPopup() {
	const out = {};
	Object.keys(requestsById).forEach(function(id) {
		const r = requestsById[id];
		out[id] = {
			requestId: r.requestId,
			url: r.url,
			method: r.method,
			type: r.type,
			tabId: r.tabId,
			timeStampStart: r.timeStampStart,
			timeStampFirstByte: r.timeStampFirstByte,
			timeStampEnd: r.timeStampEnd,
			statusCode: r.statusCode,
			blocking: r.blocking,
			captured: Boolean(r.requestHeaders)
		};
	});
	return out;
}

/* webRequest gives a form post as parsed fields and anything else as raw
   bytes; both come back as the text the HTTP tool's body takes. A file
   upload, or a body over CAPTURE_BODY_MAX, is left out. */
function readRequestBody(body) {
	if (!body || body.error) {
		return null;
	}
	try {
		if (body.formData) {
			const pairs = [];
			Object.keys(body.formData).forEach(function(key) {
				(body.formData[key] || []).forEach(function(value) {
					pairs.push(encodeURIComponent(key) + "=" + encodeURIComponent(value));
				});
			});
			const text = pairs.join("&");
			return text.length <= CAPTURE_BODY_MAX ? { text: text, form: true } : null;
		}
		if (body.raw && body.raw.length) {
			if (body.raw.some(function(part) { return !part.bytes; })) {
				return null;
			}
			const size = body.raw.reduce(function(total, part) { return total + part.bytes.byteLength; }, 0);
			if (size > CAPTURE_BODY_MAX) {
				return null;
			}
			const bytes = new Uint8Array(size);
			let offset = 0;
			body.raw.forEach(function(part) {
				bytes.set(new Uint8Array(part.bytes), offset);
				offset += part.bytes.byteLength;
			});
			return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes), form: false };
		}
	} catch (error) {
		// not UTF-8 text (an image upload, protobuf…): nothing the HTTP tool could edit anyway
	}
	return null;
}

/* The captured request if Profiling saw it; otherwise just its method and
   URL (a Watchdog match while Profiling was off), which still opens. The
   DevTools panel sends the request itself (message.request), already in
   this shape, since it saw the request rather than Profiling. */
function capturedRequest(message) {
	const given = message && message.request;
	if (given && /^https?:\/\//i.test(String(given.url || ""))) {
		const body = given.requestBody && typeof given.requestBody.text === "string" ? given.requestBody.text : null;
		return {
			url: String(given.url),
			method: String(given.method || "GET").toUpperCase(),
			requestHeaders: (Array.isArray(given.requestHeaders) ? given.requestHeaders : []).filter(function(pair) {
				return Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string";
			}),
			requestBody: body !== null && body.length <= CAPTURE_BODY_MAX ? { text: body } : null
		};
	}
	const found = message && message.requestId ? requestsById[message.requestId] : null;
	if (found) {
		return found;
	}
	if (message && /^https?:\/\//i.test(String(message.url || ""))) {
		return { url: String(message.url), method: String(message.method || "GET").toUpperCase() };
	}
	return null;
}

function shellQuote(value) {
	return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

/* The same shape Chrome DevTools' "Copy as cURL" makes, which the HTTP tool
   (and a terminal) already read: Cookie goes in -b, a form body or any
   other body in --data-raw. */
function buildCurl(request) {
	if (!request || !request.url) {
		return null;
	}
	const method = String(request.method || "GET").toUpperCase();
	const parts = ["curl " + shellQuote(request.url)];
	const body = request.requestBody && request.requestBody.text;
	if (method !== "GET" && !(method === "POST" && body)) {
		parts.push("-X " + method);
	}
	(request.requestHeaders || []).forEach(function(pair) {
		const name = pair[0];
		if (CURL_SKIP_HEADERS.test(name)) {
			return;
		}
		if (name.toLowerCase() === "cookie") {
			parts.push("-b " + shellQuote(pair[1]));
			return;
		}
		parts.push("-H " + shellQuote(name + ": " + pair[1]));
	});
	if (body && method !== "GET" && method !== "HEAD") {
		parts.push("--data-raw " + shellQuote(body));
	}
	return parts.join(" \\\n  ");
}

function randomToken() {
	const bytes = crypto.getRandomValues(new Uint8Array(18));
	return btoa(String.fromCharCode.apply(null, bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function openInHttpTool(message) {
	const curl = buildCurl(capturedRequest(message));
	if (!curl) {
		return { ok: false, error: "That request is no longer captured." };
	}
	return storeHandoffAndOpen({ tool: "http", curl: curl });
}

async function storeHandoffAndOpen(entry) {
	await dropExpiredHandoffs();
	const token = randomToken();
	entry.at = Date.now();
	await chrome.storage.session.set({ [HANDOFF_PREFIX + token]: entry });
	await chrome.tabs.create({ url: TOOL_URLS[entry.tool] + "#dh=" + token });
	return { ok: true };
}

/* "Send to HTTP / JSON / JWT / Diff" from the DevTools panel, which has
   the bodies itself (read with chrome.devtools.network, which only the
   panel can use) and passes them here only to be stored and opened. */
async function sendToTool(message, sender) {
	/* Only the extension's own pages. A content script also reaches this
	   listener, and it runs on every site: none of them may open
	   swissdev.tools tabs filled with whatever they like. */
	if (!fromOwnPage(sender)) {
		return { ok: false, error: "Not allowed." };
	}
	const tool = String(message.tool || "");
	if (!TOOL_URLS[tool]) {
		return { ok: false, error: "Unknown tool." };
	}
	if (tool === "http") {
		return openInHttpTool(message);
	}
	const data = handoffData(tool, message.data || {});
	if (!data) {
		return { ok: false, error: "Nothing to send, or it is too big (over " + Math.round(HANDOFF_TEXT_MAX / 1048576) + " MB)." };
	}
	return storeHandoffAndOpen({ tool: tool, data: data });
}

function fromOwnPage(sender) {
	const ownPages = chrome.runtime.getURL("");
	return Boolean(sender) && sender.id === chrome.runtime.id && String(sender.url || "").indexOf(ownPages) === 0;
}

/* Only the fields each tool reads, as strings, within HANDOFF_TEXT_MAX. */
function handoffData(tool, given) {
	function text(value, max) {
		return typeof value === "string" && value.length <= max ? value : null;
	}
	const name = text(given.name, 200) || "";
	if (tool === "json") {
		const body = text(given.text, HANDOFF_TEXT_MAX);
		return body ? { text: body, name: name } : null;
	}
	if (tool === "jwt") {
		const token = text(given.text, 64 * 1024);
		return token ? { text: token.trim() } : null;
	}
	if (tool === "diff") {
		const a = text(given.a, HANDOFF_TEXT_MAX);
		const b = text(given.b, HANDOFF_TEXT_MAX);
		return a !== null && b !== null && a.length + b.length <= HANDOFF_TEXT_MAX ? { a: a, b: b } : null;
	}
	if (tool === "ask") {
		const body = text(given.text, ASK_TEXT_MAX);
		const question = text(given.question, ASK_QUESTION_MAX);
		return body && question ? { text: body, question: question } : null;
	}
	if (tool === "ai") {
		const local = text(given.text, 64 * 1024);
		const remote = text(given.remote, ASK_TEXT_MAX);
		return local && remote ? { text: local, remote: remote, page: text(given.page, 2000) || "" } : null;
	}
	return null;
}

/* tools: which entries this caller may take. The site never gets the
   AI review's entry, and the review tab gets nothing else. */
async function takeHandoff(token, tools) {
	if (!/^[A-Za-z0-9_-]{16,64}$/.test(String(token || ""))) {
		return { ok: false, error: "Bad token." };
	}
	const key = HANDOFF_PREFIX + token;
	const stored = await chrome.storage.session.get(key);
	const entry = stored[key];
	await chrome.storage.session.remove(key); // once only, whatever happens next
	if (!entry || Date.now() - entry.at > HANDOFF_TTL_MS || tools.indexOf(entry.tool || "http") === -1) {
		return { ok: false, error: "That request was already opened, or it expired." };
	}
	// entries from 3.5 had no tool: they were all for the HTTP tool
	return { ok: true, tool: entry.tool || "http", curl: entry.curl || null, data: entry.data || null };
}

async function dropExpiredHandoffs() {
	const all = await chrome.storage.session.get(null);
	const now = Date.now();
	const stale = Object.keys(all).filter(function(key) {
		return key.indexOf(HANDOFF_PREFIX) === 0 && (!all[key] || now - all[key].at > HANDOFF_TTL_MS);
	});
	if (stale.length) {
		await chrome.storage.session.remove(stale);
	}
}

/* ── Network-scoped mock rules (see NETWORK_MOCK_RULE_BASE_ID) ── */

function mockContentType(rawHeaders) {
	let type = "text/plain;charset=utf-8";
	String(rawHeaders || "").split("\n").forEach(function(line) {
		const at = line.indexOf(":");
		if (at > 0 && line.slice(0, at).trim().toLowerCase() === "content-type") {
			type = line.slice(at + 1).trim().replace(/[\s,]/g, "") || type;
		}
	});
	return type;
}

function utf8ToBase64(text) {
	const bytes = new TextEncoder().encode(String(text || ""));
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) {
		binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
	}
	return btoa(binary);
}

function buildNetworkMockRules(state) {
	const rules = [];
	const skipped = [];
	(state.mockRules || []).forEach(function(rule, index) {
		if (!rule || !rule.active || rule.scope !== "network") {
			return;
		}
		if (!rule.matchUrl) {
			skipped.push({ ruleId: rule.name || rule.id, reason: "A network mock needs a Match URL regex — without one it would answer every request." });
			return;
		}
		try {
			new RegExp(rule.matchUrl, rule.regexFlags || "");
		} catch (error) {
			skipped.push({ ruleId: rule.name || rule.id, reason: "Match URL regex is invalid." });
			return;
		}
		const condition = {
			regexFilter: rule.matchUrl,
			isUrlFilterCaseSensitive: !String(rule.regexFlags || "").includes("i"),
			resourceTypes: NETWORK_MOCK_TYPES
		};
		if (rule.method && rule.method !== "ANY") {
			condition.requestMethods = [rule.method.toLowerCase()];
		}
		rules.push({
			id: NETWORK_MOCK_RULE_BASE_ID + index,
			priority: 2, // over a rewrite rule matching the same URL
			action: {
				type: "redirect",
				redirect: { url: "data:" + mockContentType(rule.responseHeaders) + ";base64," + utf8ToBase64(rule.responseBody) }
			},
			condition: condition,
			_name: rule.name || rule.id
		});
	});
	return { rules: rules, skipped: skipped };
}

/* All at once first; if Chrome refuses the set, one by one, so a single bad
   rule is named in Runtime Health and the rest still apply. */
async function syncNetworkMockRules(state) {
	const built = buildNetworkMockRules(state);
	const skipped = built.skipped.slice();
	let lastError = null;
	try {
		const existing = await chrome.declarativeNetRequest.getSessionRules();
		const removeRuleIds = existing.filter(function(rule) {
			return rule.id >= NETWORK_MOCK_RULE_BASE_ID && rule.id < NETWORK_MOCK_RULE_BASE_ID + 100000;
		}).map(function(rule) { return rule.id; });
		const clean = built.rules.map(function(rule) {
			const copy = Object.assign({}, rule);
			delete copy._name;
			return copy;
		});
		try {
			await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: removeRuleIds, addRules: clean });
		} catch (error) {
			await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: removeRuleIds });
			for (let i = 0; i < clean.length; i++) {
				try {
					await chrome.declarativeNetRequest.updateSessionRules({ addRules: [clean[i]] });
				} catch (oneError) {
					skipped.push({ ruleId: built.rules[i]._name, reason: "Chrome refused this network mock: " + (oneError && oneError.message ? oneError.message : "unknown error") });
				}
			}
		}
	} catch (error) {
		lastError = error && error.message ? error.message : "Could not apply network mocks.";
	}
	networkMockStatus = {
		ruleCount: built.rules.length - (skipped.length - built.skipped.length),
		skippedRules: skipped,
		lastError: lastError
	};
}
