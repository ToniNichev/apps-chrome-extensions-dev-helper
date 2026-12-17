## Icons

One design everywhere: swissdev.tools' favicon glyph (code brackets + Swiss cross) in red (`#E63946`), no tile, transparent background.

- `icon16/32/48/128.png` — the manifest `icons` (Chrome Web Store, `chrome://extensions`, notifications), the toolbar button (`action.default_icon`) and the DevTools panel tab. `icon128.png` is the glyph at 96×96 with 16 px of transparent padding, as the Store asks.
- `icon-active-16/32.png` — the same glyph in purple (`#9D6BF0`), shown in the toolbar while the relay is fetching for swissdev.tools (`ACTIVE_ICON` in the service worker).

Sources: `store-assets/icon-src/icon.svg` and `icon-active.svg` (not shipped in the zip). Rasterize with a transparent background — `qlmanage` paints white corners. Headless Chrome works:

```
chrome --headless=new --default-background-color=00000000 --window-size=600,700 --screenshot=out.png page.html
```

(a page with the SVG as a 512×512 `<img>`), then crop to 512×512 and downscale with Lanczos.
