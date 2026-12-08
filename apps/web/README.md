# apps/web

The static web app: the same player page as the VS Code extension, served from Cloudflare Pages and run entirely in
the browser. Videos never leave the browser.

- **Composition root:** [`src/main.ts`](src/main.ts) boots the page with `WebPagePlatform` and `BlobEngineHost`. It
  reads those classes from the page bundles in `media/dist/` (loaded in [`media/page-manifest.json`](../../media/page-manifest.json)
  order) and imports their types only, so no engine, session or platform code is copied here.
- **Headers:** [`public/_headers`](public/_headers) sets COOP/COEP (`same-origin` / `require-corp`). The current
  decoder does not need them; WebAssembly threads (`SharedArrayBuffer`) will. Under `require-corp`, any third-party
  script must be served from our own domain.
- **Privacy boundary:** the extension has no telemetry ([docs/privacy-and-security.md](../../docs/privacy-and-security.md)).
  Anything web-only, analytics included, is a dependency of this package and lives under `apps/web/`. Nothing in
  `src/`, `media/` or `ui/` imports from here, and `.vscodeignore` excludes `apps/**` (checked by
  `tools/check-vsix-assets.js`).
- **Workspace:** this is an npm workspace of the root package, so `npm ci` at the root installs it and the root
  `package-lock.json` pins its dependencies. The root stays the extension package; `vsce package` ships the same files
  as before.

```
npm run typecheck --workspace apps/web
npm run build --workspace apps/web
```
