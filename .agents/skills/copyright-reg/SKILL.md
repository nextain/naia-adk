---
name: copyright-reg
description: Generate literary copyright registration documents for the Korea Copyright Commission (KCC). Produces a branded Work Made for Hire Confirmation PDF (naia-corp branding) and a draft Description section for the Copyright Registration Application Specification. Use when asked for copyright registration, work-made-for-hire confirmation, or KCC filing documents.
argument-hint: "[work-title | work-pdf-path]"
---

# Copyright Registration — Literary Copyright Filing Documents (KCC)

## Overview

Work metadata -> Work Made for Hire Confirmation PDF + draft Description section for the Copyright Registration Application Specification.

## Prerequisites

- `md-to-pdf` installed globally (`npm i -g md-to-pdf`)
- Company info: `docs-business/01-company-info/base-info.md`, `team.md`
- Corporate seal / signature: `docs-business/07-certificates/company-seal.png`, `<YOUR_CEO_NAME>-signature.png`
- Logo: `www.naia-corp.example/public/assets/logos/company-light-logo.png`

## Workflow

### Step 1: Parse Work Metadata

Organize the work details provided by the user:

```
Title: (title of the work)
Category: Literary work / Musical work / Artistic work / Cinematographic work, etc.
Author: naia-corp (for works made for hire)
Confirming Creator(s): (employees who actually participated in creating the work)
Creation Date: YYYY-MM-DD
```

Reference `docs-business/01-company-info/base-info.md` and `team.md` for company details.

### Step 2: Generate Work Made for Hire Confirmation

Template: `docs-business/08-copyright/work-made-for-hire-template.md`
CSS: `docs-business/08-copyright/certificate.css`

1. Copy the template and substitute the work metadata.
2. Convert to PDF with `md-to-pdf`:

```bash
cd naia-adk && npx md-to-pdf "docs-business/08-copyright/{output-file}.md"
```

Required elements:
- Company logo (header)
- Work information table (title, category, author)
- Confirmation statement + issue date
- Corporate seal + "naia-corp CEO <YOUR_CEO_NAME>"
- Confirming creator table (name, title, signature, phone number, resident registration number, address)
- Official notice text (Korea Copyright Commission / KCC standard form)
- Company info footer

### Step 3: Draft the Application Specification Description

For works utilizing Generative AI (GAI), structure the description into 3 sections (within 1,000 characters / 3,000 bytes):

```
1. Overall summary of the submitted work: genre, theme, structure, expressive elements, etc.
2. GAI outputs utilized: tools used, generation process, role, and proportion
3. Human creative expression: itemized list of specific human creative contributions
```

Reference: `docs-business/08-copyright/kcc-gai-copyright-registration-guide.pdf` (Korea Copyright Commission Guide on Copyright Registration of Works Using Generative AI)
- Refer to sample descriptions on pp. 48–49.

### Step 4: User Review (GATE)

Present the generated PDF and draft description to the user for review:
- "Please review the confirmation PDF and the draft description."
- Apply any requested revisions and regenerate.

### Step 5: Organize Outputs

Output directory: `docs-business/08-copyright/`

```
docs-business/08-copyright/
├── certificate.css                                # naia-corp branding CSS (shared)
├── work-made-for-hire_<short-title>.md            # confirmation Markdown source
├── work-made-for-hire_<short-title>.pdf           # confirmation PDF (for submission)
└── kcc-gai-copyright-registration-guide.pdf       # KCC reference guide
```

## Filing Procedure (Korea Copyright Commission / KCC)

1. **Submit**: Online at `www.cros.or.kr` (CROS — Copyright Registration Online System), or by mail / in person.
2. **Required files**: Copyright Registration Application Specification (online form) + work copy PDF + Work Made for Hire Confirmation PDF.
3. **Fee**: Approximately KRW 24,000 for literary work rights registration.
4. **Timing**: Registering within 1 year of creation grants legal presumption of the creation date.

## Precautions

- Raw GAI outputs themselves cannot be registered — only portions with human creative contribution are eligible.
- False registration is punishable under Article 136 of the Korean Copyright Act (up to 3 years imprisonment or a fine up to KRW 30 million).
- Confirming creators on the Work Made for Hire Confirmation must list only employees who actually participated in creation (never list a GAI tool).
- Because the document contains resident registration numbers (PII), exercise caution with git commits (adding the PDF to `.gitignore` is recommended).
