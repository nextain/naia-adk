import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const koGuidePath = path.join(root, "docs", "guides", "design-review-depth.md");
const enGuidePath = path.join(root, "docs", "guides", "design-review-depth.en.md");
const evidenceKoPath = path.join(root, "docs", "guides", "evidence-first-review.md");
const evidenceEnPath = path.join(root, "docs", "guides", "evidence-first-review.en.md");
const rulesPath = path.join(root, ".agents", "context", "agents-rules.json");
const agentStageProfilesPath = path.join(
  root,
  ".agents",
  "skills",
  "review-pass",
  "references",
  "stage-profiles.md",
);
const distStageProfilesPath = path.join(
  root,
  "skills",
  "review-pass",
  "references",
  "stage-profiles.md",
);
const agentConvergencePath = path.join(
  root,
  ".agents",
  "skills",
  "review-pass",
  "references",
  "consensus-and-convergence.md",
);
const distConvergencePath = path.join(
  root,
  "skills",
  "review-pass",
  "references",
  "consensus-and-convergence.md",
);

const FORBIDDEN_PUBLIC_PATTERNS = [
  /대표님/,
  /드리프트/,
  /#나이아셸/,
  /01M987|01M988/,
];

function extractPlanningSection(markdown) {
  const match = markdown.match(/### planning[\s\S]*?(?=\n### development\b)/);
  assert.ok(match, "stage-profiles.md must contain a ### planning section before ### development");
  return match[0];
}

test("KO and EN design review depth guides exist and cross-link each other", () => {
  assert.equal(fs.existsSync(koGuidePath), true, "docs/guides/design-review-depth.md must exist");
  assert.equal(fs.existsSync(enGuidePath), true, "docs/guides/design-review-depth.en.md must exist");

  const ko = fs.readFileSync(koGuidePath, "utf8");
  const en = fs.readFileSync(enGuidePath, "utf8");

  assert.match(
    ko,
    /\[한국어\]\(design-review-depth\.md\)\s*\|\s*\[English\]\(design-review-depth\.en\.md\)/,
    "KO guide must include top language switcher",
  );
  assert.match(
    en,
    /\[한국어\]\(design-review-depth\.md\)\s*\|\s*\[English\]\(design-review-depth\.en\.md\)/,
    "EN guide must include top language switcher",
  );
});

test("KO and EN design review depth guides cover In-Scope, Out-of-Scope [IMPL-NOTE], Anti-Bloat, and Round Cap", () => {
  const ko = fs.readFileSync(koGuidePath, "utf8");
  const en = fs.readFileSync(enGuidePath, "utf8");

  for (const [label, body] of [
    ["KO", ko],
    ["EN", en],
  ]) {
    assert.match(body, /architecture_fit/, `${label} guide must reference architecture_fit`);
    assert.match(body, /preservation_setup/, `${label} guide must reference preservation_setup`);
    assert.match(body, /\[IMPL-NOTE\]/, `${label} guide must define non-blocking [IMPL-NOTE] handoff`);
    assert.match(body, /Anti-Bloat/i, `${label} guide must cover Anti-Bloat principle`);
    assert.match(body, /existing_first/, `${label} guide must reference existing_first`);
    assert.match(body, /architecture_fit_before_fix/, `${label} guide must reference architecture_fit_before_fix`);
    assert.match(body, /2[~–-]3/, `${label} guide must state 2-3 default rounds`);
    assert.match(body, /5/, `${label} guide must state 5-round cap`);
    assert.match(body, /0\s*CRITICAL/i, `${label} guide must state 0 CRITICAL freeze condition`);
    assert.match(body, /FREEZE/i, `${label} guide must specify FREEZE handoff`);
    assert.match(body, /evidence-first-review/, `${label} guide must reference evidence-first-review`);
    assert.match(body, /Origin\/CORS|CORS/i, `${label} guide must cover Origin/CORS security boundary`);
    assert.match(body, /IPC|CLI/, `${label} guide must cover API/IPC/CLI contracts`);
  }

  assert.match(ko, /차단 대상|In-Scope/, "KO guide must list blocking in-scope items");
  assert.match(ko, /이관 대상|Out-of-Scope/, "KO guide must list deferred out-of-scope items");
  assert.match(ko, /멱등성/, "KO guide must cover idempotency/state invariants");
  assert.match(ko, /마이그레이션/, "KO guide must cover storage schema/migration compatibility");

  assert.match(en, /In-Scope/i, "EN guide must list blocking in-scope items");
  assert.match(en, /Out-of-Scope/i, "EN guide must list deferred out-of-scope items");
  assert.match(en, /idempotenc/i, "EN guide must cover idempotency/state invariants");
  assert.match(en, /migration/i, "EN guide must cover storage schema/migration compatibility");
});

test(".agents/context/agents-rules.json defines conventions.design_review_depth", () => {
  const parsed = JSON.parse(fs.readFileSync(rulesPath, "utf8"));
  const rule = parsed?.conventions?.design_review_depth;

  assert.equal(typeof rule, "string", "conventions.design_review_depth must be a string");
  assert.match(rule, /docs\/guides\/design-review-depth\.md/, "rule must reference docs/guides/design-review-depth.md");
  assert.match(rule, /\[IMPL-NOTE\]/, "rule must mention [IMPL-NOTE]");
  assert.match(rule, /2[~–-]3/, "rule must mention 2-3 default rounds");
  assert.match(rule, /5/, "rule must mention 5-round max");
  assert.match(rule, /anti-bloat|simplif/i, "rule must mention anti-bloat / simplification first");
});

test("evidence-first-review KO and EN guides cross-link design-review-depth guides", () => {
  const ko = fs.readFileSync(evidenceKoPath, "utf8");
  const en = fs.readFileSync(evidenceEnPath, "utf8");

  assert.match(ko, /design-review-depth\.md/, "KO evidence-first-review must link design-review-depth.md");
  assert.match(en, /design-review-depth\.en\.md/, "EN evidence-first-review must link design-review-depth.en.md");
});

test("review-pass stage-profiles and consensus-and-convergence enforce planning depth and maintain distribution parity", () => {
  const agentStage = fs.readFileSync(agentStageProfilesPath, "utf8");
  const distStage = fs.readFileSync(distStageProfilesPath, "utf8");
  assert.equal(agentStage, distStage, "stage-profiles.md must have 100% distribution parity");

  const planningSection = extractPlanningSection(agentStage);
  assert.match(planningSection, /design_review_depth/, "planning section must include design_review_depth");
  assert.match(planningSection, /\[IMPL-NOTE\]/, "planning section must specify [IMPL-NOTE] deferral");
  assert.match(planningSection, /Anti-Bloat|simplif/i, "planning section must include Anti-Bloat / simplification");
  assert.match(planningSection, /2[~–-]3/, "planning section must specify 2-3 default rounds");
  assert.match(planningSection, /5/, "planning section must specify 5 max rounds");

  const agentConv = fs.readFileSync(agentConvergencePath, "utf8");
  const distConv = fs.readFileSync(distConvergencePath, "utf8");
  assert.equal(agentConv, distConv, "consensus-and-convergence.md must have 100% distribution parity");

  assert.match(agentConv, /2[~–-]3/, "convergence doc must specify planning default 2-3 rounds");
  assert.match(agentConv, /5/, "convergence doc must specify planning 5-round cap");
  assert.match(agentConv, /0\s*CRITICAL/i, "convergence doc must specify 0 CRITICAL planning handoff");
  assert.match(agentConv, /\[IMPL-NOTE\]/, "convergence doc must specify non-blocking [IMPL-NOTE] handling");
});

test("design review depth guides maintain OSS public hygiene", () => {
  const ko = fs.readFileSync(koGuidePath, "utf8");
  const en = fs.readFileSync(enGuidePath, "utf8");
  const rules = fs.readFileSync(rulesPath, "utf8");

  for (const [label, body] of [
    ["docs/guides/design-review-depth.md", ko],
    ["docs/guides/design-review-depth.en.md", en],
    [".agents/context/agents-rules.json", rules],
  ]) {
    for (const pattern of FORBIDDEN_PUBLIC_PATTERNS) {
      assert.doesNotMatch(body, pattern, `${label} must not contain forbidden pattern ${pattern}`);
    }
  }
});
