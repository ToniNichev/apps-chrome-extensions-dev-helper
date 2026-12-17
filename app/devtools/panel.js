/* The "SwissDev" DevTools panel: the page's requests with their bodies,
   and buttons that send a request, a body or a token on to the swissdev.tools
   HTTP, JSON, JWT and Diff tools.

   Response bodies are the reason this is a DevTools panel. Manifest V3's
   webRequest can't read them; chrome.devtools.network can, with no extra
   permission, while DevTools is open. The requests are collected by
   devtools.js (see its comment for why there), handed over with sdtAttach.

   Sending goes through the service worker (RUNTIME_SEND_TO_TOOL): it keeps
   the data under a one-time token in chrome.storage.session and opens the
   tool at #dh=<token>, the same handoff as the popup's "Open in HTTP tool".
   Nothing leaves the browser, and nothing is sent until a button is pressed. */
(function() {
	const THEME_STORAGE_KEY = "sdtTheme";
	const LIGHT_THEMES = ["light", "solarized-light", "github-light", "one-light", "paper"];
	const PANE_MAX_CHARS = 300 * 1024; // what the <pre> shows; sending uses the whole body
	const JWT_PATTERN = /eyJ[A-Za-z0-9_-]{4,}\.eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/g;

	let store = null;
	let rows = []; // { entry, tr } in arrival order
	let selected = null; // the selected row
	let body = null; // { text, binary, size } of the selected response, once read
	let pane = "response";
	let diffA = null; // { row, label, text }
	let filterTimer = 0;
	let view = "requests";
	let pageUrl = "";
	let findings = [];
	let healthTimer = 0;

	const $ = function(id) { return document.getElementById(id); };

	/* ── Theme: the site's theme (as the popup shows it) when it is as light
	   or dark as DevTools itself; otherwise plain dark or light, so the panel
	   never looks like a hole in DevTools. ── */
	function applyTheme(siteTheme) {
		const devtoolsDark = chrome.devtools.panels.themeName === "dark";
		const site = siteTheme || "dark";
		let theme = (LIGHT_THEMES.indexOf(site) === -1) === devtoolsDark ? site : (devtoolsDark ? "dark" : "light");
		if (theme === "dark") {
			document.documentElement.removeAttribute("data-theme");
		} else {
			document.documentElement.setAttribute("data-theme", theme);
		}
	}

	try {
		chrome.storage.local.get(THEME_STORAGE_KEY, function(result) {
			applyTheme(result && result[THEME_STORAGE_KEY]);
		});
	} catch (error) {
		applyTheme(null);
	}
	// An open panel follows the site's theme too, not just a new one
	chrome.storage.onChanged.addListener(function(changes, areaName) {
		if (areaName === "local" && changes[THEME_STORAGE_KEY]) {
			applyTheme(changes[THEME_STORAGE_KEY].newValue);
		}
	});

	/* ── Store hand-over (see devtools.js) ── */
	window.sdtAttach = function(given) {
		if (store) {
			return;
		}
		store = given;
		store.entries.forEach(addRow);
		store.listeners.push(function(kind, value) {
			if (kind === "add") {
				addRow(value);
			} else if (kind === "navigated") {
				pageUrl = String(value || pageUrl);
				if (!$("preserve").checked) {
					clearRows();
				}
			}
			scheduleHealth();
		});
		updateCount();
		scheduleHealth();
	};

	// the inspected page, so the token check can tell its own site from third parties
	try {
		chrome.devtools.inspectedWindow.eval("location.href", function(result) {
			if (typeof result === "string" && !pageUrl) {
				pageUrl = result;
				scheduleHealth();
			}
		});
	} catch (error) {
		// no inspectedWindow (tests): the token check then skips third-party hosts
	}
	if (window.sdtStore) {
		window.sdtAttach(window.sdtStore);
	}

	/* ── List ── */
	function header(list, name) {
		const lower = name.toLowerCase();
		const found = (list || []).find(function(h) { return h.name.toLowerCase() === lower; });
		return found ? found.value : "";
	}

	function isApi(entry) {
		const type = entry._resourceType || "";
		if (type === "xhr" || type === "fetch") {
			return true;
		}
		return /json/i.test(entry.response.content.mimeType || header(entry.response.headers, "content-type"));
	}

	function matches(entry) {
		if ($("apiOnly").checked && !isApi(entry)) {
			return false;
		}
		const q = $("filter").value.trim().toLowerCase();
		if (!q) {
			return true;
		}
		return (entry.request.method + " " + entry.response.status + " " + entry.request.url).toLowerCase().indexOf(q) !== -1;
	}

	function formatSize(bytes) {
		if (!(bytes >= 0)) {
			return "";
		}
		if (bytes < 1024) {
			return bytes + " B";
		}
		if (bytes < 1048576) {
			return (bytes / 1024).toFixed(1) + " kB";
		}
		return (bytes / 1048576).toFixed(1) + " MB";
	}

	function shortName(url) {
		try {
			const u = new URL(url);
			const last = u.pathname.split("/").filter(Boolean).pop() || u.host;
			return { name: decodeURIComponent(last) + u.search, where: u.host + u.pathname };
		} catch (error) {
			return { name: url, where: "" };
		}
	}

	function cell(tr, className, text, title) {
		const td = document.createElement("td");
		td.className = className;
		td.textContent = text;
		if (title) {
			td.title = title;
		}
		tr.appendChild(td);
		return td;
	}

	function addRow(entry) {
		const tr = document.createElement("tr");
		const status = entry.response.status;
		const names = shortName(entry.request.url);
		cell(tr, "c-method", entry.request.method);
		cell(tr, "c-status " + (status >= 400 || status === 0 ? "bad" : status >= 300 ? "redirect" : "good"), status === 0 ? "failed" : String(status));
		const name = cell(tr, "c-name", names.name, entry.request.url);
		const where = document.createElement("span");
		where.className = "where";
		where.textContent = names.where;
		name.appendChild(where);
		cell(tr, "c-type", entry._resourceType || (entry.response.content.mimeType || "").split(";")[0]);
		cell(tr, "c-size", formatSize(entry.response.content.size));
		cell(tr, "c-time", entry.time >= 0 ? Math.round(entry.time) + " ms" : "");
		const row = { entry: entry, tr: tr };
		tr.addEventListener("click", function() { select(row); });
		rows.push(row);
		tr.hidden = !matches(entry);
		$("rows").appendChild(tr);
		updateCount();
	}

	function refilter() {
		rows.forEach(function(row) { row.tr.hidden = !matches(row.entry); });
		updateCount();
	}

	function clearRows() {
		rows = [];
		$("rows").textContent = "";
		if (store) {
			store.entries.length = 0;
		}
		if (diffA) {
			diffA.row = null; // its text is kept: comparing across a reload is the point
		}
		closeDetail();
		updateCount();
	}

	function updateCount() {
		const shown = rows.filter(function(row) { return !row.tr.hidden; }).length;
		$("count").textContent = shown === rows.length ? rows.length + " requests" : shown + " of " + rows.length;
		$("empty").hidden = shown > 0;
	}

	/* ── Detail ── */
	function select(row) {
		if (selected) {
			selected.tr.classList.remove("is-selected");
		}
		selected = row;
		body = null;
		row.tr.classList.add("is-selected");
		$("detail").hidden = false;
		$("split").classList.add("has-detail");
		$("dMethod").textContent = row.entry.request.method;
		$("dStatus").textContent = row.entry.response.status || "failed";
		$("dUrl").textContent = row.entry.request.url;
		$("dUrl").title = row.entry.request.url;
		renderPane();
		updateActions();
		row.entry.getContent(function(content, encoding) {
			if (selected !== row) {
				return; // another row was picked while this one was read
			}
			const binary = encoding === "base64";
			body = {
				text: binary ? "" : (content || ""),
				binary: binary,
				size: binary ? Math.floor((content || "").length * 3 / 4) : (content || "").length
			};
			renderPane();
			updateActions();
		});
	}

	function closeDetail() {
		if (selected) {
			selected.tr.classList.remove("is-selected");
		}
		selected = null;
		body = null;
		$("detail").hidden = true;
		$("split").classList.remove("has-detail");
	}

	function pretty(text) {
		const trimmed = String(text || "").trim();
		if (!/^[\[{]/.test(trimmed)) {
			return text;
		}
		try {
			return JSON.stringify(JSON.parse(trimmed), null, 2);
		} catch (error) {
			return text;
		}
	}

	function isJson(text) {
		const trimmed = String(text || "").trim();
		if (!/^[\[{"]/.test(trimmed)) {
			return false;
		}
		try {
			JSON.parse(trimmed);
			return true;
		} catch (error) {
			return false;
		}
	}

	function requestBody(entry) {
		const post = entry.request.postData;
		if (!post) {
			return "";
		}
		if (typeof post.text === "string") {
			return post.text;
		}
		return (post.params || []).map(function(p) {
			return encodeURIComponent(p.name) + "=" + encodeURIComponent(p.value || "");
		}).join("&");
	}

	function headerBlock(title, list) {
		const lines = (list || []).map(function(h) { return h.name + ": " + h.value; });
		return title + "\n" + (lines.length ? lines.join("\n") : "(none)");
	}

	function clip(text) {
		return text.length > PANE_MAX_CHARS ? text.slice(0, PANE_MAX_CHARS) + "\n\n… shown up to " + formatSize(PANE_MAX_CHARS) + ". The buttons above send all of it." : text;
	}

	function renderPane() {
		if (!selected) {
			return;
		}
		const entry = selected.entry;
		let text;
		if (pane === "response") {
			if (!body) {
				text = "Reading the response…";
			} else if (body.binary) {
				text = "Binary response (" + (entry.response.content.mimeType || "unknown type") + ", " + formatSize(body.size) + "): nothing to show as text.";
			} else if (!body.text) {
				text = entry.response.status === 0 ? "The request failed: there is no response." : "Empty response.";
			} else {
				text = clip(pretty(body.text));
			}
		} else if (pane === "request") {
			const params = entry.request.queryString || [];
			const sent = requestBody(entry);
			text = (params.length ? "Query\n" + params.map(function(p) { return p.name + " = " + p.value; }).join("\n") + "\n\n" : "")
				+ (sent ? "Body\n" + clip(pretty(sent)) : "No request body.");
		} else {
			text = "General\n"
				+ "URL: " + entry.request.url + "\n"
				+ "Method: " + entry.request.method + "\n"
				+ "Status: " + entry.response.status + " " + (entry.response.statusText || "") + "\n"
				+ (entry.serverIPAddress ? "Remote address: " + entry.serverIPAddress + "\n" : "")
				+ "\n" + headerBlock("Response headers", entry.response.headers)
				+ "\n\n" + headerBlock("Request headers", entry.request.headers);
		}
		$("pane").textContent = text;
		$("pane").scrollTop = 0;
		Array.prototype.forEach.call($("subtabs").children, function(button) {
			button.classList.toggle("is-active", button.dataset.pane === pane);
		});
	}

	/* The body "JSON ↗" and the Diff buttons work on: the request body on
	   the Request tab, the response everywhere else. */
	function currentBody() {
		if (!selected) {
			return null;
		}
		if (pane === "request") {
			const sent = requestBody(selected.entry);
			return sent ? { text: sent, what: "request body" } : null;
		}
		return body && !body.binary && body.text ? { text: body.text, what: "response" } : null;
	}

	/* Every JWT in the request (headers, URL, body) and the response body,
	   labelled with where it was seen. */
	function findTokens() {
		if (!selected) {
			return [];
		}
		const entry = selected.entry;
		const found = [];
		const seen = {};
		function scan(text, where) {
			String(text || "").replace(JWT_PATTERN, function(token) {
				if (!seen[token]) {
					seen[token] = true;
					found.push({ token: token, where: where });
				}
				return token;
			});
		}
		entry.request.headers.forEach(function(h) { scan(h.value, h.name); });
		scan(entry.request.url, "URL");
		scan(requestBody(entry), "request body");
		entry.response.headers.forEach(function(h) { scan(h.value, "response " + h.name); });
		if (body && body.text) {
			scan(body.text.slice(0, 2 * 1048576), "response body");
		}
		return found;
	}

	function updateActions() {
		const current = currentBody();
		const json = $("aJson");
		json.disabled = !current;
		json.textContent = (current && current.what === "request body" ? "Request body" : "Response") + " → JSON ↗";
		json.title = current && !isJson(current.text) ? "Not valid JSON: the JSON tool will show where it breaks" : "Open in a new JSON tool tab";
		document.querySelector("[data-act=diffA]").disabled = !current;

		const diffB = $("aDiffB");
		diffB.disabled = !(diffA && current && !(diffA.row === selected && diffA.what === current.what));
		diffB.title = diffA ? "Compare this " + (current ? current.what : "body") + " with " + diffA.label : "Set a Diff A first";

		const tokens = findTokens();
		const pick = $("jwtPick");
		pick.textContent = "";
		tokens.forEach(function(t, i) {
			const option = document.createElement("option");
			option.value = String(i);
			option.textContent = t.where + ": " + t.token.slice(0, 18) + "…";
			pick.appendChild(option);
		});
		pick.hidden = tokens.length < 2;
		pick._tokens = tokens;
		$("jwtBox").hidden = tokens.length === 0;
		$("jwtBox").title = tokens.length === 1 ? "Token in " + tokens[0].where : "";
	}

	function harRequest(entry) {
		const sent = requestBody(entry);
		return {
			url: entry.request.url,
			method: entry.request.method,
			requestHeaders: entry.request.headers.map(function(h) { return [h.name, h.value]; }),
			requestBody: sent ? { text: sent } : null
		};
	}

	function tabName(entry) {
		const names = shortName(entry.request.url);
		return (entry.request.method + " " + names.name).slice(0, 60);
	}

	/* ── Actions ── */
	let statusTimer = 0;
	function say(text, bad) {
		const el = $("status");
		el.textContent = text;
		el.classList.toggle("bad", Boolean(bad));
		window.clearTimeout(statusTimer);
		statusTimer = window.setTimeout(function() { el.textContent = ""; }, 4000);
	}

	function send(message) {
		return new Promise(function(resolve) {
			chrome.runtime.sendMessage(message, function(response) {
				resolve(chrome.runtime.lastError ? { ok: false, error: chrome.runtime.lastError.message } : (response || { ok: false }));
			});
		});
	}

	function sendToTool(tool, extra, done) {
		send(Object.assign({ type: "RUNTIME_SEND_TO_TOOL", tool: tool }, extra)).then(function(response) {
			if (response.ok) {
				say(done);
			} else {
				say(response.error || "Could not open the tool.", true);
			}
		});
	}

	/* navigator.clipboard is refused inside a DevTools panel (the panel's
	   frame never counts as focused), so this uses the older copy command. */
	function copyText(text) {
		const area = document.createElement("textarea");
		area.value = text;
		area.style.position = "fixed";
		area.style.opacity = "0";
		document.body.appendChild(area);
		area.select();
		let ok = false;
		try {
			ok = document.execCommand("copy");
		} catch (error) {
			ok = false;
		}
		area.remove();
		return ok;
	}

	function act(name) {
		if (!selected) {
			return;
		}
		const entry = selected.entry;
		const current = currentBody();
		if (name === "http") {
			sendToTool("http", { request: harRequest(entry) }, "Opened in the HTTP tool.");
		} else if (name === "curl") {
			send({ type: "RUNTIME_GET_CURL", request: harRequest(entry) }).then(function(response) {
				if (!response.ok) {
					say(response.error || "Could not build the command.", true);
				} else {
					const copied = copyText(response.curl);
					say(copied ? "cURL copied." : "Copy failed.", !copied);
				}
			});
		} else if (name === "json" && current) {
			sendToTool("json", { data: { text: current.text, name: tabName(entry) } }, "Opened in the JSON tool.");
		} else if (name === "diffA" && current) {
			diffA = { row: selected, what: current.what, text: pretty(current.text), label: tabName(entry) + (current.what === "request body" ? " (request)" : "") };
			$("diffALabel").textContent = diffA.label;
			$("diffA").hidden = false;
			say("Kept as Diff A. Pick another request and press “Diff with A”.");
			updateActions();
		} else if (name === "diffB" && current && diffA) {
			sendToTool("diff", { data: { a: diffA.text, b: pretty(current.text) } }, "Opened in the Diff tool.");
		} else if (name === "jwt") {
			const tokens = $("jwtPick")._tokens || [];
			const picked = tokens[Number($("jwtPick").value) || 0];
			if (picked) {
				sendToTool("jwt", { data: { text: picked.token } }, "Opened in the JWT tool.");
			}
		}
	}

	/* ── Health view (checks in health.js) ── */

	// A page loading fires hundreds of requests: re-check once things settle.
	function scheduleHealth() {
		window.clearTimeout(healthTimer);
		healthTimer = window.setTimeout(runHealth, 500);
	}

	function runHealth() {
		findings = window.SDTHealth ? SDTHealth.run(rows.map(function(row) { return row.entry; }), { pageUrl: pageUrl }) : [];
		const serious = findings.filter(function(f) { return f.severity !== "low"; }).length;
		$("healthCount").textContent = String(serious || findings.length);
		$("healthCount").hidden = findings.length === 0;
		$("healthCount").style.opacity = serious ? "" : "0.6";
		if (view === "health") {
			renderHealth();
		}
	}

	function el(tag, className, text) {
		const node = document.createElement(tag);
		if (className) {
			node.className = className;
		}
		if (text !== undefined) {
			node.textContent = text;
		}
		return node;
	}

	function renderHealth() {
		const box = $("findings");
		box.textContent = "";
		const counts = { high: 0, medium: 0, low: 0 };
		findings.forEach(function(f) { counts[f.severity]++; });
		$("healthSummary").textContent = rows.length
			? plural(rows.length, "request") + " checked: " + counts.high + " high, " + counts.medium + " medium, " + counts.low + " low. Checked in this panel only; nothing is sent anywhere."
			: "No requests yet. Reload the page with DevTools open, use it a little, then look here.";
		$("copyReport").disabled = !rows.length;
		$("aiReview").disabled = !findings.length;
		if (rows.length && !findings.length) {
			box.appendChild(el("p", "all-clear", "No issues found in these requests."));
			return;
		}
		findings.forEach(function(f) {
			const card = el("article", "finding sev-" + f.severity);
			const title = el("h3");
			title.appendChild(el("span", "sev", f.severity));
			title.appendChild(el("span", "", f.title));
			card.appendChild(title);
			card.appendChild(el("p", "", f.detail));
			const fix = el("p", "fix");
			fix.appendChild(el("strong", "", "Fix: "));
			fix.appendChild(document.createTextNode(f.fix));
			card.appendChild(fix);
			if (f.note) {
				card.appendChild(el("p", "note", f.note));
			}
			const list = el("ul");
			f.entries.forEach(function(entry) {
				const item = el("li");
				const link = el("button", "", entry.request.method + " " + SDTHealth.safeUrl(entry.request.url) + "  ·  " + (entry.response.status || "failed") + "  ·  " + Math.round(entry.time || 0) + " ms");
				link.type = "button";
				link.title = "Show this request";
				link.addEventListener("click", function() { showRequest(entry); });
				item.appendChild(link);
				list.appendChild(item);
			});
			if (f.more) {
				list.appendChild(el("li", "more", "… and " + f.more + " more"));
			}
			card.appendChild(list);
			box.appendChild(card);
		});
	}

	function plural(n, word) {
		return n + " " + word + (n === 1 ? "" : "s");
	}

	function setView(name) {
		view = name;
		document.body.classList.toggle("view-health", name === "health");
		$("health").hidden = name !== "health";
		Array.prototype.forEach.call($("views").children, function(button) {
			button.classList.toggle("is-active", button.dataset.view === name);
		});
		if (name === "health") {
			runHealth();
		}
	}

	// From a finding to the request: the filters are cleared if they hide it.
	function showRequest(entry) {
		const row = rows.find(function(r) { return r.entry === entry; });
		if (!row) {
			return;
		}
		setView("requests");
		if (row.tr.hidden) {
			$("filter").value = "";
			$("apiOnly").checked = false;
			refilter();
		}
		select(row);
		row.tr.scrollIntoView({ block: "center" });
	}

	/* ── Wiring ── */
	$("views").addEventListener("click", function(event) {
		const button = event.target.closest("button[data-view]");
		if (button) {
			setView(button.dataset.view);
		}
	});
	$("copyReport").addEventListener("click", function() {
		const text = SDTHealth.report(findings, { pageUrl: pageUrl, count: rows.length });
		const copied = copyText(text);
		say(copied ? "Report copied." : "Copy failed.", !copied);
	});
	/* Two inputs: the full one for the on-device model, and one with host
	   names swapped for stand-ins, should the user pick SwissDev.tools AI
	   in the review tab. Nothing is sent from here. */
	$("aiReview").addEventListener("click", function() {
		const context = { pageUrl: pageUrl, count: rows.length };
		sendToTool("ai", {
			data: {
				text: SDTHealth.aiInput(findings, context),
				remote: SDTHealth.aiInput(findings, context, { hideHosts: true }),
				page: pageUrl ? SDTHealth.safeUrl(pageUrl) : ""
			}
		}, "AI review opened in a new tab.");
	});
	document.querySelector(".actions").addEventListener("click", function(event) {
		const button = event.target.closest("button[data-act]");
		if (button && !button.disabled) {
			act(button.dataset.act);
		}
	});
	$("subtabs").addEventListener("click", function(event) {
		const button = event.target.closest("button[data-pane]");
		if (button) {
			pane = button.dataset.pane;
			renderPane();
			updateActions();
		}
	});
	$("filter").addEventListener("input", function() {
		window.clearTimeout(filterTimer);
		filterTimer = window.setTimeout(refilter, 120);
	});
	$("apiOnly").addEventListener("change", refilter);
	$("clear").addEventListener("click", function() {
		clearRows();
		runHealth();
	});
	$("dClose").addEventListener("click", closeDetail);
	$("diffAClear").addEventListener("click", function() {
		diffA = null;
		$("diffA").hidden = true;
		updateActions();
	});
	document.addEventListener("keydown", function(event) {
		if (event.key === "Escape" && selected && document.activeElement !== $("filter")) {
			closeDetail();
		}
	});
})();
