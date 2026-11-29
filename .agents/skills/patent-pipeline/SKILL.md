---
name: patent-pipeline
description: AI-automated patent discovery, valuation, and filing pipeline based on a codebase. Must be used for patent-related requests such as "patent", "provisional filing", or "invention discovery". Invoke with /patent-pipeline.
argument-hint: "[target=repo/path] [scope=full|module|feature] [step=0-8] [item=existing-candidate-name]"
---

# Patent Pipeline

## Purpose

An automated pipeline skill in which AI analyzes a codebase to discover patentable inventions and executes the full flow: valuation -> prior art search -> final evaluation -> specification drafting -> delivery/storage.

- **Headless iterative review**: A subagent iteratively verifies each core stage (code analysis, valuation, prior art, draft generation)
- **History DB learning**: References past discovery, rejection, and filing history for scope filtering and quality improvement
- **Manual/batch modes**: User-specified (manual) or PR merge detection (batch, planned for future implementation)

## Arguments

| Argument | Required | Description |
|----------|----------|-------------|
| `target` | Required | Analysis target (repo path, module path, or feature description) |
| `scope` | Optional | `full` (full scan), `module` (module-level), `feature` (feature-level). Default: `feature` |
| `step` | Optional | Resume from a specific step (0-8). Default: 0 |
| `item` | Optional | Specify an existing candidate (candidate name in History DB; used when step >= 2) |

## File Structure

| File | Purpose |
|------|---------|
| `docs-business/05. patents/patent-history.json` | History DB (SoT) |
| `docs-business/05. patents/{slug}/` | Per-candidate artifact directory |
| `docs-business/05. patents/{slug}/*-draft.md` | Provisional filing draft |
| `docs-business/05. patents/{slug}/prior-art.md` | Prior art search report |
| `docs-business/05. patents/{slug}/evaluation.md` | Evaluation report |

## Workflow

### Step 0: Trigger & Scoping

1. Check the `target` argument. If missing, ask the user
2. Load the History DB (`docs-business/05. patents/patent-history.json`)
3. Identify any scope overlap with previously rejected or filed entries in the history and notify the user
4. Determine the target file list for analysis

**Output:** Target file list + exclusion reasons (if any)

### Step 1: Code Analysis — Derive Patent Candidates

Run a headless subagent via the Agent tool:

```
You are a software patent discovery specialist.

## Analysis Target
{target path and file list}

## Instructions
Analyze the following codebase to derive patentable invention candidates.

Analysis perspectives:
- Novel architecture-level structures or combinations
- Novel algorithms or data processing methods
- Novel combinations of existing technologies
- Interaction patterns that innovate on user experience

Automatic exclusions:
- Generic CRUD patterns
- Standard library/framework usage
- Straightforward application of well-known design patterns

Actually read each file (do not rely on memory).

## Output Format

### Files Read
- path/to/file (line range)

### Candidate List
For each candidate:
- **Title**: Brief name of the invention
- **Core Mechanism**: Which technical elements are novel
- **Problem Solved**: Which technical problem it solves
- **Related Code**: Key files and line ranges
- **Initial Assessment**: Patentability 1-10 (with rationale)

If there are no candidates:
NONE — [specific rationale]
```

**Adversarial iterative review**: After receiving the subagent's output, a second subagent (critic) verifies it.

| Pass | Lens | Checklist |
|------|------|-----------|
| 1 | Technical accuracy | Verify that each candidate's technical description matches the code. Read the actual code to confirm. Describing features not present in code -> [CRITICAL] |
| 2 | Missed inventions | Check whether any areas of the target code were left unexamined, or whether patentable cross-module interactions were missed |
| 3 | Over-discovery | Check whether candidates that are mere straightforward applications of known technology were included. If CRUD/standard patterns remain -> remove |
| 4+ | Comprehensive re-check | Re-apply Passes 1-3. Two consecutive passes with no changes -> finalize |

Must include in the critic prompt: "For each candidate, read the related code files directly and verify them against the technical description."

**Output:** Finalized candidate list. Register in the History DB with `status: "candidate"`.

### Step 2: Valuation

For each candidate, run a headless subagent via the Agent tool:

```
You are a patent valuation specialist.

## Valuation Target
{candidate title, core mechanism, problem solved}

## Evaluation Criteria (1-10 each, rationale required)
1. Market size — size of the target market
2. Revenue potential — revenue generation or cost reduction impact
3. Competitive advantage — differentiation over existing solutions
4. Defensive value — ability to deter competitors
5. Feasibility — implementability with current technology
6. Extensibility — applicability to other domains

## Output Format
### Evaluation Results
| Criterion | Score | Rationale |
Score and rationale for each criterion

### Overall Score: N/10
### Recommendation: Proceed | Hold | Reject
### Recommendation Rationale: ...
```

**Adversarial iterative review**: A second subagent (critic) verifies the valuation logic.

| Pass | Lens | Checklist |
|------|------|-----------|
| 1 | Rationale validity | Check whether each score's rationale is grounded in concrete facts. Unsubstantiated high score -> [CRITICAL]. Market size claim without a source -> [INFO] |
| 2 | Comparison fairness | Check whether differentiation claims against existing solutions are accurate. Existing product already offers a similar feature but omitted -> [CRITICAL] |
| 3 | Risk reflection | Check whether software patentability difficulty, jurisdictional legal differences, and big-tech entry risk are reflected in the scores |
| 4+ | Comprehensive re-check | Re-apply Passes 1-3. Two consecutive passes with no changes -> finalize |

**Threshold**: Overall score < 6.0 -> reject (record `status: "rejected_value"` in History DB). >= 6.0 -> proceed to Step 3.

Present the valuation summary to the user. The user may override the decision.

### Step 3: Prior Art Search

For passing candidates, run a headless subagent via the Agent tool:

```
You are a patent prior art search specialist.

## Search Target
{candidate title, core mechanism, problem solved}

## Search Methodology
Use WebSearch to search the following:
1. Patent databases — keyword searches on Google Patents and KIPRIS
2. Existing products/services — products providing similar functionality
3. Academic papers — research on similar techniques
4. Open source — similar implementations on GitHub, etc.

## Output Format

### Search Queries
- [list of search queries used]

### Prior Art List
For each item:
- **Title/Source**: ...
- **Key Content**: ...
- **Similarities**: ...
- **Differences**: ...

### Novelty Assessment
- Overall novelty: High | Medium | Low
- Key differentiators: [unique elements of this invention]
- Cautions: [points to emphasize when drafting claims]

If no prior art is found:
NONE — [explicitly specify search scope and queries used]
```

**Adversarial iterative review**: A second subagent (critic) verifies search completeness.

| Pass | Lens | Checklist |
|------|------|-----------|
| 1 | Search coverage | Check whether both English and Korean searches were conducted, and whether all 4 areas (patent DBs, products, papers, open source) were searched. Missing area -> [CRITICAL] |
| 2 | Similarity accuracy | Check whether the similarity/difference analysis for each prior art reference is accurate. Claimed difference that is actually similar -> [CRITICAL]. Propose additional search queries |
| 3 | Conclusion validity | Check whether the novelty judgment is consistent with the prior art list. Rated "High" despite strong prior art -> [CRITICAL] |
| 4+ | Comprehensive re-check | Re-apply Passes 1-3. Two consecutive passes with no changes -> finalize |

Must include in the critic prompt: "Propose at least 3 search queries not used by the searcher and verify them directly with WebSearch."

**Output:** Prior art search report saved to `docs-business/05. patents/{slug}/prior-art.md`.

### Step 4: Final Evaluation

Synthesize Step 2 (valuation) + Step 3 (prior art) results to make a determination:

| Verdict | Condition | History DB status |
|---------|-----------|-------------------|
| **Recommend Filing** | Value 7+ & Novelty High | `approved` |
| **Conditional Recommendation** | Value 6+ & Novelty Medium | `conditional` |
| **On Hold** | Additional research needed | `on_hold` |
| **Reject** | Low value or low novelty | `rejected_final` |

Present the verdict and rationale to the user. **User gate** — proceed to Step 5 only after user approval.

**Output:** Evaluation report saved to `docs-business/05. patents/{slug}/evaluation.md`.

### Step 5: Draft Generation

For approved candidates, run a headless subagent via the Agent tool:

```
You are a KIPO patent specification drafting specialist.

## Invention Information
{candidate title, core mechanism, problem solved, related code, prior art analysis}

## Drafting Guidelines
Write a provisional filing specification with the following structure:

1. Technical Field
2. Background Art — incorporate prior art analysis results
3. Summary of the Invention — include pipeline/architecture diagrams
4. Claims
   - Independent Claim 1 (Method)
   - Independent Claim 2 (System)
   - At least 3 Dependent Claims
5. Detailed Description of the Invention
6. Advantageous Effects
7. Brief Description of Drawings

## Drafting Rules
- Applicant: naia-corp
- Inventor: <YOUR_CEO_NAME>
- Use concrete technical terminology in claims; minimize abstract phrasing
- Clearly state the limitations of prior art in the Background Art section
- Verify that every claim element is supported by the Detailed Description
```

**Adversarial iterative review**: After generating the draft, iteratively run patent-specific lens reviews with a headless subagent. Follows the same structure as `/review-pass`, using patent-specification lenses.

| Pass | Lens | Checklist |
|------|------|-----------|
| 1 | Claim support | Verify each claim element (component, step) is supported in the Detailed Description. Element in claims but missing from Detailed Description -> [CRITICAL]. Core element in Detailed Description but omitted from claims -> [CRITICAL] |
| 2 | Prior art differentiation | Verify independent claims reflect the key differentiators from the prior art search. Claim indistinguishable from prior art -> [CRITICAL]. Verify Background Art accurately states prior art limitations |
| 3 | Terminology consistency | Check whether the same term is used for the same concept across Claims, Summary, and Detailed Description. Same component referred to by different names -> [CRITICAL]. Undefined acronym -> [INFO] |
| 4 | Claim structure | Check whether independent claim scope is appropriate (too broad hits prior art; too narrow is easy to design around). Verify dependent claims meaningfully narrow independent claims. Check correspondence between method and system claims |
| 5 | Enablement / Embodiments | Verify the Detailed Description enables a person skilled in the art to practice the invention. Abstract description without concrete implementation -> [CRITICAL]. Component missing a drawing reference -> [INFO] |
| 6+ | Comprehensive re-check | Re-apply Passes 1-5 in order. No new findings -> CLEAN |

**Review subagent prompt:**

```
You are a patent specification review specialist. Pass {N} / Lens: {lens name}

## File to Review
{draft file path}

## Reference Materials
{prior art report path}
{evaluation report path}

## Instructions
This patent specification draft may contain defects. Find them.
- Read the draft file from start to finish (actually read it; do not rely on memory)
- Lens for this pass: **{lens name}** — {checklist}
- Saying "looks good" is prohibited. If there are no issues, explain specifically why
- Mark each finding with a severity:
  - [CRITICAL]: Defect that could cause patent rejection — must fix
  - [INFO]: Quality improvement recommendation — recommended but non-blocking

## Output Format (strictly required)

### Files Read
- path/to/file (line range read)

### Findings
[List each issue in the format `section:item [CRITICAL|INFO] — description`]
or
NONE

### Rationale for NONE
[Specifically what was checked under this pass's lens ({lens name}) and why no issues were found]
```

**Clean-pass rules:**
- Findings `NONE` + specific verification items stated in rationale -> clean pass
- **Minimum Pass 5 CLEAN + Pass 6 CLEAN** (2 consecutive clean passes after exhausting all 5 lenses)
- `NONE` without rationale -> clean pass rejected; re-run pass
- Format non-compliance -> result invalidated; re-run pass

**Revision flow:**
1. Receive findings from the subagent
2. Main AI applies fixes to the draft
3. Re-run review with the next pass number
4. Two consecutive CLEAN passes -> finalize

**Output:** Save to `docs-business/05. patents/{slug}/*-draft.md`. Update History DB `status` -> `drafted`.

### Step 6: Delivery / Storage

Present options to the user:

1. **Save only** — confirm file saved (default)
2. **Send to patent attorney** — generate email draft (automated sending planned for future implementation)
3. **GitHub Issue sync** — add a result comment to the docs-business issue

Update History DB `status`:
- Save only: `drafted`
- Sent: `sent_to_attorney`

### Step 7: Pre-Filing Management (Manual Trigger)

Re-invoke with `step=7` upon receiving patent attorney feedback:

1. Confirm feedback content with the user
2. AI generates revisions (headless iterative review)
3. Save the revised draft
4. Update History DB (increment `revision_count`)

If rejected: `status` -> `rejected_attorney`, record rejection reasons.

### Step 8: Post-Filing Management (Manual Trigger)

Re-invoke with `step=8` after filing to track status:

1. Record filing number and filing date
2. Generate Office Action (OA) response drafts upon receiving an OA
3. Record registration number and registration date upon grant
4. Renewal schedule reminders (batch implementation planned)

History DB `status` transitions: `filed` -> `oa_received` -> `registered` / `abandoned`

## History DB Schema

```json
{
  "version": "1.0",
  "candidates": [
    {
      "id": "patent-pipeline-001",
      "slug": "patent-pipeline",
      "name": "AI-Automated Patent Discovery and Filing Pipeline Based on Codebase",
      "source": "manual",
      "target": "naia-adk (root workspace)",
      "status": "drafted",
      "value_score": 7.5,
      "novelty": "high",
      "created_at": "2026-03-24",
      "updated_at": "2026-03-25",
      "issue_url": null,
      "draft_path": "docs-business/05. patents/patent-pipeline/patent-pipeline-draft.md",
      "prior_art_path": null,
      "evaluation_path": null,
      "rejection_reasons": [],
      "revision_count": 0,
      "filing_number": null,
      "filing_date": null,
      "registration_number": null,
      "notes": ""
    }
  ]
}
```

## Headless Iterative Review Rules

Same principles as `/review-pass`:

1. At each core stage, iterate Agent 1 (generator) -> Agent 2 (critic)
2. **2 consecutive CLEAN passes** -> finalize
3. Critic agent uses an adversarial framing ("assume there are defects and find them")
4. Enforce structured output format
5. Format non-compliance -> pass invalidated; re-run

## Notes

- After Step 4 (Final Evaluation), **always obtain user approval** before proceeding to Step 5
- Always write History DB changes to disk immediately (prevents context loss)
- If WebSearch fails during prior art search, record the failure and queries used, and ask the user for manual verification
- A provisional draft is not a final filing document prior to patent attorney review — explicitly label it as a draft
- Batch mode (PR merge trigger) is planned for future implementation; only manual mode is currently supported
