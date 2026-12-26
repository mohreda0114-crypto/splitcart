# SplitCart on GitHub Pages

A static build of the SplitCart grocery price comparison. No build step is needed to serve it:
everything in this folder is what GitHub Pages serves, straight from the repository root.

## Files

| File | What it is |
| --- | --- |
| `index.html` | The page. Loads `data.json`, then boots `app.js`. |
| `app.js` | The app, already compiled. Do not edit by hand. |
| `app.css` | All styles. |
| `data.json` | **The prices.** Replacing this file is the whole refresh. |
| `manifest.webmanifest` | Makes it installable: name, icons, standalone display, Arabic RTL. |
| `sw.js` | Service worker: caches the app shell, fetches prices network-first. |
| `icon-192.png`, `icon-512.png`, `icon-512-maskable.png`, `apple-touch-icon.png` | Home-screen icons. |
| `.nojekyll` | Stops GitHub Pages from running Jekyll over the files. Keep it. |

## Serving it

1. Put these files at the root of the repository (not in a subfolder).
2. In the repository settings: Pages → Build and deployment → Source: *Deploy from a branch*, branch `main`, folder `/ (root)`.
3. The app appears at `https://<user>.github.io/<repo>/`. The first build takes a minute or two.

All paths are relative, so it also works from a subfolder or a custom domain without changes.

## Replacing the prices

The app reads `data.json` at load. To refresh:

1. Generate a new `data.json` with the same shape:
   ```json
   { "checked": "YYYY-MM-DD", "updated": "26 ديسمبر 2026",
     "stores": [ { "id": "carrefour", "name": "كارفور" } ],
     "cats": { "rice": "أرز" },
     "items": [ { "id": "i306", "name": "...", "nameAr": "...", "cat": "rice", "sizeG": 5000,
                  "conf": "ok", "prices": { "spinneys": { "price": 172.95, "url": "https://...",
                  "name": "...", "stock": "in", "checked": "2026-12-26" } } } ],
     "singles": [ { "id": "xs1", "n": "...", "c": "rice", "z": 1000, "st": "seoudi", "p": 40, "u": "https://..." } ] }
   ```
2. Commit it. Nothing else changes: the app reads whatever `checked` and `updated` say, so the
   footer date follows the data.

Only prices actually read that day belong in the file. An item with no price at a store simply
leaves that store out of its `prices` object.

## Shipping a new build

If you change the app itself (not just the data), rebuild and bump the cache name in `sw.js`
(`const CACHE = 'splitcart-<date>-<n>'`), otherwise installed phones keep serving the old shell.

## Notes for a real domain

- `start_url` and `scope` in `manifest.webmanifest` are `./`, so the app installs correctly from a
  project path (`/repo/`) or a custom domain. If you move it to its own subdomain, nothing changes.
- The service worker only controls its own origin and scope; a custom domain gets its own install.
- Prices come from the same origin (`data.json`), so there is no CORS setup.
- Baskets are kept in the browser's local storage on that origin, so they survive reloads and
  updates of the app.
