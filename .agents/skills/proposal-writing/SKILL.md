---
name: proposal-writing
description: Writes grant, funding, bid, investment, and partnership proposals and business plans conforming to official templates. Use when analyzing announcements or PDF/HWP/HWPX/DOCX forms, gathering company/project evidence, drafting proposal narratives, strengthening content with external research, conducting adversarial reviewer checks, listing unverified questions, or converting and delivering original HWP templates as HWPX. Triggered by requests like "write a proposal", "draft a business plan", "fill out the application form", "read the RFP and write the application", or "strengthen the proposal against evaluation criteria".
---

# Proposal Writing

Reverse-engineer the official template, draft the proposal strictly from verified facts, and iterate through reviewer-perspective critiques and evidence-backed refinements. Never guess unverified information—leave placeholders and collect them in a user confirmation list.

## Invariant Rules

1. Never fabricate figures, track records, customers, revenue, headcount, investments, patents, certifications, contracts, schedules, or product status.
2. Never present plans, targets, or projections as achieved results.
3. Search internal company and project materials first; use reliable external sources only for market, policy, and competitive information that can be externally verified.
4. Tag every core claim with an evidence status: `internal_verified`, `external_verified`, `user_provided`, `calculated`, or `unverified`.
5. Mark unverified values with `[[NEEDS CONFIRMATION: question]]` and collect them in the final user confirmation list.
6. Never arbitrarily alter the official template's section order, headings, tables, length limits, submission format, or required attachments.
7. If the announcement mandates the original HWP format, produce HWPX only for review and porting, and explicitly warn the user of the submission format risk.

## Before Starting

- Read HWP/HWPX/PDF/DOCX/XLSX/PPTX files first using the `read-doc` skill.
- If PDF text extraction is empty or garbled, render all pages as images and perform visual inspection or OCR.
- Read the workspace's `AGENTS.md` and required context files first.
- Check existing drafts for the same program, company profiles, IR decks, patents/certifications, and financial/headcount proof documents.
- Follow [work-products.md](references/work-products.md) for working artifact formats.

## 1. Decompose the Template into Markdown

Transcribe the announcement and application form completely into Markdown. Preserve the original order, hierarchy, table columns, checkboxes, length limits, and attachment requirements. For each section, record the evaluation question, required facts/figures, scoring criteria, candidate internal/external/user sources, and required proof documents. Label any evaluation criterion inferred from the form as `inferred`.

Outputs: `Template Map` and `Research Question List`.

## 2. Gather Company and Project Information

1. Search company context, prior proposals, IR materials, product docs, and contract, revenue, headcount, patent, and certification records.
2. Collect the project's current status, validation results, customer value, schedule, assigned personnel, costs, and risks.
3. Research market size, policy, competitors, and industry trends using up-to-date external sources, recording source URLs and verification dates.
4. Do not arbitrarily pick one value when sources conflict; mark the discrepancy as a conflict.
5. Link candidate facts for each form item in the `Evidence Ledger`.

Never send sensitive internal materials to public search engines or external services.

## 3. Draft a Concise Proposal Narrative

Within the official template order, build the flow: `Company & Problem Context -> Proven Capabilities -> Proposed Solution -> Differentiation -> Execution Feasibility -> Measurable Targets -> Need for Support & Expected Impact`. Mark each paragraph's core claim, evidence, and remaining gaps; do not paper over missing evidence with filler prose.

## 4. Strengthen with Data

- Place the strongest internal evidence first and trim irrelevant track records.
- Record units, reference years, formulas, and sources alongside all numbers.
- Prefer primary sources or public/official publications for external data.
- Build competitive comparisons on identical criteria and avoid unverifiable claims of superiority.
- Pair every target metric with its baseline value, means of achievement, and measurement method.

## 5. Adversarial Reviewer Critique

Inspect the draft as a first-time evaluator:

- Are all eligibility, submission, and template requirements met?
- Is every core claim backed by evidence?
- Is technical and business differentiation concrete and comparable?
- Are staffing, schedule, budget, and targets realistic?
- Do numbers match across company overview, tables, body text, and attached proof documents?
- Is the causal link between the requested support and post-support outcomes clear?
- Are there exaggerations, vague statements, or unsupported superlatives?
- Are likely evaluator objections addressed?

Classify findings as `blocking`, `major`, or `minor`, recording location, issue, required evidence, and revision direction.

## 6. Iterate Research and Refinement

Sort review findings into `resolve via internal materials`, `resolve via external research`, and `requires user confirmation`. Update the evidence ledger and draft, then repeat the adversarial review until all of the following hold:

- Zero unsupported definitive claims remain.
- Every template item is completed or explicitly marked `unverified`.
- Every figure has a source or calculation formula.
- Zero `blocking` findings remain, and all remaining `major` items are organized into questions only the user can answer.

For each user question, specify `why it is needed`, `target section`, and `expected unit/format`.

## 7. HWPX Delivery Based on Original Template

1. Convert the original HWP to a working HWPX copy to preserve tables, styles, headers, and page layout.
2. On Windows, if Hancom Office and the `FilePathCheckerModuleExample` security module are installed and registered, use the script below. If the module is missing or its registration path is broken, do not automate—use the manual porting path instead.

```powershell
powershell -ExecutionPolicy Bypass -File scripts/convert_hwp_to_hwpx.ps1 `
  -SourcePath "official-template.hwp" -OutputPath "proposal-draft.hwpx"
```

3. Port only finalized content into the converted file.
4. Re-extract using `read-doc` and compare heading order, tables, key sentences, figures, and blanks against the draft.
5. Where possible, render all pages to PDF or images to inspect clipping, table overflow, fonts, and page count.
6. Deliver the HWPX, Evidence Ledger, Unverified Questions List, and Pre-submission Checklist together.

If automated conversion is impossible, never alter the original HWP; provide the completed manuscript and cell-by-cell porting instructions instead.
