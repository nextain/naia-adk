# Document Breadcrumb & Parent Folder Navigation

This guide documents the workspace document header breadcrumb and parent folder navigation in `@naia-adk/dashboard`.

## Components & Helpers

- **`packages/dashboard/app/docs/DocBreadcrumb.tsx`** (`< 150` lines):
  - Renders a semantic `<nav aria-label={t("docs.docPath")} data-testid="doc-breadcrumb">` containing an `<ol>` breadcrumb trail (`sourceTitle / folder1 / folder2 / file.md`) with `aria-current="page"` on the active document.
  - Renders a parent folder action button (`↑`, `data-testid="doc-breadcrumb-up"`, localized via `docs.goParentFolder`) whenever the document has a parent folder (including root-direct documents, whose parent is the source root `""`).
  - Applies `min-w-0`, `flex-wrap`, and `truncate` so long paths do not overflow horizontally.
  - Exports pure path helpers `getParentFolderPath(path)` and `getAncestorFolderPaths(folderPath)`.
- **`packages/dashboard/app/docs/DocsView.tsx`**:
  - Integrates `DocBreadcrumb` in the document viewer header and wires `onSelectFolder`.
  - On desktop, clicking a parent folder segment or `↑` expands the target folder and all ancestor directories in the left tree (`TreeItem`), uncollapses the tree if collapsed, and scrolls the folder row into view while navigating to the folder view.
  - On narrow/mobile viewports (`max-width: 767px`), opens the mobile document tree drawer with the selected parent folder expanded.

## i18n Keys

- `docs.docPath`: `"문서 경로"` (ko) / `"Doc path"` (en)
- `docs.goParentFolder`: `"상위 폴더로 이동"` (ko) / `"Go to parent folder"` (en)

## Regression Tests

- `packages/dashboard/app/docs/doc-breadcrumb.render.test.tsx`: verifies pure helpers, nested path rendering (`adk:a/b/c.md`), Korean/English `aria-label` & `aria-current="page"`, parent folder click callbacks (`onSelectFolder` / `onNavigate` guard), root-direct & empty path safety, and `DocsView` integration.
