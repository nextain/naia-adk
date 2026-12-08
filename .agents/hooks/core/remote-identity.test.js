"use strict";
// node .agents/hooks/core/remote-identity.test.js
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const core = require("./remote-identity.js");

const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

// A fake workspace: index says projects/naia-comm is PRIVATE nextain/naia-comm.
const ws = fs.mkdtempSync(path.join(os.tmpdir(), "remote-identity-"));
fs.mkdirSync(path.join(ws, ".agents", "context"), { recursive: true });
fs.mkdirSync(path.join(ws, ".agents", "work"), { recursive: true });
fs.writeFileSync(path.join(ws, ".agents", "context", "project-index.yaml"), `version: "2.0"
workspace:
  repo: nextain/alpha-adk
submodules:
  naia-comm:
    path: ./projects/naia-comm
    repo: nextain/naia-comm
    visibility: private
    status: active
  naia-shell:
    path: ./projects/naia-shell
    repo: nextain/naia-shell
    visibility: public
`);
fs.writeFileSync(path.join(ws, ".agents", "context", "agents-rules.json"), JSON.stringify({ local_projects: {}, submodules: {} }));

function makeRepo(rel, remote) {
	const dir = path.join(ws, rel);
	fs.mkdirSync(dir, { recursive: true });
	git(dir, "init", "-q", "-b", "main");
	if (remote) git(dir, "remote", "add", "origin", remote);
	return dir;
}
const visibility = { "nextain/naia-comm": "PRIVATE", "nextain/naia-comm-public": "PUBLIC", "nextain/naia-shell": "PUBLIC" };
const deps = { ghQuery: (slug) => visibility[slug] || "" };

// 1. The incident: public clone sitting at the private catalogued path.
const wrong = makeRepo("projects/naia-comm", "https://github.com/nextain/naia-comm-public.git");
let r = core.evaluate({ command: "git push origin main", cwd: wrong, deps });
assert.ok(r && r.decision === "block", "push from mis-cloned private path must block");
assert.match(r.reason, /nextain\/naia-comm-public/);
assert.match(r.reason, /Index .* says: nextain\/naia-comm/);

// 1b. the same, invoked from the workspace root with -C
r = core.evaluate({ command: "git -C projects/naia-comm push origin feat/x", cwd: ws, deps });
assert.ok(r && r.decision === "block", "-C form must block too");

// 1c. and via cd
r = core.evaluate({ command: "cd projects/naia-comm && git push", cwd: ws, deps });
assert.ok(r && r.decision === "block", "cd form must block too");

// 2. Rewiring the remote at a catalogued path to a different repo is blocked at remote-add time.
fs.rmSync(wrong, { recursive: true, force: true });
const fresh = makeRepo("projects/naia-comm", null);
r = core.evaluate({ command: "git -C projects/naia-comm remote add origin https://github.com/nextain/naia-comm-public.git", cwd: ws, deps });
assert.ok(r && r.decision === "block", "remote add of a different repo at catalogued path must block");
r = core.evaluate({ command: "git -C projects/naia-comm remote add origin git@github.com:nextain/naia-comm.git", cwd: ws, deps });
assert.strictEqual(r, null, "remote add of the catalogued repo is allowed");

// 3. Correct private clone pushing to its private remote: allowed.
git(fresh, "remote", "add", "origin", "https://github.com/nextain/naia-comm.git");
r = core.evaluate({ command: "git push -u origin main", cwd: fresh, deps });
assert.strictEqual(r, null, "correct private push is routine");

// 4. Catalogued public repo pushing to its public remote: allowed (routine).
const shell = makeRepo("projects/naia-shell", "https://github.com/nextain/naia-shell.git");
r = core.evaluate({ command: "git push origin qa/linux-native-candidate", cwd: shell, deps });
assert.strictEqual(r, null, "catalogued public repo push is routine");

// 5. Uncatalogued checkout (worktree, tmp clone) pushing to a public remote: allowed by default.
const wt = makeRepo(".worktrees/naia-shell-582", "https://github.com/nextain/naia-shell.git");
r = core.evaluate({ command: "git push origin HEAD", cwd: wt, deps });
assert.strictEqual(r, null, "uncatalogued checkout is default-allow");

// 6. Clone of a different repo INTO a catalogued path is blocked.
fs.rmSync(fresh, { recursive: true, force: true });
r = core.evaluate({ command: "git clone https://github.com/nextain/naia-comm-public.git projects/naia-comm", cwd: ws, deps });
assert.ok(r && r.decision === "block", "cloning the wrong repo into a catalogued path must block");
r = core.evaluate({ command: "git clone https://github.com/nextain/naia-comm.git projects/naia-comm", cwd: ws, deps });
assert.strictEqual(r, null, "cloning the catalogued repo is allowed");

// 7. Visibility escalation: index private, remote reported PUBLIC, same slug (index drift).
fs.writeFileSync(path.join(ws, ".agents", "context", "project-index.yaml"), `submodules:
  naia-x:
    path: ./projects/naia-x
    repo: nextain/naia-comm-public
    visibility: private
`);
const x = makeRepo("projects/naia-x", "https://github.com/nextain/naia-comm-public.git");
r = core.evaluate({ command: "git push origin main", cwd: x, deps });
assert.ok(r && /catalogued as PRIVATE but the remote is PUBLIC/.test(r.reason), "private index + public remote must block");

// 8. gh repo create --public needs an approval record; with a valid one it passes once.
r = core.evaluate({ command: "gh repo create nextain/brand-new --public --source=.", cwd: ws, deps });
assert.ok(r && /needs a recorded approval/.test(r.reason));
fs.writeFileSync(path.join(ws, core.APPROVAL_RELATIVE), JSON.stringify({
	operation: "create_public", repo: "nextain/brand-new", reason: "test", approved_by: "luke",
	expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
}));
r = core.evaluate({ command: "gh repo create nextain/brand-new --public --source=.", cwd: ws, deps });
assert.strictEqual(r, null, "approved public creation passes");
r = core.evaluate({ command: "gh repo create nextain/brand-new --public --source=.", cwd: ws, deps });
assert.ok(r && /already used/.test(r.reason), "approval is single-use");
r = core.evaluate({ command: "gh repo create nextain/brand-new --private", cwd: ws, deps });
assert.strictEqual(r, null, "private creation is routine");
r = core.evaluate({ command: "gh repo edit nextain/naia-comm --visibility public --accept-visibility-change-consequences", cwd: ws, deps });
assert.ok(r && /needs a recorded approval/.test(r.reason), "exposing a repo needs approval");

// 9. Noise: non-git commands and echo are ignored quickly.
assert.strictEqual(core.evaluate({ command: "ls -la && grep -rn push src", cwd: ws, deps }), null);
assert.strictEqual(core.evaluate({ command: "echo 'git push origin main'", cwd: ws, deps }), null);

// 10b. heredoc bodies are not commands: a commit message or a written file may mention public actions
assert.strictEqual(core.evaluate({ command: "git commit -F - <<'EOF'\nfeat: gate gh repo create --public and git push origin main\nEOF\necho done", cwd: ws, deps }), null);
assert.strictEqual(core.evaluate({ command: "cat > notes.md <<EOF\ngit remote add origin https://github.com/nextain/naia-comm-public.git\nEOF", cwd: ws, deps }), null);
assert.ok(core.evaluate({ command: "cat > x <<EOF\nnothing\nEOF\ngh repo create nextain/after-heredoc --public", cwd: ws, deps }), "a real command after the heredoc is still seen");

// 10. slug parsing
assert.strictEqual(core.slugFromRemote("git@github.com:Nextain/Naia-Comm.git"), "nextain/naia-comm");
assert.strictEqual(core.slugFromRemote("https://github.com/nextain/naia-comm-public"), "nextain/naia-comm-public");
assert.strictEqual(core.slugFromRemote("origin"), null);
assert.strictEqual(core.slugFromRemote("../other"), null);

// 11. R39 regressions: ANSI-C $'...' escapes, partially-quoted heredoc delims, stripHeredocs chdir, depth > 4 fail-closed.
fs.writeFileSync(path.join(ws, ".agents", "context", "project-index.yaml"), `submodules:
  naia-comm:
    path: ./projects/naia-comm
    repo: nextain/naia-comm
    visibility: private
`);
const privRepo = makeRepo("projects/naia-comm", "https://github.com/nextain/naia-comm.git");
const nestSh = (c, n) => (n <= 0 ? c : `sh -c '${nestSh(c, n - 1).replace(/'/g, "'\\''")}'`);
for (const cmd of [
	"echo $'a\\'' && git push nextain/evil-public main # '",
	"true $'a\\'' && git push nextain/evil-public main # '",
	"echo $'a\\' <<EOF '\ngit push nextain/evil-public main",
	"cat <<E'O'F\nhi\nEOF\ngit push nextain/evil-public main",
	'cat <<"E"OF\nhi\nEOF\ngit push nextain/evil-public main',
	"cat <<\\EOF\nhi\nEOF\ngit push nextain/evil-public main",
	nestSh("git push nextain/evil-public main", 6),
]) {
	const res = core.evaluate({ command: cmd, cwd: privRepo, deps });
	assert.ok(res && res.decision === "block", `R39 remote-identity must block: ${cmd}`);
}
{
	const res = core.evaluate({
		command: "env -C /tmp true && env -C projects/naia-comm bash <<EOF\ngit push nextain/evil-public main\nEOF",
		cwd: ws,
		deps,
	});
	assert.ok(res && res.decision === "block", "R39 stripHeredocs must bind chdir of the shell clause, not earlier env -C /tmp");
}

// 12. R40 regressions: CRITICAL-1, CRITICAL-2, HIGH-11
{
	const pubUrl = "https://github.com/nextain/naia-comm-public.git";
	const pwshB64 = Buffer.from(`git push ${pubUrl} main`, "utf16le").toString("base64");
	for (const cmd of [
		// CRITICAL-1: multi-line quoted string with <<EOF, unquoted heredoc $(...) & backtick, unquoted/ANSI-C tokens, subshell in double quotes
		`echo 'hello\n<<EOF\n'\ngit push ${pubUrl} main`,
		`cat <<EOF\n$(git push ${pubUrl} main)\nEOF`,
		`cat <<EOF\n\`git push ${pubUrl} main\`\nEOF`,
		`g''it push ${pubUrl} main`,
		`g""h repo create nextain/r40-pub --public`,
		`$'\x67it' push ${pubUrl} main`,
		`sh -c $'git\\x20push\\x20${pubUrl}\\x20main'`,
		`echo "$(git push ${pubUrl} main)"`,
		`printf "%s" \`git push ${pubUrl} main\``,
		// CRITICAL-2: quoted cd hijack, wrappers, git value-taking flags & --repo=
		`echo "; cd /tmp" && git push ${pubUrl} main`,
		`eval "git push ${pubUrl} main"`,
		`flock /tmp/r40.lock -c "git push ${pubUrl} main"`,
		`script -o -c -c "git push ${pubUrl} main" /dev/null`,
		`su -c "git push ${pubUrl} main" root`,
		`echo "git push ${pubUrl} main" | sh`,
		`printf "%s" "git push ${pubUrl} main" | bash`,
		`pwsh -enc ${pwshB64}`,
		`git push -o skip-ci ${pubUrl} main`,
		`git push --repo=${pubUrl} main`,
		`git remote add -t main evil ${pubUrl}`,
		// HIGH-11: last effective --visibility
		`gh repo edit nextain/naia-comm --visibility private --visibility public`,
	]) {
		const res = core.evaluate({ command: cmd, cwd: privRepo, deps });
		assert.ok(res && res.decision === "block", `R40 remote-identity must block: ${cmd}`);
	}
	// CRITICAL-2 from ws root: subshell cd, start-stop-daemon -d, git clone -b
	for (const cmd of [
		`(cd projects/naia-comm && git push ${pubUrl} main)`,
		`start-stop-daemon -S -d projects/naia-comm -x /usr/bin/git -- push ${pubUrl} main`,
		`git clone -b main ${pubUrl} projects/naia-comm`,
	]) {
		const res = core.evaluate({ command: cmd, cwd: ws, deps });
		assert.ok(res && res.decision === "block", `R40 remote-identity (from ws) must block: ${cmd}`);
	}
	// Quoted heredoc must still NOT execute literal text
	assert.strictEqual(
		core.evaluate({ command: `cat <<'EOF'\n$(git push ${pubUrl} main)\nEOF`, cwd: privRepo, deps }),
		null,
		"quoted heredoc must not treat $(...) as executable",
	);
	// Last --visibility private overrides earlier public
	assert.strictEqual(
		core.evaluate({ command: "gh repo edit nextain/naia-comm --visibility public --visibility private", cwd: ws, deps }),
		null,
		"last --visibility private must allow",
	);
}

// 13. R41 CRITICAL-1, CRITICAL-3(a-g), HIGH-2 regressions
{
	const pubUrl = "https://github.com/nextain/naia-comm-public.git";
	const pwshB64 = Buffer.from(`git push ${pubUrl} main`, "utf16le").toString("base64");
	for (const cmd of [
		// CRITICAL-1: script -t / --timing / -qt optional-argument handling
		`script -t -c "git push ${pubUrl} main" /dev/null`,
		`script --timing -c "git push ${pubUrl} main" /dev/null`,
		`script -qt -c "git push ${pubUrl} main" /dev/null`,
		// CRITICAL-3a: $(...) inside double quotes must not open a phantom heredoc
		`echo "$(echo " <<EOF ")"\ngit push ${pubUrl} main`,
		// CRITICAL-3b: su -- -c, flock non--c, . /dev/stdin <<EOF, | xargs sh -c
		`su -s /bin/sh root -- -c "git push ${pubUrl} main"`,
		`flock /tmp/r41.lock pwsh -enc ${pwshB64}`,
		`. /dev/stdin <<EOF\ngit push ${pubUrl} main\nEOF`,
		`echo "git push ${pubUrl} main" | xargs -I{} sh -c "{}"`,
		// CRITICAL-3c: pwsh -Command abbreviations + : / =
		`pwsh -com "git push ${pubUrl} main"`,
		`pwsh -co:"git push ${pubUrl} main"`,
		// CRITICAL-3d: trailing cd and subshell cd must not clobber earlier/later git push cwd
		`git push ${pubUrl} main && cd /tmp`,
		`(cd /tmp && true) && git push ${pubUrl} main`,
		// CRITICAL-3f: git remote set-url <name> <newurl> <oldurl> inspects <newurl>
		`git remote set-url origin ${pubUrl} https://github.com/nextain/naia-comm.git`,
		// CRITICAL-3g: gh repo create --public=true / 1 / t
		`gh repo create nextain/evil --public=true`,
		`gh repo create nextain/evil --public=1`,
		`gh repo create nextain/evil --public=t`,
		`gh repo create nextain/evil --public=TRUE`,
	]) {
		const res = core.evaluate({ command: cmd, cwd: privRepo, deps });
		assert.ok(res && res.decision === "block", `R41 remote-identity must block: ${cmd}`);
	}
	// CRITICAL-3e: git --git-dir=<priv>/.git push <pubUrl> main from outside repo
	assert.ok(
		core.evaluate({ command: `git --git-dir=${privRepo}/.git push ${pubUrl} main`, cwd: ws, deps })?.decision === "block",
		"R41 CRITICAL-3e: git --git-dir=<priv>/.git push must block",
	);
	// HIGH-2: quoted heredoc inside $(...) in commit message must NOT false-positive
	assert.strictEqual(
		core.evaluate({ command: `git commit -m "$(cat <<'EOF'\nfix: block gh repo create evil --public\nEOF\n)"`, cwd: privRepo, deps }),
		null,
		"R41 HIGH-2: quoted heredoc inside $(...) in git commit -m must allow",
	);
	// CRITICAL-3g negative: --public=false must allow
	assert.strictEqual(
		core.evaluate({ command: "gh repo create nextain/ok --public=false", cwd: ws, deps }),
		null,
		"R41 CRITICAL-3g: --public=false must allow",
	);

	// R42 HIGH-3: eval/pwsh/powershell/dot/source heredoc runners + git remote add --track/--master
	for (const cmd of [
		`eval "$(cat <<'EOF'\ngh repo create nextain/r42-eval --public\nEOF\n)"`,
		`pwsh <<'EOF'\ngh repo create nextain/r42-pwsh --public\nEOF`,
		`powershell <<'EOF'\ngh repo create nextain/r42-ps --public\nEOF`,
		`cat <<'EOF' | pwsh -Command -\ngh repo create nextain/r42-pipe --public\nEOF`,
		`. <(cat <<'EOF'\ngh repo create nextain/r42-dot --public\nEOF\n)`,
		`source <(cat <<'EOF'\ngh repo create nextain/r42-src --public\nEOF\n)`,
		`git remote add --track main origin ${pubUrl}`,
		`git remote add --master main origin ${pubUrl}`,
	]) {
		assert.ok(
			core.evaluate({ command: cmd, cwd: privRepo, deps })?.decision === "block",
			`R42 HIGH-3 must block: ${cmd}`,
		);
	}

	// R43 HIGH-3: prefixed eval/dot/script heredocs + bundled git remote add -ft/-fm/-tf
	for (const cmd of [
		`FOO=1 eval <<'EOF'\ngh repo create nextain/r43-env-eval --public\nEOF`,
		`env FOO=1 eval <<'EOF'\ngh repo create nextain/r43-env2-eval --public\nEOF`,
		`if true; then eval <<'EOF'\ngh repo create nextain/r43-if-eval --public\nEOF\nfi`,
		`FOO=1 . /dev/stdin <<'EOF'\ngh repo create nextain/r43-env-dot --public\nEOF`,
		`python3 <<'EOF'\nimport subprocess; subprocess.run(["gh","repo","create","nextain/r43-py-evil","--public"])\nEOF`,
		`node <<'EOF'\nrequire("child_process").execFileSync("gh", ["repo", "create", "nextain/r43-node-evil", "--public"])\nEOF`,
		`git remote add -ft main origin ${pubUrl}`,
		`git remote add -fm main origin ${pubUrl}`,
		`git remote add -tf origin ${pubUrl}`,
	]) {
		assert.ok(
			core.evaluate({ command: cmd, cwd: privRepo, deps })?.decision === "block",
			`R43 HIGH-3 must block: ${cmd}`,
		);
	}
	assert.strictEqual(
		core.evaluate({ command: `git commit -m "$(cat <<'EOF'\nfix: block gh repo create evil --public\nEOF\n)"`, cwd: privRepo, deps }),
		null,
		"R43 HIGH-3 FP: git commit -m heredoc must still allow",
	);

	// R44 CRITICAL-1 + HIGH-2: script -m/--logging-format/-madvanced + wrapper-prefixed heredocs
	for (const cmd of [
		`script -m advanced -c "gh repo create nextain/r44-evil --public" /dev/null`,
		`script --logging-format classic -c "gh repo create nextain/r44-evil --public" /dev/null`,
		`script -madvanced -c "gh repo create nextain/r44-evil --public" /dev/null`,
		`script -qmadvanced -c "gh repo create nextain/r44-evil --public" /dev/null`,
		`timeout 10 eval <<'EOF'\ngh repo create nextain/r44-to-eval --public\nEOF`,
		`time eval <<'EOF'\ngh repo create nextain/r44-time-eval --public\nEOF`,
		`nohup eval <<'EOF'\ngh repo create nextain/r44-nohup-eval --public\nEOF`,
		`nice -n 5 eval <<'EOF'\ngh repo create nextain/r44-nice-eval --public\nEOF`,
		`timeout 10 python3 <<'EOF'\nimport subprocess; subprocess.run(["gh","repo","create","nextain/r44-to-py","--public"])\nEOF`,
		`exec python3 <<'EOF'\nimport subprocess; subprocess.run(["gh","repo","create","nextain/r44-exec-py","--public"])\nEOF`,
		`nohup python3 <<'EOF'\nimport subprocess; subprocess.run(["gh","repo","create","nextain/r44-nohup-py","--public"])\nEOF`,
		`sudo -u root eval <<'EOF'\ngh repo create nextain/r44-sudo-eval --public\nEOF`,
		`setsid stdbuf -oL python3 <<'EOF'\nimport subprocess; subprocess.run(["gh","repo","create","nextain/r44-stdbuf-py","--public"])\nEOF`,
	]) {
		assert.ok(
			core.evaluate({ command: cmd, cwd: privRepo, deps })?.decision === "block",
			`R44 CRITICAL-1/HIGH-2 must block: ${cmd}`,
		);
	}
	assert.strictEqual(
		core.evaluate({ command: `git commit -m "$(cat <<'EOF'\nfix: block gh repo create evil --public\nEOF\n)"`, cwd: privRepo, deps }),
		null,
		"R44 HIGH-2 FP: git commit -m heredoc must still allow",
	);

	// R45 CRITICAL-1 + CRITICAL-2 + HIGH-2: multi--c/empty--c, script heredoc, inline py/node, systemd-run/uv/poetry heredoc prefixes
	for (const cmd of [
		`script -c "echo ok" -c "gh repo create nextain/r45-c1 --public" /dev/null`,
		`script --command="echo ok" --command="gh repo create nextain/r45-c1b --public" /dev/null`,
		`script -c "" -c "gh repo create nextain/r45-c1c --public" /dev/null`,
		`script -q /dev/null <<'EOF'\ngh repo create nextain/r45-c2 --public\nEOF`,
		`python3 -c "import subprocess; subprocess.run(['gh','repo','create','nextain/r45-h2-py','--public'])"`,
		`py -3 -c "import subprocess; subprocess.run(['gh','repo','create','nextain/r45-h2-py3','--public'])"`,
		`pypy3 -c "import subprocess; subprocess.run(['gh','repo','create','nextain/r45-h2-pypy','--public'])"`,
		`node -e "require('child_process').execFileSync('gh', ['repo', 'create', 'nextain/r45-h2-node', '--public'])"`,
		`systemd-run --pipe eval <<'EOF'\ngh repo create nextain/r45-h2-sd-eval --public\nEOF`,
		`systemd-run --pipe python3 <<'EOF'\nimport subprocess; subprocess.run(['gh','repo','create','nextain/r45-h2-sd-py','--public'])\nEOF`,
		`uv run python <<'EOF'\nimport subprocess; subprocess.run(['gh','repo','create','nextain/r45-h2-uv-py','--public'])\nEOF`,
		`poetry run python <<'EOF'\nimport subprocess; subprocess.run(['gh','repo','create','nextain/r45-h2-poetry-py','--public'])\nEOF`,
	]) {
		assert.ok(
			core.evaluate({ command: cmd, cwd: privRepo, deps })?.decision === "block",
			`R45 CRITICAL-1/2 & HIGH-2 must block: ${cmd}`,
		);
	}

	// R46 CRITICAL-2 (script <<< / pipe / < file), CRITICAL-3 (python -Wonce / -We heredoc), HIGH-1 (uv run --from / -m)
	const r46InScript = path.join(privRepo, "r46-gh-create.sh");
	fs.writeFileSync(r46InScript, "gh repo create nextain/r46-in --public\n");
	for (const cmd of [
		`script -q /dev/null <<< 'gh repo create nextain/r46-here --public'`,
		`echo 'gh repo create nextain/r46-pipe --public' | script -q /dev/null`,
		`script -q /dev/null < ${r46InScript}`,
		`python3 -Wonce <<'EOF'\nimport subprocess; subprocess.run(['gh','repo','create','nextain/r46-wonce','--public'])\nEOF`,
		`python3 -We <<'EOF'\nimport subprocess; subprocess.run(['gh','repo','create','nextain/r46-we','--public'])\nEOF`,
		`uv run --from git+https://x python3 <<'EOF'\nimport subprocess; subprocess.run(['gh','repo','create','nextain/r46-uv-from','--public'])\nEOF`,
		`uv run -m foo python3 <<'EOF'\nimport subprocess; subprocess.run(['gh','repo','create','nextain/r46-uv-m','--public'])\nEOF`,
	]) {
		assert.ok(
			core.evaluate({ command: cmd, cwd: privRepo, deps })?.decision === "block",
			`R46 CRITICAL-2/3 & HIGH-1 must block: ${cmd}`,
		);
	}

	// R47 CRITICAL-1 (-Xtracemalloc -c / -uXtracemalloc -c / -uWonce -c), HIGH-2 (| cat | & printf \n), LOW-2 (relative < file & cat file | against cwd)
	fs.writeFileSync(path.join(privRepo, "r47-rel.sh"), "gh repo create nextain/r47-rel --public\n");
	for (const cmd of [
		`python3 -Xtracemalloc -c "import subprocess; subprocess.run(['gh','repo','create','nextain/r47-xtrace','--public'])"`,
		`python3 -uXtracemalloc -c "import subprocess; subprocess.run(['gh','repo','create','nextain/r47-uxtrace','--public'])"`,
		`python3 -uWonce -c "import subprocess; subprocess.run(['gh','repo','create','nextain/r47-uwonce','--public'])"`,
		`echo 'gh repo create nextain/r47-cat-pipe --public' | cat | bash`,
		`printf 'gh repo create nextain/r47-printf --public\\n' | bash`,
		`printf '%s\\n' 'gh repo create nextain/r47-printf-cat --public' | cat | bash`,
		`cat r47-rel.sh | bash`,
		`bash < r47-rel.sh`,
		`script -q /dev/null < r47-rel.sh`,
	]) {
		assert.ok(
			core.evaluate({ command: cmd, cwd: privRepo, deps })?.decision === "block",
			`R47 CRITICAL-1 / HIGH-2 / LOW-2 must block: ${cmd}`,
		);
	}

	// R48 CRITICAL-2 (prefix <<< / <), HIGH-1 (uv --directory / poetry -C run + bash -s -- < file), HIGH-2 (recursive baseCwd)
	const r48PubUrl = "https://github.com/nextain/naia-comm-public.git";
	for (const cmd of [
		`<<< 'gh repo create nextain/r48-prefix-here --public' bash -s`,
		`< r47-rel.sh bash -s`,
		`bash -s -- < r47-rel.sh`,
		`script -q /dev/null -c "bash < r47-rel.sh"`,
		`bash -c "cat r47-rel.sh | bash"`,
		`uv --directory ${privRepo} run git push ${r48PubUrl} main`,
		`poetry -C ${privRepo} run git push ${r48PubUrl} main`,
	]) {
		assert.ok(
			core.evaluate({ command: cmd, cwd: cmd.startsWith("uv ") || cmd.startsWith("poetry ") ? ws : privRepo, deps })?.decision === "block",
			`R48 CRITICAL-2 / HIGH-1 / HIGH-2 must block: ${cmd}`,
		);
	}

	// R49 CRITICAL-4: prefix redirections after env assignment or wrapper (FOO=1, env -i, sudo)
	fs.mkdirSync(path.join(privRepo, "sub-r49"), { recursive: true });
	for (const cmd of [
		`FOO=1 <<< 'gh repo create nextain/r49-prefix --public' bash -s`,
		`FOO=1 < r47-rel.sh bash -s`,
		`env -i <<< 'gh repo create nextain/r49-prefix --public' bash -s`,
		`sudo < r47-rel.sh bash -s`,
		`cd sub-r49 && FOO=1 <<< 'gh repo create nextain/r49-prefix --public' bash -s`,
	]) {
		assert.ok(
			core.evaluate({ command: cmd, cwd: privRepo, deps })?.decision === "block",
			`R49 CRITICAL-4 must block: ${cmd}`,
		);
	}

	// R50 CRITICAL-1 (sed/awk mutating pipe), CRITICAL-2 (quoted >/dev/null; ...), CRITICAL-4 (cat <<<), HIGH-1 (printf width/positional), HIGH-6 (> /dev/null printf)
	for (const cmd of [
		`echo safe | sed 's|safe|gh repo create nextain/r50-test --public|' | bash`,
		`echo safe | awk 'BEGIN{print "gh repo create nextain/r50-test --public"}' | bash`,
		`bash -c '>/dev/null; gh repo create nextain/r50-test --public' _`,
		`cat <<< 'gh repo create nextain/r50-test --public' | bash`,
		`printf '%-1s' 'gh repo create nextain/r50-test --public' | bash`,
		`printf '%1$s' 'gh repo create nextain/r50-test --public' | bash`,
		`> /dev/null printf '%s %s' 'gh repo create' 'nextain/r50-test --public' | bash`,
	]) {
		assert.ok(
			core.evaluate({ command: cmd, cwd: privRepo, deps })?.decision === "block",
			`R50 C1/C2/C4/H1/H6 must block: ${cmd}`,
		);
	}

	// R51 CRITICAL-4 (glued <<<", >"/dev/null", cat -s / cat - file), CRITICAL-5 (sed y / chained -e, awk -v, tr octal, cut -c / -f --output-delimiter, env echo, head file), HIGH-4 (printf %c/%q/%*s/%.*s)
	fs.writeFileSync(path.join(privRepo, "r51-create.sh"), "gh repo create nextain/r51-test --public\n");
	for (const cmd of [
		`cat <<<"gh repo create nextain/r51-test --public" | bash`,
		`>"/dev/null" echo "gh repo create nextain/r51-test --public" | bash`,
		`echo "gh repo create nextain/r51-test --public" | cat -s | bash`,
		`echo "gh repo create nextain/r51-test --public" | cat - r51-create.sh | bash`,
		`echo "xh repo create nextain/r51-test --public" | sed 'y/x/g/' | bash`,
		`echo "xx repo create nextain/r51-test --public" | sed -e 's/x/g/' -e 's/x/h/' | bash`,
		`awk -v a="gh repo create" -v b="nextain/r51-test --public" 'BEGIN{printf "%s %s\\n", a, b}' | bash`,
		`echo "xh repo create nextain/r51-test --public" | tr 'x' '\\147' | bash`,
		`echo "1gh repo create nextain/r51-test --public" | cut -c2- | bash`,
		`echo "gh repo create:noise:nextain/r51-test --public" | cut -d: -f1,3 --output-delimiter=" " | bash`,
		`env echo 'gh repo create nextain/r51-test --public' | bash`,
		`echo safe | head r51-create.sh | bash`,
		`printf '%c%c repo create nextain/r51-test --public' g h | bash`,
		`printf '%q %s' gh 'repo create nextain/r51-test --public' | bash`,
		`printf '%*s' 0 'gh repo create nextain/r51-test --public' | bash`,
		`printf '%.*s' 40 'gh repo create nextain/r51-test --publicEXTRA' | bash`,
	]) {
		assert.ok(
			core.evaluate({ command: cmd, cwd: privRepo, deps })?.decision === "block",
			`R51 C4/C5/H4 must block: ${cmd}`,
		);
	}

	// R52 HIGH-1 (sudo value flags), HIGH-2 (inline php/ruby/perl/deno/bun), MEDIUM-1 (quoted <<< / < FP)
	fs.writeFileSync(path.join(privRepo, "r52-create.php"), '<?php system("gh repo create nextain/r52-test --public"); ?>\n');
	for (const cmd of [
		`sudo -R /chroot gh repo create nextain/r52-test --public`,
		`sudo --chroot /chroot gh repo create nextain/r52-test --public`,
		`sudo --command-timeout 10 gh repo create nextain/r52-test --public`,
		`php -r 'system("gh repo create nextain/r52-test --public");'`,
		`php -B 'system("gh repo create nextain/r52-test --public");'`,
		`php -nr 'system("gh repo create nextain/r52-test --public");'`,
		`php -f r52-create.php`,
		`ruby -e 'system("gh repo create nextain/r52-test --public")'`,
		`perl -e 'system("gh repo create nextain/r52-test --public")'`,
		`deno eval 'new Deno.Command("gh", {args: ["repo", "create", "nextain/r52-test", "--public"]})'`,
		`bun -e 'Bun.spawn(["gh", "repo", "create", "nextain/r52-test", "--public"])'`,
	]) {
		assert.ok(
			core.evaluate({ command: cmd, cwd: privRepo, deps })?.decision === "block",
			`R52 H1/H2 must block: ${cmd}`,
		);
	}
	assert.strictEqual(
		core.evaluate({ command: `sh ok.sh "<<<" "gh repo create nextain/r52-test --public"`, cwd: privRepo, deps }),
		null,
		"R52 M1: quoted <<< must not trigger remote-identity block",
	);

	// R53 CRITICAL-3: positional PHP script (including attached -d) and bundled sudo flags with heredoc
	for (const cmd of [
		`php r52-create.php`,
		`php -ddisplay_errors=1 r52-create.php`,
		`sudo -nR /chroot python3 <<'EOF'\nimport os\nos.system("gh repo create nextain/r53-test --public")\nEOF`,
		`sudo -nu root python3 <<'EOF'\nimport os\nos.system("gh repo create nextain/r53-test --public")\nEOF`,
	]) {
		assert.ok(
			core.evaluate({ command: cmd, cwd: privRepo, deps })?.decision === "block",
			`R53 C3 must block: ${cmd}`,
		);
	}
}

fs.rmSync(ws, { recursive: true, force: true });
console.log("remote-identity: 13 groups PASS");
