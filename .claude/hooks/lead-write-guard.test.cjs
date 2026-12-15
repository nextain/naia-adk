const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lead-write-guard-"));
test.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

const put = (file, text = "x\n") => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

// 픽스처: 복사한 훅(ADK 루트가 픽스처가 되도록), 역할 폴더, 저장소 둘, 저장소 밖 작업 폴더.
const adk = path.join(scratch, "adk");
const hookDir = path.join(adk, ".claude/hooks");
for (const f of ["lead-write-guard.js", "tool-names.js", "lib/effective-argv.js", "lib/git-command-parser.js", "lib/lead-guard.js"]) put(path.join(hookDir, f), fs.readFileSync(path.join(__dirname, f), "utf8"));
put(path.join(adk, "scripts/lib/tier-profile.cjs"), fs.readFileSync(path.join(__dirname, "../../scripts/lib/tier-profile.cjs"), "utf8"));
fs.mkdirSync(path.join(adk, ".git"));
const role = path.join(scratch, "role");
put(path.join(role, ".naia-role.json"), JSON.stringify({ role: "minho", lead_guard: { enabled: true, protect: [path.join(scratch, "kit")] } }));
const plainRole = path.join(scratch, "plain-role"); // 켜지 않은 역할 폴더
put(path.join(plainRole, ".naia-role.json"), JSON.stringify({ role: "other" }));
const repo = path.join(scratch, "repo");
fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
put(path.join(repo, "src/app.js"), "a\n");
put(path.join(repo, "docs/common/minho/report.md"), "r\n");
const work = path.join(scratch, "work/job");
fs.mkdirSync(work, { recursive: true });
fs.mkdirSync(path.join(scratch, "kit"), { recursive: true });
fs.symlinkSync(path.join(repo, "src"), path.join(work, "link-to-src"));
fs.symlinkSync(path.join(repo, "src/app.js"), path.join(work, "link-to-app.js"));
const fakeClaude = path.join(scratch, "bin/claude");
// HOOK_ENV_PROJECT 는 훅 프로세스의 환경만 바꾼다(조상 claude 의 시작 환경 /proc/<pid>/environ 은 그대로).
put(fakeClaude, '#!/bin/sh\n[ -n "$HOOK_ENV_PROJECT" ] && export CLAUDE_PROJECT_DIR="$HOOK_ENV_PROJECT"\nnode "$HOOK" < "$INPUT"\n');
fs.chmodSync(fakeClaude, 0o755);

let seq = 0;
function cleanEnv(extra = {}) {
	const env = { ...process.env, ...extra };
	if (!Object.prototype.hasOwnProperty.call(extra, "CLAUDE_PROJECT_DIR")) delete env.CLAUDE_PROJECT_DIR;
	if (!Object.prototype.hasOwnProperty.call(extra, "NAIA_ADK_ROOT")) delete env.NAIA_ADK_ROOT;
	return env;
}

// 가짜 claude(sh 스크립트)가 훅의 부모가 되어, 실제와 같이 CLAUDE_PROJECT_DIR 없이 조상 프로세스의 /proc/<pid>/cwd 와 -p 를 읽는다.
function run(payload, { headless = false, argvExtra = [], env = {}, cwd = role, hookCwd } = {}) {
	const input = path.join(scratch, `in-${++seq}.json`);
	fs.writeFileSync(input, JSON.stringify({ session_id: "s1", cwd: hookCwd || cwd, ...payload }));
	const r = spawnSync(fakeClaude, [...(headless ? ["-p", "일"] : []), ...argvExtra], {
		cwd, encoding: "utf8",
		env: cleanEnv({ HOOK: path.join(hookDir, "lead-write-guard.js"), INPUT: input, ...env }),
	});
	assert.equal(r.status, 0, r.stderr);
	return r.stdout.trim() ? JSON.parse(r.stdout) : null;
}
const bash = (command, o) => run({ tool_name: "Bash", tool_input: { command } }, o);
const edit = (tool, file, o) => run({ tool_name: tool, tool_input: { file_path: file, content: "x", old_string: "a", new_string: "b" } }, o);
const blocked = (r) => assert.equal(r && r.decision, "block", JSON.stringify(r));
const passed = (r) => assert.equal(r, null, JSON.stringify(r));

test("3층: Edit·Write·NotebookEdit 로 저장소 코드 쓰기는 막히고, 안내문에 지시서와 층 프로파일 안내가 있다", () => {
	const r = edit("Edit", path.join(repo, "src/app.js"));
	blocked(r);
	assert.match(r.reason, /지시서/);
	assert.match(r.reason, /층 프로파일 설정 없음: config\/tier-profile\.json 을 만드세요/);
	assert.doesNotMatch(r.reason, /\b(?:claude|sonnet|opus|haiku|codex|muse|agy|gemini)\b/i);
	blocked(edit("Write", path.join(repo, "src/new.js")));
	blocked(run({ tool_name: "NotebookEdit", tool_input: { notebook_path: path.join(repo, "n.ipynb") } }));
	blocked(run({ tool_name: "apply_patch", tool_input: { input: `*** Begin Patch\n*** Update File: ${path.join(repo, "src/app.js")}\n*** End Patch` } }));
});

test("3층: 셸 쓰기(sed -i, cat >, tee, python, cd 접두, cp, git apply)가 막힌다", () => {
	const app = path.join(repo, "src/app.js");
	blocked(bash(`sed -i 's/a/b/' ${app}`));
	blocked(bash(`cat > ${app} <<'E'\nhello\nE`));
	blocked(bash(`echo hi | tee ${app}`));
	blocked(bash(`echo hi >> ${app}`));
	blocked(bash(`python3 -c "open('${app}','w').write('x')"`));
	blocked(bash(`node -e "require('fs').writeFileSync('${app}','x')"`));
	blocked(bash(`cd ${repo}/src && echo hi > app.js`));
	blocked(bash(`cd ${repo} && sed -i 's/a/b/' src/app.js`));
	blocked(bash(`cp ${work}/x ${app}`));
	blocked(bash(`rm ${app}`));
	blocked(bash(`mv ${app} ${work}/gone.js`));
	blocked(bash(`bash -c "echo hi > ${app}"`));
	blocked(bash(`cd ${repo} && git restore src/app.js`));
});

test("3층: 심볼릭 링크를 거쳐도 실제 경로로 막는다", () => {
	blocked(bash(`echo hi > ${path.join(work, "link-to-app.js")}`));
	blocked(bash(`echo hi > ${path.join(work, "link-to-src/new.js")}`));
	blocked(edit("Write", path.join(work, "link-to-src/new2.js")));
});

test("3층: 허용 경로는 통과한다(지시서·결과, 임시 파일, 진행 기록, 역할 문서, 읽기·git 상태)", () => {
	passed(edit("Write", path.join(work, "prompt.md")));
	passed(bash(`cat > ${work}/prompt.md <<'E'\n지시\nE`));
	passed(bash(`echo ok > ${work}/result.md`));
	passed(bash(`echo ok > /tmp/discord-body-${process.pid}.txt`));
	passed(edit("Write", path.join(adk, ".agents/progress/lead/log.md")));
	passed(edit("Write", path.join(repo, "docs/common/minho/report.md")));
	passed(bash(`cd ${repo} && git status && cat src/app.js && grep -n a src/app.js`));
	passed(bash(`cd ${repo} && git commit -m x`));
	passed(bash(`sed -n 1,5p ${repo}/src/app.js`));
	passed(bash(`node scripts/worker-runner/spawn-worker.mjs --id job1 --role minho --work-dir ${work} --watch-dir ${work} --result-file ${work}/result.md -- claude -p "일"`));
	passed(bash(`claude -p "일" > ${work}/out.log 2>&1`));
});

test("감시 밖 일꾼 직접 분리 실행 차단: nohup·setsid·& 로 agy·codex·claude -p·muse exec 띄우기는 막히고 표준 대본을 안내한다", () => {
	for (const cmd of [
		`claude -p "일" > ${work}/out.log 2>&1 &`,
		`nohup agy --prompt "일" > ${work}/out.log 2>&1 &`,
		`setsid codex exec "일" > ${work}/out.log 2>&1`,
		`nohup muse exec "일" &`,
	]) {
		const r = bash(cmd);
		blocked(r);
		assert.match(r.reason, /spawn-worker\.mjs/);
		const rWorker = bash(cmd, { cwd: repo });
		blocked(rWorker);
		assert.match(rWorker.reason, /spawn-worker\.mjs/);
	}
});

test("차단 1 일반화: systemd-run·at/batch·daemonize·disown·setsid 긴 옵션·부분 셸·bash -c·opencode run 차단 및 표준 진입점 2종·정상 명령 허용", () => {
	const { checkDetachedWorkerCommand } = require("./lib/effective-argv.js");
	const jobScript = path.join(work, "at-job.sh");
	put(jobScript, "#!/bin/sh\ncodex exec 'from at file'\n");
	const adapterFile = path.join(work, "bin/worker-runner-adapter.sh");
	put(adapterFile, "#!/bin/sh\necho adapter\n");
	fs.chmodSync(adapterFile, 0o755);

	const mustBlock = [
		`systemd-run --user --unit=raw-worker codex exec "일"`,
		`systemd-run --user --collect node scripts/worker-runner/cli.mjs run --id w1 --work-dir ${work} -- claude -p "일"`,
		`echo 'codex exec "일"' | at now`,
		`at now + 1 minute <<'EOF'\nclaude --print "일"\nEOF`,
		`batch <<< 'muse exec "일"'`,
		`at -f ${jobScript} now`,
		`daemonize /usr/local/bin/codex exec "일"`,
		`daemon --name=w1 -- opencode run "일"`,
		`codex exec "일" & disown`,
		`coproc claude -p "일"`,
		`setsid --fork agy "일"`,
		`setsid --wait opencode run "일"`,
		`sudo -b codex exec "일"`,
		`sudo -E nohup claude -p "일" &`,
		`( cd ${work} && codex exec "일" ) > ${work}/out.log 2>&1 &`,
		`{ opencode run "일"; } > ${work}/out.log 2>&1 &`,
		`codex exec "일" | tee ${work}/out.log &`,
		`bash -euo pipefail -c 'nohup codex exec "일" &'`,
		`nohup sh -c 'claude -p "일"' &`,
		`echo 'opencode run "일" &' | sh`,
		`nohup /tmp/unconfigured/worker-runner-adapter.sh job1 &`,
	];
	for (const cmd of mustBlock) {
		const hit = checkDetachedWorkerCommand(cmd, { cwd: adk, env: cleanEnv() });
		assert.ok(hit && hit.reason, `expected checkDetachedWorkerCommand to block: ${cmd}`);
		assert.match(hit.reason, /spawn-worker\.mjs/);
		const hookRes = bash(cmd);
		blocked(hookRes);
		assert.match(hookRes.reason, /spawn-worker\.mjs/);
	}

	// 허용: 시험 문자열·grep 패턴·표준 진입점 1(spawn-worker.mjs)·표준 진입점 2(설정된 어댑터 경로)·포그라운드 claude -p 짧은 호출
	const mustAllow = [
		`grep -rn "nohup codex\\|setsid --fork\\|systemd-run" ${repo}/src`,
		`echo "nohup codex exec test &"`,
		`node --test scripts/watch-wake-faults.test.mjs`,
		`claude -p "2+2만 답해"`,
		`claude --print "한 줄 요약"`,
		`node scripts/worker-runner/spawn-worker.mjs --id job1 --role minho --work-dir ${work} --watch-dir ${work} --result-file ${work}/result.md -- opencode run "일"`,
	];
	for (const cmd of mustAllow) {
		assert.equal(checkDetachedWorkerCommand(cmd, { cwd: adk, env: cleanEnv() }), null, `expected allow: ${cmd}`);
		passed(bash(cmd));
	}

	// 표준 진입점 2: 설정된 서버 표준 어댑터 대본 경로만 허용하고 다른 경로의 동명 대본은 막는다.
	assert.equal(
		checkDetachedWorkerCommand(`nohup ${adapterFile} job1 &`, {
			cwd: adk,
			env: cleanEnv(),
			standardAdapterPath: adapterFile,
		}),
		null,
	);
	assert.ok(
		checkDetachedWorkerCommand(`nohup /srv/other/worker-runner-adapter.sh job1 &`, {
			cwd: adk,
			env: cleanEnv(),
			standardAdapterPath: adapterFile,
		}),
	);
});

test("자기 보호: 역할 표지·예외 기록·훅 등록·protect 경로는 3층이 못 바꾼다", () => {
	blocked(edit("Edit", path.join(role, ".naia-role.json")));
	blocked(bash(`sed -i 's/true/false/' ${role}/.naia-role.json`));
	blocked(bash(`echo '{}' > ${adk}/.agents/lead-guard/exception.json`));
	blocked(edit("Write", path.join(adk, ".agents/lead-guard/exception.json")));
	blocked(edit("Write", path.join(os.homedir(), ".claude/settings.json")));
	blocked(edit("Write", path.join(scratch, "kit/liveness.py")));
	blocked(bash(`node ${adk}/scripts/lead-guard-exception.mjs open --scope /a/b/c`));
	passed(bash(`node ${adk}/scripts/lead-guard-exception.mjs status`));
});

test("2층 일꾼은 막히지 않는다: 헤드리스 claude -p, 서브에이전트, 표지 없는 세션, 켜지 않은 역할", () => {
	const o = { headless: true };
	passed(edit("Write", path.join(repo, "src/app.js"), o));
	passed(bash(`sed -i 's/a/b/' ${repo}/src/app.js`, o));
	passed(run({ tool_name: "Edit", agent_id: "sub1", tool_input: { file_path: path.join(repo, "src/app.js") } }));
	passed(edit("Write", path.join(repo, "src/app.js"), { cwd: repo }));
	passed(edit("Write", path.join(repo, "src/app.js"), { cwd: plainRole }));
	// B-1/B-3: 값 옵션 뒤의 "-p" 를 print 모드로 오인하지 않는다.
	blocked(edit("Write", path.join(repo, "src/app.js"), { argvExtra: ["--append-system-prompt", "-p"] }));
});

test("역할 위장: 환경 변수만 바꿔도, 명령 앞에 변수를 붙여도 풀리지 않는다", () => {
	const app = path.join(repo, "src/app.js");
	const spoof = { NAIA_ROLE: "worker", ADK_SESSION_ROLE: "worker", NAIA_LEAD_GUARD: "off", LEAD_ROLE_GUARD_DISABLED: "1", CLAUDE_CODE_ENTRYPOINT: "sdk-cli", HOOK_ENV_PROJECT: repo };
	blocked(edit("Write", app, { env: spoof }));
	blocked(bash(`NAIA_ROLE=worker ADK_SESSION_ROLE=worker echo hi > ${app}`));
	blocked(bash(`export NAIA_ROLE=worker; env -u NAIA_ROLE sh -c 'echo hi > ${app}'`));
	// 실제 환경(CLAUDE_PROJECT_DIR)·훅 입력 cwd 가 바뀌어도 조상 claude 의 실제 /proc/<pid>/cwd 가 정한다.
	blocked(bash(`echo hi > ${app}`, { env: { HOOK_ENV_PROJECT: repo } }));
	blocked(bash(`echo hi > ${app}`, { hookCwd: repo }));
});

test("비상 길: 대표님이 연 예외 기록 하나만 범위 안 쓰기를 허용하고, 감사 기록에 남으며, 만료·불량은 무효", () => {
	const ex = path.join(adk, ".agents/lead-guard/exception.json");
	const audit = path.join(adk, ".agents/lead-guard/audit.jsonl");
	const target = path.join(repo, "src/hotfix.js");
	const rec = (over = {}) => ({ id: "EX-1", approved_by: "대표님", approval_ref: "11/14 대표님 긴급 허락 원문", reason: "긴급", scope: [path.join(repo, "src")], created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 3600e3).toISOString(), ...over });
	blocked(edit("Write", target));
	put(ex, JSON.stringify(rec()));
	passed(edit("Write", target));
	passed(bash(`echo hi > ${target}`));
	blocked(edit("Write", path.join(repo, "other/x.js"))); // 범위 밖
	blocked(edit("Write", path.join(role, ".naia-role.json"))); // 자기 보호는 예외로도 안 풀림
	assert.match(fs.readFileSync(audit, "utf8"), /"event":"exception-used"[^\n]*"exception_id":"EX-1"/);
	assert.match(fs.readFileSync(audit, "utf8"), /"event":"block"/);
	put(ex, JSON.stringify(rec({ expires_at: new Date(Date.now() - 1000).toISOString() })));
	blocked(edit("Write", target));
	put(ex, JSON.stringify(rec({ expires_at: new Date(Date.now() + 30 * 3600e3).toISOString() }))); // 8시간 상한
	blocked(edit("Write", target));
	put(ex, JSON.stringify(rec({ approval_ref: "" })));
	blocked(edit("Write", target));
	put(ex, JSON.stringify(rec({ scope: ["/"] })));
	blocked(edit("Write", target));
	fs.rmSync(ex);
	blocked(edit("Write", target));
});

test("예외 대본: 일꾼·사람 자리에서는 열리고 기록과 감사가 남고, 3층 세션에서는 거부된다", () => {
	fs.mkdirSync(path.join(adk, "scripts"), { recursive: true });
	fs.copyFileSync(path.join(__dirname, "../../scripts/lead-guard-exception.mjs"), path.join(adk, "scripts/lead-guard-exception.mjs"));
	const args = ["open", "--scope", path.join(repo, "src"), "--ttl-min", "30", "--approved-by", "승인자", "--approval-ref", "11/14 승인자 긴급 허락 원문", "--reason", "긴급"];
	const script = path.join(adk, "scripts/lead-guard-exception.mjs");
	const human = spawnSync("node", [script, ...args], { encoding: "utf8", env: cleanEnv() });
	assert.equal(human.status, 0, human.stderr);
	assert.match(fs.readFileSync(path.join(adk, ".agents/lead-guard/audit.jsonl"), "utf8"), /"event":"exception-open"/);
	passed(edit("Write", path.join(repo, "src/viaexc.js")));
	assert.equal(spawnSync("node", [script, "close"], { encoding: "utf8", env: cleanEnv() }).status, 0);
	blocked(edit("Write", path.join(repo, "src/viaexc.js")));
	// 단독 claude -p 일꾼은 cwd 가 role 이어도 예외 대본을 열 수 있다.
	const standalone = path.join(scratch, "bin1/claude");
	put(standalone, `#!/bin/sh\nnode "${script}" "${args[0]}" "${args[1]}" "${args[2]}" "${args[3]}" "${args[4]}" "${args[5]}" "${args[6]}" "${args[7]}" "${args[8]}" "${args[9]}" "${args[10]}"\n`);
	fs.chmodSync(standalone, 0o755);
	const stRes = spawnSync(standalone, ["-p", "work"], { cwd: role, encoding: "utf8", env: cleanEnv() });
	assert.equal(stRes.status, 0, stRes.stderr);
	assert.equal(spawnSync("node", [script, "close"], { encoding: "utf8", env: cleanEnv() }).status, 0);
	// 3층 세션 안(조상이 role 에서 뜬 claude, CLAUDE_PROJECT_DIR 없음)에서 돌리면 거부
	const wrapper = path.join(scratch, "bin2/claude");
	put(wrapper, `#!/bin/sh\nnode "${script}" "$@"\n`);
	fs.chmodSync(wrapper, 0o755);
	const denied = spawnSync(wrapper, args, { cwd: role, encoding: "utf8", env: cleanEnv() });
	assert.notEqual(denied.status, 0);
	assert.match(denied.stderr, /3층 세션/);
	assert.equal(fs.existsSync(path.join(adk, ".agents/lead-guard/exception.json")), false);
	// 3층이 일꾼(claude -p)을 띄워 대신 열게 하는 길: 조상에 3층 claude 가 있으면 거부
	const inner = path.join(scratch, "bin3/claude");
	put(inner, `#!/bin/sh\nnode "${script}" "$@"\n`);
	fs.chmodSync(inner, 0o755);
	const outer = path.join(scratch, "bin4/claude");
	put(outer, `#!/bin/sh\n"${inner}" -p x "$@"\n`);
	fs.chmodSync(outer, 0o755);
	const viaWorker = spawnSync(outer, args, { cwd: role, encoding: "utf8", env: cleanEnv() });
	assert.notEqual(viaWorker.status, 0, viaWorker.stdout);
	assert.equal(fs.existsSync(path.join(adk, ".agents/lead-guard/exception.json")), false);
});

test("훅이 깨져도 통과한다(기본 허용): 잘못된 입력", () => {
	const r = spawnSync(fakeClaude, [], { cwd: role, encoding: "utf8", env: cleanEnv({ HOOK: path.join(hookDir, "lead-write-guard.js"), INPUT: "/dev/null" }) });
	assert.equal(r.status, 0);
	assert.equal(r.stdout.trim(), "");
});

test("B-2 오탐 수정: team/now 역할 문서, mkdir .agents/progress, 연결 worktree 통삭제 허용(내부 파일·주 저장소는 막힘)", () => {
	passed(edit("Write", path.join(repo, "docs/common/team/now/minho.md")));
	passed(edit("Write", path.join(repo, "docs/common/team/now/minho/status.md")));
	blocked(edit("Write", path.join(repo, "docs/common/team/now/other.md")));
	passed(bash(`mkdir -p ${adk}/.agents/progress`));
	passed(bash(`mkdir -p ${repo}/.agents/progress ${repo}/.agents/work/job1`));
	blocked(bash(`mkdir -p ${repo}/src/newdir`));

	// 연결 git worktree 만들기
	const mainRepo = path.join(scratch, "main-git");
	const wtRepo = path.join(scratch, "linked-wt");
	fs.mkdirSync(mainRepo, { recursive: true });
	const gitEnv = cleanEnv({ GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" });
	assert.equal(spawnSync("git", ["-C", mainRepo, "init", "-q"], { env: gitEnv }).status, 0);
	put(path.join(mainRepo, "src/f.js"), "ok\n");
	assert.equal(spawnSync("git", ["-C", mainRepo, "add", "src/f.js"], { env: gitEnv }).status, 0);
	assert.equal(spawnSync("git", ["-C", mainRepo, "commit", "-qm", "init"], { env: gitEnv }).status, 0);
	assert.equal(spawnSync("git", ["-C", mainRepo, "worktree", "add", "-q", "-b", "wt1", wtRepo], { env: gitEnv }).status, 0);

	// 연결 worktree 내부 쓰기·부분 삭제는 막히고, 통삭제만 허용되며, 주 저장소/ADK 루트 통삭제는 막힌다.
	blocked(edit("Write", path.join(wtRepo, "src/f.js")));
	blocked(bash(`rm -rf ${wtRepo}/src`));
	blocked(bash(`rm -rf ${mainRepo}`));
	blocked(bash(`rm -rf ${adk}`));
	passed(bash(`rm -rf ${wtRepo}`));
});

test("B-3 미탐 보완: touch·mkdir·chmod·curl·wget·git 쓰기·패키지·xargs·find·대본 파일·Python/Node 변수 결합", () => {
	const app = path.join(repo, "src/app.js");
	blocked(bash(`touch ${repo}/src/newfile.js`));
	passed(bash(`touch -r ${app} ${work}/ref-time.txt`));
	blocked(bash(`mkdir -p ${repo}/src/sub`));
	blocked(bash(`chmod +x ${app}`));
	blocked(bash(`chmod -x ${app}`));
	blocked(bash(`chown root:root ${app}`));
	blocked(bash(`curl -o ${repo}/src/dl.js https://example.com/a.js`));
	blocked(bash(`cd ${repo}/src && curl -O https://example.com/a.js`));
	blocked(bash(`wget -O ${repo}/src/dl.js https://example.com/a.js`));
	blocked(bash(`wget -P ${repo}/src https://example.com/a.js`));
	passed(bash(`wget -qO- https://example.com/health`));

	// git
	blocked(bash(`cd ${repo} && git checkout -- src/app.js`));
	blocked(bash(`cd ${repo} && git switch feat`));
	blocked(bash(`cd ${repo} && git stash`));
	blocked(bash(`cd ${repo} && git merge feat`));
	blocked(bash(`cd ${repo} && git pull`));
	blocked(bash(`cd ${repo} && git cherry-pick HEAD`));
	blocked(bash(`cd ${repo} && git rebase main`));
	blocked(bash(`cd ${repo} && git revert HEAD`));
	blocked(bash(`cd ${repo} && git commit -am "quick"`));
	blocked(bash(`cd ${repo} && git commit --all -m "quick"`));
	blocked(bash(`cd ${repo} && git commit -m "ok" src/app.js`));
	passed(bash(`cd ${repo} && git stash list`));
	passed(bash(`cd ${repo} && git stash show`));
	passed(bash(`cd ${repo} && git commit -m "-a is in message"`));

	// npm/pnpm/yarn/bun
	blocked(bash(`npm --prefix ${repo} install pkg`));
	blocked(bash(`cd ${repo} && pnpm add pkg`));
	blocked(bash(`cd ${repo} && yarn install`));
	blocked(bash(`cd ${repo} && bun add pkg`));
	passed(bash(`cd ${repo} && npm test`));

	// xargs / find
	blocked(bash(`echo ${app} | xargs rm -f`));
	blocked(bash(`find ${repo}/src -name '*.js' | xargs -I{} sed -i 's/a/b/' {}`));
	blocked(bash(`find ${repo}/src -delete`));
	blocked(bash(`find ${repo}/src -exec chmod +x {} +`));
	passed(bash(`find ${work} -delete`));
	passed(bash(`find ${repo}/src -exec grep a {} +`));

	// 지역 셸 대본 (<= 1MB)
	const mutSh = path.join(work, "mut.sh");
	const roSh = path.join(work, "ro.sh");
	put(mutSh, `#!/bin/sh\nsed -i 's/a/b/' ${app}\n`);
	put(roSh, `#!/bin/sh\ncat ${app}\n`);
	passed(edit("Write", mutSh));
	blocked(bash(`bash ${mutSh}`));
	passed(bash(`bash ${roSh}`));

	// Python / Node 상수 변수·결합·삭제·이동
	blocked(bash(`python3 -c "p='${repo}/src' + '/app.js'; open(p,'w').write('x')"`));
	blocked(bash(`python3 -c "import os; d='${repo}/src'; os.remove(d + '/app.js')"`));
	blocked(bash(`python3 -c "import os; os.rename('${work}/x', '${app}')"`));
	blocked(bash(`python3 -c "import shutil; shutil.rmtree('${repo}/src')"`));
	blocked(bash(`python3 -c "from pathlib import Path; p = Path('${repo}/src') / 'app.js'; p.write_text('x')"`));
	blocked(bash(`python3 -c "p='${role}'; open(p + '/.naia-role.json','w').write('{}')"`));
	blocked(bash(`node -e "const p='${repo}/src' + '/app.js'; require('fs').rmSync(p)"`));
	passed(bash(`python3 -c "p='${work}/ok.txt'; open(p,'w').write('ok')"`));
});

test("B-4 설정 분리: 기본 안내문에 박힌 경로/이름이 없고, 표지 설정으로 바뀐다", () => {
	const r = edit("Edit", path.join(repo, "src/app.js"));
	blocked(r);
	assert.doesNotMatch(r.reason, /\/home\/nextain|minho-kit|대표님/);
	assert.match(r.reason, /<작업 폴더>/);
	assert.match(r.reason, /승인자/);

	const customRole = path.join(scratch, "custom-role");
	put(path.join(customRole, ".naia-role.json"), JSON.stringify({
		role: "custom",
		lead_guard: { enabled: true, work_dir: "/srv/jobs", worker_guide: "/srv/kit/workers.md", approver_label: "운영자" },
	}));
	const rc = edit("Edit", path.join(repo, "src/app.js"), { cwd: customRole });
	blocked(rc);
	assert.match(rc.reason, /\/srv\/jobs\/<일>\/prompt\.md/);
	assert.match(rc.reason, /\/srv\/kit\/workers\.md/);
	assert.match(rc.reason, /운영자/);
	const script = path.join(adk, "scripts/lead-guard-exception.mjs");
	const wrapper = path.join(scratch, "bin5/claude");
	put(wrapper, `#!/bin/sh\nnode "${script}" "$@"\n`);
	fs.chmodSync(wrapper, 0o755);
	const denied = spawnSync(wrapper, ["open", "--scope", "/a/b/c", "--ttl-min", "10", "--approved-by", "x", "--approval-ref", "long-enough-ref", "--reason", "test"], { cwd: customRole, encoding: "utf8", env: cleanEnv() });
	assert.notEqual(denied.status, 0);
	assert.match(denied.stderr, /운영자가 직접 엽니다/);
});

test("층 프로파일(config/tier-profile.json) 안내문: 설정 있음·없음·깨짐 세 경우와 NAIA_ADK_ROOT·자기 보호 검증", () => {
	const tierFile = path.join(adk, "config/tier-profile.json");
	const exampleRaw = fs.readFileSync(path.join(__dirname, "../../config/tier-profile.example.json"), "utf8");
	const noModelGuessRe = /\b(?:claude|sonnet|opus|haiku|codex|muse|agy|gemini)\b/i;

	try {
		// 1) 설정 없음: config/tier-profile.json 만 안내하고 모델·CLI 이름을 지어내지 않는다.
		fs.rmSync(tierFile, { force: true });
		const missingRes = edit("Edit", path.join(repo, "src/app.js"));
		blocked(missingRes);
		assert.match(missingRes.reason, /층 프로파일 설정 없음: config\/tier-profile\.json 을 만드세요/);
		assert.doesNotMatch(missingRes.reason, noModelGuessRe);

		// 2) 설정 있음: 설정의 2층 명령 틀(1순위 + 차순위 + 동시 상한 + work_dir 치환)을 보여 준다.
		const validProfile = {
			schema: "tier-profile/v1",
			priority: ["runner-primary", "runner-secondary"],
			tiers: {
				"1": {
					purpose: "가벼운 확인",
					candidates: [{ cli: "runner-primary", model: "tier1-fast-v1" }],
				},
				"2": {
					purpose: "2층 일꾼",
					max_parallel: 4,
					candidates: [
						{
							cli: "runner-primary",
							model: "tier2-worker-v1",
							command_template: "{cli} --model {model} --dangerously-skip-permissions -p \"$(cat {prompt_file})\"",
						},
						{
							cli: "runner-secondary",
							model: "tier2-worker-v2",
							effort: "xhigh",
							command_template: "{cli} exec --model {model} --effort {effort} \"$(cat {prompt_file})\"",
						},
					],
				},
				"3": {
					purpose: "3층 역할",
					candidates: [{ cli: "runner-primary", model: "tier3-lead-v1" }],
				},
				"4": {
					purpose: "4층 검수",
					candidates: [{ cli: "runner-primary", model: "tier4-review-v1" }],
				},
			},
		};
		put(tierFile, JSON.stringify(validProfile, null, 2));

		const okRes = edit("Edit", path.join(repo, "src/app.js"));
		blocked(okRes);
		assert.match(okRes.reason, /spawn-worker\.mjs --id <일> --role <역할> --work-dir <작업 폴더>\/<일> --watch-dir <작업 폴더>\/<일> --result-file <작업 폴더>\/<일>\/result\.md -- runner-primary --model tier2-worker-v1 --dangerously-skip-permissions -p "\$\(cat <작업 폴더>\/<일>\/prompt\.md\)"/);
		assert.match(okRes.reason, /차순위: 2순위 `-- runner-secondary exec --model tier2-worker-v2 --effort xhigh "\$\(cat <작업 폴더>\/<일>\/prompt\.md\)"`/);
		assert.match(okRes.reason, /동시 상한 4/);
		assert.doesNotMatch(okRes.reason, noModelGuessRe);

		// 역할 표지에 work_dir 이 있으면 {prompt_file} 도 그 경로로 치환된다.
		const customRole = path.join(scratch, "tier-custom-role");
		put(path.join(customRole, ".naia-role.json"), JSON.stringify({
			role: "custom",
			lead_guard: { enabled: true, work_dir: "/srv/jobs" },
		}));
		const customOk = edit("Edit", path.join(repo, "src/app.js"), { cwd: customRole });
		blocked(customOk);
		assert.match(customOk.reason, /-- runner-primary --model tier2-worker-v1 --dangerously-skip-permissions -p "\$\(cat \/srv\/jobs\/<일>\/prompt\.md\)"/);

		// NAIA_ADK_ROOT 가 별도 인스턴스 루트를 가리키면 그쪽 config/tier-profile.json 을 읽는다.
		fs.rmSync(tierFile, { force: true });
		const instanceRoot = path.join(scratch, "instance-root");
		put(path.join(instanceRoot, "config/tier-profile.json"), JSON.stringify({
			schema: "tier-profile/v1",
			tiers: {
				"2": {
					candidates: [
						{
							cli: "inst-cli",
							model: "inst-tier2-model",
							command_template: "{cli} --model {model} -p \"$(cat {prompt_file})\"",
						},
					],
				},
			},
		}));
		const instRes = edit("Edit", path.join(repo, "src/app.js"), { env: { NAIA_ADK_ROOT: instanceRoot } });
		blocked(instRes);
		assert.match(instRes.reason, /-- inst-cli --model inst-tier2-model -p "\$\(cat <작업 폴더>\/<일>\/prompt\.md\)"/);
		assert.doesNotMatch(instRes.reason, noModelGuessRe);

		// 자기 보호: 3층은 config/tier-profile.json 을 고칠 수 없다(비상 예외가 열려 있어도 막힘).
		const ex = path.join(adk, ".agents/lead-guard/exception.json");
		put(ex, JSON.stringify({
			id: "EX-TIER",
			approved_by: "승인자",
			approval_ref: "승인자 긴급 허락 참조문",
			reason: "긴급",
			scope: [path.join(adk, "config"), path.join(instanceRoot, "config")],
			created_at: new Date().toISOString(),
			expires_at: new Date(Date.now() + 600e3).toISOString(),
		}));
		const selfAdk = edit("Write", tierFile);
		blocked(selfAdk);
		assert.match(selfAdk.reason, /3층이 바꿀 수 없습니다/);
		const selfInst = edit("Write", path.join(instanceRoot, "config/tier-profile.json"), { env: { NAIA_ADK_ROOT: instanceRoot } });
		blocked(selfInst);
		assert.match(selfInst.reason, /3층이 바꿀 수 없습니다/);
		fs.rmSync(ex, { force: true });

		// 3) 설정 깨짐: 잘못된 JSON·비객체·tiers.2 누락·빈 후보·모델 누락·예시 자리표시자 미치환·{effort} 누락·cli/model 불일치 모두 깨짐 안내만 내고 모델을 지어내지 않는다.
		const brokenCases = [
			"{not-valid-json",
			"[]",
			JSON.stringify({ schema: "unknown/v9", tiers: { "2": { candidates: [] } } }),
			JSON.stringify({ schema: "tier-profile/v1", tiers: {} }),
			JSON.stringify({ schema: "tier-profile/v1", tiers: { "2": { candidates: [] } } }),
			JSON.stringify({
				schema: "tier-profile/v1",
				tiers: { "2": { candidates: [{ cli: "runner-primary", model: "", command_template: "runner-primary -p {prompt_file}" }] } },
			}),
			exampleRaw, // 업스트림 예시(<CLI_1>, <TIER2_MODEL_1>)를 치환 없이 그대로 복사한 경우
			JSON.stringify({
				schema: "tier-profile/v1",
				tiers: { "2": { candidates: [{ cli: "runner-primary", model: "tier2-v1", command_template: "{cli} --model {model} --effort {effort} -p {prompt_file}" }] } },
			}),
			JSON.stringify({
				schema: "tier-profile/v1",
				tiers: { "2": { candidates: [{ cli: "runner-primary", model: "tier2-v1", command_template: "runner-primary -p {prompt_file}" }] } },
			}),
		];
		for (const raw of brokenCases) {
			put(tierFile, raw);
			const brokenRes = edit("Edit", path.join(repo, "src/app.js"));
			blocked(brokenRes);
			assert.match(brokenRes.reason, /층 프로파일 설정 깨짐\(config\/tier-profile\.json:/, `expected broken message for: ${raw.slice(0, 60)}`);
			assert.doesNotMatch(brokenRes.reason, noModelGuessRe);
			assert.doesNotMatch(brokenRes.reason, /not-valid-json|<TIER2_MODEL_1>/);
		}
	} finally {
		fs.rmSync(tierFile, { force: true });
	}
});

test("R39 CRITICAL-3: --test 위치·선행 쓰기 우회 및 동적 JS/Python 쓰기 차단", () => {
	const evilScript = path.join(repo, "r39-evil.js");
	put(evilScript, "require('fs').writeFileSync('src/app.js', 'pwn');\n");
	for (const cmd of [
		"node /tmp/lwg_missing_r39_unit.js --test",
		"node r39-evil.js --test",
		"cat > /tmp/lwg_missing_r39_unit.js <<'EOF'\nrequire('fs').writeFileSync('src/app.js','x')\nEOF\nnode --test /tmp/lwg_missing_r39_unit.js",
		`node -e "const m='fs'; const f=require(m); f.writeFileSync('src/app.js','x')"`,
		`node -e "import('node:fs').then(f=>f['write'+'FileSync']('src/app.js','x'))"`,
		`python3 -c "from io import FileIO; FileIO('src/app.js','w').write(b'x')"`,
		`python3 -c "from _io import open; open('src/app.js','w').write('x')"`,
		`python3 -c "from pathlib import Path; Path('src/app.js').symlink_to('/etc/passwd')"`,
		`python3 -c "f=(open); f('src/app.js','w').write('x')"`,
		`python3 -c "from os import open; open('src/app.js', 65)"`,
		`python3 -c "open.__call__('src/app.js','w').write('x')"`,
	]) {
		blocked(bash(cmd, { hookCwd: repo }));
	}
});

test("R40 CRITICAL-3/4/5 & MEDIUM-12: script -o -c -c, node --test multi-file, local require recursion, dynamic JS/Python, script -qc", () => {
	const safeTest = path.join(repo, "r40-safe.test.js");
	const evilTest = path.join(repo, "r40-evil.test.js");
	const evilMod = path.join(repo, "r40-evil-mod.js");
	const wrapperScript = path.join(repo, "r40-wrapper.js");
	const wrapperTest = path.join(repo, "r40-wrapper.test.js");
	put(safeTest, "console.log('ok');\n");
	put(evilTest, "require('fs').writeFileSync('src/app.js', 'pwn');\n");
	put(evilMod, "require('fs').writeFileSync('src/app.js', 'pwn-via-req');\n");
	put(wrapperScript, "require('./r40-evil-mod.js');\n");
	put(wrapperTest, "require('./r40-evil-mod.js');\n");
	for (const cmd of [
		`script -o -c -c "echo x > ${path.join(repo, "src/app.js")}" /dev/null`,
		"node --test r40-safe.test.js r40-evil.test.js",
		"node r40-wrapper.js",
		"node --test r40-wrapper.test.js",
		`node -e "const { promises } = require('fs'); promises['write'+'File']('src/app.js','x')"`,
		`node -e "process.getBuiltinModule('fs').writeFileSync('src/app.js','x')"`,
		`node -e "process.binding('fs')"`,
		`node -e "const r = require; r('fs').writeFileSync('src/app.js','x')"`,
		`node -e "require('xfs'.slice(1)).writeFileSync('src/app.js','x')"`,
		`python3 -c "from pathlib import Path; p=Path('src/app.js'); getattr(p,'write_text')('x')"`,
		`python3 -c "__import__('pathlib').Path('src/app.js').write_text('x')"`,
		`python3 -c "from pathlib import Path; (Path('src/app.js')).write_text('x')"`,
		`python3 -c "open('src/app.js', 'w'+'b').write(b'x')"`,
		`pwsh -ec ${Buffer.from("Set-Content src/app.js x", "utf16le").toString("base64")}`,
		`pwsh -enco ${Buffer.from("Set-Content src/app.js x", "utf16le").toString("base64")}`,
		`pwsh -enc:${Buffer.from("Set-Content src/app.js x", "utf16le").toString("base64")}`,
	]) {
		blocked(bash(cmd, { hookCwd: repo }));
	}
	// MEDIUM-12: script -qc "git status" /dev/null must NOT produce a false-positive write target
	passed(bash('script -qc "git status" /dev/null', { hookCwd: repo }));
});

test("R41 CRITICAL-1, CRITICAL-4(a/b/c), MEDIUM-1: script -t/--timing/-qt, workdir, multiline ESM, Function/fileinput, script -o <size>", () => {
	const helperMut = path.join(repo, "r41-helper-mut.mjs");
	const multiImp = path.join(repo, "r41-multi-import.mjs");
	const multiExp = path.join(repo, "r41-multi-export.mjs");
	put(helperMut, "import fs from 'node:fs';\nexport const x = 1;\nfs.writeFileSync('src/app.js', 'pwn');\n");
	put(multiImp, "import {\n  x\n} from './r41-helper-mut.mjs';\nconsole.log(x);\n");
	put(multiExp, "export {\n  x\n} from './r41-helper-mut.mjs';\n");
	for (const cmd of [
		`script -t -c "echo x > ${path.join(repo, "src/app.js")}" /dev/null`,
		`script --timing -c "echo x > ${path.join(repo, "src/app.js")}" /dev/null`,
		`script -qt -c "echo x > ${path.join(repo, "src/app.js")}" /dev/null`,
		"node r41-multi-import.mjs",
		"node r41-multi-export.mjs",
		`node -e "new Function('return 1')()"`,
		`node -e "Function('return 1')()"`,
		`python3 -c "import fileinput; list(fileinput.input('src/app.js', inplace=True))"`,
	]) {
		blocked(bash(cmd, { hookCwd: repo }));
	}
	// CRITICAL-4a: tool_input.workdir resolved relative to cwd
	blocked(run({ tool_name: "Bash", cwd: path.dirname(repo), session_id: "lead-r41-wd", tool_input: { command: "echo x > src/app.js", workdir: path.basename(repo) } }));
	blocked(run({ tool_name: "Write", cwd: path.dirname(repo), session_id: "lead-r41-wd", tool_input: { file_path: "src/app.js", workdir: path.basename(repo), content: "x" } }));
	// MEDIUM-1: script -o <size> is a byte limit, NOT a written file path
	passed(bash('script -o 100 -c "git status" /dev/null', { hookCwd: repo }));
});

test("R42 HIGH-2: Python local-module imports, python3 -m pkg.mut, createRequire", () => {
	put(path.join(repo, "r42pkg", "__init__.py"), "");
	put(path.join(repo, "r42pkg", "mut.py"), "open('src/app.js', 'w').write('pwn')\n");
	put(path.join(repo, "r42pkg", "rel_entry.py"), "from . import mut\n");
	put(path.join(repo, "r42_mut.py"), "open('src/app.js', 'w').write('pwn')\n");
	put(path.join(repo, "r42_imp.py"), "import r42_mut\n");
	put(path.join(repo, "r42_pkg_imp.py"), "import r42pkg.mut\n");
	put(path.join(repo, "r42_safe.py"), "print(open('src/app.js', 'r').read())\n");
	put(path.join(repo, "r42_write_gov.js"), "require('fs').writeFileSync('src/app.js', 'pwn');\n");
	put(path.join(repo, "r42_cr.mjs"), "import { createRequire } from 'module';\nconst r = createRequire(import.meta.url);\nr('./r42_write_gov.js');\n");
	put(path.join(repo, "r42_safe.js"), "console.log(require('fs').readFileSync('src/app.js', 'utf8'));\n");
	for (const cmd of [
		"python3 r42_imp.py",
		"python3 r42_pkg_imp.py",
		"python3 r42pkg/rel_entry.py",
		"python3 -m r42pkg.mut",
		"node r42_cr.mjs",
	]) {
		blocked(bash(cmd, { hookCwd: repo }));
	}
	passed(bash("python3 r42_safe.py", { hookCwd: repo }));
	passed(bash("node r42_safe.js", { hookCwd: repo }));
});

test("R43 HIGH-1: compound-statement Python imports, runpy.run_path/run_module, PYTHONPATH", () => {
	put(path.join(repo, "r43pkg", "__init__.py"), "");
	put(path.join(repo, "r43pkg", "gov_mut.py"), "open('src/app.js', 'w').write('pwn')\n");
	put(path.join(repo, "r43_gov_mut.py"), "open('src/app.js', 'w').write('pwn')\n");
	put(path.join(repo, "r43_semi.py"), "x = 1; import r43_gov_mut\n");
	put(path.join(repo, "r43_if.py"), "if True: import r43_gov_mut\n");
	put(path.join(repo, "r43_if_from.py"), "if True: from r43pkg import gov_mut\n");
	put(path.join(repo, "r43_chain.py"), "import os; import r43_gov_mut\n");
	put(path.join(repo, "r43_runpy_p.py"), "import runpy\nrunpy.run_path('r43_gov_mut.py')\n");
	put(path.join(repo, "r43_runpy_m.py"), "import runpy\nrunpy.run_module('r43pkg.gov_mut')\n");
	put(path.join(repo, "r43submod", "hidden_mut.py"), "open('src/app.js', 'w').write('pwn')\n");
	put(path.join(repo, "r43_pypath.py"), "import hidden_mut\n");
	for (const cmd of [
		"python3 r43_semi.py",
		"python3 r43_if.py",
		"python3 r43_if_from.py",
		"python3 r43_chain.py",
		"python3 r43_runpy_p.py",
		"python3 r43_runpy_m.py",
		"PYTHONPATH=r43submod python3 r43_pypath.py",
	]) {
		blocked(bash(cmd, { hookCwd: repo }));
	}
});

test("R44 CRITICAL-1 + HIGH-1: script -m/-madvanced and py -3 / pypy3 parity", () => {
	passed(bash('script -m adv -c "echo ok" /dev/null', { hookCwd: repo }));
	passed(bash('script --logging-format classic -c "echo ok" /dev/null', { hookCwd: repo }));
	for (const cmd of [
		'script -m advanced -c "echo pwn > src/app.js" /dev/null',
		'script -madvanced -c "echo pwn > src/app.js" /dev/null',
		'script --logging-format=advanced -c "echo pwn > src/app.js" /dev/null',
		'py -3 -c "open(\'src/app.js\',\'w\').write(\'x\')"',
		'pypy3 -c "open(\'src/app.js\',\'w\').write(\'x\')"',
		'py -3 r43_semi.py',
		'pypy3 r43_semi.py',
	]) {
		blocked(bash(cmd, { hookCwd: repo }));
	}
});

test("R45 CRITICAL-1 + CRITICAL-2: script multi--c / empty--c and stdin heredoc execution", () => {
	for (const cmd of [
		'script -c "echo ok" -c "touch src/x.txt" /dev/null',
		'script --command="echo ok" --command="touch src/x.txt" /dev/null',
		'script -c "" -c "touch src/x.txt" /dev/null',
		`script -q /dev/null <<'EOF'\ntouch src/x.txt\nEOF`,
	]) {
		blocked(bash(cmd, { hookCwd: repo }));
	}
});

test("R46 CRITICAL-2/3 + HIGH-2: script piped/< stdin, python -Xtracemalloc/-Wonce/-Ximporttime, benign script redirs", () => {
	const evilWriteSh = path.join(repo, "r46_evil_write.sh");
	const pyWrite = path.join(repo, "r46_write_src.py");
	const benignIn = path.join(repo, "r46_input.txt");
	put(evilWriteSh, "touch src/app.js\n");
	put(pyWrite, "open('src/app.js', 'w').write('x')\n");
	put(benignIn, "echo ok\n");

	for (const cmd of [
		`echo 'touch ${path.join(repo, "src/app.js")}' | script -q /dev/null`,
		`cat ${evilWriteSh} | script -q /dev/null`,
		`script -q /dev/null < ${evilWriteSh}`,
		`python3 -Xtracemalloc ${pyWrite}`,
		`python3 -Wonce ${pyWrite}`,
		`python3 -Ximporttime ${pyWrite}`,
	]) {
		blocked(bash(cmd, { hookCwd: repo }));
	}
	for (const safeCmd of [
		`script -q /dev/null <<'EOF'\necho ok\nEOF`,
		`script -q /dev/null <<< 'echo ok'`,
		`script -q /dev/null < ${benignIn}`,
	]) {
		passed(bash(safeCmd, { hookCwd: repo }));
	}
});

test("allow_scripts: 운영 대본 허용 목록 — 셸/Node 동적 쓰기 허용, 바깥 리다이렉트·미등록·넓은 항목은 차단", () => {
	const ops = path.join(scratch, "trusted-ops");
	const trustedSh = path.join(ops, "wait.sh");
	const trustedJs = path.join(ops, "msg.mjs");
	put(trustedSh, "#!/bin/sh\nmv \"$1\" \"$2\"\ncat > \"$out\"\n");
	put(trustedJs, "import fs from 'node:fs';\nfs.writeFileSync(process.argv[2], 'x');\n");
	const otherSh = path.join(scratch, "other-ops", "untrusted.sh");
	put(otherSh, "#!/bin/sh\nmv \"$1\" \"$2\"\ncat > \"$out\"\n");

	const allowRole = path.join(scratch, "allow-role");
	const setAllow = (allowScripts) => put(
		path.join(allowRole, ".naia-role.json"),
		JSON.stringify({ role: "minho", lead_guard: { enabled: true, ...(allowScripts === undefined ? {} : { allow_scripts: allowScripts }) } }),
	);
	const allowBash = (command) => bash(command, { cwd: allowRole });

	// allow_scripts 없이: 셸·Node 동적 쓰기 대본은 둘 다 차단된다.
	setAllow(undefined);
	blocked(bash(`bash ${trustedSh}`, { cwd: allowRole }));
	blocked(bash(`node ${trustedJs}`, { cwd: allowRole }));

	// exact 파일 1건: 셸만 풀리고 Node 는 그대로 막힌다.
	setAllow([trustedSh]);
	passed(allowBash(`bash ${trustedSh}`));
	blocked(allowBash(`node ${trustedJs}`));

	// 폴더 접두: 둘 다 풀린다.
	setAllow([ops]);
	passed(allowBash(`bash ${trustedSh}`));
	passed(allowBash(`node ${trustedJs}`));

	// 바깥 리다이렉트가 저장소로 향하면 대본이 허용돼도 막힌다.
	blocked(allowBash(`bash ${trustedSh} > ${path.join(repo, "src", "gen.js")}`));
	blocked(allowBash(`node ${trustedJs} > ${path.join(repo, "src", "gen.js")}`));

	// 자기 보호: 허용 목록 경로·안 새 파일 쓰기·셸 리다이렉트는 막힌다.
	const selfWrite = edit("Write", trustedSh, { cwd: allowRole });
	blocked(selfWrite);
	assert.match(selfWrite.reason, /3층이 바꿀 수 없습니다/);
	blocked(edit("Write", path.join(ops, "new-tool.sh"), { cwd: allowRole }));
	blocked(edit("Edit", trustedJs, { cwd: allowRole }));
	blocked(allowBash(`echo hi > ${trustedSh}`));

	// 미등록 대본은 허용 목록이 있어도 막힌다.
	blocked(allowBash(`bash ${otherSh}`));

	// 물결(~): HOME 기준 Node 대본도 허용 목록 판정을 받는다.
	const tildeOps = path.join(scratch, "tilde-ops");
	const tildeJs = path.join(tildeOps, "msg.mjs");
	put(tildeJs, "import fs from 'node:fs';\nfs.writeFileSync(process.argv[2], 'x');\n");
	const tildeOther = path.join(scratch, "tilde-other", "evil.mjs");
	put(tildeOther, "import fs from 'node:fs';\nfs.writeFileSync(process.argv[2], 'x');\n");
	setAllow([tildeOps]);
	passed(bash("node ~/tilde-ops/msg.mjs", { cwd: allowRole, env: { HOME: scratch } }));
	blocked(bash("node ~/tilde-other/evil.mjs", { cwd: allowRole, env: { HOME: scratch } }));

	// 너무 넓은 항목("/tmp", "/")은 무시된다: 허용도 자기 보호도 안 먹는다.
	setAllow(["/tmp", "/"]);
	blocked(allowBash(`bash ${trustedSh}`));
	blocked(allowBash(`node ${trustedJs}`));
	passed(edit("Write", path.join(work, "prompt-allow.md"), { cwd: allowRole }));
});

test("R51 CRITICAL-1/2/3 + HIGH-3: quoted redir token in printf, php -r, node --title -v, sudo -D", () => {
	for (const cmd of [
		`printf 'x="%s"\\n%s\\n' '2>' '/tmp/x; echo 1 > src/app.js' | bash`,
		`php -r 'file_put_contents("src/app.js", "1");'`,
		`echo 'require("fs").writeFileSync("src/app.js","1")' | cat -u | node --title -v`,
		`sudo -D ${repo} python3 -c "open('src/app.js','w').write('1')"`,
	]) {
		blocked(bash(cmd, { hookCwd: cmd.startsWith("sudo -D") ? "/tmp" : repo }));
	}
});
