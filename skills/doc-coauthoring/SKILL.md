---
name: doc-coauthoring
description: Co-author structured documents such as technical specs, proposals, decision docs, and PRDs in 3 stages. Always use when asked to write non-code documents ("write a doc", "write a spec", "proposal", "RFC", "design doc", "PRD"). Invoke with /doc-coauthoring.
tier: T1
input_schema:
  topic:
    type: string
    required: false
    description: "Document topic or title"
---

# Document Co-Authoring

Write structured documents using a 3-stage workflow.

## Workflow Overview

At the start, explain the 3 stages to the user and confirm whether they want to proceed with this approach:

1. **Context Gathering** — User provides background information; Claude asks clarifying follow-up questions
2. **Structuring & Drafting** — Per-section cycle: brainstorm → select → draft → refine
3. **Reader Testing** — Verify the document from the perspective of a reader with no prior context

If the user declines, write the document in freeform style.

---

## Stage 1: Context Gathering

**Goal:** Gather information until Claude shares the same background knowledge as the user.

### Initial Questions (5)

1. What type of document is this? (technical spec, decision doc, proposal, RFC, etc.)
2. Who is the primary audience?
3. What outcome or action do you expect after readers finish it?
4. Is there a template or format to follow?
5. Are there any other constraints or context?

### Information Dump

After the initial questions are answered, invite the user to share all relevant information:

- Background of the project or problem
- Why alternative approaches were not chosen
- Team discussions, technical architecture, stakeholder concerns
- Timeline constraints

Let the user know they can provide information as an unorganized stream of thoughts.

**Criterion for sufficient context:** When you can ask informed questions about edge cases and trade-offs.

---

## Stage 2: Structuring & Drafting

**Goal:** Iteratively write the document section by section.

### Determine Document Structure

- Propose 3–5 sections suited to the document type
- Have the user revise and approve the outline
- Create a draft scaffold with all section headers and `[TBD]` placeholders

### Per-Section Iteration (Start with the Most Uncertain Section)

For each section:
1. Ask clarifying questions about what should go into the section
2. Brainstorm 5–20 options
3. Have the user choose what to keep, remove, or combine
4. Draft the section
5. Refine with targeted, surgical edits

Start with the core proposal for decision docs, or the technical approach for technical specs. Write the summary section last.

---

## Stage 3: Reader Testing

**Goal:** Verify that the document is self-contained without external context.

Simulate reading the completed document from the perspective of a reader with no prior background:

```
[Reader Role Start]
I will read the following document as a first-time reader:

<Full document text>

Review findings:
- Hard to understand: ...
- Appears to rely on implicit assumptions: ...
- Unclear decision rationale: ...
- Needs additional explanation: ...
[Reader Role End]
```

Report any discovered gaps to the user, confirm whether to revise, and either return to Stage 2 or finish.

---

## Usage Examples

- `naia-os` technical specs (STT/TTS provider design documents)
- `docs-business` proposals / IR documents
- Team onboarding / architecture decision records (ADRs)
- GitHub Issue-based feature design specs
