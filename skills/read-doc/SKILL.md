---
name: read-doc
description: Extract text from document files (HWP/HWPX/PDF/DOCX/XLSX/PPTX) and load it into context. Always use when files in docs-business/ or .hwp/.hwpx/.pdf/.docx/.xlsx/.pptx files are referenced, or when document contents need to be reviewed or analyzed.
tier: T0
argument-hint: "<file-path-or-glob>"
input_schema:
  file:
    type: string
    required: true
    description: "File path to read"
---

# Read Document

Extract text from document files and load it into context for analysis.

## Supported Formats

| Extension | Method | Prerequisite |
|-----------|--------|--------------|
| `.hwp` | `hwp5html` → XHTML → text | `pip install pyhwp` |
| `.hwpx` | `PrvText.txt` extraction + XML fallback | None |
| `.pdf` | `pdftotext -layout` | `sudo dnf install poppler-utils` |
| `.docx` | `python-docx` | `pip install python-docx` |
| `.xlsx` | `openpyxl` | `pip install openpyxl` |
| `.pptx` | OOXML `<a:t>` parsing | None |
| `.txt` / `.md` | Read tool directly | None |

## Execution Steps

### Step 1: Resolve Path

If `$ARGUMENTS` is empty, display usage and exit:
> "Usage: /read-doc \<file-path\>  (glob supported: /read-doc /path/*.hwp)"

If the path is a glob (`*`) or directory, expand it to a list of files with supported extensions, sorted alphabetically.

### Step 2: Check for Sidecar First

HWP/HWPX files in `docs-business` may already have a pre-extracted `.txt` sidecar:

```bash
SIDECAR="${FILE%.*}.txt"
[ -s "$SIDECAR" ] && cat "$SIDECAR" && exit 0
```

If a sidecar exists, read it directly with the Read tool (much faster).

### Step 3: Run Extraction

```bash
python .agents/skills/read-doc/scripts/extract_doc.py "$FILE"
```

HWP files 5MB or larger take 5–15 seconds — notify the user before starting.

### Step 4: Display Output

```
📄 **<filename>** (<extension>, <N> chars)
Path: <absolute-path>
---
<extracted text>
```

If the output exceeds 15,000 characters, display only the first 15,000 characters:
> `(... truncated. Total ${N} chars)`

When processing multiple files, separate them with `---` and append at the end:
> `Processed N files, M chars total`

## Error Handling

| Error | Action |
|-------|--------|
| File not found | Report the path and exit |
| Unsupported extension | List supported formats |
| Missing tool | Print install command (handled automatically by the script) |
| Empty output | "Unable to extract text (the document may be image-only)" |
