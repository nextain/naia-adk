import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

test('L1 promoted helpers exist under scripts/lib and export required symbols', async () => {
  const specs = [
    ['scripts/lib/agent-context.mjs', ['readAgentWorkspaceFiles']],
    ['scripts/lib/backend-child-environment.mjs', ['buildBackendChildEnvironment']],
    ['scripts/lib/discord-gateway.mjs', ['DiscordGatewaySession']],
    ['scripts/lib/discord-config.mjs', ['loadMessengerConfig', 'FileCredentialResolver']],
    ['scripts/lib/instance-paths.mjs', ['messengerInstancePaths']],
  ];
  for (const [rel, symbols] of specs) {
    const abs = path.join(repoRoot, rel);
    assert.equal(fs.existsSync(abs), true, `missing promoted L1 helper: ${rel}`);
    const mod = await import(pathToFileURL(abs).href);
    for (const sym of symbols) {
      assert.ok(sym in mod, `${rel} must export ${sym}`);
    }
  }
});

test('L1 core entrypoints import cleanly without ERR_MODULE_NOT_FOUND', async () => {
  const entrypoints = [
    'scripts/work-ledger/role-handoff.mjs',
    'scripts/adk-user-profile.mjs',
    'scripts/bot-mention-wake.mjs',
    '.agents/skills/review-pass/scripts/invoke-reviewer.mjs',
  ];
  for (const rel of entrypoints) {
    const abs = path.join(repoRoot, rel);
    const mod = await import(pathToFileURL(abs).href);
    assert.ok(mod && typeof mod === 'object', `failed to import ${rel}`);
  }
});

test('deploy-plan-human-confirmation loads discord token via scripts/lib helpers', async (t) => {
  const { loadDiscordToken } = require(path.join(repoRoot, '.claude/hooks/lib/deploy-plan-human-confirmation.js'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'l1-deploy-confirm-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // Copy scripts/lib helpers needed by loadDiscordToken into temp repo root
  const libDir = path.join(tmp, 'scripts', 'lib');
  fs.mkdirSync(libDir, { recursive: true });
  for (const name of [
    'discord-config.mjs',
    'instance-paths.mjs',
    'sanitize.mjs',
    'discord-scope.mjs',
    'platform-security.mjs',
    'credential-profiles.mjs',
    'grok-cost-profile.mjs',
    'mutation-window.mjs',
    'constants.mjs',
  ]) {
    const src = path.join(repoRoot, 'scripts', 'lib', name);
    assert.equal(fs.existsSync(src), true, `missing scripts/lib/${name}`);
    fs.copyFileSync(src, path.join(libDir, name));
  }

  fs.mkdirSync(path.join(tmp, 'config'), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, 'config', 'deploy-gate.json'),
    JSON.stringify({ discord: { instances: ['alpha'] } }),
  );
  const instDir = path.join(tmp, 'naia-settings', 'messenger-sessions', 'alpha');
  const credDir = path.join(instDir, 'credentials');
  fs.mkdirSync(credDir, { recursive: true, mode: 0o700 });
  const credFile = path.join(credDir, 'bot-token');
  fs.writeFileSync(credFile, 'fixture-discord-token-1234567890\n', { mode: 0o600 });
  fs.chmodSync(credFile, 0o600);
  fs.writeFileSync(
    path.join(instDir, 'config.json'),
    JSON.stringify({
      instanceId: 'alpha',
      discord: {
        credentialRef: 'file:bot-token',
        guildId: '100000000000000001',
        channels: [
          {
            channelId: '200000000000000001',
            backend: 'codex',
            executionProfile: 'read-only',
            workspaceRoot: tmp,
          },
        ],
      },
    }),
  );

  const token = await loadDiscordToken(tmp);
  assert.equal(token, 'fixture-discord-token-1234567890');
});

test('.claude/skills has no broken symlinks', () => {
  const skillsDir = path.join(repoRoot, '.claude', 'skills');
  if (!fs.existsSync(skillsDir)) return;
  const broken = [];
  for (const entry of fs.readdirSync(skillsDir)) {
    const full = path.join(skillsDir, entry);
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink() && !fs.existsSync(full)) {
      broken.push(entry);
    }
  }
  assert.deepEqual(broken, [], `broken symlinks in .claude/skills: ${broken.join(', ')}`);
});

test('run-native-harness-tests.cjs references only existing test entrypoints', () => {
  const src = fs.readFileSync(path.join(repoRoot, 'scripts', 'run-native-harness-tests.cjs'), 'utf8');
  const matches = [...src.matchAll(/\["[^"]+",\["([^"]+)"/g)].map((m) => m[1]);
  assert.ok(matches.length >= 25, `expected >=25 native harness entries, got ${matches.length}`);
  const missing = matches.filter((rel) => !fs.existsSync(path.join(repoRoot, rel)));
  assert.deepEqual(missing, [], `missing native harness entrypoints: ${missing.join(', ')}`);
});

test('dashboard package.json runs app/messages/messenger.test.ts under --import tsx', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'packages', 'dashboard', 'package.json'), 'utf8'));
  const testScript = String(pkg.scripts?.test || '');
  const tsxIdx = testScript.indexOf('node --import tsx --test');
  assert.ok(tsxIdx !== -1, 'dashboard test script must include node --import tsx --test');
  const beforeTsx = testScript.slice(0, tsxIdx);
  const afterTsx = testScript.slice(tsxIdx);
  assert.equal(
    beforeTsx.includes('app/messages/messenger.test.ts'),
    false,
    'app/messages/messenger.test.ts must not run before --import tsx',
  );
  assert.equal(
    afterTsx.includes('app/messages/messenger.test.ts'),
    true,
    'app/messages/messenger.test.ts must run under node --import tsx --test',
  );
});

test('CI workflow includes verify-quint.sh and removes deleted natural-writing test', () => {
  const ci = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(ci, /verify-quint\.sh/, 'ci.yml must run scripts/verify-quint.sh');
  assert.equal(
    ci.includes('.agents/skills/natural-writing/tests/lint-writing.test.mjs'),
    false,
    'ci.yml must not reference deleted natural-writing test',
  );
});
