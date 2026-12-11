"use strict";
// Approval gate tests: prod-query (read-only production query passthrough).
//
// Desired end state (fails before the fix, passes after):
// - Pure control-plane reads against prod pass without a plan.
// - Exactly one fixed wrapper (scripts/ops/prod-query.sh <target> <query-kind> [args])
//   passes without a plan (resolved path + argv shape).
// - Any other `az vm run-command create|invoke` against prod, plus restart and
//   `az postgres ... update`, still need an approved plan (stay blocked).
const { test, makeWorkspace, writeGateConfig, path, fs, assert, classifyProdMutations, runDeployGuardHook } = require("./approval-plan-fixtures.cjs");

const REPO_ROOT = path.resolve(__dirname, "../../..");
const WRAPPER_REL = path.join("scripts", "ops", "prod-query.sh");

function prodQueryWorkspace(t) {
	const { root, stateDir, transcriptPath } = makeWorkspace(t);
	writeGateConfig(root);
	const src = path.join(REPO_ROOT, WRAPPER_REL);
	assert.ok(fs.existsSync(src), `fixed wrapper must be committed at ${WRAPPER_REL}`);
	const dst = path.join(root, WRAPPER_REL);
	fs.mkdirSync(path.dirname(dst), { recursive: true });
	fs.copyFileSync(src, dst);
	fs.chmodSync(dst, 0o755);
	return { root, stateDir, transcriptPath };
}

const PROD = "-g RG-NAIA-PROD-KOREACENTRAL --vm-name naia-gateway-prod-az";

test("prod control-plane reads pass without a plan", (t) => {
	const { root, stateDir, transcriptPath } = makeWorkspace(t);
	writeGateConfig(root);
	const reads = [
		"az vm show -g RG-NAIA-PROD-KOREACENTRAL -n naia-gateway-prod-az",
		"az vm list -d",
		"az vm get-instance-view -g RG-NAIA-PROD-KOREACENTRAL -n naia-gateway-prod-az",
		`az vm run-command show ${PROD} -n inspect-prod-gw-20261201`,
		`az vm run-command list ${PROD}`,
		"az monitor activity-log list --resource-group RG-NAIA-PROD-KOREACENTRAL",
		"az containerapp show -g RG-NAIA-PROD-KOREACENTRAL -n ca-naia-web-prod",
	];
	for (const cmd of reads) {
		assert.deepEqual(classifyProdMutations(cmd, root, 0, false, root), [], `read must classify clean: ${cmd}`);
		const res = runDeployGuardHook(cmd, { cwd: root, root, stateDir, transcriptPath });
		assert.equal(res, null, `read must pass the hook: ${cmd} -> ${JSON.stringify(res)}`);
	}
});

test("fixed prod-query wrapper passes without a plan", (t) => {
	const { root, stateDir, transcriptPath } = prodQueryWorkspace(t);
	const allowed = [
		"bash scripts/ops/prod-query.sh gateway-prod docker-ps",
		"bash scripts/ops/prod-query.sh gateway-prod docker-inspect naia-gateway",
		"bash scripts/ops/prod-query.sh gateway-prod docker-logs naia-gateway --since 1h",
		"bash scripts/ops/prod-query.sh gateway-prod sql-read ./sql/q_all.sql",
		"./scripts/ops/prod-query.sh gateway-prod docker-ps",
	];
	for (const cmd of allowed) {
		assert.deepEqual(classifyProdMutations(cmd, root, 0, false, root), [], `wrapper must classify clean: ${cmd}`);
		const res = runDeployGuardHook(cmd, { cwd: root, root, stateDir, transcriptPath });
		assert.equal(res, null, `wrapper must pass the hook: ${cmd} -> ${JSON.stringify(res)}`);
	}
});

test("free-form prod run-command and mutating calls stay blocked", (t) => {
	const { root, stateDir, transcriptPath } = prodQueryWorkspace(t);
	const blocked = [
		`az vm run-command create ${PROD} -n q --script "echo ok"`,
		`az vm run-command invoke ${PROD} --command-id RunShellScript --scripts "echo ok"`,
		"az vm restart -g RG-NAIA-PROD-KOREACENTRAL -n naia-gateway-prod-az",
		"az postgres flexible-server update -g RG-NAIA-PROD-KOREACENTRAL -n pg-naia-prod --sku Standard_B1ms",
		"bash scripts/ops/prod-query.sh gateway-prod exec 'do-evil'",
		"bash scripts/ops/prod-query.sh gateway-prod docker-ps; az vm restart -g RG-NAIA-PROD-KOREACENTRAL -n naia-gateway-prod-az",
	];
	for (const cmd of blocked) {
		const hits = classifyProdMutations(cmd, root, 0, false, root);
		assert.ok(hits.length > 0, `must classify as prod mutation: ${cmd} -> ${JSON.stringify(hits)}`);
		const res = runDeployGuardHook(cmd, { cwd: root, root, stateDir, transcriptPath });
		assert.ok(res && res.decision === "block", `must be blocked by the hook: ${cmd} -> ${JSON.stringify(res)}`);
	}
	// sudo-wrapped wrapper: classifier unwraps sudo (clean), but the hook's
	// baseline sudo rule still blocks it.
	const sudoCmd = "sudo bash scripts/ops/prod-query.sh gateway-prod docker-ps";
	const sudoRes = runDeployGuardHook(sudoCmd, { cwd: root, root, stateDir, transcriptPath });
	assert.ok(sudoRes && sudoRes.decision === "block", `sudo wrapper must be blocked by the hook: ${JSON.stringify(sudoRes)}`);
});
