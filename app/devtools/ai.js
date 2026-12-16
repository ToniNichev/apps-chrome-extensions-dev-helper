/* AI review of the Health view's findings: what the fixed checks can't do.
   The checks say what they saw; a model can weigh the findings against each
   other, guess the likely cause from the endpoint names, and suggest code.

   Two ways, both started by a button press, never on their own:
   - on this device, with Chrome's built-in model (the Prompt API,
     LanguageModel, Chrome 138+ in extensions). Nothing leaves the machine.
     It runs in ai.html, a tab of its own, not in the panel: DevTools shows
     panels in a frame of another origin, and the Prompt API is only
     allowed in frames the page lets use it.
   - SwissDev.tools AI: the site's "Ask AI" (its own Qwen model, which
     keeps nothing), with host names swapped for stand-ins first.

   The input is SDTHealth.aiInput(): findings only, no headers, bodies,
   query values or ids. */
(function(root) {
	const QUESTION = "These are findings from automated checks on one page's network traffic (Chrome DevTools). "
		+ "Which should I fix first, and why? Leaked tokens or credentials usually matter more than speed. For the top three: the likely cause in the app's code, judging by the endpoint names, "
		+ "and a concrete fix with a short code example. Then say which findings look like false positives or development-only noise. Be brief.";

	const SYSTEM = "You are a senior web engineer who reviews network performance and security. "
		+ "Answer in concise Markdown: short paragraphs, lists, and fenced code blocks tagged with their language. No preamble.";

	const LANGUAGE_OPTIONS = {
		expectedInputs: [{ type: "text", languages: ["en"] }],
		expectedOutputs: [{ type: "text", languages: ["en"] }]
	};

	function api() {
		return root.LanguageModel || null;
	}

	/* "available", "downloadable", "downloading", "unavailable", or
	   "missing" when this Chrome has no Prompt API at all. */
	async function availability() {
		const model = api();
		if (!model) {
			return "missing";
		}
		try {
			return await model.availability(LANGUAGE_OPTIONS);
		} catch (error) {
			// older builds don't know the language options
			try {
				return await model.availability();
			} catch (again) {
				return "unavailable";
			}
		}
	}

	/* Streams the answer: onText(wholeAnswerSoFar), onProgress(0..1) while
	   the model downloads. Creating a session while the model still has to
	   download needs a click (user activation), so call this from one. */
	async function explain(input, handlers) {
		const on = handlers || {};
		const model = api();
		if (!model) {
			throw new Error("This Chrome has no built-in AI.");
		}
		const options = Object.assign({
			initialPrompts: [{ role: "system", content: SYSTEM }],
			signal: on.signal,
			monitor: function(monitor) {
				monitor.addEventListener("downloadprogress", function(event) {
					if (on.onProgress) {
						on.onProgress(event.loaded);
					}
				});
			}
		}, LANGUAGE_OPTIONS);
		let session;
		try {
			session = await model.create(options);
		} catch (error) {
			if (error && error.name === "AbortError") {
				throw error;
			}
			delete options.expectedInputs;
			delete options.expectedOutputs;
			session = await model.create(options);
		}
		try {
			const prompt = QUESTION + "\n\nFindings:\n\n" + input;
			const stream = session.promptStreaming(prompt, { signal: on.signal });
			const reader = stream.getReader();
			let text = "";
			for (;;) {
				const step = await reader.read();
				if (step.done) {
					break;
				}
				const chunk = String(step.value);
				/* Early builds streamed the whole answer so far in each chunk,
				   later ones only the new part. */
				text = text && chunk.length > text.length && chunk.indexOf(text) === 0 ? chunk : text + chunk;
				if (on.onText) {
					on.onText(text);
				}
			}
			return text;
		} finally {
			session.destroy();
		}
	}

	/* ── Markdown: the small part a model's answer uses. Built from DOM
	   nodes and textContent, so nothing in the answer is read as HTML. ── */
	function inline(parent, text) {
		const pattern = /(`[^`]+`|\*\*(?:[^*`]|`[^`]*`)+\*\*|\*[^*\s][^*]*\*)/g;
		let last = 0;
		let match;
		while ((match = pattern.exec(text))) {
			if (match.index > last) {
				parent.appendChild(document.createTextNode(text.slice(last, match.index)));
			}
			const token = match[0];
			if (token[0] === "`") {
				const code = document.createElement("code");
				code.textContent = token.slice(1, -1);
				parent.appendChild(code);
			} else {
				// bold or italic text can hold `code` of its own
				const node = document.createElement(token[1] === "*" ? "strong" : "em");
				inline(node, token[1] === "*" ? token.slice(2, -2) : token.slice(1, -1));
				parent.appendChild(node);
			}
			last = match.index + token.length;
		}
		if (last < text.length) {
			parent.appendChild(document.createTextNode(text.slice(last)));
		}
	}

	function renderMarkdown(container, markdown) {
		container.textContent = "";
		const lines = String(markdown).replace(/\r/g, "").split("\n");
		let list = null;
		let paragraph = null;
		function close() {
			list = null;
			paragraph = null;
		}
		for (let i = 0; i < lines.length; i++) {
			const line = lines[i];
			const fence = /^(\s*)```\s*([\w+-]*)/.exec(line);
			if (fence) {
				paragraph = null; // a code block inside a list item leaves the list open, so numbering carries on
				const code = [];
				// a fence indented under a list item: its lines carry that indent too
				const indent = new RegExp("^ {0," + fence[1].length + "}");
				i++;
				while (i < lines.length && !/^\s*```/.test(lines[i])) {
					code.push(lines[i].replace(indent, ""));
					i++;
				}
				const pre = document.createElement("pre");
				const codeEl = document.createElement("code");
				codeEl.textContent = code.join("\n");
				if (fence[2]) {
					pre.dataset.lang = fence[2];
				}
				pre.appendChild(codeEl);
				if (list && fence[1]) {
					list.lastElementChild.appendChild(pre);
				} else {
					list = null;
					container.appendChild(pre);
				}
				continue;
			}
			const heading = /^(#{1,4})\s+(.*)$/.exec(line);
			if (heading) {
				close();
				const h = document.createElement("h" + Math.min(6, heading[1].length + 2));
				inline(h, heading[2]);
				container.appendChild(h);
				continue;
			}
			const item = /^\s*(?:[-*+]|(\d+)[.)])\s+(.*)$/.exec(line);
			if (item) {
				paragraph = null;
				const tag = item[1] ? "ol" : "ul";
				if (!list || list.tagName.toLowerCase() !== tag) {
					list = document.createElement(tag);
					if (item[1] && item[1] !== "1") {
						list.start = Number(item[1]);
					}
					container.appendChild(list);
				}
				const li = document.createElement("li");
				inline(li, item[2]);
				list.appendChild(li);
				continue;
			}
			if (!line.trim()) {
				close();
				continue;
			}
			if (list && /^\s{2,}/.test(line)) {
				const lastItem = list.lastElementChild;
				lastItem.appendChild(document.createTextNode(" "));
				inline(lastItem, line.trim());
				continue;
			}
			list = null;
			if (!paragraph) {
				paragraph = document.createElement("p");
				container.appendChild(paragraph);
			} else {
				paragraph.appendChild(document.createElement("br"));
			}
			inline(paragraph, line);
		}
	}

	root.SDTAi = {
		QUESTION: QUESTION,
		SYSTEM: SYSTEM,
		availability: availability,
		explain: explain,
		renderMarkdown: renderMarkdown
	};
})(typeof window !== "undefined" ? window : globalThis);
