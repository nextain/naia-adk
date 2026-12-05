#!/usr/bin/env node
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REQUIRED_PERMISSIONS = [
  "android.permission.RECORD_AUDIO",
  "android.permission.MODIFY_AUDIO_SETTINGS",
  "android.permission.POST_NOTIFICATIONS",
];

const MIC_BRIDGE_MARKER = "NAIA_TEAM_MIC_BRIDGE";

/**
 * Idempotently inserts required Android audio and notification permissions
 * before the `<application` element in AndroidManifest.xml.
 *
 * @param {string} xml
 * @returns {string}
 */
export function patchAndroidManifest(xml) {
  const missing = REQUIRED_PERMISSIONS.filter(
    (perm) => !xml.includes(`android:name="${perm}"`),
  );
  if (missing.length === 0) {
    return xml;
  }

  const appIndex = xml.indexOf("<application");
  if (appIndex === -1) {
    throw new Error("AndroidManifest.xml does not contain <application>");
  }

  const lines = missing.map(
    (perm) => `    <uses-permission android:name="${perm}" />`,
  );
  const insertion = `${lines.join("\n")}\n\n    `;
  return `${xml.slice(0, appIndex)}${insertion}${xml.slice(appIndex)}`;
}

/**
 * Idempotently patches Capacitor's MainActivity.java to bridge WebView
 * RESOURCE_AUDIO_CAPTURE requests to Android's runtime RECORD_AUDIO permission.
 *
 * @param {string} javaSrc
 * @returns {string}
 */
export function patchMainActivityJava(javaSrc) {
  if (javaSrc.includes(MIC_BRIDGE_MARKER)) {
    return javaSrc;
  }

  const pkgMatch = javaSrc.match(/^\s*package\s+[A-Za-z0-9_.]+\s*;/m);
  if (!pkgMatch) {
    throw new Error("MainActivity.java is missing a package declaration");
  }
  const packageLine = pkgMatch[0].trim();

  return `${packageLine}

import android.Manifest;
import android.content.pm.PackageManager;
import android.webkit.PermissionRequest;
import android.webkit.WebView;
import androidx.annotation.NonNull;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebChromeClient;

// ${MIC_BRIDGE_MARKER}
public class MainActivity extends BridgeActivity {
    private static final int AUDIO_PERMISSION_REQUEST_CODE = 1001;
    private PermissionRequest pendingPermissionRequest;

    @Override
    public void onStart() {
        super.onStart();
        if (this.bridge == null) {
            return;
        }
        WebView webView = this.bridge.getWebView();
        if (webView == null) {
            return;
        }
        webView.setWebChromeClient(new BridgeWebChromeClient(this.bridge) {
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                boolean wantsAudio = false;
                for (String resource : request.getResources()) {
                    if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resource)) {
                        wantsAudio = true;
                        break;
                    }
                }
                if (!wantsAudio) {
                    super.onPermissionRequest(request);
                    return;
                }
                if (ContextCompat.checkSelfPermission(
                        MainActivity.this,
                        Manifest.permission.RECORD_AUDIO
                    ) == PackageManager.PERMISSION_GRANTED) {
                    request.grant(request.getResources());
                    return;
                }
                if (pendingPermissionRequest != null) {
                    pendingPermissionRequest.deny();
                }
                pendingPermissionRequest = request;
                ActivityCompat.requestPermissions(
                    MainActivity.this,
                    new String[] { Manifest.permission.RECORD_AUDIO },
                    AUDIO_PERMISSION_REQUEST_CODE
                );
            }
        });
    }

    @Override
    public void onRequestPermissionsResult(
        int requestCode,
        @NonNull String[] permissions,
        @NonNull int[] grantResults
    ) {
        if (requestCode == AUDIO_PERMISSION_REQUEST_CODE) {
            PermissionRequest pending = pendingPermissionRequest;
            pendingPermissionRequest = null;
            if (pending != null) {
                if (grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
                    pending.grant(pending.getResources());
                } else {
                    pending.deny();
                }
            }
            return;
        }
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
    }
}
`;
}

function findMainActivityJava(dir) {
  for (const entry of readdirSync(dir)) {
    const fullPath = path.join(dir, entry);
    const st = statSync(fullPath);
    if (st.isDirectory()) {
      const found = findMainActivityJava(fullPath);
      if (found) {
        return found;
      }
    } else if (entry === "MainActivity.java") {
      return fullPath;
    }
  }
  return null;
}

function main() {
  const androidDir = process.argv[2];
  if (!androidDir) {
    console.error("Usage: node configure-android-permissions.mjs <androidDir>");
    process.exit(1);
  }

  const resolvedAndroidDir = path.resolve(androidDir);
  const manifestPath = path.join(
    resolvedAndroidDir,
    "app",
    "src",
    "main",
    "AndroidManifest.xml",
  );
  const javaRoot = path.join(resolvedAndroidDir, "app", "src", "main", "java");

  const manifestSrc = readFileSync(manifestPath, "utf8");
  const patchedManifest = patchAndroidManifest(manifestSrc);
  writeFileSync(manifestPath, patchedManifest, "utf8");

  const mainActivityPath = findMainActivityJava(javaRoot);
  if (!mainActivityPath) {
    throw new Error(`MainActivity.java not found under ${javaRoot}`);
  }
  const activitySrc = readFileSync(mainActivityPath, "utf8");
  const patchedActivity = patchMainActivityJava(activitySrc);
  writeFileSync(mainActivityPath, patchedActivity, "utf8");
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main();
}
