import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const koGuidePath = path.join(root, "docs", "guides", "pqc-security-policy.md");
const enGuidePath = path.join(root, "docs", "guides", "pqc-security-policy.en.md");
const agentsPath = path.join(root, "AGENTS.md");
const agentsEnPath = path.join(root, "AGENTS.en.md");
const rulesPath = path.join(root, ".agents", "context", "agents-rules.json");

const FORBIDDEN_INTERNAL_PATTERNS = [
  /1560846231406649484/,
  /1577153243501428869/,
  /1577153281707479203/,
  /1577151250523234325/,
  /#사내-인프라/,
  /alpha-adk/i,
  /대표님/,
  /드리프트/,
  /\/home\/nextain\//,
];

test("KO and EN PQC security policy guides exist and cross-link each other", () => {
  assert.equal(fs.existsSync(koGuidePath), true, "docs/guides/pqc-security-policy.md must exist");
  assert.equal(fs.existsSync(enGuidePath), true, "docs/guides/pqc-security-policy.en.md must exist");

  const ko = fs.readFileSync(koGuidePath, "utf8");
  const en = fs.readFileSync(enGuidePath, "utf8");

  assert.match(ko, /pqc-security-policy\.en\.md/, "KO guide must link to EN guide");
  assert.match(en, /pqc-security-policy\.md/, "EN guide must link to KO guide");
});

test("KO and EN PQC guides cover all 6 core principles, exceptions, AI verification, and limitations", () => {
  const ko = fs.readFileSync(koGuidePath, "utf8");
  const en = fs.readFileSync(enGuidePath, "utf8");

  for (const [label, body] of [["KO", ko], ["EN", en]]) {
    // 6 core principles
    assert.match(body, /FIPS 203/, `${label} guide must reference FIPS 203`);
    assert.match(body, /X25519\s*\+\s*ML-KEM/, `${label} guide must specify X25519 + ML-KEM hybrid`);
    assert.match(body, /FIPS 204/, `${label} guide must reference FIPS 204`);
    assert.match(body, /ML-DSA/, `${label} guide must specify ML-DSA`);
    assert.match(body, /AES-256-GCM/, `${label} guide must specify AES-256-GCM`);
    assert.match(body, /AEAD/, `${label} guide must specify AEAD`);
    assert.match(body, /HNDL/, `${label} guide must address HNDL at-rest risk`);
    assert.match(body, /`alg`/, `${label} guide must require alg/version field for crypto agility`);
    assert.match(body, /RSA\/ECC/, `${label} guide must warn against RSA/ECC-only defaults`);
  }

  // KO-specific required sections/rules
  assert.match(ko, /자체 구현/, "KO guide must prohibit custom crypto implementation");
  assert.match(ko, /키 로테이션/, "KO guide must mention key rotation for at-rest data");
  assert.match(ko, /다운그레이드/, "KO guide must prohibit downgrade");
  assert.match(ko, /예외/, "KO guide must document exception policy");
  assert.match(ko, /AI 에이전트/, "KO guide must document AI agent verification rules");
  assert.match(ko, /한계/, "KO guide must document policy limitations");

  // EN-specific required sections/rules
  assert.match(en, /custom|roll your own|implement cryptographic/i, "EN guide must prohibit custom crypto implementation");
  assert.match(en, /key rotation/i, "EN guide must mention key rotation for at-rest data");
  assert.match(en, /downgrade/i, "EN guide must prohibit downgrade");
  assert.match(en, /exception/i, "EN guide must document exception policy");
  assert.match(en, /AI Agent/i, "EN guide must document AI agent verification rules");
  assert.match(en, /Limitation/i, "EN guide must document policy limitations");
});

test("PQC policy guides and rule additions maintain OSS hygiene", () => {
  const ko = fs.readFileSync(koGuidePath, "utf8");
  const en = fs.readFileSync(enGuidePath, "utf8");
  const agents = fs.readFileSync(agentsPath, "utf8");
  const rules = fs.readFileSync(rulesPath, "utf8");

  for (const [label, body] of [
    ["docs/guides/pqc-security-policy.md", ko],
    ["docs/guides/pqc-security-policy.en.md", en],
    ["AGENTS.md", agents],
  ]) {
    for (const pattern of FORBIDDEN_INTERNAL_PATTERNS) {
      assert.doesNotMatch(body, pattern, `${label} must not contain internal pattern ${pattern}`);
    }
  }

  for (const pattern of FORBIDDEN_INTERNAL_PATTERNS) {
    assert.doesNotMatch(rules, pattern, `.agents/context/agents-rules.json must not contain internal pattern ${pattern}`);
  }
});

test("AGENTS.md and AGENTS.en.md index the PQC security policy guides within size budget", () => {
  const agents = fs.readFileSync(agentsPath, "utf8");
  const agentsEn = fs.readFileSync(agentsEnPath, "utf8");

  assert.ok(Buffer.byteLength(agents, "utf8") <= 12000, "AGENTS.md must stay under 12,000 bytes");
  assert.match(
    agents,
    /docs\/guides\/pqc-security-policy\.md.*docs\/guides\/pqc-security-policy\.en\.md/,
    "AGENTS.md Repository Index must link both KO and EN PQC policy guides",
  );
  assert.match(
    agentsEn,
    /docs\/guides\/pqc-security-policy\.en\.md/,
    "AGENTS.en.md must link the EN PQC policy guide",
  );
});

test(".agents/context/agents-rules.json defines conventions.pqc_security_policy", () => {
  const parsed = JSON.parse(fs.readFileSync(rulesPath, "utf8"));
  const rule = parsed?.conventions?.pqc_security_policy;

  assert.equal(typeof rule, "string", "conventions.pqc_security_policy must be a string");
  assert.match(rule, /X25519\s*\+\s*ML-KEM/, "rule must mention X25519+ML-KEM");
  assert.match(rule, /ML-DSA/, "rule must mention ML-DSA");
  assert.match(rule, /AES-256-GCM/, "rule must mention AES-256-GCM");
  assert.match(rule, /alg/i, "rule must mention alg/version crypto agility");
  assert.match(rule, /docs\/guides\/pqc-security-policy\.md/, "rule must reference docs/guides/pqc-security-policy.md");
});
