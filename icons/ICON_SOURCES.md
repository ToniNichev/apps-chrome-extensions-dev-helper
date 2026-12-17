## Icons

Two designs, both from swissdev.tools' favicon (code brackets + Swiss cross):

- `icon16/32/48/128.png` — **dark tile** (`#2A2D34`, white glyph). The manifest `icons`: Chrome Web Store, `chrome://extensions`, notifications. `icon128.png` is the tile at 96×96 with 16 px of transparent padding, as the Store asks.
- `toolbar-16/32.png` — **red glyph** (`#E63946`), no tile. The toolbar button (`action.default_icon`) and the DevTools panel tab.
- `toolbar-active-16/32.png` — the glyph in purple (`#9D6BF0`), shown while the relay is fetching for swissdev.tools (`ACTIVE_ICON` in the service worker).

Sources: `store-assets/icon-src/*.svg` (not shipped in the zip). Rasterize with a transparent background — `qlmanage` paints white corners. Headless Chrome works:

```
chrome --headless=new --default-background-color=00000000 --window-size=600,700 --screenshot=out.png page.html
```

(a page with the SVG as a 512×512 `<img>`), then crop to 512×512 and downscale with Lanczos.
