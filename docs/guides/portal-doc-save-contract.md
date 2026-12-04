# Portal Document Save & Light-Theme Contrast Contract

## Overview

This document specifies the optimistic-concurrency ETag contract for portal document editing (`PUT /api/portal/doc`) and the light-theme amber contrast tokens used by document editor warning banners.

- **Origin**: Production P0 defect reports (weak ETag `409 Conflict` on save behind reverse proxies/CDNs, and low-contrast warning text in light theme).
- **Scope**:
  - Server: `packages/server/src/routes/portal.ts`
  - Dashboard client: `packages/dashboard/app/docs/docs-handlers.ts`, `packages/dashboard/app/docs/DocEditor.tsx`
  - Dashboard theme tokens: `packages/dashboard/app/globals.css`

## 1. Weak ETag Normalization (`ETag` / `baseHash`)

### Problem
Reverse proxies and CDNs (such as Cloudflare) may convert a strong `ETag: "<sha256>"` header on compressed `text/markdown` responses into a weak ETag `W/"<sha256>"`. If either the client or server only strips outer double quotes (`^"(.*)"$`), the `W/` prefix remains and optimistic-concurrency checks fail with `409 { error: "changed" }` even when the underlying SHA-256 hash matches.

### Contract
1. **Normalization helper (`stripEtag`)**:
   - Trim surrounding whitespace.
   - Strip a leading case-insensitive weak ETag prefix (`^W\//i`).
   - Strip surrounding double quotes (`^"(.*)"$`).
   - Trim again to yield the bare SHA-256 hex digest.
2. **Server (`PUT /api/portal/doc`)**:
   - Normalize `baseHash` via `stripEtag` before comparing against `currentHash`.
   - Accept matching hashes whether sent as `"<sha256>"`, `<sha256>`, `W/"<sha256>"`, or `w/"<sha256>"` (HTTP `200`).
   - Preserve strict conflict detection: when the normalized `baseHash` differs from `currentHash`, return HTTP `409` with `{ error: "changed" }`.
3. **Dashboard client (`docs-handlers.ts`, `DocEditor.tsx`)**:
   - Normalize every `res.headers.get("etag")` value via `stripEtag` when loading documents (`GET`) and after saving (`PUT` `200`).

### Regression Tests
- `packages/server/test/portal-overlay.test.ts`: verifies `PUT /api/portal/doc` accepts `W/"<sha256>"` and `w/"<sha256>"` (200) and still rejects `W/"<wrongSha256>"` (409).
- `packages/dashboard/app/docs/doc-save.test.ts`: verifies `saveDocument` and `loadDocsViewState` strip `W/"..."` from response `ETag` headers.

## 2. Light-Theme Amber Contrast (`--color-amber-100` / `--color-amber-200`)

### Problem
Under `html[data-theme="light"]` in `packages/dashboard/app/globals.css`, `--color-amber-300/400/500` were mapped to dark brown (`#92400e`), but `--color-amber-100` and `--color-amber-200` were omitted. Warning banners using `text-amber-200` on light amber backgrounds (`#fef3c7`) became unreadable.

### Contract
- `html[data-theme="light"]` in `packages/dashboard/app/globals.css` MUST define:
  - `--color-amber-100: #78350f;`
  - `--color-amber-200: #78350f;`
- Contrast ratio of `#78350f` on `#fef3c7` is `8.15:1` (exceeds WCAG AA `4.5:1`).

### Regression Tests
- `packages/dashboard/app/docs/doc-save.test.ts`: verifies `html[data-theme="light"]` in `packages/dashboard/app/globals.css` defines both `--color-amber-100` and `--color-amber-200`.
