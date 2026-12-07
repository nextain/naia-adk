import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const koGuidePath = path.join(root, "docs", "guides", "development-method.md");
const enGuidePath = path.join(root, "docs", "guides", "development-method.en.md");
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
const agentConsensusPath = path.join(
  root,
  ".agents",
  "skills",
  "review-pass",
  "references",
  "consensus-and-convergence.md",
);
const distConsensusPath = path.join(
  root,
  "skills",
  "review-pass",
  "references",
  "consensus-and-convergence.md",
);

// Build internal-path patterns dynamically so this test file itself stays OSS-boundary clean.
const FORBIDDEN_OSS_PATTERNS = [
  /01M98D0154AW63SVBG5F3AZFNZ/,
  /01M98D0NP7GX79AVEKNMMGEY2F/,
  /#나이아-adk/i,
  /대표님/,
  /드리프트/,
  new RegExp("/home/" + "nextain/"),
  new RegExp("/opt/" + "nextain-"),
  new RegExp("/home/" + "luke/"),
  new RegExp("\\b" + "minho" + "-adk\\b", "i"),
];

test("KO and EN development-method guides define the 4-stage zero-drift audit loop", () => {
  assert.equal(fs.existsSync(koGuidePath), true, "docs/guides/development-method.md must exist");
  assert.equal(fs.existsSync(enGuidePath), true, "docs/guides/development-method.en.md must exist");

  const ko = fs.readFileSync(koGuidePath, "utf8");
  const en = fs.readFileSync(enGuidePath, "utf8");

  for (const [label, body] of [["KO", ko], ["EN", en]]) {
    // Design 2-clean freeze
    assert.match(body, /0 CRITICAL\s*\/\s*0 arch-contract HIGH/, `${label} must state 0 CRITICAL / 0 arch-contract HIGH freeze gate`);
    assert.match(body, /FREEZE/, `${label} must include design FREEZE`);
    assert.match(body, /Anti-Bloat/, `${label} must reference Anti-Bloat in design review`);
    assert.match(body, /design-review-depth\.md/, `${label} must reference design-review-depth.md`);

    // Implementation review discipline
    assert.match(body, /evidence-first-review/, `${label} must reference evidence-first-review`);
    assert.match(body, /RED\s*→\s*GREEN|RED->GREEN/, `${label} must require RED->GREEN`);

    // Stage 4 post-implementation adversarial audit loop
    assert.match(body, /Post-Implementation Adversarial Audit Loop/i, `${label} must name Post-Implementation Adversarial Audit Loop`);
    assert.match(body, /CLOSED/, `${label} must include CLOSED classification`);
    assert.match(body, /PARTIAL/, `${label} must include PARTIAL classification`);
    assert.match(body, /OPEN/, `${label} must include OPEN classification`);
    assert.match(body, /FIX-N/, `${label} must specify FIX-N remediation cards`);
    assert.match(body, /review-preflight/, `${label} must reference review-preflight complexity check`);
    assert.match(body, /zero-drift/i, `${label} must specify zero-drift goal verification`);
    assert.match(body, /CI/, `${label} must require real CI verification`);
    assert.match(body, />\s*0/, `${label} must require non-test runtime callers > 0`);
  }

  // KO-specific markers
  assert.match(ko, /4단계/, "KO guide must include 4단계");
  assert.match(ko, /사후 독립 적대감사 루프/, "KO guide must name 사후 독립 적대감사 루프");
  assert.match(ko, /2연속 클린/, "KO guide must require 2연속 클린");
  assert.match(ko, /런타임.*호출처|실호출처/, "KO guide must require runtime caller verification");
  assert.match(ko, /100% 완료/, "KO guide must gate 100% 완료 declaration");

  // EN-specific markers
  assert.match(en, /Stage 4/, "EN guide must include Stage 4");
  assert.match(en, /2 consecutive clean/i, "EN guide must require 2 consecutive clean rounds");
  assert.match(en, /runtime.*caller/i, "EN guide must require runtime caller verification");
  assert.match(en, /100% (?:done|complete)/i, "EN guide must gate 100% done/complete declaration");
});

test(".agents/context/agents-rules.json defines conventions.zero_drift_audit_loop concisely", () => {
  const parsed = JSON.parse(fs.readFileSync(rulesPath, "utf8"));
  const rule = parsed?.conventions?.zero_drift_audit_loop;

  assert.equal(typeof rule, "string", "conventions.zero_drift_audit_loop must be a string");
  assert.ok(rule.length > 40 && rule.length <= 420, `conventions.zero_drift_audit_loop must stay concise (got ${rule.length} chars)`);
  assert.match(rule, /2-clean|2 consecutive clean/i, "rule must mention 2-clean convergence");
  assert.match(rule, /FREEZE/i, "rule must mention design FREEZE");
  assert.match(rule, /CLOSED\/PARTIAL\/OPEN/, "rule must mention CLOSED/PARTIAL/OPEN classification");
  assert.match(rule, /OPEN\s*0|OPEN\s*==\s*0/i, "rule must require OPEN 0");
  assert.match(rule, /CI/i, "rule must require green CI");
  assert.match(rule, /docs\/guides\/development-method\.md/, "rule must reference docs/guides/development-method.md");
});

test("review-pass stage-profiles.md adds post_implementation_audit_loop under ### integration with distribution parity", () => {
  const agentBody = fs.readFileSync(agentStageProfilesPath, "utf8");
  const distBody = fs.readFileSync(distStageProfilesPath, "utf8");

  assert.equal(agentBody, distBody, "stage-profiles.md must have 100% distribution parity between .agents/ and skills/");

  const integrationIdx = agentBody.indexOf("### integration");
  const nextSectionIdx = agentBody.indexOf("### 1.1", integrationIdx);
  assert.ok(integrationIdx !== -1 && nextSectionIdx > integrationIdx, "### integration section must exist");

  const integrationSection = agentBody.slice(integrationIdx, nextSectionIdx);
  assert.match(integrationSection, /post_implementation_audit_loop/, "### integration must include post_implementation_audit_loop lens");
  assert.match(integrationSection, /CLOSED.*PARTIAL.*OPEN/, "post_implementation_audit_loop must classify CLOSED/PARTIAL/OPEN");
  assert.match(integrationSection, /OPEN\s*>\s*0/, "post_implementation_audit_loop must loop on OPEN > 0");
  assert.match(integrationSection, /FIX/i, "post_implementation_audit_loop must issue FIX loop");
  assert.match(integrationSection, /CI/i, "post_implementation_audit_loop must check real CI");
  assert.match(integrationSection, /runtime.*caller/i, "post_implementation_audit_loop must check runtime callers");
  assert.match(integrationSection, /2-clean|2 consecutive clean/i, "post_implementation_audit_loop must require 2-clean re-audit");
});

test("review-pass consensus-and-convergence.md adds integration post-implementation audit convergence rules with distribution parity", () => {
  const agentBody = fs.readFileSync(agentConsensusPath, "utf8");
  const distBody = fs.readFileSync(distConsensusPath, "utf8");

  assert.equal(agentBody, distBody, "consensus-and-convergence.md must have 100% distribution parity between .agents/ and skills/");

  assert.match(agentBody, /post_implementation_audit_loop|Post-Implementation Adversarial Audit Loop/i, "consensus-and-convergence.md must document post-implementation adversarial audit loop");
  assert.match(agentBody, /zero-drift/i, "consensus-and-convergence.md must mention zero-drift verification against original goal");
  assert.match(agentBody, /OPEN\s*0|OPEN\s*==\s*0/i, "consensus-and-convergence.md must require OPEN 0");
  assert.match(agentBody, /CI/i, "consensus-and-convergence.md must require green real CI");
  assert.match(agentBody, /2-clean|2 consecutive clean/i, "consensus-and-convergence.md must require 2-clean convergence");
  assert.match(agentBody, /5\s*rounds|max_rounds.*5|cap(?:ped)?\s*(?:at\s*)?5/i, "consensus-and-convergence.md must cap audit loop at 5 rounds");
});

test("modified docs and rules maintain OSS public boundary hygiene", () => {
  const targets = [
    ["docs/guides/development-method.md", fs.readFileSync(koGuidePath, "utf8")],
    ["docs/guides/development-method.en.md", fs.readFileSync(enGuidePath, "utf8")],
    [".agents/context/agents-rules.json", fs.readFileSync(rulesPath, "utf8")],
    [".agents/skills/review-pass/references/stage-profiles.md", fs.readFileSync(agentStageProfilesPath, "utf8")],
    [".agents/skills/review-pass/references/consensus-and-convergence.md", fs.readFileSync(agentConsensusPath, "utf8")],
  ];

  for (const [label, body] of targets) {
    for (const pattern of FORBIDDEN_OSS_PATTERNS) {
      assert.doesNotMatch(body, pattern, `${label} must not contain internal/forbidden pattern ${pattern}`);
    }
  }
});
