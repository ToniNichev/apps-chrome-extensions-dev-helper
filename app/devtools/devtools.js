/* The DevTools page: Chrome loads it, hidden, whenever DevTools opens on a
   tab. It only adds the "SwissDev" panel and collects requests for it.

   Requests are collected here rather than in the panel, because Chrome
   loads a panel's page only the first time the panel is shown: anything
   the page did before then would be missing from the list. This page runs
   from the moment DevTools opens, like DevTools' own Network panel.

   Nothing is stored or sent anywhere. Bodies are not even read here: the
   panel asks for one (entry.getContent) only when a request is selected,
   and everything goes away when DevTools closes. */
(function() {
	const MAX_ENTRIES = 1500;
	const store = { entries: [], listeners: [] };

	function emit(kind, value) {
		store.listeners.forEach(function(listener) {
			try {
				listener(kind, value);
			} catch (error) {
				console.error("SwissDev panel listener failed", error);
			}
		});
	}

	chrome.devtools.network.onRequestFinished.addListener(function(entry) {
		store.entries.push(entry);
		if (store.entries.length > MAX_ENTRIES) {
			store.entries.shift();
		}
		emit("add", entry);
	});

	chrome.devtools.network.onNavigated.addListener(function(url) {
		emit("navigated", url);
	});

	// Paths from the extension root: a leading "/" means the same whichever way Chrome resolves them.
	chrome.devtools.panels.create("SwissDev", "/icons/toolbar-32.png", "/app/devtools/panel.html", function(panel) {
		panel.onShown.addListener(function(panelWindow) {
			// whichever of the two runs first, panel.js's load or this, hands the store over (see sdtAttach)
			panelWindow.sdtStore = store;
			if (typeof panelWindow.sdtAttach === "function") {
				panelWindow.sdtAttach(store);
			}
		});
	});
})();
