#!/usr/bin/env node
/**
 * Bridge Workspace naia-adk Harness Kit (Pure Node ESM, zero external dependencies).
 *
 * Provides:
 * - Reverse tool contract metadata (`bridge-reverse-tools/v1`)
 * - Strict relative POSIX OPFS path normalization (`normalizeOpfsPath`)
 * - Fail-closed reverse tool call validator (`validateBridgeReverseToolCall`)
 * - Risk-tier classifier aligned with naia-bridge approval.ts (`classifyBridgeToolRisk`)
 * - Deterministic canonical JSON SHA-256 digest (`computeBridgeApprovalDigest`)
 * - Symlink-safe Bridge Workspace bootstrapper (`initBridgeWorkspace`)
 * - CLI entrypoint: init | validate | spec
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const BRIDGE_REVERSE_TOOLS_SCHEMA = "bridge-reverse-tools/v1";
export const BRIDGE_WORKSPACE_SCHEMA = "bridge-workspace/v1";
export const MAX_BRIDGE_BYTES = 10 * 1024 * 1024; // 10 MiB
export const MAX_OPFS_PATH_LENGTH = 512;
export const MAX_BRIDGE_AGENTS_MD_BYTES = 2048;

const VALID_ENCODINGS = new Set(["utf8", "base64"]);
const VALID_DEPLOY_TARGETS = new Set(["preview", "production"]);
const VALID_CHAT_RUNTIMES = new Set(["all", "opfs", "bridge"]);
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const UNICODE_BIDI_FORMAT_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/;
const PERCENT_ENCODED_TRAVERSAL_RE = /%(?:2e|2f|5c)/i;
const SESSION_ID_RE = /^[A-Za-z0-9._:-]+$/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;

export const BRIDGE_TOOL_SPECS = Object.freeze({
  opfs_list: Object.freeze({
    name: "opfs_list",
    mcpName: "mcp__naia__opfs_list",
    cliCommand: "naia-bridge opfs list",
    description: "List files and directories inside the browser shell OPFS workspace.",
    defaultRiskTier: "none",
  }),
  opfs_read: Object.freeze({
    name: "opfs_read",
    mcpName: "mcp__naia__opfs_read",
    cliCommand: "naia-bridge opfs read",
    description: "Read a file from the browser shell OPFS workspace.",
    defaultRiskTier: "none",
  }),
  opfs_stat: Object.freeze({
    name: "opfs_stat",
    mcpName: "mcp__naia__opfs_stat",
    cliCommand: "naia-bridge opfs stat",
    description: "Inspect metadata for a file or directory in the browser shell OPFS workspace.",
    defaultRiskTier: "none",
  }),
  opfs_preview_status: Object.freeze({
    name: "opfs_preview_status",
    mcpName: "mcp__naia__opfs_preview_status",
    cliCommand: "naia-bridge opfs preview status",
    description: "Check the current browser shell live preview status and URL.",
    defaultRiskTier: "none",
  }),
  opfs_write: Object.freeze({
    name: "opfs_write",
    mcpName: "mcp__naia__opfs_write",
    cliCommand: "naia-bridge opfs write",
    description: "Write or overwrite a single file in the browser shell OPFS workspace.",
    defaultRiskTier: "standard",
  }),
  opfs_push: Object.freeze({
    name: "opfs_push",
    mcpName: "mcp__naia__opfs_push",
    cliCommand: "naia-bridge opfs push",
    description: "Sync local workspace files into the browser shell OPFS workspace.",
    defaultRiskTier: "standard",
  }),
  opfs_pull: Object.freeze({
    name: "opfs_pull",
    mcpName: "mcp__naia__opfs_pull",
    cliCommand: "naia-bridge opfs pull",
    description: "Sync browser shell OPFS files into the local workspace.",
    defaultRiskTier: "standard",
  }),
  opfs_preview: Object.freeze({
    name: "opfs_preview",
    mcpName: "mcp__naia__opfs_preview",
    cliCommand: "naia-bridge opfs preview",
    description: "Start or refresh the browser shell live preview for an OPFS directory.",
    defaultRiskTier: "standard",
  }),
  opfs_delete: Object.freeze({
    name: "opfs_delete",
    mcpName: "mcp__naia__opfs_delete",
    cliCommand: "naia-bridge opfs delete",
    description: "Delete a file or directory from the browser shell OPFS workspace.",
    defaultRiskTier: "destructive",
  }),
  web_deploy: Object.freeze({
    name: "web_deploy",
    mcpName: "mcp__naia__web_deploy",
    cliCommand: "naia-bridge web deploy",
    description: "Deploy an OPFS web bundle to preview or production.",
    defaultRiskTier: "destructive",
  }),
  chat_history_read: Object.freeze({
    name: "chat_history_read",
    mcpName: "mcp__naia__chat_history_read",
    cliCommand: "naia-bridge chat history",
    description: "Read prior OPFS and Bridge chat conversation history for context handoff.",
    defaultRiskTier: "none",
  }),
});

/**
 * Strictly validates and normalizes a relative POSIX OPFS path.
 *
 * Rejects:
 * - non-strings
 * - empty string / "." unless opts.allowRoot === true
 * - leading "/"
 * - Windows drive letters (e.g. "C:")
 * - backslashes ("\\")
 * - ".." traversal segments
 * - NUL bytes and ASCII control characters (0x00-0x1F, 0x7F)
 * - length > 512 characters
 *
 * @param {string} rawPath
 * @param {{ allowRoot?: boolean }} [opts]
 * @returns {string}
 */
export function normalizeOpfsPath(rawPath, opts = {}) {
  const { allowRoot = false } = opts;
  if (typeof rawPath !== "string") {
    throw new TypeError("OPFS path must be a string");
  }
  if (rawPath.length > MAX_OPFS_PATH_LENGTH) {
    throw new RangeError(`OPFS path exceeds maximum length (${MAX_OPFS_PATH_LENGTH})`);
  }
  if (CONTROL_CHAR_RE.test(rawPath)) {
    throw new Error("OPFS path must not contain NUL or control characters");
  }
  if (UNICODE_BIDI_FORMAT_RE.test(rawPath)) {
    throw new Error("OPFS path must not contain Unicode BiDi or format control characters");
  }
  if (PERCENT_ENCODED_TRAVERSAL_RE.test(rawPath)) {
    throw new Error("OPFS path must not contain percent-encoded traversal or separator sequences");
  }
  if (rawPath.includes("\\")) {
    throw new Error("OPFS path must use POSIX forward slashes and not contain backslashes");
  }
  if (WINDOWS_DRIVE_RE.test(rawPath)) {
    throw new Error("OPFS path must not contain a Windows drive prefix");
  }
  if (rawPath.startsWith("/")) {
    throw new Error("OPFS path must be relative (leading '/' is forbidden)");
  }

  if (rawPath === "" || rawPath === ".") {
    if (allowRoot) {
      return "";
    }
    throw new Error("OPFS path must not be empty");
  }

  const rawSegments = rawPath.split("/");
  const cleanSegments = [];
  for (const segment of rawSegments) {
    if (segment === "..") {
      throw new Error("OPFS path must not contain '..' traversal segments");
    }
    if (segment === "" || segment === ".") {
      continue;
    }
    cleanSegments.push(segment);
  }

  if (cleanSegments.length === 0) {
    if (allowRoot) {
      return "";
    }
    throw new Error("OPFS path must not resolve to empty root");
  }

  const normalized = cleanSegments.join("/");
  if (normalized.length > MAX_OPFS_PATH_LENGTH) {
    throw new RangeError(`OPFS path exceeds maximum length (${MAX_OPFS_PATH_LENGTH})`);
  }
  return normalized;
}

/**
 * Classifies risk tier and allowed approval scopes for a reverse tool call.
 * Aligned with naia-bridge approval.ts. Fails closed to destructive for unknown tools.
 *
 * @param {string} tool
 * @param {Record<string, unknown>} [params]
 * @returns {{ riskTier: "none" | "standard" | "destructive", requiresApproval: boolean, allowedScopes: ("once" | "session_exact")[] }}
 */
export function classifyBridgeToolRisk(tool, params = {}) {
  const safeParams = params && typeof params === "object" && !Array.isArray(params) ? params : {};

  switch (tool) {
    case "opfs_list":
    case "opfs_read":
    case "opfs_stat":
    case "opfs_preview_status":
    case "chat_history_read":
      return { riskTier: "none", requiresApproval: false, allowedScopes: [] };

    case "opfs_write":
    case "opfs_pull":
    case "opfs_preview":
      return { riskTier: "standard", requiresApproval: true, allowedScopes: ["once", "session_exact"] };

    case "opfs_push":
      if (safeParams.dryRun === true) {
        return { riskTier: "none", requiresApproval: false, allowedScopes: [] };
      }
      if (safeParams.deleteExtraneous === true) {
        return { riskTier: "destructive", requiresApproval: true, allowedScopes: ["once"] };
      }
      return { riskTier: "standard", requiresApproval: true, allowedScopes: ["once", "session_exact"] };

    case "opfs_delete":
      return { riskTier: "destructive", requiresApproval: true, allowedScopes: ["once"] };

    case "web_deploy":
      if (safeParams.dryRun === true) {
        return { riskTier: "none", requiresApproval: false, allowedScopes: [] };
      }
      if (safeParams.target === "production") {
        return { riskTier: "destructive", requiresApproval: true, allowedScopes: ["once"] };
      }
      return { riskTier: "standard", requiresApproval: true, allowedScopes: ["once", "session_exact"] };

    default:
      // Fail closed for unknown tools.
      return { riskTier: "destructive", requiresApproval: true, allowedScopes: ["once"] };
  }
}

/**
 * Recursively canonicalizes a JSON-compatible value with lexicographically sorted object keys.
 *
 * @param {unknown} value
 * @returns {string}
 */
function canonicalizeJson(value, seen = new Set()) {
  if (value === undefined) {
    return "undefined";
  }
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (seen.has(value)) {
    throw new TypeError("Circular reference in approval digest payload");
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items = value.map((item) => (item === undefined ? "undefined" : canonicalizeJson(item, seen)));
      return `[${items.join(",")}]`;
    }
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort();
    const pairs = keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(value[k], seen)}`);
    return `{${pairs.join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

/**
 * Computes a deterministic canonical JSON SHA-256 hex digest binding approval to tool + params.
 *
 * @param {string} tool
 * @param {Record<string, unknown>} [params]
 * @returns {string}
 */
export function computeBridgeApprovalDigest(tool, params = {}) {
  const payload = canonicalizeJson({ tool, params });
  return crypto.createHash("sha256").update(payload, "utf8").digest("hex");
}

function fail(code, message) {
  return { ok: false, code, message };
}

function checkAllowedKeys(params, allowedKeys) {
  for (const key of Object.keys(params)) {
    if (!allowedKeys.has(key)) {
      return fail("UNKNOWN_PARAM", `Unexpected parameter '${key}'`);
    }
  }
  return null;
}

function validateBooleanField(params, key) {
  if (params[key] !== undefined && typeof params[key] !== "boolean") {
    return fail("INVALID_TYPE", `Parameter '${key}' must be a boolean`);
  }
  return null;
}

function validateMaxBytesField(params) {
  if (params.maxBytes === undefined) {
    return null;
  }
  if (!Number.isInteger(params.maxBytes) || params.maxBytes < 1 || params.maxBytes > MAX_BRIDGE_BYTES) {
    return fail(
      "INVALID_SIZE_CAP",
      `Parameter 'maxBytes' must be an integer between 1 and ${MAX_BRIDGE_BYTES}`
    );
  }
  return null;
}

function validateEncodingField(params) {
  if (params.encoding === undefined) {
    return null;
  }
  if (typeof params.encoding !== "string" || !VALID_ENCODINGS.has(params.encoding)) {
    return fail("INVALID_ENCODING", "Parameter 'encoding' must be 'utf8' or 'base64'");
  }
  return null;
}

function validateExcludeField(params) {
  if (params.exclude === undefined) {
    return null;
  }
  if (!Array.isArray(params.exclude)) {
    return fail("INVALID_TYPE", "Parameter 'exclude' must be an array of strings");
  }
  for (const pattern of params.exclude) {
    if (
      typeof pattern !== "string" ||
      pattern.length === 0 ||
      pattern.length > 256 ||
      CONTROL_CHAR_RE.test(pattern)
    ) {
      return fail("INVALID_EXCLUDE", "Each 'exclude' entry must be a non-empty string (<= 256 chars, no control chars)");
    }
  }
  return null;
}

function validatePathField(params, key, { required, allowRoot }) {
  if (params[key] === undefined) {
    if (required) {
      return { error: fail("MISSING_PARAM", `Parameter '${key}' is required`) };
    }
    return { value: undefined };
  }
  try {
    return { value: normalizeOpfsPath(params[key], { allowRoot }) };
  } catch (err) {
    return { error: fail("INVALID_PATH", `Invalid '${key}': ${err.message}`) };
  }
}

function validateBoundedStringField(params, key, { minLength = 0, maxLength }) {
  if (params[key] === undefined) {
    return null;
  }
  if (typeof params[key] !== "string") {
    return fail("INVALID_TYPE", `Parameter '${key}' must be a string`);
  }
  if (params[key].length < minLength || params[key].length > maxLength) {
    return fail(
      "INVALID_LENGTH",
      `Parameter '${key}' length must be between ${minLength} and ${maxLength}`
    );
  }
  if (CONTROL_CHAR_RE.test(params[key])) {
    return fail("INVALID_CHAR", `Parameter '${key}' must not contain control characters`);
  }
  return null;
}

/**
 * Validates a reverse tool call fail-closed.
 *
 * @param {string} tool
 * @param {unknown} params
 * @returns {{ ok: true, tool: string, normalizedParams: Record<string, unknown>, risk: ReturnType<typeof classifyBridgeToolRisk>, digest: string } | { ok: false, code: string, message: string }}
 */
export function validateBridgeReverseToolCall(tool, params = {}) {
  if (typeof tool !== "string" || !Object.prototype.hasOwnProperty.call(BRIDGE_TOOL_SPECS, tool)) {
    return fail("UNKNOWN_TOOL", `Unknown bridge reverse tool: '${String(tool)}'`);
  }
  if (params === null || typeof params !== "object" || Array.isArray(params)) {
    return fail("INVALID_PARAMS", "Tool params must be a JSON object");
  }

  const normalized = { ...params };
  let err = null;

  switch (tool) {
    case "opfs_list": {
      err = checkAllowedKeys(params, new Set(["path", "recursive", "maxEntries"]));
      if (err) return err;
      const p = validatePathField(params, "path", { required: false, allowRoot: true });
      if (p.error) return p.error;
      if (p.value !== undefined) normalized.path = p.value;
      err = validateBooleanField(params, "recursive");
      if (err) return err;
      if (params.maxEntries !== undefined) {
        if (!Number.isInteger(params.maxEntries) || params.maxEntries < 1 || params.maxEntries > 10000) {
          return fail("INVALID_RANGE", "Parameter 'maxEntries' must be an integer between 1 and 10000");
        }
      }
      break;
    }

    case "opfs_read": {
      err = checkAllowedKeys(params, new Set(["path", "encoding", "maxBytes"]));
      if (err) return err;
      const p = validatePathField(params, "path", { required: true, allowRoot: false });
      if (p.error) return p.error;
      normalized.path = p.value;
      err = validateEncodingField(params) || validateMaxBytesField(params);
      if (err) return err;
      break;
    }

    case "opfs_stat": {
      err = checkAllowedKeys(params, new Set(["path"]));
      if (err) return err;
      const p = validatePathField(params, "path", { required: true, allowRoot: false });
      if (p.error) return p.error;
      normalized.path = p.value;
      break;
    }

    case "opfs_preview_status": {
      err = checkAllowedKeys(params, new Set(["previewId"]));
      if (err) return err;
      err = validateBoundedStringField(params, "previewId", { minLength: 1, maxLength: 128 });
      if (err) return err;
      break;
    }

    case "opfs_write": {
      err = checkAllowedKeys(params, new Set(["path", "content", "encoding", "createParents", "maxBytes"]));
      if (err) return err;
      const p = validatePathField(params, "path", { required: true, allowRoot: false });
      if (p.error) return p.error;
      normalized.path = p.value;
      if (typeof params.content !== "string") {
        return fail("MISSING_OR_INVALID_CONTENT", "Parameter 'content' must be a string");
      }
      err =
        validateEncodingField(params) ||
        validateBooleanField(params, "createParents") ||
        validateMaxBytesField(params);
      if (err) return err;
      const encoding = params.encoding ?? "utf8";
      const byteLength =
        encoding === "base64"
          ? Buffer.from(params.content, "base64").byteLength
          : Buffer.byteLength(params.content, "utf8");
      const cap = params.maxBytes ?? MAX_BRIDGE_BYTES;
      if (byteLength > cap) {
        return fail("PAYLOAD_TOO_LARGE", `Content byte length (${byteLength}) exceeds limit (${cap})`);
      }
      break;
    }

    case "opfs_push": {
      err = checkAllowedKeys(
        params,
        new Set(["sourcePath", "targetPath", "dryRun", "deleteExtraneous", "exclude", "maxBytes"])
      );
      if (err) return err;
      const src = validatePathField(params, "sourcePath", { required: false, allowRoot: true });
      if (src.error) return src.error;
      if (src.value !== undefined) normalized.sourcePath = src.value;
      const tgt = validatePathField(params, "targetPath", { required: false, allowRoot: true });
      if (tgt.error) return tgt.error;
      if (tgt.value !== undefined) normalized.targetPath = tgt.value;
      err =
        validateBooleanField(params, "dryRun") ||
        validateBooleanField(params, "deleteExtraneous") ||
        validateExcludeField(params) ||
        validateMaxBytesField(params);
      if (err) return err;
      break;
    }

    case "opfs_pull": {
      err = checkAllowedKeys(params, new Set(["sourcePath", "targetPath", "dryRun", "exclude", "maxBytes"]));
      if (err) return err;
      const src = validatePathField(params, "sourcePath", { required: false, allowRoot: true });
      if (src.error) return src.error;
      if (src.value !== undefined) normalized.sourcePath = src.value;
      const tgt = validatePathField(params, "targetPath", { required: false, allowRoot: true });
      if (tgt.error) return tgt.error;
      if (tgt.value !== undefined) normalized.targetPath = tgt.value;
      err =
        validateBooleanField(params, "dryRun") ||
        validateExcludeField(params) ||
        validateMaxBytesField(params);
      if (err) return err;
      break;
    }

    case "opfs_preview": {
      err = checkAllowedKeys(params, new Set(["rootPath", "entry"]));
      if (err) return err;
      const root = validatePathField(params, "rootPath", { required: false, allowRoot: true });
      if (root.error) return root.error;
      if (root.value !== undefined) normalized.rootPath = root.value;
      const entry = validatePathField(params, "entry", { required: false, allowRoot: false });
      if (entry.error) return entry.error;
      if (entry.value !== undefined) normalized.entry = entry.value;
      break;
    }

    case "opfs_delete": {
      err = checkAllowedKeys(params, new Set(["path", "recursive"]));
      if (err) return err;
      const p = validatePathField(params, "path", { required: true, allowRoot: false });
      if (p.error) return p.error;
      normalized.path = p.value;
      err = validateBooleanField(params, "recursive");
      if (err) return err;
      break;
    }

    case "web_deploy": {
      err = checkAllowedKeys(params, new Set(["sourcePath", "target", "dryRun", "project", "note"]));
      if (err) return err;
      const src = validatePathField(params, "sourcePath", { required: false, allowRoot: true });
      if (src.error) return src.error;
      if (src.value !== undefined) normalized.sourcePath = src.value;
      if (params.target !== undefined) {
        if (typeof params.target !== "string" || !VALID_DEPLOY_TARGETS.has(params.target)) {
          return fail("INVALID_TARGET", "Parameter 'target' must be 'preview' or 'production'");
        }
      }
      err =
        validateBooleanField(params, "dryRun") ||
        validateBoundedStringField(params, "project", { minLength: 1, maxLength: 128 }) ||
        validateBoundedStringField(params, "note", { minLength: 0, maxLength: 512 });
      if (err) return err;
      break;
    }

    case "chat_history_read": {
      err = checkAllowedKeys(params, new Set(["sessionId", "limit", "includeRuntime", "maxChars"]));
      if (err) return err;
      if (params.sessionId !== undefined) {
        if (typeof params.sessionId !== "string") {
          return fail("INVALID_TYPE", "Parameter 'sessionId' must be a string");
        }
        if (params.sessionId.length < 1 || params.sessionId.length > 128) {
          return fail("INVALID_LENGTH", "Parameter 'sessionId' length must be between 1 and 128");
        }
        if (!SESSION_ID_RE.test(params.sessionId)) {
          return fail("INVALID_SESSION_ID", "Parameter 'sessionId' must match /^[A-Za-z0-9._:-]+$/");
        }
      }
      if (params.limit !== undefined) {
        if (!Number.isInteger(params.limit) || params.limit < 1 || params.limit > 50) {
          return fail("INVALID_RANGE", "Parameter 'limit' must be an integer between 1 and 50");
        }
      }
      if (params.includeRuntime !== undefined) {
        if (typeof params.includeRuntime !== "string" || !VALID_CHAT_RUNTIMES.has(params.includeRuntime)) {
          return fail("INVALID_RUNTIME", "Parameter 'includeRuntime' must be 'all', 'opfs', or 'bridge'");
        }
      }
      if (params.maxChars !== undefined) {
        if (!Number.isInteger(params.maxChars) || params.maxChars < 256 || params.maxChars > 32000) {
          return fail("INVALID_RANGE", "Parameter 'maxChars' must be an integer between 256 and 32000");
        }
      }
      break;
    }
  }

  return {
    ok: true,
    tool,
    normalizedParams: normalized,
    risk: classifyBridgeToolRisk(tool, normalized),
    digest: computeBridgeApprovalDigest(tool, normalized),
  };
}

function assertAncestorsNotSymlink(targetPath) {
  const resolved = path.resolve(targetPath);
  const { root } = path.parse(resolved);
  const rel = resolved.slice(root.length);
  const parts = rel.split(path.sep).filter(Boolean);
  let cur = root;
  for (let i = 0; i < parts.length; i += 1) {
    cur = path.join(cur, parts[i]);
    let stat;
    try {
      stat = fs.lstatSync(cur);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        break;
      }
      throw err;
    }
    if (stat.isSymbolicLink()) {
      const isDarwinRootAlias =
        process.platform === "darwin" &&
        i === 0 &&
        (cur === "/var" || cur === "/tmp" || cur === "/etc");
      if (!isDarwinRootAlias) {
        throw new Error(`Refusing symlink ancestor path: ${cur}`);
      }
    } else if (i < parts.length - 1 && !stat.isDirectory()) {
      throw new Error(`Expected directory ancestor but found non-directory: ${cur}`);
    }
  }
}

function assertPathWithinRealRoot(realRoot, targetPath) {
  const realTarget = fs.realpathSync(targetPath);
  const prefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
  if (realTarget !== realRoot && !realTarget.startsWith(prefix)) {
    throw new Error(`Refusing path escaping workspace root: ${targetPath}`);
  }
  return realTarget;
}

function writeFileAtomicNoFollow(targetPath, content, realRoot) {
  const dir = path.dirname(targetPath);
  assertNotSymlink(dir, { expectDirectory: true });
  assertPathWithinRealRoot(realRoot, dir);
  assertNotSymlink(targetPath, { expectDirectory: false });

  const base = path.basename(targetPath);
  const tmpName = `.${base}.tmp-${process.pid}-${crypto.randomBytes(8).toString("hex")}`;
  const tmpPath = path.join(dir, tmpName);

  const openFlags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);

  let fd;
  try {
    fd = fs.openSync(tmpPath, openFlags, 0o600);
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;

    assertNotSymlink(targetPath, { expectDirectory: false });
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function assertNotSymlink(targetPath, { expectDirectory = false } = {}) {
  let stat;
  try {
    stat = fs.lstatSync(targetPath);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { exists: false, stat: null };
    }
    throw err;
  }

  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing symlink path: ${targetPath}`);
  }
  if (expectDirectory && !stat.isDirectory()) {
    throw new Error(`Expected directory but found non-directory: ${targetPath}`);
  }
  if (!expectDirectory && stat.isDirectory()) {
    throw new Error(`Expected file but found directory: ${targetPath}`);
  }
  return { exists: true, stat };
}

function buildBridgeWorkspaceJson() {
  return JSON.stringify(
    {
      schema: BRIDGE_WORKSPACE_SCHEMA,
      contractVersion: BRIDGE_REVERSE_TOOLS_SCHEMA,
      generatedAt: new Date().toISOString(),
      tools: Object.values(BRIDGE_TOOL_SPECS).map((spec) => ({
        name: spec.name,
        mcpName: spec.mcpName,
        cliCommand: spec.cliCommand,
        defaultRiskTier: spec.defaultRiskTier,
        description: spec.description,
      })),
    },
    null,
    2
  ) + "\n";
}

function buildBridgeSkillMarkdown() {
  return `---
name: bridge-opfs-deploy
description: Inspect browser shell OPFS files, run dry-run and real sync pushes, launch live preview, and deploy web bundles via naia-bridge MCP tools or CLI.
---

# Bridge OPFS & Web Deploy Workflow

Use this workflow when working inside a NAIA Bridge Workspace connected to a browser shell via \`naia-bridge\`.

## 1. Pull Chat Context & Inspect Browser OPFS State (Read-Only, Risk: \`none\`)

- **MCP**: \`mcp__naia__chat_history_read\`, \`mcp__naia__opfs_list\`, \`mcp__naia__opfs_stat\`, \`mcp__naia__opfs_read\`, \`mcp__naia__opfs_preview_status\`
- **CLI**:
  \`\`\`bash
  naia-bridge chat history --limit 20 --runtime all
  naia-bridge opfs list --path ""
  naia-bridge opfs stat --path index.html
  naia-bridge opfs read --path index.html
  naia-bridge opfs preview status
  \`\`\`

## 2. Preview Sync Plan with Dry-Run (Risk: \`none\`)

Always preview local-to-OPFS changes before mutating OPFS:

- **MCP**: \`mcp__naia__opfs_push\` with \`{ "sourcePath": "dist", "targetPath": "", "dryRun": true }\`
- **CLI**: \`naia-bridge opfs push --source dist --target "" --dry-run\`

## 3. Push Files to OPFS (Risk: \`standard\`, or \`destructive\` if \`deleteExtraneous: true\`)

- **MCP**: \`mcp__naia__opfs_push\` with \`{ "sourcePath": "dist", "targetPath": "" }\`
- **CLI**: \`naia-bridge opfs push --source dist --target ""\`
- Single-file edit: \`mcp__naia__opfs_write\` / \`naia-bridge opfs write --path index.html\`
- Avoid \`deleteExtraneous: true\` or \`opfs_delete\` unless explicitly requested; both require one-shot destructive approval (\`scope: "once"\`).

## 4. Launch Live Preview (Risk: \`standard\`)

- **MCP**: \`mcp__naia__opfs_preview\` with \`{ "rootPath": "", "entry": "index.html" }\`
- **CLI**: \`naia-bridge opfs preview --root "" --entry index.html\`

## 5. Web Deploy (Dry-Run -> Preview -> Production)

1. Dry-run (\`riskTier: "none"\`):
   - **MCP**: \`mcp__naia__web_deploy\` with \`{ "sourcePath": "", "target": "preview", "dryRun": true }\`
   - **CLI**: \`naia-bridge web deploy --source "" --target preview --dry-run\`
2. Preview deploy (\`riskTier: "standard"\`):
   - **MCP**: \`mcp__naia__web_deploy\` with \`{ "sourcePath": "", "target": "preview" }\`
   - **CLI**: \`naia-bridge web deploy --source "" --target preview\`
3. Production deploy (\`riskTier: "destructive"\`, \`scope: "once"\` only):
   - **MCP**: \`mcp__naia__web_deploy\` with \`{ "sourcePath": "", "target": "production" }\`
   - **CLI**: \`naia-bridge web deploy --source "" --target production\`
`;
}

function buildBridgeAgentsMarkdown() {
  const content = `# NAIA Bridge Workspace

This directory is a NAIA Bridge Workspace paired with a browser shell via \`naia-bridge\` (\`bridge-reverse-tools/v1\`).

## Workspace Metadata & Skill

- Tool contract summary: \`.agents/bridge-workspace.json\`
- OPFS sync & deploy workflow: \`.agents/skills/bridge-opfs-deploy/SKILL.md\`

## Reverse Tool Rules

1. **Relative POSIX OPFS paths only**: never pass leading \`/\`, backslashes, drive letters, \`..\` segments, percent-encoded traversal, or Unicode BiDi/format chars.
2. **Pull context & inspect first**: use \`chat_history_read\` (MCP \`mcp__naia__chat_history_read\` / CLI \`naia-bridge chat history\`) for prior OPFS/Bridge chat context, \`opfs_list\`/\`opfs_stat\`/\`opfs_read\` to inspect files, and \`dryRun: true\` on \`opfs_push\` or \`web_deploy\` before mutating state.
3. **Respect risk tiers**:
   - \`none\`: \`chat_history_read\`, \`opfs_list\`, \`opfs_read\`, \`opfs_stat\`, \`opfs_preview_status\`, and \`dryRun: true\` calls.
   - \`standard\` (\`once\` | \`session_exact\`): \`opfs_write\`, \`opfs_push\`, \`opfs_pull\`, \`opfs_preview\`, \`web_deploy\` (\`preview\`).
   - \`destructive\` (\`once\` only): \`opfs_delete\`, \`opfs_push\` (\`deleteExtraneous: true\`), \`web_deploy\` (\`production\`).
4. **Payload limit**: keep individual file reads/writes within 10 MiB (\`10,485,760\` bytes).
`;
  if (Buffer.byteLength(content, "utf8") > MAX_BRIDGE_AGENTS_MD_BYTES) {
    throw new Error(`Generated AGENTS.md exceeds ${MAX_BRIDGE_AGENTS_MD_BYTES} bytes`);
  }
  return content;
}

/**
 * Seeds Bridge Workspace ADK bootstrap files into workspaceDir.
 * Refuses symlink workspaceDir, symlink intermediate directories, and symlink target files.
 * Preserves an existing AGENTS.md unless opts.force === true.
 *
 * @param {string} workspaceDir
 * @param {{ force?: boolean }} [opts]
 * @returns {{ workspaceDir: string, created: string[], skipped: string[] }}
 */
export function initBridgeWorkspace(workspaceDir, opts = {}) {
  const { force = false } = opts;
  if (typeof workspaceDir !== "string" || workspaceDir.trim() === "") {
    throw new TypeError("workspaceDir must be a non-empty string");
  }

  const resolvedDir = path.resolve(workspaceDir);
  assertAncestorsNotSymlink(resolvedDir);
  const rootCheck = assertNotSymlink(resolvedDir, { expectDirectory: true });
  if (!rootCheck.exists) {
    fs.mkdirSync(resolvedDir, { recursive: true });
  }
  assertAncestorsNotSymlink(resolvedDir);
  assertNotSymlink(resolvedDir, { expectDirectory: true });
  const realRoot = fs.realpathSync(resolvedDir);

  const agentsDir = path.join(resolvedDir, ".agents");
  const skillsDir = path.join(agentsDir, "skills");
  const deploySkillDir = path.join(skillsDir, "bridge-opfs-deploy");

  assertNotSymlink(agentsDir, { expectDirectory: true });
  assertNotSymlink(skillsDir, { expectDirectory: true });
  assertNotSymlink(deploySkillDir, { expectDirectory: true });

  const workspaceJsonRel = ".agents/bridge-workspace.json";
  const skillMdRel = ".agents/skills/bridge-opfs-deploy/SKILL.md";
  const agentsMdRel = "AGENTS.md";

  const workspaceJsonPath = path.join(resolvedDir, workspaceJsonRel);
  const skillMdPath = path.join(resolvedDir, skillMdRel);
  const agentsMdPath = path.join(resolvedDir, agentsMdRel);

  // Refuse symlink target files before writing anything.
  assertNotSymlink(workspaceJsonPath, { expectDirectory: false });
  assertNotSymlink(skillMdPath, { expectDirectory: false });
  const agentsMdCheck = assertNotSymlink(agentsMdPath, { expectDirectory: false });

  fs.mkdirSync(deploySkillDir, { recursive: true });
  assertNotSymlink(agentsDir, { expectDirectory: true });
  assertNotSymlink(skillsDir, { expectDirectory: true });
  assertNotSymlink(deploySkillDir, { expectDirectory: true });
  assertPathWithinRealRoot(realRoot, agentsDir);
  assertPathWithinRealRoot(realRoot, skillsDir);
  assertPathWithinRealRoot(realRoot, deploySkillDir);

  const created = [];
  const skipped = [];

  writeFileAtomicNoFollow(workspaceJsonPath, buildBridgeWorkspaceJson(), realRoot);
  created.push(workspaceJsonRel);

  writeFileAtomicNoFollow(skillMdPath, buildBridgeSkillMarkdown(), realRoot);
  created.push(skillMdRel);

  if (agentsMdCheck.exists && !force) {
    skipped.push(agentsMdRel);
  } else {
    writeFileAtomicNoFollow(agentsMdPath, buildBridgeAgentsMarkdown(), realRoot);
    created.push(agentsMdRel);
  }

  return { workspaceDir: resolvedDir, created, skipped };
}

function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === "--force") {
      flags.force = true;
    } else if (token === "--workspace" || token === "--tool" || token === "--params") {
      const value = rest[i + 1];
      if (value === undefined) {
        throw new Error(`Missing value for ${token}`);
      }
      flags[token.slice(2)] = value;
      i += 1;
    } else if (token === "--help" || token === "-h") {
      flags.help = true;
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }
  return { command, flags };
}

function printUsage() {
  console.log(
    [
      "Usage:",
      "  node scripts/bridge/bridge-adk-kit.mjs init --workspace <dir> [--force]",
      "  node scripts/bridge/bridge-adk-kit.mjs validate --tool <name> --params <json>",
      "  node scripts/bridge/bridge-adk-kit.mjs spec",
    ].join("\n")
  );
}

function runCli(argv) {
  let parsed;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    console.error(JSON.stringify({ ok: false, code: "CLI_ARGS_ERROR", message: err.message }));
    process.exitCode = 2;
    return;
  }

  const { command, flags } = parsed;
  if (!command || flags.help || command === "--help" || command === "-h") {
    printUsage();
    return;
  }

  if (command === "spec") {
    console.log(
      JSON.stringify(
        {
          schema: BRIDGE_REVERSE_TOOLS_SCHEMA,
          workspaceSchema: BRIDGE_WORKSPACE_SCHEMA,
          maxBytes: MAX_BRIDGE_BYTES,
          maxPathLength: MAX_OPFS_PATH_LENGTH,
          tools: Object.values(BRIDGE_TOOL_SPECS),
        },
        null,
        2
      )
    );
    return;
  }

  if (command === "init") {
    if (!flags.workspace) {
      console.error(JSON.stringify({ ok: false, code: "MISSING_WORKSPACE", message: "--workspace <dir> is required" }));
      process.exitCode = 2;
      return;
    }
    try {
      const result = initBridgeWorkspace(flags.workspace, { force: Boolean(flags.force) });
      console.log(JSON.stringify({ ok: true, ...result }, null, 2));
    } catch (err) {
      console.error(JSON.stringify({ ok: false, code: "INIT_FAILED", message: err.message }));
      process.exitCode = 1;
    }
    return;
  }

  if (command === "validate") {
    if (!flags.tool) {
      console.error(JSON.stringify({ ok: false, code: "MISSING_TOOL", message: "--tool <name> is required" }));
      process.exitCode = 2;
      return;
    }
    let paramsObj = {};
    if (flags.params !== undefined) {
      try {
        paramsObj = JSON.parse(flags.params);
      } catch (err) {
        console.error(JSON.stringify({ ok: false, code: "INVALID_JSON", message: `Invalid --params JSON: ${err.message}` }));
        process.exitCode = 2;
        return;
      }
    }
    const result = validateBridgeReverseToolCall(flags.tool, paramsObj);
    if (!result.ok) {
      console.error(JSON.stringify(result, null, 2));
      process.exitCode = 1;
      return;
    }
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  console.error(JSON.stringify({ ok: false, code: "UNKNOWN_COMMAND", message: `Unknown command: ${command}` }));
  process.exitCode = 2;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  runCli(process.argv.slice(2));
}
