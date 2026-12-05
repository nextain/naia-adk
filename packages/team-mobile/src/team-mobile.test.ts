import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildCapacitorConfig,
  normalizeTeamServerUrl,
  resolveDeepLinkTarget,
  validateAppId,
} from "./config.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(pkgRoot, "..", "..");

describe("normalizeTeamServerUrl", () => {
  it("defaults to https://www.naia.land/messages when unset or empty", () => {
    assert.equal(normalizeTeamServerUrl(), "https://www.naia.land/messages");
    assert.equal(normalizeTeamServerUrl(""), "https://www.naia.land/messages");
    assert.equal(normalizeTeamServerUrl("   "), "https://www.naia.land/messages");
  });

  it("appends /messages when pathname is root", () => {
    assert.equal(
      normalizeTeamServerUrl("https://team.example.com"),
      "https://team.example.com/messages",
    );
    assert.equal(
      normalizeTeamServerUrl("https://team.example.com/"),
      "https://team.example.com/messages",
    );
  });

  it("preserves /team/<slug> and /messages paths with normalized trailing slash", () => {
    assert.equal(
      normalizeTeamServerUrl("https://www.naia.land/team/acme"),
      "https://www.naia.land/team/acme",
    );
    assert.equal(
      normalizeTeamServerUrl("https://www.naia.land/team/acme/"),
      "https://www.naia.land/team/acme",
    );
    assert.equal(
      normalizeTeamServerUrl("https://team.example.com/messages/general/"),
      "https://team.example.com/messages/general",
    );
  });

  it("allows http only for localhost and 127.0.0.1", () => {
    assert.equal(
      normalizeTeamServerUrl("http://localhost:3142"),
      "http://localhost:3142/messages",
    );
    assert.equal(
      normalizeTeamServerUrl("http://127.0.0.1:3142/messages/"),
      "http://127.0.0.1:3142/messages",
    );
  });

  it("rejects non-localhost http, javascript:, and invalid URLs", () => {
    assert.throws(() => normalizeTeamServerUrl("http://evil.com"));
    assert.throws(() => normalizeTeamServerUrl("http://evil.com/messages"));
    assert.throws(() => normalizeTeamServerUrl("javascript:alert(1)"));
    assert.throws(() => normalizeTeamServerUrl("ftp://team.example.com/messages"));
    assert.throws(() => normalizeTeamServerUrl("not a url"));
  });
});

describe("validateAppId", () => {
  it("defaults to land.naia.team when unset", () => {
    assert.equal(validateAppId(), "land.naia.team");
    assert.equal(validateAppId(""), "land.naia.team");
    assert.equal(validateAppId("  "), "land.naia.team");
  });

  it("accepts valid reverse-DNS identifiers", () => {
    assert.equal(validateAppId("com.example.team"), "com.example.team");
    assert.equal(validateAppId("io.acme.naia_team.app"), "io.acme.naia_team.app");
  });

  it("rejects invalid reverse-DNS identifiers", () => {
    assert.throws(() => validateAppId("invalid"));
    assert.throws(() => validateAppId("com.onlytwo"));
    assert.throws(() => validateAppId("Com.Example.Team"));
    assert.throws(() => validateAppId("123.example.team"));
    assert.throws(() => validateAppId("com.example.team-app"));
  });
});

describe("buildCapacitorConfig", () => {
  it("builds default Capacitor config with HTTPS and push options", () => {
    const cfg = buildCapacitorConfig({});
    assert.deepEqual(cfg, {
      appId: "land.naia.team",
      appName: "NAIA Team",
      webDir: "www",
      server: {
        url: "https://www.naia.land/messages",
        cleartext: false,
        allowNavigation: ["www.naia.land"],
      },
      android: {
        allowMixedContent: false,
      },
      plugins: {
        PushNotifications: {
          presentationOptions: ["badge", "sound", "alert"],
        },
      },
    });
  });

  it("injects custom tenant env values accurately", () => {
    const cfg = buildCapacitorConfig({
      NAIA_TEAM_APP_URL: "https://chat.acme.example/",
      NAIA_TEAM_APP_NAME: "Acme Chat",
      NAIA_TEAM_APP_ID: "com.acme.chat",
    });
    assert.equal(cfg.appId, "com.acme.chat");
    assert.equal(cfg.appName, "Acme Chat");
    assert.equal(cfg.server.url, "https://chat.acme.example/messages");
    assert.equal(cfg.server.cleartext, false);
    assert.deepEqual(cfg.server.allowNavigation, ["chat.acme.example"]);
  });

  it("enables cleartext only for local http servers", () => {
    const cfg = buildCapacitorConfig({
      NAIA_TEAM_APP_URL: "http://localhost:3142",
    });
    assert.equal(cfg.server.url, "http://localhost:3142/messages");
    assert.equal(cfg.server.cleartext, true);
    assert.deepEqual(cfg.server.allowNavigation, ["localhost:3142"]);
  });
});

describe("resolveDeepLinkTarget", () => {
  const base = "https://chat.acme.example/messages";

  it("allows same-host /messages and /team paths", () => {
    assert.equal(
      resolveDeepLinkTarget(base, "https://chat.acme.example/messages/general"),
      "https://chat.acme.example/messages/general",
    );
    assert.equal(
      resolveDeepLinkTarget(base, "https://chat.acme.example/team/acme/channels"),
      "https://chat.acme.example/team/acme/channels",
    );
  });

  it("blocks external hosts, javascript:, and disallowed paths", () => {
    assert.equal(
      resolveDeepLinkTarget(base, "https://evil.example/messages/general"),
      null,
    );
    assert.equal(resolveDeepLinkTarget(base, "javascript:alert(1)"), null);
    assert.equal(
      resolveDeepLinkTarget(base, "https://chat.acme.example/admin/secret"),
      null,
    );
    assert.equal(resolveDeepLinkTarget(base, "not-a-valid-url"), null);
  });
});

describe("Android workflow & multi-tenant hygiene", () => {
  const workflowPath = path.join(
    repoRoot,
    ".github",
    "workflows",
    "team-mobile-android.yml",
  );

  it("defines required workflow_dispatch inputs and APK upload", () => {
    assert.equal(existsSync(workflowPath), true, "workflow file must exist");
    const yml = readFileSync(workflowPath, "utf8");
    assert.match(yml, /workflow_dispatch:/);
    assert.match(yml, /\bapp_url:/);
    assert.match(yml, /\bapp_name:/);
    assert.match(yml, /\bapp_id:/);
    assert.match(yml, /NAIA_TEAM_APP_URL/);
    assert.match(yml, /NAIA_TEAM_APP_NAME/);
    assert.match(yml, /NAIA_TEAM_APP_ID/);
    assert.match(yml, /assembleDebug/);
    assert.match(yml, /actions\/upload-artifact@v4/);
  });

  it("contains no hardcoded tenant company or domain names", () => {
    const filesToCheck = [
      workflowPath,
      path.join(pkgRoot, "src", "config.ts"),
      path.join(pkgRoot, "capacitor.config.ts"),
      path.join(pkgRoot, "scripts", "generate-capacitor-config.mjs"),
      path.join(pkgRoot, "www", "index.html"),
    ];
    for (const file of filesToCheck) {
      assert.equal(existsSync(file), true, `expected file ${file} to exist`);
      const content = readFileSync(file, "utf8");
      assert.doesNotMatch(
        content,
        /nextain|ax\.nextain\.io/i,
        `hardcoded tenant reference found in ${file}`,
      );
    }
  });
});
