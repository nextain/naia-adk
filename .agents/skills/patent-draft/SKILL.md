---
name: patent-draft
description: Must be used when asked to generate a patent draft. Generates a KIPO (Korean Intellectual Property Office) e-filing format patent specification draft from code analysis results, invention ideas, or existing technical descriptions. Triggered by keywords such as "patent", "filing", "specification", or "claims".
argument-hint: "[slug or description]"
---

# patent-draft

## Purpose

Generates a patent specification draft conforming to KIPO (Korean Intellectual Property Office) e-filing format. Includes both the local-language and English titles of the invention and automatically registers the entry in `patent-history.json`.

## Workflow

### Step 1: Confirm Inputs

Confirm the following details from the user:
- Invention target (codebase path, technical description, or idea)
- Inventor (default: `<YOUR_CEO_NAME>`)
- Applicant (default: `naia-corp`)

### Step 2: Code/Technical Analysis

Analyze the target codebase or technical description to extract patentable core technical elements.

### Step 3: Draft Generation

Generate the draft following the KIPO format template below.

### Step 4: Register in `patent-history.json`

Add the new candidate to `docs-business/05. patents/patent-history.json`. Both `name` and `name_en` are required.

### Step 5: PDF Rendering

Generate the PDF using `docs-business/05. patents/_render-pdf.mjs`:

```bash
cd "docs-business/05. patents" && node _render-pdf.mjs <slug>/patent-draft.md
```

## KIPO Format Template

```markdown
## [Title of Invention]

{Korean Title of Invention}

{English Title of Invention}

## [Applicant]

naia-corp

## [Inventor]

<YOUR_CEO_NAME>

## [Technical Field]

The present invention relates to ..., and more particularly to ...

## [Background Art]

### Limitations of Current ...

...

### Limitations of Conventional ...

...

## [Summary of the Invention]

### [Technical Problem]

The present invention aims to solve the problem of ...

### [Technical Solution]

The present invention provides a system and method for ...

### [Advantageous Effects]

According to the present invention, ...

## [Brief Description of Drawings]

- FIG. 1: ...
- FIG. 2: ...

## [Detailed Description of the Invention]

### 1. Overall System Architecture

...

### 2. Core Module Details

...

### 3. Embodiments

...

## [Claims]

### [Claim 1] (Independent Claim)

...

### [Claim 2] (Dependent Claim)

...

## [Abstract]

### [Summary]

...

### [Representative Drawing]

FIG. 1
```

## English Title Drafting Rules

- Use natural phrasing following English patent drafting conventions rather than a literal translation
- Recommended patterns: `"System and Method for ..."` or `"... System and Method"`
- Always include core technical keywords
- Always record the English title in the `name_en` field of `patent-history.json`

## Key Files

| File | Purpose |
|------|---------|
| `docs-business/05. patents/patent-history.json` | Patent candidate DB (SoT) — requires both `name` and `name_en` |
| `docs-business/05. patents/{slug}/patent-draft.md` | Draft output path |
| `docs-business/05. patents/_render-pdf.mjs` | PDF rendering script |
| `docs-business/05. patents/DASHBOARD.md` | Patent status dashboard |

## Notes

- Include both Korean and English titles in the `[Title of Invention]` section (KIPO e-filing includes a dedicated English title field)
- Write dependent claim headers as body text rather than markdown headings
- Use Mermaid diagrams for system architecture diagrams and flowcharts
- Reference existing draft: `docs-business/05. patents/patent-pipeline/patent-pipeline-draft.md`
