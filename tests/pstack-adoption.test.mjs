import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const skillPath = path.join(root, ".agents", "skills", "create-verification-skill", "SKILL.md");
const skillsIndexPath = path.join(root, ".agents", "context", "skills-index.yaml");
const reviewKoPath = path.join(root, "docs", "guides", "evidence-first-review.md");
const reviewEnPath = path.join(root, "docs", "guides", "evidence-first-review.en.md");
const playbooksKoPath = path.join(root, "docs", "guides", "engineering-playbooks.md");
const playbooksEnPath = path.join(root, "docs", "guides", "engineering-playbooks.en.md");
const agentsPath = path.join(root, "AGENTS.md");
const agentsEnPath = path.join(root, "AGENTS.en.md");
const rulesPath = path.join(root, ".agents", "context", "agents-rules.json");

const FORBIDDEN_INTERNAL_PATTERNS = [
  /1560656838855360614/,
  /1577181028471013407/,
  /1577180271692746885/,
  /naia\.land/i,
  /naia-shell/i,
  /naia-anyllm/i,
  /alpha-adk/i,
  /대표님/,
  /드리프트/,
  /\/home\/nextain\//,
  /\bfstory97\b/i,
];

test("create-verification-skill SKILL.md exists, follows frontmatter standard, and covers all 4 phases", () => {
  assert.equal(fs.existsSync(skillPath), true, ".agents/skills/create-verification-skill/SKILL.md must exist");
  const body = fs.readFileSync(skillPath, "utf8");
  const lines = body.split(/\r?\n/);

  assert.ok(lines.length <= 500, `SKILL.md must stay <= 500 lines (got ${lines.length})`);
  assert.match(body, /^---\r?\n[\s\S]*?^name:\s*create-verification-skill\s*$/m, "frontmatter must declare name: create-verification-skill");
  assert.match(body, /^---\r?\n[\s\S]*?^description:\s*\S+/m, "frontmatter must declare non-empty description");

  // Phase 1: 5 repo-inspection dimensions
  for (const dim of ["Surface", "Run", "Drive", "Observe", "Isolate"]) {
    assert.match(body, new RegExp(`\\b${dim}\\b`), `SKILL.md must cover inspection dimension: ${dim}`);
  }

  // Phase 2: target local verification skill + executable evidence capture
  assert.match(body, /verify-<app>\/SKILL\.md/, "SKILL.md must target .agents/skills/verify-<app>/SKILL.md");
  assert.match(body, /HTTP/i, "SKILL.md must mention HTTP status evidence");
  assert.match(body, /DOM|DB/i, "SKILL.md must mention DOM or DB state evidence");
  assert.match(body, /스크린샷|screenshot/i, "SKILL.md must mention screenshot evidence");
  assert.match(body, /종료\s*코드|exit\s*code/i, "SKILL.md must mention exit code evidence");

  // Phase 3: broken-base blocking
  assert.match(body, /깨진 베이스|broken base/i, "SKILL.md must require blocking on a broken base");

  // Phase 4: maintain update triggers
  assert.match(body, /\bmaintain\b/i, "SKILL.md must define maintain update conditions");
  assert.match(body, /라우트|route/i, "SKILL.md must mention route changes as maintain trigger");
  assert.match(body, /CLI/i, "SKILL.md must mention CLI changes as maintain trigger");
  assert.match(body, /빌드 플래그|build flag/i, "SKILL.md must mention build flag changes as maintain trigger");
});

test("skills-index.yaml registers create-verification-skill", () => {
  const indexBody = fs.readFileSync(skillsIndexPath, "utf8");
  assert.match(
    indexBody,
    /^  create-verification-skill:\r?\n(?:    \S.*\r?\n?)+/m,
    "skills-index.yaml must contain a create-verification-skill entry",
  );
  const blockMatch = indexBody.match(/^  create-verification-skill:\r?\n((?:    .*\r?\n?)*)/m);
  assert.ok(blockMatch, "create-verification-skill block must be readable");
  assert.match(blockMatch[1], /trigger:\s*\S+/, "create-verification-skill entry must define trigger");
  assert.match(blockMatch[1], /what:\s*\S+/, "create-verification-skill entry must define what");
});

test("KO and EN evidence-first-review guides exist, cross-link, and define interrogate + blast-radius", () => {
  assert.equal(fs.existsSync(reviewKoPath), true, "docs/guides/evidence-first-review.md must exist");
  assert.equal(fs.existsSync(reviewEnPath), true, "docs/guides/evidence-first-review.en.md must exist");

  const ko = fs.readFileSync(reviewKoPath, "utf8");
  const en = fs.readFileSync(reviewEnPath, "utf8");

  assert.match(ko, /evidence-first-review\.en\.md/, "KO guide must link to EN guide");
  assert.match(en, /evidence-first-review\.md/, "EN guide must link to KO guide");

  for (const [label, body] of [["KO", ko], ["EN", en]]) {
    assert.match(body, /\binterrogate\b/i, `${label} review guide must cover interrogate pattern`);
    assert.match(body, /\bblast-radius\b/i, `${label} review guide must cover blast-radius pattern`);
    assert.match(body, /\bgrep\b/i, `${label} review guide must forbid naive grep caller listing`);
    assert.match(body, /conventions\.evidence_first_review/, `${label} review guide must reference conventions.evidence_first_review`);
  }

  assert.match(ko, /실제.*실행|실행.*증명/, "KO review guide must require execution-proven findings");
  assert.match(ko, /추측/, "KO review guide must exclude unexecuted speculation");
  assert.match(ko, /경계|전제/, "KO review guide must check outside-the-diff boundary assumptions");

  assert.match(en, /execution|repro|failing test/i, "EN review guide must require execution-proven findings");
  assert.match(en, /speculation|unexecuted/i, "EN review guide must exclude unexecuted speculation");
  assert.match(en, /boundary|assumption/i, "EN review guide must check outside-the-diff boundary assumptions");
});

test("KO and EN engineering-playbooks guides exist, cross-link, and cover structure principle + 3 playbooks", () => {
  assert.equal(fs.existsSync(playbooksKoPath), true, "docs/guides/engineering-playbooks.md must exist");
  assert.equal(fs.existsSync(playbooksEnPath), true, "docs/guides/engineering-playbooks.en.md must exist");

  const ko = fs.readFileSync(playbooksKoPath, "utf8");
  const en = fs.readFileSync(playbooksEnPath, "utf8");

  assert.match(ko, /engineering-playbooks\.en\.md/, "KO playbooks guide must link to EN guide");
  assert.match(en, /engineering-playbooks\.md/, "EN playbooks guide must link to KO guide");

  for (const [label, body] of [["KO", ko], ["EN", en]]) {
    assert.match(body, /encode-lessons-in-structure/i, `${label} playbooks guide must cover encode-lessons-in-structure`);
    assert.match(body, /\bhillclimb\b/i, `${label} playbooks guide must cover hillclimb`);
    assert.match(body, /\bruntime-forensics\b/i, `${label} playbooks guide must cover runtime-forensics`);
    assert.match(body, /\bpause-safely\b/i, `${label} playbooks guide must cover pause-safely`);
    assert.match(body, /conventions\.encode_lessons_in_structure/, `${label} playbooks guide must reference conventions.encode_lessons_in_structure`);
  }

  assert.match(ko, /린트|메타데이터|게이트/, "KO playbooks guide must promote repeated lessons to lint/metadata/gates");
  assert.match(ko, /지표|가설/, "KO playbooks guide must describe metric-driven hillclimb loop");
  assert.match(ko, /체크포인트/, "KO playbooks guide must define pause-safely checkpoint contract");

  assert.match(en, /lint|metadata|gate/i, "EN playbooks guide must promote repeated lessons to lint/metadata/gates");
  assert.match(en, /metric|hypothesis/i, "EN playbooks guide must describe metric-driven hillclimb loop");
  assert.match(en, /checkpoint/i, "EN playbooks guide must define pause-safely checkpoint contract");
});

test("AGENTS.md, AGENTS.en.md, and agents-rules.json wire the new guides within budget", () => {
  const agents = fs.readFileSync(agentsPath, "utf8");
  const agentsEn = fs.readFileSync(agentsEnPath, "utf8");
  const rules = JSON.parse(fs.readFileSync(rulesPath, "utf8"));

  assert.ok(Buffer.byteLength(agents, "utf8") <= 12000, "AGENTS.md must stay under 12,000 bytes");
  assert.match(
    agents,
    /docs\/guides\/evidence-first-review\.md.*docs\/guides\/evidence-first-review\.en\.md/,
    "AGENTS.md must link KO and EN evidence-first-review guides",
  );
  assert.match(
    agents,
    /docs\/guides\/engineering-playbooks\.md.*docs\/guides\/engineering-playbooks\.en\.md/,
    "AGENTS.md must link KO and EN engineering-playbooks guides",
  );
  assert.match(agentsEn, /docs\/guides\/evidence-first-review\.en\.md/, "AGENTS.en.md must link EN evidence-first-review guide");
  assert.match(agentsEn, /docs\/guides\/engineering-playbooks\.en\.md/, "AGENTS.en.md must link EN engineering-playbooks guide");

  const reviewRule = rules?.conventions?.evidence_first_review;
  assert.equal(typeof reviewRule, "string", "conventions.evidence_first_review must be a string");
  assert.match(reviewRule, /interrogate/i, "evidence_first_review must reference interrogate");
  assert.match(reviewRule, /blast-radius/i, "evidence_first_review must reference blast-radius");
  assert.match(reviewRule, /docs\/guides\/evidence-first-review\.md/, "evidence_first_review must link to its guide");

  const structureRule = rules?.conventions?.encode_lessons_in_structure;
  assert.equal(typeof structureRule, "string", "conventions.encode_lessons_in_structure must be a string");
  assert.match(structureRule, /lint|metadata|gate/i, "encode_lessons_in_structure must mention lint/metadata/gate");
  assert.match(structureRule, /docs\/guides\/engineering-playbooks\.md/, "encode_lessons_in_structure must link to its guide");
});

test("All pstack adoption artifacts maintain strict OSS hygiene", () => {
  const filesToCheck = [
    ["create-verification-skill/SKILL.md", skillPath],
    ["docs/guides/evidence-first-review.md", reviewKoPath],
    ["docs/guides/evidence-first-review.en.md", reviewEnPath],
    ["docs/guides/engineering-playbooks.md", playbooksKoPath],
    ["docs/guides/engineering-playbooks.en.md", playbooksEnPath],
    ["AGENTS.md", agentsPath],
    ["AGENTS.en.md", agentsEnPath],
    [".agents/context/agents-rules.json", rulesPath],
  ];

  for (const [label, filePath] of filesToCheck) {
    const body = fs.readFileSync(filePath, "utf8");
    for (const pattern of FORBIDDEN_INTERNAL_PATTERNS) {
      assert.doesNotMatch(body, pattern, `${label} must not contain internal pattern ${pattern}`);
    }
  }
});
