import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  BRIDGE_REVERSE_TOOLS_SCHEMA,
  BRIDGE_TOOL_SPECS,
  BRIDGE_WORKSPACE_SCHEMA,
  MAX_BRIDGE_AGENTS_MD_BYTES,
  MAX_BRIDGE_BYTES,
  classifyBridgeToolRisk,
  computeBridgeApprovalDigest,
  initBridgeWorkspace,
  normalizeOpfsPath,
  validateBridgeReverseToolCall,
} from "./bridge-adk-kit.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const SCHEMA_PATH = path.join(REPO_ROOT, "packages/artifacts-spec/schemas/bridge-reverse-tools.schema.json");
const CLI_PATH = path.join(__dirname, "bridge-adk-kit.mjs");

const EXPECTED_TOOLS = [
  "opfs_list",
  "opfs_read",
  "opfs_stat",
  "opfs_preview_status",
  "chat_history_read",
  "opfs_write",
  "opfs_push",
  "opfs_pull",
  "opfs_preview",
  "opfs_delete",
  "web_deploy",
];

function makeTempDir(prefix = "bridge-adk-kit-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("bridge-reverse-tools.schema.json", () => {
  it("parses cleanly as draft-2020-12 and declares all 11 tools and RPC envelopes", () => {
    const raw = fs.readFileSync(SCHEMA_PATH, "utf8");
    const schema = JSON.parse(raw);

    assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
    assert.equal(schema.$defs.schemaVersion.const, BRIDGE_REVERSE_TOOLS_SCHEMA);
    assert.equal(schema.$defs.reverseRpcRequest.properties.type.const, "bridge.reverse_rpc.request");
    assert.equal(schema.$defs.reverseRpcResponse.properties.type.const, "bridge.reverse_rpc.response");

    const enumTools = schema.$defs.toolName.enum;
    assert.deepEqual([...enumTools].sort(), [...EXPECTED_TOOLS].sort());

    const definedTools = Object.keys(schema.$defs.tools);
    assert.deepEqual([...definedTools].sort(), [...EXPECTED_TOOLS].sort());
    assert.deepEqual(Object.keys(BRIDGE_TOOL_SPECS).sort(), [...EXPECTED_TOOLS].sort());

    const rpcIfTools = schema.$defs.reverseRpcRequest.allOf.map((branch) => branch.if.properties.tool.const);
    assert.deepEqual([...rpcIfTools].sort(), [...EXPECTED_TOOLS].sort());
  });

  it("maintains parity for all 11 tools across Korean and English guides", () => {
    const koDoc = fs.readFileSync(path.join(REPO_ROOT, "docs/guides/bridge-workspace-adk.md"), "utf8");
    const enDoc = fs.readFileSync(path.join(REPO_ROOT, "docs/guides/bridge-workspace-adk.en.md"), "utf8");
    for (const tool of EXPECTED_TOOLS) {
      const mcpName = BRIDGE_TOOL_SPECS[tool].mcpName;
      assert.ok(koDoc.includes(`\`${tool}\``), `Korean guide missing tool ${tool}`);
      assert.ok(koDoc.includes(`\`${mcpName}\``), `Korean guide missing MCP name ${mcpName}`);
      assert.ok(enDoc.includes(`\`${tool}\``), `English guide missing tool ${tool}`);
      assert.ok(enDoc.includes(`\`${mcpName}\``), `English guide missing MCP name ${mcpName}`);
    }
  });
});

describe("normalizeOpfsPath", () => {
  it("accepts valid relative POSIX paths and normalizes redundant segments", () => {
    assert.equal(normalizeOpfsPath("index.html"), "index.html");
    assert.equal(normalizeOpfsPath("src/app/main.js"), "src/app/main.js");
    assert.equal(normalizeOpfsPath("./src//app/./main.js"), "src/app/main.js");
    assert.equal(normalizeOpfsPath("", { allowRoot: true }), "");
    assert.equal(normalizeOpfsPath(".", { allowRoot: true }), "");
    assert.equal(normalizeOpfsPath("./.", { allowRoot: true }), "");
  });

  it("rejects empty/root when allowRoot is false and rejects unsafe paths", () => {
    const badPaths = [
      "",
      ".",
      "/abs",
      "/etc/passwd",
      "../escape",
      "a/../../b",
      "a/../b",
      "C:\\win",
      "C:/win",
      "c:relative",
      "foo\\bar",
      "bad\0file.txt",
      "bad\nfile.txt",
      "bad\x1ffile.txt",
      "%2e%2e/secret",
      "a/%2e%2e/b",
      "a/%2E%2E/b",
      "%2fetc/passwd",
      "a%5cb",
      "safe\u202Etxt",
      "zero\u200Bwidth.txt",
      "\uFEFFbom.txt",
      "a".repeat(513),
    ];

    for (const bad of badPaths) {
      assert.throws(() => normalizeOpfsPath(bad), `Expected rejection for: ${JSON.stringify(bad)}`);
    }

    assert.throws(() => normalizeOpfsPath(null));
    assert.throws(() => normalizeOpfsPath(123));
    assert.throws(() => normalizeOpfsPath("../escape", { allowRoot: true }));
    assert.throws(() => normalizeOpfsPath("/abs", { allowRoot: true }));
  });
});

describe("validateBridgeReverseToolCall", () => {
  it("accepts valid calls for all 11 tools", () => {
    const validCases = [
      ["opfs_list", { path: "", recursive: true, maxEntries: 500 }],
      ["opfs_list", { path: "." }],
      ["opfs_read", { path: "src/index.html", encoding: "utf8", maxBytes: 1024 }],
      ["opfs_stat", { path: "src/index.html" }],
      ["opfs_preview_status", {}],
      ["opfs_preview_status", { previewId: "prev-1" }],
      ["chat_history_read", {}],
      ["chat_history_read", { sessionId: "sess_01:abc-2.0", limit: 20, includeRuntime: "all", maxChars: 12000 }],
      ["chat_history_read", { limit: 1, includeRuntime: "opfs", maxChars: 256 }],
      ["chat_history_read", { limit: 50, includeRuntime: "bridge", maxChars: 32000 }],
      ["opfs_write", { path: "dist/app.js", content: "console.log(1);", encoding: "utf8", createParents: true }],
      ["opfs_write", { path: "dist/bin.dat", content: Buffer.from("abc").toString("base64"), encoding: "base64" }],
      ["opfs_push", { sourcePath: "dist", targetPath: "", dryRun: true, exclude: ["node_modules", ".git"] }],
      ["opfs_pull", { sourcePath: "", targetPath: "pulled", dryRun: false, maxBytes: MAX_BRIDGE_BYTES }],
      ["opfs_preview", { rootPath: "dist", entry: "index.html" }],
      ["opfs_delete", { path: "dist/old.js", recursive: false }],
      ["web_deploy", { sourcePath: "dist", target: "preview", dryRun: true, project: "demo", note: "test" }],
      ["web_deploy", { target: "production" }],
    ];

    for (const [tool, params] of validCases) {
      const res = validateBridgeReverseToolCall(tool, params);
      assert.equal(res.ok, true, `Expected ${tool} to pass, got: ${JSON.stringify(res)}`);
      assert.equal(res.tool, tool);
      assert.match(res.digest, /^[0-9a-f]{64}$/);
    }
  });

  it("fails closed on invalid tool, params, paths, size caps, encodings, and targets", () => {
    const invalidCases = [
      ["unknown_tool", {}, "UNKNOWN_TOOL"],
      ["opfs_list", null, "INVALID_PARAMS"],
      ["opfs_list", [], "INVALID_PARAMS"],
      ["opfs_list", { extra: 1 }, "UNKNOWN_PARAM"],
      ["opfs_list", { path: "../escape" }, "INVALID_PATH"],
      ["opfs_list", { maxEntries: 0 }, "INVALID_RANGE"],
      ["opfs_read", {}, "MISSING_PARAM"],
      ["opfs_read", { path: "" }, "INVALID_PATH"],
      ["opfs_read", { path: "a.txt", encoding: "latin1" }, "INVALID_ENCODING"],
      ["opfs_read", { path: "a.txt", maxBytes: MAX_BRIDGE_BYTES + 1 }, "INVALID_SIZE_CAP"],
      ["opfs_read", { path: "a.txt", maxBytes: 0 }, "INVALID_SIZE_CAP"],
      ["opfs_stat", { path: "/abs.txt" }, "INVALID_PATH"],
      ["opfs_preview_status", { previewId: "" }, "INVALID_LENGTH"],
      ["opfs_write", { path: "a.txt" }, "MISSING_OR_INVALID_CONTENT"],
      ["opfs_write", { path: "a.txt", content: "hello world", maxBytes: 5 }, "PAYLOAD_TOO_LARGE"],
      ["opfs_push", { sourcePath: "a\\b" }, "INVALID_PATH"],
      ["opfs_push", { deleteExtraneous: "yes" }, "INVALID_TYPE"],
      ["opfs_pull", { exclude: [""] }, "INVALID_EXCLUDE"],
      ["opfs_preview", { entry: "" }, "INVALID_PATH"],
      ["opfs_delete", { path: "../secret" }, "INVALID_PATH"],
      ["web_deploy", { target: "staging" }, "INVALID_TARGET"],
      ["web_deploy", { dryRun: "true" }, "INVALID_TYPE"],
      ["chat_history_read", { extra: true }, "UNKNOWN_PARAM"],
      ["chat_history_read", { sessionId: "" }, "INVALID_LENGTH"],
      ["chat_history_read", { sessionId: "a".repeat(129) }, "INVALID_LENGTH"],
      ["chat_history_read", { sessionId: "bad/session" }, "INVALID_SESSION_ID"],
      ["chat_history_read", { sessionId: 123 }, "INVALID_TYPE"],
      ["chat_history_read", { limit: 0 }, "INVALID_RANGE"],
      ["chat_history_read", { limit: 51 }, "INVALID_RANGE"],
      ["chat_history_read", { limit: 1.5 }, "INVALID_RANGE"],
      ["chat_history_read", { includeRuntime: "local" }, "INVALID_RUNTIME"],
      ["chat_history_read", { maxChars: 255 }, "INVALID_RANGE"],
      ["chat_history_read", { maxChars: 32001 }, "INVALID_RANGE"],
    ];

    for (const [tool, params, expectedCode] of invalidCases) {
      const res = validateBridgeReverseToolCall(tool, params);
      assert.equal(res.ok, false, `Expected ${tool} with ${JSON.stringify(params)} to fail`);
      assert.equal(res.code, expectedCode, `Unexpected code for ${tool}: ${JSON.stringify(res)}`);
    }
  });
});

describe("classifyBridgeToolRisk", () => {
  it("classifies all 11 tools, escalations, and unknown tools fail-closed", () => {
    const noneTools = ["opfs_list", "opfs_read", "opfs_stat", "opfs_preview_status", "chat_history_read"];
    for (const t of noneTools) {
      assert.deepEqual(classifyBridgeToolRisk(t, {}), {
        riskTier: "none",
        requiresApproval: false,
        allowedScopes: [],
      });
    }

    for (const t of ["opfs_write", "opfs_pull", "opfs_preview"]) {
      assert.deepEqual(classifyBridgeToolRisk(t, {}), {
        riskTier: "standard",
        requiresApproval: true,
        allowedScopes: ["once", "session_exact"],
      });
    }

    // opfs_push escalations
    assert.deepEqual(classifyBridgeToolRisk("opfs_push", { dryRun: true, deleteExtraneous: true }), {
      riskTier: "none",
      requiresApproval: false,
      allowedScopes: [],
    });
    assert.deepEqual(classifyBridgeToolRisk("opfs_push", {}), {
      riskTier: "standard",
      requiresApproval: true,
      allowedScopes: ["once", "session_exact"],
    });
    assert.deepEqual(classifyBridgeToolRisk("opfs_push", { deleteExtraneous: true }), {
      riskTier: "destructive",
      requiresApproval: true,
      allowedScopes: ["once"],
    });

    // opfs_delete
    assert.deepEqual(classifyBridgeToolRisk("opfs_delete", { path: "a.txt" }), {
      riskTier: "destructive",
      requiresApproval: true,
      allowedScopes: ["once"],
    });

    // web_deploy escalations
    assert.deepEqual(classifyBridgeToolRisk("web_deploy", { target: "production", dryRun: true }), {
      riskTier: "none",
      requiresApproval: false,
      allowedScopes: [],
    });
    assert.deepEqual(classifyBridgeToolRisk("web_deploy", {}), {
      riskTier: "standard",
      requiresApproval: true,
      allowedScopes: ["once", "session_exact"],
    });
    assert.deepEqual(classifyBridgeToolRisk("web_deploy", { target: "preview" }), {
      riskTier: "standard",
      requiresApproval: true,
      allowedScopes: ["once", "session_exact"],
    });
    assert.deepEqual(classifyBridgeToolRisk("web_deploy", { target: "production" }), {
      riskTier: "destructive",
      requiresApproval: true,
      allowedScopes: ["once"],
    });

    // Unknown tool -> fail-closed destructive
    assert.deepEqual(classifyBridgeToolRisk("totally_unknown_tool", {}), {
      riskTier: "destructive",
      requiresApproval: true,
      allowedScopes: ["once"],
    });
  });
});

describe("computeBridgeApprovalDigest", () => {
  it("is deterministic regardless of object key order and sensitive to any mutation", () => {
    const d1 = computeBridgeApprovalDigest("opfs_push", {
      targetPath: "app",
      sourcePath: "dist",
      nested: { b: 2, a: 1 },
      exclude: ["a", "b"],
    });
    const d2 = computeBridgeApprovalDigest("opfs_push", {
      exclude: ["a", "b"],
      nested: { a: 1, b: 2 },
      sourcePath: "dist",
      targetPath: "app",
    });

    assert.equal(d1, d2);
    assert.match(d1, /^[0-9a-f]{64}$/);

    const dChangedParam = computeBridgeApprovalDigest("opfs_push", {
      targetPath: "app",
      sourcePath: "dist",
      nested: { b: 2, a: 99 },
      exclude: ["a", "b"],
    });
    assert.notEqual(d1, dChangedParam);

    const dChangedTool = computeBridgeApprovalDigest("opfs_pull", {
      targetPath: "app",
      sourcePath: "dist",
      nested: { b: 2, a: 1 },
      exclude: ["a", "b"],
    });
    assert.notEqual(d1, dChangedTool);
  });

  it("throws TypeError on circular references and allows shared non-circular DAG objects", () => {
    const cyclicObj = { a: 1 };
    cyclicObj.self = cyclicObj;
    assert.throws(
      () => computeBridgeApprovalDigest("opfs_write", cyclicObj),
      (err) => err instanceof TypeError && /Circular reference/i.test(err.message)
    );

    const cyclicArr = [];
    cyclicArr.push(cyclicArr);
    assert.throws(
      () => computeBridgeApprovalDigest("opfs_push", { exclude: cyclicArr }),
      (err) => err instanceof TypeError && /Circular reference/i.test(err.message)
    );

    const shared = { x: 1, y: 2 };
    const dagDigest = computeBridgeApprovalDigest("opfs_push", { a: shared, b: shared });
    assert.match(dagDigest, /^[0-9a-f]{64}$/);
  });

  it("produces distinct digests for [undefined] vs [null] while omitting undefined object keys", () => {
    const dUndefined = computeBridgeApprovalDigest("opfs_push", { exclude: [undefined] });
    const dNull = computeBridgeApprovalDigest("opfs_push", { exclude: [null] });
    const dStringUndefined = computeBridgeApprovalDigest("opfs_push", { exclude: ["undefined"] });

    assert.notEqual(dUndefined, dNull);
    assert.notEqual(dUndefined, dStringUndefined);
    assert.notEqual(dNull, dStringUndefined);

    const dWithUndefinedKey = computeBridgeApprovalDigest("opfs_push", { sourcePath: "dist", dryRun: undefined });
    const dWithoutKey = computeBridgeApprovalDigest("opfs_push", { sourcePath: "dist" });
    assert.equal(dWithUndefinedKey, dWithoutKey);
  });
});

describe("initBridgeWorkspace", () => {
  it("seeds all 3 bootstrap files cleanly with AGENTS.md <= 2048 bytes", () => {
    const dir = makeTempDir();
    try {
      const result = initBridgeWorkspace(dir);
      assert.deepEqual(result.skipped, []);
      assert.deepEqual(result.created.sort(), [
        ".agents/bridge-workspace.json",
        ".agents/skills/bridge-opfs-deploy/SKILL.md",
        "AGENTS.md",
      ]);

      const wsJson = JSON.parse(fs.readFileSync(path.join(dir, ".agents/bridge-workspace.json"), "utf8"));
      assert.equal(wsJson.schema, BRIDGE_WORKSPACE_SCHEMA);
      assert.equal(wsJson.contractVersion, BRIDGE_REVERSE_TOOLS_SCHEMA);
      assert.equal(wsJson.tools.length, 11);
      assert.ok(wsJson.tools.some((t) => t.name === "chat_history_read"));
      assert.ok(typeof wsJson.generatedAt === "string");

      const skillMd = fs.readFileSync(path.join(dir, ".agents/skills/bridge-opfs-deploy/SKILL.md"), "utf8");
      assert.match(skillMd, /mcp__naia__chat_history_read/);
      assert.match(skillMd, /naia-bridge chat history/);
      assert.match(skillMd, /mcp__naia__opfs_push/);
      assert.match(skillMd, /naia-bridge web deploy/);

      const agentsMd = fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8");
      assert.match(agentsMd, /chat_history_read/);
      assert.ok(
        Buffer.byteLength(agentsMd, "utf8") <= MAX_BRIDGE_AGENTS_MD_BYTES,
        `AGENTS.md must be <= ${MAX_BRIDGE_AGENTS_MD_BYTES} bytes`
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves existing user AGENTS.md by default and overwrites when force: true", () => {
    const dir = makeTempDir();
    try {
      const userAgents = "# Custom User AGENTS\nDo not clobber.\n";
      fs.writeFileSync(path.join(dir, "AGENTS.md"), userAgents, "utf8");

      const r1 = initBridgeWorkspace(dir, { force: false });
      assert.deepEqual(r1.skipped, ["AGENTS.md"]);
      assert.equal(fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8"), userAgents);

      const r2 = initBridgeWorkspace(dir, { force: true });
      assert.deepEqual(r2.skipped, []);
      assert.ok(r2.created.includes("AGENTS.md"));
      assert.notEqual(fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8"), userAgents);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses symlink workspaceDir and symlink target files", () => {
    const base = makeTempDir();
    try {
      const realWs = path.join(base, "real-ws");
      const linkWs = path.join(base, "link-ws");
      fs.mkdirSync(realWs);
      fs.symlinkSync(realWs, linkWs, "dir");

      assert.throws(() => initBridgeWorkspace(linkWs), /symlink/i);

      // Symlink target file (AGENTS.md)
      const ws2 = path.join(base, "ws2");
      const decoy = path.join(base, "decoy.md");
      fs.mkdirSync(ws2);
      fs.writeFileSync(decoy, "decoy", "utf8");
      fs.symlinkSync(decoy, path.join(ws2, "AGENTS.md"), "file");

      assert.throws(() => initBridgeWorkspace(ws2, { force: false }), /symlink/i);
      assert.throws(() => initBridgeWorkspace(ws2, { force: true }), /symlink/i);

      // Symlink .agents directory
      const ws3 = path.join(base, "ws3");
      const externalAgents = path.join(base, "ext-agents");
      fs.mkdirSync(ws3);
      fs.mkdirSync(externalAgents);
      fs.symlinkSync(externalAgents, path.join(ws3, ".agents"), "dir");

      assert.throws(() => initBridgeWorkspace(ws3), /symlink/i);

      // Symlinked parent directory of workspaceDir (both existing and non-existing leaf)
      const realParent = path.join(base, "real-parent");
      const linkParent = path.join(base, "link-parent");
      fs.mkdirSync(realParent);
      fs.mkdirSync(path.join(realParent, "existing-child"));
      fs.symlinkSync(realParent, linkParent, "dir");

      assert.throws(() => initBridgeWorkspace(path.join(linkParent, "existing-child")), /symlink/i);
      assert.throws(() => initBridgeWorkspace(path.join(linkParent, "new-child")), /symlink/i);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("CLI smoke tests", () => {
  it("runs init, validate, and spec commands cleanly", () => {
    const dir = makeTempDir();
    try {
      const initOut = execFileSync(process.execPath, [CLI_PATH, "init", "--workspace", dir], {
        encoding: "utf8",
      });
      const initJson = JSON.parse(initOut);
      assert.equal(initJson.ok, true);
      assert.equal(initJson.created.length, 3);

      const valOut = execFileSync(
        process.execPath,
        [CLI_PATH, "validate", "--tool", "web_deploy", "--params", JSON.stringify({ target: "preview", dryRun: true })],
        { encoding: "utf8" }
      );
      const valJson = JSON.parse(valOut);
      assert.equal(valJson.ok, true);
      assert.equal(valJson.risk.riskTier, "none");

      assert.throws(
        () =>
          execFileSync(
            process.execPath,
            [CLI_PATH, "validate", "--tool", "opfs_read", "--params", JSON.stringify({ path: "../bad" })],
            { encoding: "utf8", stdio: "pipe" }
          ),
        (err) => err.status === 1
      );

      const specOut = execFileSync(process.execPath, [CLI_PATH, "spec"], { encoding: "utf8" });
      const specJson = JSON.parse(specOut);
      assert.equal(specJson.schema, BRIDGE_REVERSE_TOOLS_SCHEMA);
      assert.equal(specJson.tools.length, 11);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
