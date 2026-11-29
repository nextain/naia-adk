---
name: doc-notes
description: Reviews and processes notes left on workspace documents. Always use on requests like "process notes", "check notes", or "review document notes".
---

# doc-notes

## Purpose

Check notes left by users on workspace dashboard documents, then resolve them after editing the document and posting an explanation, or post a clarifying reply while keeping them open.
Notes are stored locally in `<workspace-root>/.agents/work/doc-notes/<id>.json` and are not committed to the repository.

## CLI Tool

Use the `node scripts/doc-notes.mjs` script (supports the common flag `--root <workspace-root>`).

### 1. List Open Notes
```bash
node scripts/doc-notes.mjs list --open
```
To list all notes (including resolved ones), run `node scripts/doc-notes.mjs list` without `--open`.

### 2. Inspect a Note
```bash
node scripts/doc-notes.mjs show <id>
```
Displays the target document path (`source:path`), quoted text (`quote`), note body (`body`), and any existing reply (`reply`).

### 3. Ask a Clarifying Question (keep open and post a reply)
```bash
node scripts/doc-notes.mjs reply <id> --reply "Clarifying question..."
```
If the requested change is ambiguous or needs confirmation, use `reply` to leave a question while keeping the note status `open`.

### 4. Resolve a Note (after completing edits, explain in plain language)
```bash
node scripts/doc-notes.mjs resolve <id> --reply "Plain-language summary of what was changed and how"
```
After editing the target document as requested, mark the note `resolved` with a clear, human-readable explanation of the changes.

## Processing Procedure (AI Workflow)

1. **List open notes**: Run `node scripts/doc-notes.mjs list --open` to see all open notes.
2. **Review target documents**: For each note, inspect the target document (`source:path`), quoted passage, and requested edit.
3. **Edit or ask**:
   - If the request is clear: edit the document accordingly and record completion with `resolve <id> --reply "..."`.
   - If the request is ambiguous: post a clear question with `reply <id> --reply "..."` and leave the note open.
4. **Report**: Do not commit; report the modified documents and replied notes to the user in the conversation.
