import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  readFileSync,
  existsSync,
  rmSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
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

  it("uses preinstalled ANDROID_HOME instead of deprecated setup-android@v3 and removes capacitor.config.ts in CI", () => {
    const yml = readFileSync(workflowPath, "utf8");
    assert.doesNotMatch(
      yml,
      /android-actions\/setup-android@v3/,
      "workflow must not use deprecated android-actions/setup-android@v3",
    );
    assert.match(
      yml,
      /\$\{ANDROID_HOME:-\$ANDROID_SDK_ROOT\}/,
      "workflow must verify preinstalled ANDROID_HOME / ANDROID_SDK_ROOT",
    );
    assert.match(
      yml,
      /rm -f capacitor\.config\.ts/,
      "workflow must remove capacitor.config.ts so Capacitor CLI loads capacitor.config.json without ts-node",
    );
  });

  it("builds Android APK in an isolated runner.temp staging directory without running npm install inside packages/team-mobile", () => {
    const yml = readFileSync(workflowPath, "utf8");
    assert.match(
      yml,
      /\$\{\{\s*runner\.temp\s*\}\}\/team-mobile-stage/,
      "workflow must stage Capacitor build under ${{ runner.temp }}/team-mobile-stage",
    );
    assert.match(
      yml,
      /working-directory:\s*\$\{\{\s*runner\.temp\s*\}\}\/team-mobile-stage\b[\s\S]*?npm install[^\n]*@capacitor\/core\s+@capacitor\/cli\s+@capacitor\/android[\s\S]*?npx\s+cap\s+add\s+android[\s\S]*?npx\s+cap\s+sync\s+android/,
      "workflow must run npm install, npx cap add android, and npx cap sync android inside ${{ runner.temp }}/team-mobile-stage",
    );
    assert.match(
      yml,
      /working-directory:\s*\$\{\{\s*runner\.temp\s*\}\}\/team-mobile-stage\/android\b[\s\S]*?\.\/gradlew\s+assembleDebug/,
      "workflow must run ./gradlew assembleDebug inside ${{ runner.temp }}/team-mobile-stage/android",
    );
    assert.match(
      yml,
      /path:\s*\$\{\{\s*runner\.temp\s*\}\}\/team-mobile-stage\/android\/app\/build\/outputs\/apk\/debug\/\*\.apk/,
      "workflow must upload APK from ${{ runner.temp }}/team-mobile-stage/android/app/build/outputs/apk/debug/*.apk",
    );
    assert.doesNotMatch(
      yml,
      /working-directory:\s*packages\/team-mobile\b(?:(?!\n\s*-\s+name:)[\s\S])*?\bnpm\s+install\b/,
      "workflow must not run npm install inside working-directory: packages/team-mobile",
    );
  });

  it("copies and runs configure-android-permissions.mjs between cap add android and cap sync android", () => {
    const yml = readFileSync(workflowPath, "utf8");
    assert.match(
      yml,
      /cp\s+packages\/team-mobile\/scripts\/configure-android-permissions\.mjs\s+"\$STAGE_DIR\/"/,
      "workflow must copy configure-android-permissions.mjs into $STAGE_DIR",
    );
    assert.match(
      yml,
      /packages\/team-mobile\/assets\/android/,
      "workflow must copy packages/team-mobile/assets/android into staging directory",
    );
    assert.match(
      yml,
      /npx\s+cap\s+add\s+android[\s\S]*?node\s+configure-android-permissions\.mjs\s+android[\s\S]*?npx\s+cap\s+sync\s+android/,
      "workflow must run node configure-android-permissions.mjs android after npx cap add android and before npx cap sync android",
    );
  });

  it("generates both capacitor.config.json and www/app-config.json with valid appId and server.url", () => {
    const scriptPath = path.join(pkgRoot, "scripts", "generate-capacitor-config.mjs");
    const capConfigPath = path.join(pkgRoot, "capacitor.config.json");
    const wwwConfigPath = path.join(pkgRoot, "www", "app-config.json");

    try {
      execFileSync(process.execPath, [scriptPath], {
        cwd: pkgRoot,
        env: {
          ...process.env,
          NAIA_TEAM_APP_URL: "https://chat.acme.example/",
          NAIA_TEAM_APP_NAME: "Acme Chat",
          NAIA_TEAM_APP_ID: "com.acme.chat",
        },
        stdio: "pipe",
      });

      assert.equal(existsSync(capConfigPath), true, "capacitor.config.json must be generated");
      assert.equal(existsSync(wwwConfigPath), true, "www/app-config.json must be generated");

      const capConfig = JSON.parse(readFileSync(capConfigPath, "utf8"));
      const wwwConfig = JSON.parse(readFileSync(wwwConfigPath, "utf8"));

      assert.equal(capConfig.appId, "com.acme.chat");
      assert.equal(capConfig.server?.url, "https://chat.acme.example/messages");
      assert.deepEqual(capConfig, wwwConfig);
    } finally {
      rmSync(capConfigPath, { force: true });
      rmSync(wwwConfigPath, { force: true });
    }
  });

  it("contains no hardcoded tenant company or domain names", () => {
    const filesToCheck = [
      workflowPath,
      path.join(pkgRoot, "src", "config.ts"),
      path.join(pkgRoot, "capacitor.config.ts"),
      path.join(pkgRoot, "scripts", "generate-capacitor-config.mjs"),
      path.join(pkgRoot, "scripts", "configure-android-permissions.mjs"),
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

describe("configure-android-permissions", () => {
  const sampleManifest = `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <uses-permission android:name="android.permission.INTERNET" />
    <application
        android:allowBackup="true"
        android:label="@string/app_name">
    </application>
</manifest>
`;

  const sampleMainActivity = `package land.naia.team;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {}
`;

  it("patchAndroidManifest inserts RECORD_AUDIO, MODIFY_AUDIO_SETTINGS, and POST_NOTIFICATIONS idempotently before <application", async () => {
    const { patchAndroidManifest } = await import(
      "../scripts/configure-android-permissions.mjs"
    );
    const once = patchAndroidManifest(sampleManifest);
    const appIdx = once.indexOf("<application");
    assert.ok(appIdx > 0, "<application tag must be present");

    for (const perm of [
      "android.permission.RECORD_AUDIO",
      "android.permission.MODIFY_AUDIO_SETTINGS",
      "android.permission.POST_NOTIFICATIONS",
    ]) {
      const matches = once.match(new RegExp(`android:name="${perm}"`, "g")) ?? [];
      assert.equal(matches.length, 1, `expected ${perm} once`);
      assert.ok(
        once.indexOf(perm) < appIdx,
        `expected ${perm} to appear before <application`,
      );
    }

    const twice = patchAndroidManifest(once);
    assert.equal(twice, once, "patchAndroidManifest must be idempotent");
  });

  it("patchMainActivityJava injects WebChromeClient audio permission bridge and OnBackPressedCallback idempotently while preserving package declaration", async () => {
    const { patchMainActivityJava } = await import(
      "../scripts/configure-android-permissions.mjs"
    );
    const once = patchMainActivityJava(sampleMainActivity);
    assert.match(once, /^package land\.naia\.team;/m);
    assert.match(once, /NAIA_TEAM_MIC_BRIDGE/);
    assert.match(once, /RESOURCE_AUDIO_CAPTURE/);
    assert.match(once, /ActivityCompat\.requestPermissions/);
    assert.match(once, /onRequestPermissionsResult/);
    assert.match(once, /BridgeWebChromeClient/);
    assert.match(once, /NAIA_TEAM_BACK_HANDLER/);
    assert.match(once, /OnBackPressedCallback/);
    assert.match(once, /canGoBack\(\)/);
    assert.match(once, /goBack\(\)/);
    assert.match(once, /2000/);
    assert.match(once, /lastBackPressedAt/);
    assert.match(once, /finish\(\)/);
    assert.match(once, /한 번 더 누르면 종료됩니다/);

    const twice = patchMainActivityJava(once);
    assert.equal(twice, once, "patchMainActivityJava must be idempotent");
  });

  it("patchMainActivityJava injects WebView DownloadListener with DownloadManager, CookieManager, scheme guard, and idempotency", async () => {
    const { patchMainActivityJava } = await import(
      "../scripts/configure-android-permissions.mjs"
    );
    const once = patchMainActivityJava(sampleMainActivity);

    // Marker & listener registration inside onCreate
    assert.match(once, /NAIA_TEAM_DOWNLOAD_LISTENER/);
    assert.match(once, /getBridge\(\)\.getWebView\(\)/);
    assert.match(once, /setDownloadListener\(/);

    // Required Android imports (each present exactly once)
    for (const imp of [
      "import android.app.DownloadManager;",
      "import android.content.Context;",
      "import android.net.Uri;",
      "import android.os.Environment;",
      "import android.webkit.CookieManager;",
      "import android.webkit.URLUtil;",
      "import android.widget.Toast;",
    ]) {
      const matches = once.match(new RegExp(imp.replaceAll(".", "\\."), "g")) ?? [];
      assert.equal(matches.length, 1, `expected ${imp} exactly once`);
    }

    // Scheme guard (http:// and https:// only)
    assert.match(once, /http:\/\//);
    assert.match(once, /https:\/\//);

    // DownloadManager, CookieManager, User-Agent, URLUtil, destination, notification, Toast & catch
    assert.match(once, /DownloadManager\.Request/);
    assert.match(once, /CookieManager\.getInstance\(\)\.getCookie/);
    assert.match(once, /addRequestHeader\("Cookie"/);
    assert.match(once, /addRequestHeader\("User-Agent"/);
    assert.match(once, /URLUtil\.guessFileName/);
    assert.match(once, /setMimeType\(mimeType\)/);
    assert.match(once, /setTitle\(fileName\)/);
    assert.match(once, /VISIBILITY_VISIBLE_NOTIFY_COMPLETED/);
    assert.match(once, /Environment\.DIRECTORY_DOWNLOADS/);
    assert.match(once, /enqueue\(request\)/);
    assert.match(once, /catch\s*\(\s*Exception\b/);

    // Preserves existing mic bridge and back handler
    assert.match(once, /BridgeWebChromeClient/);
    assert.match(once, /OnBackPressedCallback/);

    // Idempotent on second call (no duplicate imports or listener blocks)
    const twice = patchMainActivityJava(once);
    assert.equal(twice, once, "patchMainActivityJava must be idempotent");
    assert.equal(
      (twice.match(/setDownloadListener\(/g) ?? []).length,
      1,
      "setDownloadListener must appear only once after 2nd patch",
    );
  });

  it("applyAndroidIcons copies 15 mipmap PNGs across 5 densities and updates ic_launcher_background.xml to #171E54", async () => {
    const mod = await import("../scripts/configure-android-permissions.mjs");
    assert.equal(
      typeof mod.applyAndroidIcons,
      "function",
      "applyAndroidIcons must be exported",
    );
    const assetsAndroidDir = path.join(pkgRoot, "assets", "android");
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "naia-android-icons-"));
    try {
      const resDir = path.join(tmpDir, "app", "src", "main", "res");
      mkdirSync(path.join(resDir, "values"), { recursive: true });
      writeFileSync(
        path.join(resDir, "values", "ic_launcher_background.xml"),
        `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ic_launcher_background">#FFFFFF</color>\n</resources>\n`,
        "utf8",
      );

      const copied = mod.applyAndroidIcons(tmpDir, assetsAndroidDir);
      assert.equal(copied, 15, "must copy 5 densities x 3 PNG files = 15");

      const densities = [
        "mipmap-mdpi",
        "mipmap-hdpi",
        "mipmap-xhdpi",
        "mipmap-xxhdpi",
        "mipmap-xxxhdpi",
      ];
      const files = [
        "ic_launcher.png",
        "ic_launcher_round.png",
        "ic_launcher_foreground.png",
      ];
      for (const density of densities) {
        for (const file of files) {
          const target = path.join(resDir, density, file);
          assert.equal(existsSync(target), true, `expected ${density}/${file}`);
        }
      }

      const bgXml = readFileSync(
        path.join(resDir, "values", "ic_launcher_background.xml"),
        "utf8",
      );
      assert.match(bgXml, /#171E54/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("CLI patches AndroidManifest.xml and MainActivity.java in target android directory", () => {
    const scriptPath = path.join(
      pkgRoot,
      "scripts",
      "configure-android-permissions.mjs",
    );
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "naia-android-perm-"));
    try {
      const mainDir = path.join(tmpDir, "app", "src", "main");
      const javaDir = path.join(mainDir, "java", "land", "naia", "team");
      mkdirSync(javaDir, { recursive: true });
      const manifestPath = path.join(mainDir, "AndroidManifest.xml");
      const activityPath = path.join(javaDir, "MainActivity.java");
      writeFileSync(manifestPath, sampleManifest, "utf8");
      writeFileSync(activityPath, sampleMainActivity, "utf8");

      execFileSync(process.execPath, [scriptPath, tmpDir], { stdio: "pipe" });

      const patchedManifest = readFileSync(manifestPath, "utf8");
      const patchedActivity = readFileSync(activityPath, "utf8");
      assert.match(patchedManifest, /android\.permission\.RECORD_AUDIO/);
      assert.match(patchedManifest, /android\.permission\.MODIFY_AUDIO_SETTINGS/);
      assert.match(patchedManifest, /android\.permission\.POST_NOTIFICATIONS/);
      assert.match(patchedActivity, /NAIA_TEAM_MIC_BRIDGE/);
      assert.match(patchedActivity, /RESOURCE_AUDIO_CAPTURE/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("NAIA Team v3 icon assets", () => {
  const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  function inspectPng(filePath: string): { width: number; height: number; sha256: string; size: number } {
    const buf = readFileSync(filePath);
    assert.ok(buf.length >= 24, `PNG file too small: ${filePath}`);
    assert.equal(
      buf.subarray(0, 8).equals(PNG_SIGNATURE),
      true,
      `invalid PNG signature in ${filePath}`,
    );
    assert.equal(
      buf.subarray(12, 16).toString("ascii"),
      "IHDR",
      `missing IHDR chunk in ${filePath}`,
    );
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    const sha256 = createHash("sha256").update(buf).digest("hex");
    return { width, height, sha256, size: buf.length };
  }

  it("replaces master icon-1024 and PWA icon-192/512 with v3 valid PNGs of exact dimensions", () => {
    const checks = [
      {
        file: path.join(pkgRoot, "assets", "icon-1024.png"),
        width: 1024,
        height: 1024,
        oldSha256: "bddbfb08a34051b2fa99d946f577a4ec0b977a6fa0ad3943fe2a3f3c0b5bc5c0",
      },
      {
        file: path.join(repoRoot, "packages", "dashboard", "public", "icons", "icon-192.png"),
        width: 192,
        height: 192,
        oldSha256: "39b82d100e6adcb4399502eb36b024ab8495dbc027513c0fe38e040ff8850ac5",
      },
      {
        file: path.join(repoRoot, "packages", "dashboard", "public", "icons", "icon-512.png"),
        width: 512,
        height: 512,
        oldSha256: "edfecc5e61b3f2860336921b568d4d86513192394b29644a69c48761d03969c1",
      },
    ];

    for (const c of checks) {
      const info = inspectPng(c.file);
      assert.equal(info.width, c.width, `width mismatch for ${c.file}`);
      assert.equal(info.height, c.height, `height mismatch for ${c.file}`);
      assert.notEqual(
        info.sha256,
        c.oldSha256,
        `icon still matches legacy v2 hash: ${c.file}`,
      );
    }
  });

  it("regenerates all 15 Android mipmap PNGs as non-empty valid PNGs preserving exact density dimensions", () => {
    const expected: Record<string, { launcher: number; foreground: number; oldLauncher: string; oldRound: string; oldForeground: string }> = {
      "mipmap-mdpi": {
        launcher: 48,
        foreground: 108,
        oldLauncher: "5a8fc1da3e26cd9fbfb085f76c3e349d582867abd75183892c60f377636f4a8f",
        oldRound: "ea318d37e22375c2e79e1476ec6393bb657a3ef6822f606a8defa38885b824e8",
        oldForeground: "a07712e615a0a5cb8dc60c0ae59a032f27e869033b4e286eb697a92caab9a779",
      },
      "mipmap-hdpi": {
        launcher: 72,
        foreground: 162,
        oldLauncher: "181008faeeff469c610f2753aa379188e85e49c29bf8f37caea9f0e6dc15d2b6",
        oldRound: "4beaf22313e9d18f6b02ad5e8f24ad627f5273c230c5c5fc1aa2314de93e3e56",
        oldForeground: "97c063e6f95b71ac8d2790b5dc8081d2846cc66de294667f34b208059d2298a5",
      },
      "mipmap-xhdpi": {
        launcher: 96,
        foreground: 216,
        oldLauncher: "e72e4d55e7e1ed364a9814cce41ffd2303dab31f7ee59df9088e88a7dd9283b1",
        oldRound: "729fb9a38d4991266de2b2e37ffb522b92fb46a827a61ea7c2030891a8ef9625",
        oldForeground: "883a5683a285c1a1c452189a4e7338a936f514ad1a7267b4182308ca011282c9",
      },
      "mipmap-xxhdpi": {
        launcher: 144,
        foreground: 324,
        oldLauncher: "f543653a332aece58c61e4a3233c3f98f68adebe76822c24086470458127cf37",
        oldRound: "35e7a979930d1955b24263af1f1214d54b5765afe700b7fdccf685de2d5cadc0",
        oldForeground: "3d1db6e8234ee18f4d1de6240e6ff7c083c8a7f272edd6ad3aa5205e4fc044b8",
      },
      "mipmap-xxxhdpi": {
        launcher: 192,
        foreground: 432,
        oldLauncher: "39b82d100e6adcb4399502eb36b024ab8495dbc027513c0fe38e040ff8850ac5",
        oldRound: "96a944f926bff49f72398905226ad506db928a48c67b07e2a84008782a3bfeaf",
        oldForeground: "1097ef344e8108f7f3610b941edfb17b22725f04a5df39452041e3b5747fdcad",
      },
    };

    const androidDir = path.join(pkgRoot, "assets", "android");
    for (const [density, spec] of Object.entries(expected)) {
      const files = [
        { name: "ic_launcher.png", dim: spec.launcher, oldSha: spec.oldLauncher },
        { name: "ic_launcher_round.png", dim: spec.launcher, oldSha: spec.oldRound },
        { name: "ic_launcher_foreground.png", dim: spec.foreground, oldSha: spec.oldForeground },
      ];
      for (const f of files) {
        const target = path.join(androidDir, density, f.name);
        const info = inspectPng(target);
        assert.ok(info.size > 0, `empty PNG: ${density}/${f.name}`);
        assert.equal(info.width, f.dim, `width mismatch for ${density}/${f.name}`);
        assert.equal(info.height, f.dim, `height mismatch for ${density}/${f.name}`);
        assert.notEqual(
          info.sha256,
          f.oldSha,
          `mipmap still matches legacy v2 hash: ${density}/${f.name}`,
        );
      }
    }
  });
});
