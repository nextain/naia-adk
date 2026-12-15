[한국어](sc-screen-mockup-gate.md) | [English](sc-screen-mockup-gate.en.md)

# SC Screen Specification Markup Mockup Gate

## Purpose and Scope

Text-only screen specs (SC) can hide layout density, visual hierarchy, navigation flow, and copy clarity until after expensive implementation. Any task creating or materially changing a UI screen, page, modal/drawer flow, or SC screen spec must complete a **markup-level interactive/clickable mockup** during planning review before entering Tier-2 implementation. ASCII boxes or prose descriptions alone are `NOT_CLEAN`.

## Explicit Exemptions

Pure backend/API/CLI/infra/data-migration tasks, or one-line copy/bug fixes that do not alter layout or screen flow, are exempt. The plan must state `UI/SC impact: none`.

## Mandatory Mockup Deliverable at Planning Review — Blocking

- **Markup-level clickable mockup**: provide a self-contained HTML/CSS/vanilla JavaScript prototype or isolated preview route that can be checked in a real browser. ASCII boxes or prose alone are `NOT_CLEAN`.
- **Responsive viewports**: verify desktop (`>=1280px`) and mobile (`390px`) layouts in a real browser.
- **Core UI states**: make Default/populated, Empty, Loading/in-progress, and Error/permission-denied states toggleable or visible.
- **Realistic domain copy and primary CTAs**: use actual labels, hierarchy, and click transitions. Do not use lorem ipsum or vague `[button here]` placeholders.
- **Static preview and privacy**: serve private/sensitive pilot data only behind authentication and never at public URLs. Use synthetic mock data for OSS/generic features.

## Stage Handoff and Review Gate

Planning order:

`SC text outline -> Markup-level clickable mockup -> Requester visual sign-off -> Planning FREEZE -> Tier-2 Implementation`

Implementation must not start before the requester confirms the mockup. The only exception is an explicit written mockup waiver from the requester. The review-pass planning lens checks this gate as blocking.

## UI-Level Review Gate (Development & Integration Review)

Code-only diffs and unit tests are not sufficient to pass development or integration review for any task that changes a UI screen, page, layout, or component. Pure backend/API/CLI/infra tasks must explicitly state UI/SC impact: none.

Before any reviewer emits PASS or CLEAN, they must directly verify the blocking FINDING-UI-LEVEL-REVIEW evidence. Missing evidence forces NOT_CLEAN.

1. Real browser render and screenshots: provide rendered screenshots at Desktop (>=1280px) and Mobile (390px), and verify 0 uncaught console/runtime errors.
2. 1:1 visual and structural parity against the approved SC mockup: compare information hierarchy, layout density, primary CTAs, copy, and click transitions. No stale legacy screens/widgets or structural drift may remain.
3. Core UI states and layout integrity: verify Default/populated, Empty, Loading/in-progress, and Error/permission-denied states with no clipping, overlap, horizontal overflow, or broken controls.
4. Independent reviewer verification: the reviewer must inspect the actual rendered evidence (screenshots or a live preview probe); code inspection alone must never earn PASS.

## Checklist

- [ ] Are the UI/SC scope and primary screens/flows defined? If exempt, does the plan say `UI/SC impact: none`?
- [ ] Is there a markup-level mockup with realistic copy, primary CTAs, and working core click transitions?
- [ ] Were desktop (`>=1280px`) and mobile (`390px`) checked in a real browser?
- [ ] Were Default/populated, Empty, Loading/in-progress, and Error/permission-denied states checked?
- [ ] Is sensitive data behind authentication, with synthetic data in generic mockups?
- [ ] Did the requester give visual sign-off before planning `FREEZE` and Tier-2 implementation?
- [ ] Did Development/Integration review pass FINDING-UI-LEVEL-REVIEW with real desktop/mobile render evidence and 0 errors, 1:1 approved-mockup parity, all four core states and layout integrity, and direct evidence inspection by an independent reviewer? If exempt, is UI/SC impact: none explicit?
