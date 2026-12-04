# Document Owner Badge & Note `@` Mentions

This guide documents the multi-tenant contract for:
1. **Document Owner Resolution & Header Badge** (`packages/dashboard/app/docs/doc-owner.ts`, `DocsView.tsx`)
2. **Document Note `@` Mention Autocomplete, Highlight & Payload** (`packages/dashboard/app/docs/note-mentions.ts`, `NotesPanel.tsx`)

Both features support Korean (`ko`) and English (`en`) i18n via `packages/dashboard/app/i18n/{ko,en,types}.ts`.

---

## 1. Document Owner Resolution (`resolveDocOwner`)

### Resolution Priority
1. **YAML Frontmatter (highest priority)**:
   - Parses leading `--- ... ---` frontmatter block (supports optional UTF-8 BOM).
   - Evaluates keys in order: `owner` > `agent` > `author` (case-insensitive).
   - Strips surrounding quotes, inline `#` comments, and optional leading `@`.
   - Ignores empty, `null`, or `~` values.
2. **Path Rules (`pathRules`, fallback)**:
   - Normalizes path separators and checks both the raw relative path and paths stripped of `docs/common/`, `common/`, or `docs/`.
   - Matches longest prefix first.
   - Default rules (`DEFAULT_DOC_OWNER_PATH_RULES`):
     - `alpha` -> `alpha`
     - `minho` -> `minho`
     - `naia` -> `naia`
     - `jina` -> `jina`
     - `jun` -> `jun`
     - `marketing` -> `naia`
     - `brand-marketing` -> `naia`
   - Tenants can inject custom `pathRules` and `roleLabels` via `resolveDocOwner(...)` or `DocsViewProps` (`docOwnerPathRules`, `docOwnerRoleLabels`). Custom entries override or extend the defaults.
3. **Unresolved**:
   - Returns `null` when neither frontmatter nor path rules match; the header badge is omitted.

### UI Contract
- Rendered in the document viewer header (`DocsView.tsx`) with `data-testid="doc-owner-badge"`, `data-owner-id`, and `data-owner-source` (`"frontmatter"` | `"path"`).
- i18n key `docs.ownerBadge`:
  - `ko`: `담당: {owner}`
  - `en`: `Owner: {owner}`

---

## 2. Document Note `@` Mentions (`NotesPanel.tsx` / `note-mentions.ts`)

### Autocomplete Popover
- Triggered when typing `@` at the start of text or after whitespace / opening punctuation (ignores email addresses such as `user@example.com`).
- Filters `NoteMentionCandidate[]` across `id`, `nameKo`, `nameEn`, `label`, and `aliases` (case-insensitive).
- Tenants can inject custom candidates via `NotesPanelProps.mentionCandidates` or `DocsViewProps.noteMentionCandidates`.
- Keyboard navigation: `ArrowUp`, `ArrowDown`, `Enter` / `Tab` to insert, `Escape` to dismiss. Mouse click selection is also supported.
- Popover exposes `role="listbox"`, `data-testid="note-mention-popover"`, and option buttons `data-testid="note-mention-option-<id>"`.
- i18n keys:
  - `docs.mentionPopoverLabel`: `멘션 대상 선택` (`ko`) / `Select mention target` (`en`)
  - `docs.mentionHint`: `@로 에이전트 호출` (`ko`) / `Type @ to mention an agent` (`en`)

### Body Highlight & `POST /api/portal/notes` Payload
- `tokenizeNoteMentions(body, candidates)` splits note text into plain text and matched `@mention` segments rendered with `data-testid="note-mention-token"` and `data-mention-id="<id>"`.
- `extractNoteMentions(body, candidates)` returns deduplicated canonical candidate IDs in order of appearance, excluding email addresses.
- `createNote(...)` includes `mentions: string[]` in the `POST /api/portal/notes` JSON body while preserving full backward compatibility with existing fields (`source`, `path`, `quote`, `body`).
