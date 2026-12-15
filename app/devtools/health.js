/* API health checks for the DevTools panel's "Health" view.

   Plain rules over the requests the panel already holds (HAR entries from
   chrome.devtools.network): no server, no AI, no response bodies needed —
   sizes, timings, statuses and headers are enough. Each check returns
   findings the panel lists with the requests behind them.

   The checks look for what costs an app real time or leaks something,
   and that DevTools' own panels don't point out: the same call fired twice,
   one call per item (N+1), calls that waited for each other, slow and
   failing endpoints, big or uncompressed payloads, missing caching on
   static files, CORS preflights, and tokens sent where they shouldn't go.
   They are heuristics: each finding says what was seen and why it may
   matter, and leaves the judgment to the developer.

   Pure: run(entries, context) touches no DOM and no chrome.* API, so it
   can be tested on its own. Thresholds are in LIMITS. */
(function(root) {
	const LIMITS = {
		duplicateWindowMs: 2000, // same call again within this = a duplicate, not polling
		nPlusOneMin: 5, // distinct URLs of one endpoint shape…
		nPlusOneWindowMs: 3000, // …started within this
		chainGapMs: 100, // a call starting this soon after another ended likely waited for it
		chainMin: 3,
		chainMinTotalMs: 300,
		slowMs: 800, // median time to first byte
		verySlowMs: 2000,
		bigPayload: 250 * 1024,
		hugePayload: 1024 * 1024,
		compressMin: 10 * 1024,
		cookieHeaderMax: 4 * 1024,
		preflightMin: 3,
		preflightMaxAgeMin: 600,
		examples: 8 // requests listed under one finding
	};

	const SEVERITY_ORDER = { high: 0, medium: 1, low: 2 };
	const STATIC_TYPES = ["script", "stylesheet", "font", "image"];
	const TEXT_MIME = /json|javascript|ecmascript|css|html|xml|svg|text\//i;
	const SECRET_PARAM = /^(access_?token|id_?token|refresh_?token|token|jwt|api_?key|apikey|key|secret|client_?secret|password|passwd|auth|session_?id|sid)$/i;
	const JWT_LIKE = /eyJ[A-Za-z0-9_-]{4,}\.eyJ[A-Za-z0-9_-]{4,}\./;

	/* ── Helpers ── */
	function header(list, name) {
		const lower = name.toLowerCase();
		const found = (list || []).find(function(h) { return String(h.name).toLowerCase() === lower; });
		return found ? String(found.value) : "";
	}

	function parseUrl(url) {
		try {
			return new URL(url);
		} catch (error) {
			return null;
		}
	}

	function isApi(entry) {
		const type = entry._resourceType || "";
		if (type === "xhr" || type === "fetch") {
			return true;
		}
		return /json/i.test((entry.response.content && entry.response.content.mimeType) || header(entry.response.headers, "content-type"));
	}

	function isPreflight(entry) {
		return entry.request.method === "OPTIONS" && Boolean(header(entry.request.headers, "access-control-request-method"));
	}

	function fromCache(entry) {
		return Boolean(entry._fromCache) || entry.response.status === 304;
	}

	function startOf(entry) {
		const t = Date.parse(entry.startedDateTime);
		return isNaN(t) ? 0 : t;
	}

	function endOf(entry) {
		return startOf(entry) + Math.max(0, entry.time || 0);
	}

	function ttfb(entry) {
		const wait = entry.timings && entry.timings.wait;
		return wait >= 0 ? wait : Math.max(0, entry.time || 0);
	}

	/* An id-like path segment: digits, a UUID, a long hex string, or a long
	   mix of letters and digits (a slug with a number in it is not one). */
	function isIdSegment(segment) {
		return /^\d+$/.test(segment)
			|| /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment)
			|| /^[0-9a-f]{16,}$/i.test(segment)
			|| (/^[A-Za-z0-9_-]{10,}$/.test(segment) && /\d/.test(segment) && /[A-Za-z]/.test(segment) && !/[-_]/.test(segment));
	}

	/* "GET api.example.com/v1/items/:id?fields=…" — the endpoint a URL calls,
	   with ids and query values taken out, so calls to it can be grouped. */
	function endpointOf(entry) {
		const u = parseUrl(entry.request.url);
		if (!u) {
			return entry.request.method + " " + entry.request.url;
		}
		const path = u.pathname.split("/").map(function(s) { return s && isIdSegment(s) ? ":id" : s; }).join("/");
		const keys = Array.from(new Set(Array.from(u.searchParams.keys()))).sort();
		return entry.request.method + " " + u.host + path + (keys.length ? "?" + keys.map(function(k) { return k + "=…"; }).join("&") : "");
	}

	/* Approximate "same site": the last two labels of the host name, three
	   for names like example.co.uk. Good enough to tell an app's own API
	   from a third party's; not a full public-suffix list. */
	function siteOf(host) {
		const name = String(host || "").replace(/:\d+$/, "").toLowerCase();
		if (!name || /^[\d.]+$/.test(name) || name.indexOf(":") !== -1 || name === "localhost") {
			return name;
		}
		const labels = name.split(".");
		if (labels.length <= 2) {
			return name;
		}
		const secondLevel = labels[labels.length - 2];
		const take = labels[labels.length - 1].length === 2 && /^(co|com|net|org|gov|ac|edu|ne|or|go)$/.test(secondLevel) ? 3 : 2;
		return labels.slice(-take).join(".");
	}

	function isLocal(host) {
		return /^(localhost|127\.|\[::1\]|0\.0\.0\.0)/.test(host) || /\.(localhost|test|local)$/.test(host.replace(/:\d+$/, ""));
	}

	/* A URL safe to show and to copy into a report: values of secret-looking
	   query parameters, and anything shaped like a JWT, are cut out. */
	function safeUrl(url) {
		const u = parseUrl(url);
		if (!u) {
			return String(url).replace(/eyJ[A-Za-z0-9_.-]+/g, "eyJ…");
		}
		Array.from(u.searchParams.keys()).forEach(function(key) {
			const value = u.searchParams.get(key) || "";
			if (SECRET_PARAM.test(key) || JWT_LIKE.test(value)) {
				u.searchParams.set(key, "redacted");
			}
		});
		return u.toString().replace(/eyJ[A-Za-z0-9_.-]+/g, "eyJ…");
	}

	function median(values) {
		const sorted = values.slice().sort(function(a, b) { return a - b; });
		const mid = Math.floor(sorted.length / 2);
		return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
	}

	function ms(value) {
		return value >= 1000 ? (value / 1000).toFixed(1) + " s" : Math.round(value) + " ms";
	}

	function size(bytes) {
		if (bytes >= 1048576) {
			return (bytes / 1048576).toFixed(1) + " MB";
		}
		if (bytes >= 1024) {
			return Math.round(bytes / 1024) + " kB";
		}
		return bytes + " B";
	}

	function plural(n, word) {
		return n + " " + word + (n === 1 ? "" : "s");
	}

	function groupBy(list, keyOf) {
		const groups = new Map();
		list.forEach(function(item) {
			const key = keyOf(item);
			if (!groups.has(key)) {
				groups.set(key, []);
			}
			groups.get(key).push(item);
		});
		return groups;
	}

	/* The most calls of a group that started within windowMs of each other. */
	function densestBurst(group, windowMs) {
		const sorted = group.slice().sort(function(a, b) { return startOf(a) - startOf(b); });
		let best = [];
		let from = 0;
		for (let to = 0; to < sorted.length; to++) {
			while (startOf(sorted[to]) - startOf(sorted[from]) > windowMs) {
				from++;
			}
			if (to - from + 1 > best.length) {
				best = sorted.slice(from, to + 1);
			}
		}
		return best;
	}

	function finding(id, severity, title, detail, fix, entries, note) {
		return {
			id: id,
			severity: severity,
			title: title,
			detail: detail,
			fix: fix,
			entries: entries.slice(0, LIMITS.examples),
			more: Math.max(0, entries.length - LIMITS.examples),
			note: note || null
		};
	}

	/* ── Checks ── each takes the context and returns a list of findings. */

	function checkDuplicates(ctx) {
		const out = [];
		groupBy(ctx.api, function(e) {
			return e.request.method + " " + e.request.url + " " + ((e.request.postData && e.request.postData.text) || "");
		}).forEach(function(group) {
			const burst = densestBurst(group, LIMITS.duplicateWindowMs);
			if (burst.length < 2) {
				return;
			}
			const first = burst[0];
			const wasted = burst.slice(1).reduce(function(total, e) { return total + (e.time || 0); }, 0);
			out.push(finding("duplicate", burst.length >= 4 ? "high" : "medium",
				"Same call made " + burst.length + " times: " + first.request.method + " " + safeUrl(first.request.url),
				"The identical request (same method, URL and body) was sent " + burst.length + " times within " + ms(LIMITS.duplicateWindowMs) + ". The repeats took " + ms(wasted) + " of network time and returned what the first one did.",
				"Usually two components or effects fetching the same data on load (React StrictMode runs effects twice in development, which is fine). Share one request: cache it in a store or query library (React Query, SWR, Apollo), or dedupe calls that are in flight.",
				burst));
		});
		return out;
	}

	function checkNPlusOne(ctx) {
		const out = [];
		groupBy(ctx.api, endpointOf).forEach(function(group, endpoint) {
			if (endpoint.indexOf(":id") === -1 && !/\?/.test(endpoint)) {
				return; // nothing varies but the query, if anything: not one call per item
			}
			const distinct = [];
			const seen = new Set();
			group.forEach(function(e) {
				if (!seen.has(e.request.url)) {
					seen.add(e.request.url);
					distinct.push(e);
				}
			});
			const burst = densestBurst(distinct, LIMITS.nPlusOneWindowMs);
			if (burst.length < LIMITS.nPlusOneMin) {
				return;
			}
			const span = endOf(burst[burst.length - 1]) - startOf(burst[0]);
			out.push(finding("n-plus-one", burst.length >= 10 ? "high" : "medium",
				plural(burst.length, "call") + " to one endpoint, one per item: " + endpoint,
				"The page fetched " + burst.length + " different items from the same endpoint within " + ms(LIMITS.nPlusOneWindowMs) + " (" + ms(span) + " from the first start to the last end). Each one pays its own round trip and request overhead.",
				"Fetch them in one request: a batch or list endpoint (?ids=1,2,3), include the data in the parent response, or a GraphQL query or DataLoader that batches.",
				burst));
		});
		return out;
	}

	/* Calls that each started just as the one before finished: possibly
	   waiting for it (a real dependency), possibly just awaited in turn. */
	function checkChains(ctx) {
		const calls = ctx.api.filter(function(e) { return !isPreflight(e); })
			.slice().sort(function(a, b) { return startOf(a) - startOf(b); });
		const out = [];
		let chain = [];
		function flush() {
			if (chain.length >= LIMITS.chainMin) {
				const total = endOf(chain[chain.length - 1]) - startOf(chain[0]);
				const longest = Math.max.apply(null, chain.map(function(e) { return e.time || 0; }));
				if (total >= LIMITS.chainMinTotalMs) {
					out.push(finding("waterfall", chain.length >= 5 ? "medium" : "low",
						plural(chain.length, "call") + " ran one after another (" + ms(total) + ")",
						"Each of these started within " + ms(LIMITS.chainGapMs) + " of the previous one finishing, with nothing else in flight. If they don't need each other's results, running them together would take about " + ms(longest) + " instead of " + ms(total) + ".",
						"Look for awaits in a loop or in a row; start independent calls together (Promise.all) and await them once. If one really needs another's result, consider an endpoint that returns both.",
						chain));
				}
			}
			chain = [];
		}
		calls.forEach(function(e) {
			if (!chain.length) {
				chain.push(e);
				return;
			}
			const prev = chain[chain.length - 1];
			const gap = startOf(e) - endOf(prev);
			const overlapping = chain.some(function(c) { return endOf(c) > startOf(e); });
			if (gap >= 0 && gap <= LIMITS.chainGapMs && !overlapping) {
				chain.push(e);
			} else {
				flush();
				chain.push(e);
			}
		});
		flush();
		return out;
	}

	function checkSlow(ctx) {
		const out = [];
		groupBy(ctx.api.filter(function(e) { return e.response.status > 0 && !fromCache(e) && !isPreflight(e); }), endpointOf).forEach(function(group, endpoint) {
			const waits = group.map(ttfb);
			const mid = median(waits);
			if (mid < LIMITS.slowMs) {
				return;
			}
			const slowest = group.slice().sort(function(a, b) { return ttfb(b) - ttfb(a); });
			out.push(finding("slow", mid >= LIMITS.verySlowMs ? "high" : "medium",
				"Slow endpoint (" + ms(mid) + " to first byte): " + endpoint,
				"Over " + plural(group.length, "call") + ", the server took a median of " + ms(mid) + " (slowest " + ms(ttfb(slowest[0])) + ") before sending the first byte. That is time spent on the server, not on the network or download.",
				"Look at the server side of this endpoint: slow queries (missing index, N+1 in the ORM), calls to other services, or work that could be cached or done in the background.",
				slowest));
		});
		return out;
	}

	function checkErrors(ctx) {
		const out = [];
		groupBy(ctx.api.filter(function(e) { return e.response.status === 0 || e.response.status >= 400; }), endpointOf).forEach(function(group, endpoint) {
			const all = ctx.api.filter(function(e) { return endpointOf(e) === endpoint; }).length;
			const failed = group.filter(function(e) { return e.response.status === 0; }).length;
			const server = group.filter(function(e) { return e.response.status >= 500; }).length;
			const statuses = Array.from(new Set(group.map(function(e) { return e.response.status || "failed"; }))).join(", ");
			const severe = failed > 0 || server > 0;
			out.push(finding("errors", severe ? "high" : "medium",
				group.length + " of " + all + " calls failed (" + statuses + "): " + endpoint,
				(failed ? plural(failed, "call") + " got no response at all: blocked by CORS, an ad blocker or the network, or cancelled by the page. " : "")
					+ (server ? plural(server, "call") + " ended in a server error (5xx). " : "")
					+ (group.length - failed - server ? plural(group.length - failed - server, "call") + (group.length - failed - server === 1 ? " was" : " were") + " refused by the server (4xx), so the page asked for something wrong or without the right auth." : ""),
				severe
					? "Check the server logs for the 5xx, and the Console for a CORS message on the failed ones. Make sure the UI handles the failure rather than hanging or showing stale data."
					: "Check whether the page should be making this call at all (a 404 for an optional resource, a 401 before login), and fix the URL, auth or request body.",
				group));
		});
		return out;
	}

	function checkPayloads(ctx) {
		const out = [];
		const big = ctx.api.filter(function(e) { return (e.response.content && e.response.content.size) >= LIMITS.bigPayload; })
			.sort(function(a, b) { return b.response.content.size - a.response.content.size; });
		if (big.length) {
			const largest = big[0].response.content.size;
			out.push(finding("payload", largest >= LIMITS.hugePayload ? "high" : "medium",
				plural(big.length, "API response") + " over " + size(LIMITS.bigPayload) + " (largest " + size(largest) + ")",
				"Big JSON is slow three times over: to download, to parse on the main thread, and to hold in memory. On a phone on 4G, 1 MB takes about a second to arrive.",
				"Return only the fields the page shows (field selection, a smaller view model, GraphQL), paginate long lists, and drop nested data nobody reads.",
				big));
		}
		const uncompressed = ctx.entries.filter(function(e) {
			const content = e.response.content || {};
			return e.response.status === 200 && !fromCache(e) && content.size >= LIMITS.compressMin
				&& TEXT_MIME.test(content.mimeType || header(e.response.headers, "content-type"))
				&& !header(e.response.headers, "content-encoding");
		}).sort(function(a, b) { return b.response.content.size - a.response.content.size; });
		if (uncompressed.length) {
			const total = uncompressed.reduce(function(sum, e) { return sum + e.response.content.size; }, 0);
			out.push(finding("compression", total >= LIMITS.hugePayload ? "high" : "medium",
				plural(uncompressed.length, "text response") + " sent uncompressed (" + size(total) + ")",
				"These responses had no Content-Encoding header: JSON, JavaScript, CSS and HTML usually shrink 70–90% with gzip or Brotli, so most of these bytes didn't need to be sent.",
				"Turn on gzip or Brotli on the server or CDN for text types (application/json included, which some setups leave out).",
				uncompressed,
				ctx.entries.some(function(e) { return isLocal((parseUrl(e.request.url) || {}).host || ""); }) ? "A local dev server often doesn't compress; check this on staging or production." : null));
		}
		const cookieHeavy = ctx.entries.filter(function(e) { return header(e.request.headers, "cookie").length > LIMITS.cookieHeaderMax; });
		if (cookieHeavy.length) {
			const biggest = Math.max.apply(null, cookieHeavy.map(function(e) { return header(e.request.headers, "cookie").length; }));
			out.push(finding("cookies", "low",
				"Cookie header of " + size(biggest) + " sent with " + plural(cookieHeavy.length, "request"),
				"The browser sends every cookie for the domain with every request to it, images and scripts included. Big cookies slow every upload, and some servers refuse headers over 8 kB.",
				"Remove cookies nobody reads (old analytics, experiments), keep large state in localStorage or on the server, and serve static files from a cookie-less domain.",
				cookieHeavy));
		}
		return out;
	}

	function checkCaching(ctx) {
		const uncached = ctx.entries.filter(function(e) {
			if (STATIC_TYPES.indexOf(e._resourceType) === -1 || e.response.status !== 200 || fromCache(e)) {
				return false;
			}
			const cc = header(e.response.headers, "cache-control").toLowerCase();
			return (!cc && !header(e.response.headers, "expires")) || /no-store/.test(cc);
		});
		if (!uncached.length) {
			return [];
		}
		return [finding("caching", uncached.length >= 10 ? "medium" : "low",
			plural(uncached.length, "static file") + " with no caching",
			"These scripts, styles, fonts or images came with no Cache-Control or Expires header (or with no-store), so the browser has to guess how long to keep them, or download them again on every visit.",
			"Give files with a hash in their name a long cache (Cache-Control: public, max-age=31536000, immutable), and others a short max-age plus an ETag so revisits get a cheap 304.",
			uncached,
			ctx.entries.some(function(e) { return isLocal((parseUrl(e.request.url) || {}).host || ""); }) ? "Dev servers usually turn caching off on purpose; check this on staging or production." : null)];
	}

	function checkPreflights(ctx) {
		const preflights = ctx.entries.filter(isPreflight);
		if (preflights.length < LIMITS.preflightMin) {
			return [];
		}
		const spent = preflights.reduce(function(sum, e) { return sum + (e.time || 0); }, 0);
		const ages = preflights.map(function(e) { return parseInt(header(e.response.headers, "access-control-max-age"), 10); });
		const shortAge = ages.some(function(age) { return !(age >= LIMITS.preflightMaxAgeMin); });
		return [finding("preflight", preflights.length >= 10 ? "medium" : "low",
			plural(preflights.length, "CORS preflight") + " (" + ms(spent) + ")",
			"Before each of these cross-origin calls the browser sent an OPTIONS request and waited for the answer: a whole extra round trip per call. "
				+ (shortAge ? "Some preflight answers had no Access-Control-Max-Age, or a short one, so the browser asks again soon." : "The answers allow caching, so these are mostly first calls."),
			"Send Access-Control-Max-Age (Chrome keeps a preflight for up to 2 hours: 7200) from the API, avoid custom headers and JSON content types on simple GETs, or serve the API from the page's own origin (a reverse proxy at /api).",
			preflights)];
	}

	function checkTokens(ctx) {
		const out = [];
		const pageSite = ctx.pageUrl ? siteOf((parseUrl(ctx.pageUrl) || {}).host) : "";
		const inUrl = ctx.entries.filter(function(e) {
			const u = parseUrl(e.request.url);
			if (!u) {
				return false;
			}
			return Array.from(u.searchParams.entries()).some(function(pair) {
				return (SECRET_PARAM.test(pair[0]) && pair[1].length >= 8) || JWT_LIKE.test(pair[1]);
			});
		});
		if (inUrl.length) {
			out.push(finding("token-in-url", "high",
				plural(inUrl.length, "request") + " with a token or key in the URL",
				"A secret in a URL ends up in server and proxy logs, browser history, and the Referer header sent to other sites. (The values are left out here.)",
				"Send it in a header instead (Authorization: Bearer …), or in the body of a POST. If a URL must carry one (a download link), make it short-lived and single-use.",
				inUrl));
		}
		const thirdParty = pageSite ? ctx.entries.filter(function(e) {
			const host = (parseUrl(e.request.url) || {}).host || "";
			return header(e.request.headers, "authorization") && host && siteOf(host) !== pageSite;
		}) : [];
		if (thirdParty.length) {
			const hosts = Array.from(new Set(thirdParty.map(function(e) { return parseUrl(e.request.url).host; })));
			out.push(finding("token-third-party", "high",
				"Authorization header sent to another site: " + hosts.slice(0, 3).join(", ") + (hosts.length > 3 ? "…" : ""),
				"These requests carried an Authorization header to a host outside " + pageSite + ". If it is your own token, that host can use it as you. (It may be fine: a separate API domain of your own, or a service that needs its own key.)",
				"Check that each of these hosts is meant to get this token. Attach auth only for your own API's origin (an interceptor that checks the URL), not to every request.",
				thirdParty));
		}
		const plainHttp = ctx.entries.filter(function(e) {
			const u = parseUrl(e.request.url);
			return u && u.protocol === "http:" && !isLocal(u.host) && (header(e.request.headers, "authorization") || header(e.request.headers, "cookie"));
		});
		if (plainHttp.length) {
			out.push(finding("token-plain-http", "high",
				plural(plainHttp.length, "request") + " sent credentials over plain HTTP",
				"These carried an Authorization or Cookie header without TLS: anyone on the network path (public Wi-Fi, a proxy) can read it.",
				"Serve the API over HTTPS only, redirect HTTP to HTTPS, mark cookies Secure, and send Strict-Transport-Security.",
				plainHttp));
		}
		return out;
	}

	function checkRedirects(ctx) {
		const redirected = ctx.api.filter(function(e) { return e.response.status >= 300 && e.response.status < 400 && e.response.status !== 304; });
		if (!redirected.length) {
			return [];
		}
		return [finding("redirects", "low",
			plural(redirected.length, "API call") + " answered with a redirect",
			"Each redirect costs another round trip before the real answer. On APIs it is usually a missing or extra trailing slash, http:// instead of https://, or an old path.",
			"Call the final URL directly (see the Location header in Headers).",
			redirected)];
	}

	const CHECKS = [checkTokens, checkErrors, checkDuplicates, checkNPlusOne, checkSlow, checkPayloads, checkChains, checkPreflights, checkCaching, checkRedirects];

	/* entries: HAR entries, in any order. context.pageUrl: the inspected
	   page, to tell its own site from third parties (optional). Returns
	   findings, most severe first. */
	function run(entries, context) {
		const list = (entries || []).filter(function(e) { return e && e.request && e.response; });
		const ctx = {
			entries: list,
			api: list.filter(isApi),
			pageUrl: (context && context.pageUrl) || ""
		};
		const findings = [];
		CHECKS.forEach(function(check) {
			try {
				Array.prototype.push.apply(findings, check(ctx));
			} catch (error) {
				console.error("Health check failed", check.name, error);
			}
		});
		return findings.map(function(f, i) { return Object.assign(f, { order: i }); }).sort(function(a, b) {
			return SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.order - b.order;
		});
	}

	/* The findings as Markdown, for an issue or a PR. URLs go through
	   safeUrl; no header values or bodies are included. */
	function report(findings, context) {
		const lines = ["# API health report", ""];
		if (context && context.pageUrl) {
			lines.push("Page: " + safeUrl(context.pageUrl));
		}
		lines.push("Requests checked: " + ((context && context.count) || 0) + ". Findings: " + findings.length + ".", "");
		if (!findings.length) {
			lines.push("No issues found.");
		}
		findings.forEach(function(f) {
			lines.push("## [" + f.severity + "] " + f.title, "", f.detail, "", "**Fix:** " + f.fix);
			if (f.note) {
				lines.push("", "_" + f.note + "_");
			}
			lines.push("");
			f.entries.forEach(function(e) {
				lines.push("- " + e.request.method + " " + safeUrl(e.request.url) + " (" + (e.response.status || "failed") + ", " + ms(e.time || 0) + ")");
			});
			if (f.more) {
				lines.push("- … and " + f.more + " more");
			}
			lines.push("");
		});
		return lines.join("\n");
	}

	/* A URL as an AI needs it: the endpoint shape only. Ids, query values
	   and fragments say nothing about what to fix, and may be personal. */
	function endpointUrl(url) {
		const u = parseUrl(url);
		if (!u) {
			return String(url).replace(/eyJ[A-Za-z0-9_.-]+/g, "eyJ…");
		}
		return endpointOf({ request: { method: "", url: u.toString() } }).trim();
	}

	/* Host names as stand-ins (app.example, host-2.app.example, site-2.example),
	   for sending the findings to a server: an internal host name can say more
	   than the user means to share. The page's own site stays recognisable as
	   such, so "another site" findings still make sense. Local hosts are kept:
	   they name nothing, and they explain the dev-server notes. */
	function hostAliases(findings, pageUrl) {
		const hosts = new Set();
		const page = parseUrl(pageUrl);
		if (page) {
			hosts.add(page.host);
		}
		findings.forEach(function(f) {
			f.entries.forEach(function(e) {
				const u = parseUrl(e.request.url);
				if (u) {
					hosts.add(u.host);
				}
			});
		});
		const pageSite = page ? siteOf(page.host) : "";
		const siteNames = new Map();
		const map = new Map();
		let hostCount = 0;
		function siteAlias(site) {
			if (!siteNames.has(site)) {
				siteNames.set(site, site === pageSite ? "app.example" : "site-" + (siteNames.size + (siteNames.has(pageSite) ? 1 : 2)) + ".example");
			}
			return siteNames.get(site);
		}
		if (pageSite) {
			siteAlias(pageSite);
		}
		hosts.forEach(function(hostWithPort) {
			const name = hostWithPort.replace(/:\d+$/, "");
			if (isLocal(name) || /^[\d.]+$/.test(name) && /^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(name)) {
				return;
			}
			const site = siteOf(name);
			const alias = name === site ? siteAlias(site) : "host-" + (++hostCount) + "." + siteAlias(site);
			map.set(name, alias);
			if (!map.has(site)) {
				map.set(site, siteAlias(site));
			}
		});
		return map;
	}

	/* The findings as a model's input: shorter than report() (at most a
	   few example calls each, endpoint shapes instead of URLs) and cut to
	   maxChars: dropping example calls first, then the generic fix hints
	   (the model can suggest fixes itself), then the least severe findings.
	   options.hideHosts swaps host names for stand-ins. */
	function aiInput(findings, context, options) {
		const opts = options || {};
		const maxChars = opts.maxChars || 5500;
		const pageUrl = (context && context.pageUrl) || "";
		const aliases = opts.hideHosts ? hostAliases(findings, pageUrl) : new Map();
		const names = Array.from(aliases.keys()).sort(function(a, b) { return b.length - a.length; });
		function scrub(text) {
			let out = String(text).replace(/https?:\/\/[^\s)"'<>]+/g, endpointUrl);
			names.forEach(function(name) {
				out = out.split(name).join(aliases.get(name));
			});
			return out;
		}
		function build(examples, fixes, severities) {
			const kept = findings.filter(function(f) { return severities.indexOf(f.severity) !== -1; });
			const lines = [];
			if (pageUrl) {
				lines.push("Page: " + scrub(endpointUrl(pageUrl)));
			}
			lines.push("Requests checked: " + ((context && context.count) || 0) + ". Findings: " + kept.length
				+ (kept.length < findings.length ? " (" + (findings.length - kept.length) + " less severe ones left out)" : "") + ".", "");
			kept.forEach(function(f, i) {
				lines.push((i + 1) + ". [" + f.severity + "] " + scrub(f.title), scrub(f.detail));
				if (fixes) {
					lines.push("Suggested fix: " + f.fix);
				}
				if (f.note) {
					lines.push("Note: " + f.note);
				}
				f.entries.slice(0, examples).forEach(function(e) {
					lines.push("- " + scrub(e.request.method + " " + endpointUrl(e.request.url)) + " → " + (e.response.status || "failed") + ", " + ms(e.time || 0));
				});
				lines.push("");
			});
			return lines.join("\n").trim();
		}
		const all = ["high", "medium", "low"];
		const attempts = [[3, true, all], [1, true, all], [1, false, all], [0, false, all], [0, false, ["high", "medium"]], [0, false, ["high"]]];
		let text = "";
		for (let i = 0; i < attempts.length; i++) {
			text = build(attempts[i][0], attempts[i][1], attempts[i][2]);
			if (text.length <= maxChars) {
				return text;
			}
		}
		return text.slice(0, maxChars - 15) + "\n…(cut short)";
	}

	root.SDTHealth = {
		LIMITS: LIMITS,
		run: run,
		report: report,
		aiInput: aiInput,
		safeUrl: safeUrl,
		endpointOf: endpointOf,
		siteOf: siteOf
	};
})(typeof window !== "undefined" ? window : globalThis);
