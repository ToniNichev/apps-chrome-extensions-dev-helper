/* The AI review tab, opened by the panel's "AI review" button through the
   service worker (same one-time #dh= token as the site handoffs, see
   sendToTool()). The findings live only in this tab: kept in
   sessionStorage so a reload doesn't lose them, gone when it closes. */
(function() {
	const THEME_STORAGE_KEY = "sdtTheme";
	const SAVED_KEY = "sdtAiReview";
	const $ = function(id) { return document.getElementById(id); };

	let data = null; // { text, remote, page }
	let answer = "";
	let running = null; // AbortController of the answer being written

	function applyTheme(theme) {
		if (theme && theme !== "dark") {
			document.documentElement.setAttribute("data-theme", theme);
		} else {
			document.documentElement.removeAttribute("data-theme");
		}
	}

	try {
		chrome.storage.local.get(THEME_STORAGE_KEY, function(result) {
			applyTheme(result && result[THEME_STORAGE_KEY]);
		});
		// follows a theme change on the site while this tab is open
		chrome.storage.onChanged.addListener(function(changes, areaName) {
			if (areaName === "local" && changes[THEME_STORAGE_KEY]) {
				applyTheme(changes[THEME_STORAGE_KEY].newValue);
			}
		});
	} catch (error) {
		// no theme: the dark default
	}

	function send(message) {
		return new Promise(function(resolve) {
			chrome.runtime.sendMessage(message, function(response) {
				resolve(chrome.runtime.lastError ? { ok: false, error: chrome.runtime.lastError.message } : (response || { ok: false }));
			});
		});
	}

	function showError(text) {
		$("error").textContent = text;
		$("error").hidden = !text;
	}

	function setState(text) {
		$("localState").textContent = text;
	}

	async function load() {
		const match = /(?:^#|&)dh=([A-Za-z0-9_-]{16,64})/.exec(location.hash);
		if (match) {
			history.replaceState(null, "", location.pathname);
			const response = await send({ type: "RUNTIME_TAKE_HANDOFF", token: match[1] });
			if (response.ok && response.data) {
				sessionStorage.setItem(SAVED_KEY, JSON.stringify(response.data));
				return response.data;
			}
		}
		try {
			return JSON.parse(sessionStorage.getItem(SAVED_KEY) || "null");
		} catch (error) {
			return null;
		}
	}

	function showAnswer(text) {
		answer = text;
		$("answerBox").hidden = false;
		SDTAi.renderMarkdown($("answer"), text);
	}

	async function runLocal() {
		if (running) {
			return;
		}
		showError("");
		running = new AbortController();
		$("local").disabled = true;
		$("stop").hidden = false;
		setState("Starting the model…");
		try {
			const text = await SDTAi.explain(data.text, {
				signal: running.signal,
				onProgress: function(loaded) {
					setState("Downloading the model: " + Math.round((loaded || 0) * 100) + "%. Chrome keeps it for next time.");
				},
				onText: function(text) {
					setState("Writing…");
					showAnswer(text);
				}
			});
			if (!text.trim()) {
				showError("The model gave an empty answer. Try again, or ask SwissDev.tools AI.");
			}
			setState("Done.");
			$("local").textContent = "Explain again";
		} catch (error) {
			if (error && error.name === "AbortError") {
				setState("Stopped.");
			} else {
				setState("");
				showError("The on-device model failed: " + (error && error.message ? error.message : String(error)));
			}
		} finally {
			running = null;
			$("local").disabled = false;
			$("stop").hidden = true;
		}
	}

	async function checkLocal() {
		const state = await SDTAi.availability();
		if (state === "available") {
			$("local").hidden = false;
			setState("");
			runLocal();
		} else if (state === "downloadable" || state === "downloading") {
			$("local").hidden = false;
			$("local").textContent = "Download the model and explain";
			setState("Chrome downloads its model once (a few GB), then it works offline.");
		} else if (state === "missing") {
			setState("This Chrome has no built-in AI. It needs Chrome 138 or newer on Windows, macOS or Linux.");
		} else {
			setState("Chrome's built-in AI can't run here: it needs about 22 GB of free disk space, and a GPU with over 4 GB of memory or 16 GB of RAM.");
		}
	}

	$("local").addEventListener("click", runLocal);
	$("stop").addEventListener("click", function() {
		if (running) {
			running.abort();
		}
	});
	$("copy").addEventListener("click", function() {
		navigator.clipboard.writeText(answer).then(function() {
			$("copy").textContent = "Copied";
			window.setTimeout(function() { $("copy").textContent = "Copy answer"; }, 1500);
		}, function() {
			showError("Copy failed.");
		});
	});
	$("remote").addEventListener("click", function() {
		if (!data) {
			return;
		}
		showError("");
		send({ type: "RUNTIME_SEND_TO_TOOL", tool: "ask", data: { text: data.remote, question: SDTAi.QUESTION } }).then(function(response) {
			if (!response.ok) {
				showError(response.error || "Could not open SwissDev.tools.");
			}
		});
	});

	load().then(function(loaded) {
		data = loaded;
		if (!data) {
			document.querySelector(".where").hidden = true;
			showError("These findings were opened already or have expired (after 5 minutes). Press “AI review” in the SwissDev DevTools panel again.");
			return;
		}
		$("page").textContent = data.page || "";
		$("inputLocal").textContent = data.text;
		$("inputRemote").textContent = data.remote;
		$("question").textContent = SDTAi.QUESTION;
		checkLocal();
	});
})();
