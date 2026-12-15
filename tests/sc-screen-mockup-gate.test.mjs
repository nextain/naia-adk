import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const koGuidePath = path.join(root, "docs", "guides", "sc-screen-mockup-gate.md");
const enGuidePath = path.join(root, "docs", "guides", "sc-screen-mockup-gate.en.md");
const rulesPath = path.join(root, ".agents", "context", "agents-rules.json");
const agentProfilesPath = path.join(root, ".agents", "skills", "review-pass", "references", "stage-profiles.md");
const distProfilesPath = path.join(root, "skills", "review-pass", "references", "stage-profiles.md");
const evidenceKoPath = path.join(root, "docs", "guides", "evidence-first-review.md");
const evidenceEnPath = path.join(root, "docs", "guides", "evidence-first-review.en.md");
const methodKoPath = path.join(root, "docs", "guides", "development-method.md");
const methodEnPath = path.join(root, "docs", "guides", "development-method.en.md");
const depthKoPath = path.join(root, "docs", "guides", "design-review-depth.md");
const depthEnPath = path.join(root, "docs", "guides", "design-review-depth.en.md");

const FORBIDDEN_PUBLIC_PATTERNS = [
  new RegExp(["naia\\.land", ["naia", "shell"].join("-"), ["naia", "anyllm"].join("-"), ["alpha", "adk"].join("-")].join("|"), "i"),
  new RegExp([["대표", "님"].join(""), ["드리", "프트"].join(""), ["#나이아", "셸"].join("")].join("|")),
  new RegExp(["/home", "nextain", ""].join("/")),
  new RegExp("\\bfstory97\\b", "i"),
  new RegExp("https?://[^\\s)]*(?:local|127\\.0\\.0\\.1|\\.internal|\\.local)(?:[:/][^\\s)]*)?", "i"),
];

function reviewStageSection(markdown, stage) { const match = markdown.match(new RegExp("### " + stage + "[\\s\\S]*?(?=\\n### |$)")); assert.ok(match); return match[0]; }

function planningSection(markdown) {
  const match = markdown.match(/### planning[\s\S]*?(?=\n### development\b)/);
  assert.ok(match, "stage-profiles.md must contain a ### planning section");
  return match[0];
}

test("KO and EN SC screen mockup guides exist, cross-link, and cover the blocking requirements", () => {
  assert.equal(fs.existsSync(koGuidePath), true, "Korean SC screen mockup guide must exist");
  assert.equal(fs.existsSync(enGuidePath), true, "English SC screen mockup guide must exist");
  const ko = fs.readFileSync(koGuidePath, "utf8");
  const en = fs.readFileSync(enGuidePath, "utf8");

  for (const [label, body] of [["KO", ko], ["EN", en]]) {
    assert.match(body, /\[한국어\]\(sc-screen-mockup-gate\.md\)\s*\|\s*\[English\]\(sc-screen-mockup-gate\.en\.md\)/, `${label} guide must include the language switcher`);
    assert.match(body, /Purpose|목적|범위|Scope/i, `${label} guide must define scope`);
    assert.match(body, /markup-level[\s\S]{0,100}(clickable|interactive)|마크업 수준[\s\S]{0,100}(클릭|상호작용)/i, `${label} guide must require a markup-level clickable mockup`);
    assert.match(body, /1280px/i, `${label} guide must require a desktop viewport >=1280px`);
    assert.match(body, /390px/i, `${label} guide must require a 390px mobile viewport`);
    for (const state of ["Default", "Empty", "Loading", "Error"]) {
      assert.match(body, new RegExp(state, "i"), `${label} guide must cover ${state} UI state`);
    }
    assert.match(body, /requester[\s\S]{0,100}(confirm|confirmation|sign-off)|요청자[\s\S]{0,100}(확인|승인)/i, `${label} guide must require requester confirmation`);
    assert.match(body, /before[\s\S]{0,80}implementation|구현[\s\S]{0,80}전/i, `${label} guide must block implementation until confirmation`);
    assert.match(body, /exemption|exempt|면제|예외/i, `${label} guide must define explicit exemptions`);
    assert.match(body, /UI\/SC impact: none/, `${label} guide must state the exemption plan marker`);
    assert.match(body, /FREEZE/, `${label} guide must place sign-off before planning FREEZE`);
    assert.match(body, /FINDING-UI-LEVEL-REVIEW/, `${label} guide must define the UI finding`);
    assert.match(body, /1:1[\s\S]{0,120}(approved SC mockup|승인된 SC 목업|승인된 SC 목업과)/i, `${label} guide must require 1:1 mockup parity`);
    assert.match(body, /code-only diffs and unit tests|코드 전용 diff와 단위 시험/i, `${label} guide must reject code/unit-test-only approval`);
    assert.match(body, /actual rendered evidence.*code inspection alone|리뷰어가 실제 렌더 증거.*직접 확인/i, `${label} guide must require direct reviewer evidence inspection`);
  }
});

test("canonical rules and both planning lens lists enforce sc_screen_mockup", () => {
  const rules = JSON.parse(fs.readFileSync(rulesPath, "utf8"));
  const rule = rules?.conventions?.sc_screen_mockup_gate;
  assert.equal(typeof rule, "string", "conventions.sc_screen_mockup_gate must be a string");
  assert.match(rule, /docs\/guides\/sc-screen-mockup-gate\.md/, "rule must point to the Korean canonical guide");

  const agentProfiles = fs.readFileSync(agentProfilesPath, "utf8");
  const distProfiles = fs.readFileSync(distProfilesPath, "utf8");
  assert.equal(agentProfiles, distProfiles, "stage-profiles.md must keep distribution parity");
  const planning = planningSection(agentProfiles);
  for (const lensList of ["Lenses (with REQ-IDs)", "Lenses (without REQ-IDs)"]) {
    const start = planning.indexOf(lensList);
    assert.notEqual(start, -1, `planning section must include ${lensList}`);
    const end = planning.indexOf("- **Lenses", start + 1);
    const list = planning.slice(start, end === -1 ? planning.length : end);
    assert.match(list, /sc_screen_mockup/, `${lensList} must include sc_screen_mockup`);
    assert.match(list, /FINDING-SC-SCREEN-MOCKUP/, `${lensList} must use FINDING-SC-SCREEN-MOCKUP`);
    assert.match(list, /390px/, `${lensList} must require the mobile viewport`);
    assert.match(list, /requester[\s\S]{0,180}(confirm|confirmation)|requester confirmation/i, `${lensList} must require requester confirmation`);
  }
  for (const stage of ["development", "integration"]) {
    const section = reviewStageSection(agentProfiles, stage);
    for (const lensList of ["Lenses (with REQ-IDs)", "Lenses (without REQ-IDs)"]) {
      const start = section.indexOf(lensList);
      assert.notEqual(start, -1);
      const end = section.indexOf("- **Lenses", start + 1);
      const list = section.slice(start, end === -1 ? section.length : end);
      assert.match(list, /ui_level_review/);
      assert.match(list, /FINDING-UI-LEVEL-REVIEW/);
      assert.match(list, /1280px[\s\S]*390px|390px[\s\S]*1280px/);
      assert.match(list, /approved SC mockup|승인된 SC 목업/);
      assert.match(list, /Default\/populated[\s\S]*Empty[\s\S]*Loading[\s\S]*Error|all core states/);
      assert.match(list, /rendered evidence[\s\S]*NOT_CLEAN|missing evidence is NOT_CLEAN/);
    }
  }
  assert.match(rules.conventions.sc_screen_mockup_gate, /clickable planning mockup[\s\S]*ui_level_review[\s\S]*development and integration/i);
});

test("evidence-first guides cross-link UI-level browser review", () => {
  for (const [filePath, link] of [[evidenceKoPath, "sc-screen-mockup-gate.md"], [evidenceEnPath, "sc-screen-mockup-gate.en.md"]]) {
    const body = fs.readFileSync(filePath, "utf8");
    assert.match(body, /FINDING-UI-LEVEL-REVIEW/);
    assert.ok(body.includes(link));
    assert.match(body, /1280px[\s\S]*390px|390px[\s\S]*1280px/);
  }
});

test("canonical development and design-review guides link the mockup gate before FREEZE", () => {
  const methodKo = fs.readFileSync(methodKoPath, "utf8");
  const methodEn = fs.readFileSync(methodEnPath, "utf8");
  const depthKo = fs.readFileSync(depthKoPath, "utf8");
  const depthEn = fs.readFileSync(depthEnPath, "utf8");
  for (const [label, body] of [["development-method.md", methodKo], ["development-method.en.md", methodEn]]) {
    assert.match(body, /sc-screen-mockup-gate\.md/, `${label} must link to the mockup gate`);
    assert.match(body, /FREEZE/, `${label} must place the mockup stage before FREEZE`);
  }
  for (const [label, body] of [["design-review-depth.md", depthKo], ["design-review-depth.en.md", depthEn]]) {
    assert.match(body, /sc-screen-mockup-gate\.md/, `${label} must link to the mockup gate`);
    assert.match(body, /IMPL-NOTE/, `${label} must preserve the CSS micro-tweak deferral`);
    assert.match(body, /FREEZE/, `${label} must require the mockup before FREEZE`);
  }
});

test("all changed public artifacts contain no internal leaks, personal names, or private URLs", () => {
  const files = [
    koGuidePath, enGuidePath, rulesPath, agentProfilesPath, distProfilesPath, evidenceKoPath, evidenceEnPath,
    methodKoPath, methodEnPath, depthKoPath, depthEnPath, fileURLToPath(import.meta.url),
  ];
  for (const filePath of files) {
    const body = fs.readFileSync(filePath, "utf8");
    for (const pattern of FORBIDDEN_PUBLIC_PATTERNS) {
      assert.doesNotMatch(body, pattern, `${path.relative(root, filePath)} must not contain ${pattern}`);
    }
  }
});
