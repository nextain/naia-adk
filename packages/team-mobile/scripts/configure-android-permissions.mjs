#!/usr/bin/env node
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REQUIRED_PERMISSIONS = [
  "android.permission.RECORD_AUDIO",
  "android.permission.MODIFY_AUDIO_SETTINGS",
  "android.permission.POST_NOTIFICATIONS",
];

const MIC_BRIDGE_MARKER = "NAIA_TEAM_MIC_BRIDGE";
const BACK_HANDLER_MARKER = "NAIA_TEAM_BACK_HANDLER";
const DOWNLOAD_LISTENER_MARKER = "NAIA_TEAM_DOWNLOAD_LISTENER";
const LAUNCHER_BG_COLOR = "#171E54";
const ICON_DENSITIES = [
  "mipmap-mdpi",
  "mipmap-hdpi",
  "mipmap-xhdpi",
  "mipmap-xxhdpi",
  "mipmap-xxxhdpi",
];
const ICON_FILES = [
  "ic_launcher.png",
  "ic_launcher_round.png",
  "ic_launcher_foreground.png",
];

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
  if (
    javaSrc.includes(MIC_BRIDGE_MARKER) &&
    javaSrc.includes(BACK_HANDLER_MARKER) &&
    javaSrc.includes(DOWNLOAD_LISTENER_MARKER)
  ) {
    return javaSrc;
  }

  const pkgMatch = javaSrc.match(/^\s*package\s+[A-Za-z0-9_.]+\s*;/m);
  if (!pkgMatch) {
    throw new Error("MainActivity.java is missing a package declaration");
  }
  const packageLine = pkgMatch[0].trim();

  return `${packageLine}

import android.Manifest;
import android.app.DownloadManager;
import android.content.Context;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Bundle;
import android.os.Environment;
import android.webkit.CookieManager;
import android.webkit.PermissionRequest;
import android.webkit.URLUtil;
import android.webkit.WebView;
import android.widget.Toast;
import androidx.activity.OnBackPressedCallback;
import androidx.annotation.NonNull;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebChromeClient;

// ${MIC_BRIDGE_MARKER}
// ${BACK_HANDLER_MARKER}
// ${DOWNLOAD_LISTENER_MARKER}
public class MainActivity extends BridgeActivity {
    private static final int AUDIO_PERMISSION_REQUEST_CODE = 1001;
    private static final long BACK_EXIT_INTERVAL_MS = 2000L;
    private PermissionRequest pendingPermissionRequest;
    private long lastBackPressedAt = 0L;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (bridge != null && bridge.getWebView() != null && bridge.getWebView().canGoBack()) {
                    bridge.getWebView().goBack();
                    return;
                }
                long now = System.currentTimeMillis();
                if (now - lastBackPressedAt <= BACK_EXIT_INTERVAL_MS) {
                    finish();
                } else {
                    lastBackPressedAt = now;
                    Toast.makeText(
                        MainActivity.this,
                        "한 번 더 누르면 종료됩니다",
                        Toast.LENGTH_SHORT
                    ).show();
                }
            }
        });
        if (getBridge() != null && getBridge().getWebView() != null) {
            getBridge().getWebView().setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) -> {
                if (url == null || (!url.startsWith("http://") && !url.startsWith("https://"))) {
                    return;
                }
                try {
                    DownloadManager.Request request = new DownloadManager.Request(Uri.parse(url));
                    String cookies = CookieManager.getInstance().getCookie(url);
                    if (cookies != null && !cookies.isEmpty()) {
                        request.addRequestHeader("Cookie", cookies);
                    }
                    if (userAgent != null && !userAgent.isEmpty()) {
                        request.addRequestHeader("User-Agent", userAgent);
                    }
                    String fileName = URLUtil.guessFileName(url, contentDisposition, mimeType);
                    request.setMimeType(mimeType);
                    request.setTitle(fileName);
                    request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                    request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName);
                    DownloadManager downloadManager = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
                    if (downloadManager != null) {
                        downloadManager.enqueue(request);
                        Toast.makeText(
                            MainActivity.this,
                            "다운로드를 시작합니다: " + fileName,
                            Toast.LENGTH_SHORT
                        ).show();
                    }
                } catch (Exception e) {
                    Toast.makeText(
                        MainActivity.this,
                        "파일 다운로드에 실패했습니다",
                        Toast.LENGTH_SHORT
                    ).show();
                }
            });
        }
    }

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

/**
 * Copies pre-rendered Android mipmap launcher icons into the Capacitor Android
 * project and sets ic_launcher_background.xml to #171E54.
 *
 * @param {string} androidDir
 * @param {string} assetsAndroidDir
 * @returns {number} Number of PNG files copied.
 */
export function applyAndroidIcons(androidDir, assetsAndroidDir) {
  const resDir = path.join(path.resolve(androidDir), "app", "src", "main", "res");
  let copiedCount = 0;

  for (const density of ICON_DENSITIES) {
    const srcDensityDir = path.join(assetsAndroidDir, density);
    const dstDensityDir = path.join(resDir, density);
    mkdirSync(dstDensityDir, { recursive: true });

    for (const file of ICON_FILES) {
      const srcFile = path.join(srcDensityDir, file);
      if (!existsSync(srcFile)) {
        throw new Error(`Missing Android icon asset: ${srcFile}`);
      }
      copyFileSync(srcFile, path.join(dstDensityDir, file));
      copiedCount += 1;
    }
  }

  const valuesDir = path.join(resDir, "values");
  mkdirSync(valuesDir, { recursive: true });
  const bgXmlPath = path.join(valuesDir, "ic_launcher_background.xml");
  const bgXml = `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <color name="ic_launcher_background">${LAUNCHER_BG_COLOR}</color>
</resources>
`;
  writeFileSync(bgXmlPath, bgXml, "utf8");

  return copiedCount;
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

  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const candidateAssetDirs = [
    process.argv[3] ? path.resolve(process.argv[3]) : null,
    path.join(scriptDir, "assets", "android"),
    path.resolve(scriptDir, "..", "assets", "android"),
  ].filter(Boolean);

  const assetsAndroidDir = candidateAssetDirs.find((dir) => existsSync(dir));
  if (assetsAndroidDir) {
    applyAndroidIcons(resolvedAndroidDir, assetsAndroidDir);
  }
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main();
}
