import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { runWatch, validateConfig, compare } from './response-watch.mjs';

const explicitBase = process.env.RESPONSE_WATCH_TEST_TMP;
const base = explicitBase ? resolve(explicitBase) : await mkdtemp(join(tmpdir(), 'response-watch-test-'));
await mkdir(base, { recursive: true });
const createdDirs = [];
test.after(async () => {
  await Promise.all(createdDirs.map(d => rm(d, { recursive: true, force: true })));
  if (!explicitBase) await rm(base, { recursive: true, force: true });
});
const epoch = Date.parse('2026-01-01T00:00:00Z');
const human = (id, extra = {}) => ({ id: String(id), type: 0, author: { id: '40' }, timestamp: new Date(epoch).toISOString(), mentions: [{ id: '20', bot: true }], ...extra });
async function fixture() {
  const directory = await mkdtemp(`${base}/response-watch-`);
  createdDirs.push(directory);
  const config = { stateFile: `${directory}/state.json`, guilds: [{ id: '10', defaultBotId: '20', channels: [{ id: '30', mode: 'all-human' }], excludeChannelIds: [], nudgeChannelId: '31', escalation: { channelId: '32', userId: '41' } }] };
  const remote = { messages: [human(1)], posts: [], gets: [], events: [], reactions: {}, reactStatus: null, channelMeta: { guild_id: '10', type: 0 }, siteOk: true, failRead: false, failPost: false, uncertain: false };
  const fetchImpl = async (url, options = {}) => {
    const parsed = new URL(url);
    if (parsed.hostname === 'example.org') return { ok: remote.siteOk };
    if (options.method === 'POST') {
      remote.posts.push(JSON.parse(options.body));
      if (remote.uncertain) throw new Error('private transport content');
      if (remote.failPost) return { ok: false, status: remote.failPost === true ? 403 : remote.failPost };
      return { ok: true, json: async () => ({ id: String(900 + remote.posts.length) }) };
    }
    remote.gets.push(parsed.pathname);
    if (remote.failRead) return { ok: false, status: 503 };
    const channelMatch = parsed.pathname.match(/\/channels\/(\d+)$/);
    if (channelMatch) {
      const meta = remote.channelsMeta?.[channelMatch[1]] ?? remote.channelMeta;
      return { ok: true, json: async () => meta };
    }
    const reactMatch = parsed.pathname.match(/\/messages\/([^/]+)\/reactions\/([^/]+)$/);
    if (reactMatch) {
      if (remote.reactStatus) {
        return { ok: false, status: remote.reactStatus, headers: new Headers(remote.retryAfter ? { 'retry-after': String(remote.retryAfter) } : {}) };
      }
      const [, msgId, rawEmoji] = reactMatch;
      const decoded = decodeURIComponent(rawEmoji);
      const users = remote.reactions[`${msgId}/${decoded}`] ?? remote.reactions[`${msgId}/${rawEmoji}`] ?? [];
      return { ok: true, json: async () => users };
    }
    const specific = parsed.pathname.match(/\/messages\/([^/]+)$/);
    if (specific) {
      if (remote.specificStatus) {
        return { ok: false, status: remote.specificStatus, headers: new Headers(remote.retryAfter ? { 'retry-after': String(remote.retryAfter) } : {}) };
      }
      const found = remote.messages.find(m => m.id === specific[1]);
      return { ok: !!found, status: 404, json: async () => found };
    }
    const before = parsed.searchParams.get('before');
    const channelMsgsMatch = parsed.pathname.match(/\/channels\/(\d+)\/messages$/);
    const pool = (channelMsgsMatch && remote.channelMessages?.[channelMsgsMatch[1]]) ?? remote.messages;
    const rows = pool.filter(m => !before || compare(m.id, before) < 0).sort((a, b) => compare(b.id, a.id)).slice(0, Number(parsed.searchParams.get('limit')));
    return { ok: true, json: async () => rows };
  };
  const run = (minutes = 0, extra = {}) => runWatch(config, { token: 'fixture-token', fetchImpl, now: epoch + minutes * 60000, log: event => remote.events.push(event), ...extra });
  return { config, remote, run };
}

test('first observation baselines old messages without alerting', async () => {
  const { remote, run } = await fixture(); const state = await run(60);
  assert.equal(state.channels['10/30'].cursor, '1'); assert.deepEqual(state.channels['10/30'].pending, {}); assert.equal(remote.posts.length, 0);
});
test('10 minute nudge and 30 minute owner notice persist once per stage across restart', async () => {
  const { remote, run } = await fixture(); await run(); remote.messages.push(human(2));
  await run(9); assert.equal(remote.posts.length, 0);
  await run(10); assert.equal(remote.posts.length, 1); assert.deepEqual(remote.posts[0].allowed_mentions.users, ['20']);
  await run(29); assert.equal(remote.posts.length, 1);
  await run(30); assert.equal(remote.posts.length, 2); assert.deepEqual(remote.posts[1].allowed_mentions.users, ['41']);
  await run(60); assert.equal(remote.posts.length, 2);
});
test('only expected bot reply satisfies obligation; other bots do not', async () => {
  const { remote, run } = await fixture(); await run(); remote.messages.push(human(2)); await run(1);
  remote.messages.push(human(3, { author: { id: '21', bot: true }, message_reference: { message_id: '2' } }));
  await run(10); assert.equal(remote.posts.length, 1);
  remote.messages.push(human(4, { author: { id: '20', bot: true } }));
  const state = await run(30); assert.equal(remote.posts.length, 1); assert.deepEqual(state.channels['10/30'].pending, {});
});
test('human conversation, other bot mentions and system messages are excluded', async () => {
  const { remote, run } = await fixture(); await run();
  remote.messages.push(human(2, { message_reference: { message_id: '1' }, mentions: [] }), human(3, { mentions: [{ id: '21', bot: true }] }), human(4, { type: 7 }));
  await run(40); assert.equal(remote.posts.length, 0);
});
test('channel assignment, role selection and exclusions are configurable', async () => {
  const { config, remote, run } = await fixture(); config.guilds[0].roles = [{ id: '50', name: 'Helper', botId: '22' }];
  await run(); remote.messages.push(human(2, { mentions: [], mention_roles: ['50'] })); await run(10);
  assert.deepEqual(remote.posts[0].allowed_mentions.users, ['22']);
  config.guilds[0].excludeChannelIds = ['30']; remote.messages.push(human(3)); await run(40); assert.equal(remote.posts.length, 1);
});
test('complete pagination preserves requests older than 100 recent messages', async () => {
  const { remote, run } = await fixture(); await run();
  remote.messages.push(human(2)); for (let id = 3; id < 210; id++) remote.messages.push(human(id, { author: { id: '21', bot: true } }));
  const state = await run(10); assert.equal(state.channels['10/30'].cursor, '209'); assert.equal(remote.posts.length, 1);
});
test('read failures and incomplete pagination retain cursor and emit failure', async () => {
  const { config, remote, run } = await fixture(); await run(); remote.failRead = true; let state = await run(10);
  assert.equal(state.channels['10/30'].cursor, '1'); assert.match(state.channels['10/30'].error.reason, /503/);
  remote.failRead = false; config.maxPages = 1;
  for (let id = 2; id < 104; id++) remote.messages.push(human(id)); state = await run(10);
  assert.equal(state.channels['10/30'].cursor, '1'); assert.equal(remote.posts.length, 0); assert.match(state.channels['10/30'].error.reason, /pagination limit/);
});
test('DRY sends nothing and leaves persisted state byte identical', async () => {
  const { config, remote, run } = await fixture(); await run(); remote.messages.push(human(2));
  const before = await readFile(config.stateFile, 'utf8'); await run(30, { dry: true });
  assert.equal(await readFile(config.stateFile, 'utf8'), before); assert.equal(remote.posts.length, 0); assert.equal(remote.events.filter(e => e.result === 'would_send').length, 2);
});
test('uncertain send is retained for reconciliation without duplicate retry', async () => {
  const { remote, run } = await fixture(); await run(); remote.messages.push(human(2)); remote.uncertain = true;
  const state = await run(10); assert.equal(Object.values(state.channels['10/30'].pending['2'].stages)[0].status, 'uncertain');
  remote.uncertain = false; await run(11); assert.equal(remote.posts.length, 1); assert.ok(remote.events.some(e => e.result === 'reconciliation_required'));
  assert.ok(!JSON.stringify(remote.events).includes('private transport content'));
});
test('rejected sends retry and never become successful receipts', async () => {
  const { remote, run } = await fixture(); await run(); remote.messages.push(human(2)); remote.failPost = true;
  let state = await run(10); assert.equal(Object.values(state.channels['10/30'].pending['2'].stages)[0].status, 'rejected');
  remote.failPost = false; state = await run(11); assert.equal(Object.values(state.channels['10/30'].pending['2'].stages)[0].status, 'confirmed');
});
test('an exact late reply cancels its failed owner notice while an unanswered request for another bot retries on a quiet poll', async () => {
  const { config, remote, run } = await fixture();
  config.guilds[0].roles = [{ id: '50', name: 'Helper', botId: '22' }];
  await run();
  remote.messages.push(human(2), human(3, { mentions: [], mention_roles: ['50'] }));
  await run(10);
  remote.failPost = true;
  await run(30);
  remote.messages.push(human(4, { author: { id: '20', bot: true }, message_reference: { message_id: '2' },
    timestamp: new Date(epoch + 31 * 60000).toISOString() }));
  const afterReply = await run(31);
  assert.deepEqual(Object.keys(afterReply.channels['10/30'].pending), ['3']);
  assert.equal(afterReply.channels['10/30'].pending['3'].stages['10/30/3/escalate'].status, 'rejected');
  assert.deepEqual(remote.posts.slice(4).map(post => post.content.split('/').at(-1)), ['3']);

  const attempts = remote.posts.length;
  remote.failPost = false;
  const quiet = await run(32);
  assert.equal(quiet.channels['10/30'].pending['3'].stages['10/30/3/escalate'].status, 'confirmed');
  await run(33);
  assert.deepEqual(remote.posts.slice(attempts).map(post => post.content.split('/').at(-1)), ['3']);
});
test('overlap and corrupt state fail closed', async () => {
  const { config, run } = await fixture(); await writeFile(`${config.stateFile}.lock`, 'existing');
  await assert.rejects(run(), /EEXIST/);
  const other = await fixture(); await writeFile(other.config.stateFile, 'broken'); await assert.rejects(other.run(), /state unreadable/);
});
test('site consecutive failure and one recovery notice', async () => {
  const { config, remote, run } = await fixture(); config.sites = [{ url: 'https://example.org/', channelId: '32', failureThreshold: 2 }];
  remote.siteOk = false; await run(); assert.equal(remote.posts.length, 0); await run(1); assert.equal(remote.posts.length, 1); await run(2); assert.equal(remote.posts.length, 1);
  remote.siteOk = true; await run(3); assert.equal(remote.posts.length, 2); await run(4); assert.equal(remote.posts.length, 2);
});
test('configuration rejects ambiguous duplicates and unsafe site URLs', async () => {
  const { config } = await fixture(); config.guilds[0].channels.push({ id: '30' }); assert.throws(() => validateConfig(config), /duplicate/);
  config.guilds[0].channels.pop(); config.sites = [{ url: 'https://example.org/?token=private', channelId: '32' }]; assert.throws(() => validateConfig(config), /site URL/);
});

test('server-side send failure is uncertain and never retried automatically', async () => {
  const { remote, run } = await fixture(); await run(); remote.messages.push(human(2)); remote.failPost = 502;
  let state = await run(10); assert.equal(state.lastRun.result, 'degraded');
  assert.equal(Object.values(state.channels['10/30'].pending['2'].stages)[0].status, 'uncertain');
  remote.failPost = false; state = await run(11); assert.equal(remote.posts.length, 1); assert.equal(state.lastRun.result, 'degraded');
});
test('first baseline read failure persists error without creating a baseline', async () => {
  const { remote, run } = await fixture(); remote.failRead = true;
  let state = await run(); assert.equal(state.lastRun.result, 'degraded'); assert.equal(state.channels['10/30'], undefined); assert.match(state.errors['10/30'].reason, /503/);
  remote.failRead = false; state = await run(60); assert.equal(state.channels['10/30'].cursor, '1'); assert.equal(state.errors['10/30'], undefined); assert.equal(remote.posts.length, 0);
});
test('explicit bot mention in a human reply remains a request', async () => {
  const { remote, run } = await fixture(); await run(); remote.messages.push(human(2, { message_reference: { message_id: '1' } }));
  await run(10); assert.equal(remote.posts.length, 1);
});
test('ambiguous role assignment retains cursor and records failure', async () => {
  const { config, remote, run } = await fixture(); config.guilds[0].roles = [{ id: '50', botId: '22' }];
  await run(); remote.messages.push(human(2, { mention_roles: ['50'] })); const state = await run(10);
  assert.equal(state.channels['10/30'].cursor, '1'); assert.equal(state.lastRun.result, 'degraded'); assert.match(state.errors['10/30'].reason, /ambiguous/); assert.equal(remote.posts.length, 0);
});

test('first site observation remains silent at failure threshold one', async () => {
  const { config, remote, run } = await fixture(); config.sites = [{ url: 'https://example.org/', channelId: '32', failureThreshold: 1 }];
  remote.siteOk = false; let state = await run(); assert.equal(remote.posts.length, 0); assert.equal(state.lastRun.result, 'degraded');
  await run(1); assert.equal(remote.posts.length, 1);
});
test('role names match complete configured names only', async () => {
  const { config, remote, run } = await fixture(); config.guilds[0].channels[0].mode = 'mentions'; config.guilds[0].roles = [{ id: '50', name: 'Helper', botId: '22' }];
  await run(); remote.messages.push(human(2, { mentions: [], content: '@HelperExtra request' })); await run(10); assert.equal(remote.posts.length, 0);
  remote.messages.push(human(3, { mentions: [], content: '@Helper request' })); await run(11); assert.equal(remote.posts.length, 1); assert.deepEqual(remote.posts[0].allowed_mentions.users, ['22']);
});

test('deleted human reference does not block cursor or create an unaddressed request', async () => {
  const { remote, run } = await fixture(); await run();
  remote.messages.push(human(2, { mentions: [], message_reference: { message_id: '999' } }), human(3, { message_reference: { message_id: '998' } }));
  const state = await run(10); assert.equal(state.channels['10/30'].cursor, '3'); assert.equal(state.lastRun.result, 'complete');
  assert.equal(remote.posts.length, 1); assert.ok(remote.posts[0].content.endsWith('/3'));
});
test('role names require preceding boundary and scan all occurrences', async () => {
  const { config, remote, run } = await fixture(); config.guilds[0].channels[0].mode = 'mentions'; config.guilds[0].roles = [{ id: '50', name: 'Helper', botId: '22' }];
  await run(); remote.messages.push(human(2, { mentions: [], content: 'mail@Helper request' })); await run(10); assert.equal(remote.posts.length, 0);
  remote.messages.push(human(3, { mentions: [], content: '@HelperExtra then @Helper request' })); await run(11); assert.equal(remote.posts.length, 1); assert.deepEqual(remote.posts[0].allowed_mentions.users, ['22']);
});
test('confirmed referenced replies retain progress timestamps across scans', async () => {
  const { remote, run } = await fixture(); await run(); remote.messages.push(human(2)); await run(1);
  remote.messages.push(human(3, { timestamp: new Date(epoch + 2 * 60000).toISOString(), author: { id: '20', bot: true }, message_reference: { message_id: '2' } }));
  const state = await run(3); assert.equal(state.replies['20'].at, epoch + 2 * 60000); assert.equal((await run(4)).replies['20'].at, epoch + 2 * 60000);
});
test('failed channel batch cannot publish provisional reply progress', async () => {
  const { remote, run } = await fixture(); await run(); remote.messages.push(human(2)); await run(1);
  remote.messages.push(human(3, { timestamp: new Date(epoch + 2 * 60000).toISOString(), author: { id: '20', bot: true }, message_reference: { message_id: '2' } }), human(4, { timestamp: 'invalid' }));
  const state = await run(3); assert.equal(state.replies?.['20'], undefined); assert.equal(state.channels['10/30'].cursor, '2'); assert.ok(state.channels['10/30'].pending['2']);
});

test('instance message templates replace known placeholders and keep unknown ones', async () => {
  const { fill } = await import('./response-watch.mjs');
  assert.equal(fill('<@{bot}> 답해 주세요: {link}', { bot: '1', link: 'https://x/y' }), '<@1> 답해 주세요: https://x/y');
  assert.equal(fill('{site} {unknown}', { site: 'a' }), 'a {unknown}');
});

// Read-receipt deadline for listed people: any post by the assigned bot in the channel clears it.
const ackSetup = async () => { const f = await fixture(); f.config.ack = { humanUserIds: ['40'] }; return f; };
test('late notice: posted once in the source channel after the deadline, with the bot re-called', async () => {
  const { remote, run } = await ackSetup(); await run(); remote.messages.push(human(2));
  await run(4); assert.equal(remote.posts.length, 0);
  await run(5); assert.equal(remote.posts.length, 1);
  assert.ok(remote.posts[0].content.startsWith('[늦음] <@20> 가 5분 안에')); assert.deepEqual(remote.posts[0].allowed_mentions.users, ['20']);
  assert.ok(remote.events.some(e => e.stage === 'send' && e.result === 'confirmed'));
  await run(6); await run(9); assert.equal(remote.posts.length, 1);
});
test('late notice: a bot post in the channel inside the deadline means no notice', async () => {
  const { remote, run } = await ackSetup(); await run(); remote.messages.push(human(2)); await run(1);
  remote.messages.push(human(3, { author: { id: '20', bot: true }, timestamp: new Date(epoch + 2 * 60000).toISOString(), mentions: [] }));
  await run(5); await run(9); assert.equal(remote.posts.length, 0);
});
test('late notice: a bot post after the deadline resolves pending while another bot post still triggers notice', async () => {
  const { remote, run } = await ackSetup(); await run(); remote.messages.push(human(2)); await run(1);
  remote.messages.push(human(3, { author: { id: '21', bot: true }, timestamp: new Date(epoch + 7 * 60000).toISOString(), mentions: [] }));
  await run(8); assert.equal(remote.posts.length, 1); assert.ok(remote.posts[0].content.endsWith('/2'));
  remote.messages.push(human(4, { author: { id: '20', bot: true }, timestamp: new Date(epoch + 9 * 60000).toISOString(), mentions: [] }));
  const state = await run(10); assert.equal(remote.posts.length, 1); assert.deepEqual(state.channels['10/30'].pending, {});
});
test('late notice: another bot, a bot-to-bot mention and unlisted people are not subject', async () => {
  const { remote, run } = await ackSetup(); await run();
  remote.messages.push(human(2, { author: { id: '21', bot: true } }), human(3, { author: { id: '42' } }), human(4, { author: { id: '40' }, mentions: [{ id: '21', bot: true }] }));
  await run(5); assert.equal(remote.posts.length, 0);
  remote.messages.push(human(5)); remote.messages.push(human(6, { author: { id: '21', bot: true }, timestamp: new Date(epoch + 5 * 60000).toISOString(), mentions: [] }));
  await run(6); assert.equal(remote.posts.length, 1); assert.ok(remote.posts[0].content.endsWith('/5'));
});
test('late notice stays off without a human list and validates its settings', async () => {
  const { config, remote, run } = await fixture(); await run(); remote.messages.push(human(2)); await run(5); assert.equal(remote.posts.length, 0);
  config.ack = { minutes: 5 }; assert.throws(() => validateConfig(config), /invalid ack/);
  config.ack = { minutes: 0, humanUserIds: ['40'] }; assert.throws(() => validateConfig(config), /invalid ack/);
  config.ack = { humanUserIds: ['40'] }; validateConfig(config);
});
test('messenger routing preserves late notice in the source channel and sends nudges to messenger', async () => {
  const { config, remote, run } = await ackSetup();
  await run(); remote.messages.push(human(2));
  config.notify = { kind: 'messenger', url: 'http://messenger.invalid', channel: 'ops', mentions: { 20: 'helper' } };
  config.guilds[0].escalation.userId = 'owner';
  const discordPosts = [], messengerPosts = [];
  const fetchImpl = async (url, options = {}) => {
    if (url.startsWith('http://messenger.invalid/')) {
      if (url.endsWith('/channels')) return { ok: true, json: async () => [{ id: 'ch-ops', name: 'ops' }] };
      messengerPosts.push(JSON.parse(options.body));
      return { ok: true, json: async () => ({ id: 'm-1' }) };
    }
    if (options.method === 'POST') {
      discordPosts.push({ url, body: JSON.parse(options.body) });
      return { ok: true, json: async () => ({ id: 'd-1' }) };
    }
    return { ok: true, json: async () => url.endsWith('/channels/30') ? { guild_id: '10' } : remote.messages.filter(m => !new URL(url).searchParams.get('before')) };
  };
  await run(10, { fetchImpl, env: { NAIA_MESSENGER_TOKEN: 'agent-token' } });
  assert.equal(discordPosts.length, 1);
  assert.ok(discordPosts[0].url.endsWith('/channels/30/messages'));
  assert.deepEqual(discordPosts[0].body.allowed_mentions.users, ['20']);
  assert.equal(messengerPosts.length, 1);
  assert.ok(messengerPosts[0].body.startsWith('@helper '));
});
test('messenger notify sends nudge and escalation there with @names and stores the messenger receipt', async () => {
  const { config, remote, run } = await fixture(); await run(); remote.messages.push(human(2));
  config.notify = { kind: 'messenger', url: 'http://messenger.invalid', channel: 'ops', mentions: { 20: 'helper' } };
  config.guilds[0].escalation.userId = 'owner';
  const posts = [], discord = [];
  const fetchImpl = async (url, options = {}) => {
    if (!url.startsWith('http://messenger.invalid/')) { if (options.method === 'POST') discord.push(url); return { ok: true, json: async () => (url.endsWith('/channels/30') ? { guild_id: '10' } : remote.messages.filter(m => !new URL(url).searchParams.get('before'))) }; }
    if (url.endsWith('/channels')) return { ok: true, json: async () => [{ id: 'ch-ops', name: 'ops' }] };
    posts.push(JSON.parse(options.body)); return { ok: true, json: async () => ({ id: `m-${posts.length}` }) };
  };
  const env = { NAIA_MESSENGER_TOKEN: 'agent-token' };
  await run(10, { fetchImpl, env });
  const state = await run(30, { fetchImpl, env });
  assert.equal(discord.length, 0);
  assert.deepEqual(posts.map(p => p.body.split(' ')[0]), ['@helper', '@owner']);
  assert.deepEqual(Object.values(state.channels['10/30'].pending['2'].stages).map(s => s.messageId), ['m-1', 'm-2']);
  assert.throws(() => validateConfig({ ...config, notify: undefined }), /invalid escalation user/);
});
test('messenger mode needs notify.mentions for every bot a nudge can mention; role IDs here are Discord IDs', async () => {
  const { config } = await fixture();
  config.notify = { kind: 'messenger', url: 'http://messenger.invalid', channel: 'ops' };
  config.guilds[0].escalation.userId = 'owner'; config.guilds[0].roles = [{ id: '555', name: 'Helper', botId: '22' }];
  assert.throws(() => validateConfig(config), /notify\.mentions/);
  config.notify.mentions = { 20: 'helper' }; assert.throws(() => validateConfig(config), /notify\.mentions/);
  config.notify.mentions = { 20: 'helper', 22: 'helper-role' }; validateConfig(config);
  config.guilds[0].channels[0].botId = '23'; assert.throws(() => validateConfig(config), /notify\.mentions/);
});
test('messenger escalation to a person wins over a bot mapping with the same ID', async () => {
  const { config, remote, run } = await fixture(); await run(); remote.messages.push(human(2));
  config.notify = { kind: 'messenger', url: 'http://messenger.invalid', channel: 'ops', mentions: { 20: 'helper' } };
  config.guilds[0].escalation.userId = '20';
  const posts = [];
  const fetchImpl = async (url, options = {}) => {
    if (!url.startsWith('http://messenger.invalid/')) return { ok: true, json: async () => (url.endsWith('/channels/30') ? { guild_id: '10' } : remote.messages.filter(m => !new URL(url).searchParams.get('before'))) };
    if (url.endsWith('/channels')) return { ok: true, json: async () => [{ id: 'ch-ops', name: 'ops' }] };
    posts.push(JSON.parse(options.body)); return { ok: true, json: async () => ({ id: `m-${posts.length}` }) };
  };
  await run(30, { fetchImpl, env: { NAIA_MESSENGER_TOKEN: 'agent-token' } });
  assert.deepEqual(posts.map(p => p.body.split(' ')[0]), ['@helper', '@20']);
});
test('messenger setup failure from a bad environment URL is rejected and sent again next run', async () => {
  const { config, remote, run } = await fixture(); await run(); remote.messages.push(human(2));
  config.notify = { kind: 'messenger', channel: 'ops', mentions: { 20: 'helper' } };
  config.guilds[0].escalation.userId = 'owner';
  const posts = [];
  const fetchImpl = async (url, options = {}) => {
    if (!url.startsWith('http://messenger.invalid/')) return { ok: true, json: async () => (url.endsWith('/channels/30') ? { guild_id: '10' } : remote.messages.filter(m => !new URL(url).searchParams.get('before'))) };
    if (url.endsWith('/channels')) return { ok: true, json: async () => [{ id: 'ch-ops', name: 'ops' }] };
    posts.push(JSON.parse(options.body)); return { ok: true, json: async () => ({ id: `m-${posts.length}` }) };
  };
  let state = await run(10, { fetchImpl, env: { NAIA_MESSENGER_URL: 'http://messenger.invalid/?x=1', NAIA_MESSENGER_TOKEN: 'agent-token' } });
  assert.equal(Object.values(state.channels['10/30'].pending['2'].stages)[0].status, 'rejected'); assert.equal(posts.length, 0);
  state = await run(11, { fetchImpl, env: { NAIA_MESSENGER_URL: 'http://messenger.invalid', NAIA_MESSENGER_TOKEN: 'agent-token' } });
  assert.equal(Object.values(state.channels['10/30'].pending['2'].stages)[0].status, 'confirmed'); assert.equal(posts.length, 1);
});

// Rule 1: Burst resolution (연속 발화 일괄 해소)
test('burst resolution: a single bot reply resolves all earlier pending messages for that bot in the same channel', async () => {
  const { remote, run } = await fixture();
  await run();
  remote.messages.push(human(2), human(3), human(4));
  await run(2);
  // Bot replies referencing only the last message of the burst.
  remote.messages.push(human(5, { author: { id: '20', bot: true }, message_reference: { message_id: '4' }, timestamp: new Date(epoch + 3 * 60000).toISOString(), mentions: [] }));
  const state = await run(30);
  assert.deepEqual(state.channels['10/30'].pending, {});
  assert.equal(remote.posts.length, 0);
  assert.equal(state.replies['20'].at, epoch + 3 * 60000);
});

test('burst resolution: non-referenced bot post resolves earlier burst but NOT later messages', async () => {
  const { remote, run } = await fixture();
  await run();
  remote.messages.push(human(2), human(3));
  await run(1);
  remote.messages.push(
    human(4, { author: { id: '20', bot: true }, timestamp: new Date(epoch + 2 * 60000).toISOString(), mentions: [] }),
    human(5, { timestamp: new Date(epoch + 3 * 60000).toISOString() }),
  );
  const state = await run(15);
  assert.deepEqual(Object.keys(state.channels['10/30'].pending), ['5']);
  assert.equal(remote.posts.length, 1);
  assert.ok(remote.posts[0].content.endsWith('/5'));
});

test('burst resolution: isolates across different bots in the same channel and across different channels', async () => {
  const { config, remote, run } = await fixture();
  config.guilds[0].roles = [{ id: '50', name: 'Helper', botId: '22' }];
  config.guilds[0].channels.push({ id: '35', mode: 'mentions' });
  remote.channelMessages = { 30: [human(1)], 35: [human(10)] };
  await run();
  remote.channelMessages[30].push(human(2), human(3, { mentions: [], mention_roles: ['50'] }));
  remote.channelMessages[35].push(human(11));
  await run(1);
  // Bot 20 replies in channel 30 only.
  remote.channelMessages[30].push(human(4, { author: { id: '20', bot: true }, timestamp: new Date(epoch + 2 * 60000).toISOString(), mentions: [] }));
  const state = await run(12);
  assert.deepEqual(Object.keys(state.channels['10/30'].pending), ['3']);
  assert.deepEqual(Object.keys(state.channels['10/35'].pending), ['11']);
  assert.equal(remote.posts.length, 2);
  assert.deepEqual(remote.posts.map(p => p.allowed_mentions.users[0]).sort(), ['20', '22']);
});

// Rule 2: Strict public-channel mention gating (공개 채널 멘션 기준 엄격화)
test('public channel gating: excludes unmentioned standalone human comments and agent-to-agent shares even in all-human mode', async () => {
  const { config, remote, run } = await fixture();
  config.guilds[0].roles = [{ id: '50', name: 'Helper', botId: '22' }];
  await run();
  remote.messages.push(
    human(2, { mentions: [], content: 'standalone human comment without mention' }),
    human(3, { author: { id: '22', bot: true }, mentions: [{ id: '20', bot: true }], content: 'agent-to-agent share' }),
    human(4, { author: { id: '22' }, mentions: [{ id: '20', bot: true }], content: 'known bot id without bot flag' }),
    human(5, { webhook_id: '999', mentions: [{ id: '20', bot: true }], content: 'webhook share' }),
  );
  const state = await run(35);
  assert.deepEqual(state.channels['10/30'].pending, {});
  assert.equal(remote.posts.length, 0);
});

test('public channel gating: watches @전체 and @all broadcasts with boundary checks', async () => {
  const { remote, run } = await fixture();
  await run();
  remote.messages.push(
    human(2, { mentions: [], content: 'contact mail@all.com or @alligator or foo@전체bar' }),
    human(3, { mentions: [], content: '@전체 오늘 배포 확인 부탁합니다' }),
    human(4, { mentions: [], content: 'Hey @ALL, please review' }),
  );
  const state = await run(10);
  assert.deepEqual(Object.keys(state.channels['10/30'].pending).sort(), ['3', '4']);
  assert.equal(remote.posts.length, 2);
});

test('public channel gating: watches direct replies to the agent message while excluding human-to-human replies', async () => {
  const { remote, run } = await fixture();
  await run();
  remote.messages.push(
    human(2, { author: { id: '20', bot: true }, mentions: [], content: 'agent status update' }),
    human(3, { author: { id: '42' }, mentions: [], content: 'human note' }),
    human(4, { type: 19, mentions: [], message_reference: { message_id: '2' }, referenced_message: { id: '2', author: { id: '20', bot: true } }, content: 'follow-up to agent' }),
    human(5, { type: 19, mentions: [], message_reference: { message_id: '3' }, referenced_message: { id: '3', author: { id: '42' } }, content: 'reply to human' }),
  );
  const state = await run(10);
  assert.deepEqual(Object.keys(state.channels['10/30'].pending), ['4']);
  assert.equal(remote.posts.length, 1);
  assert.ok(remote.posts[0].content.endsWith('/4'));
});

test('public channel gating: watches unmentioned replies in a thread owned by the agent, but not in a human-owned thread', async () => {
  const { config, remote, run } = await fixture();
  config.guilds[0].channels.push({ id: '36', mode: 'mentions' });
  remote.channelsMeta = {
    30: { guild_id: '10', type: 11, owner_id: '20' }, // agent-owned thread
    36: { guild_id: '10', type: 11, owner_id: '40' }, // human-owned thread
  };
  remote.channelMessages = { 30: [human(1)], 36: [human(10)] };
  await run();
  remote.channelMessages[30].push(
    human(2, { mentions: [], content: 'follow up in agent thread' }),
    human(3, { mentions: [{ id: '21', bot: true }], content: 'addressed to another bot' }),
    human(4, { type: 19, mentions: [], message_reference: { message_id: '1' }, referenced_message: { id: '1', author: { id: '42' } }, content: 'human-to-human side chat' }),
  );
  remote.channelMessages[36].push(
    human(11, { mentions: [], content: 'unmentioned comment in human thread' }),
    human(12, { mentions: [{ id: '20', bot: true }], content: 'explicit mention in human thread' }),
  );
  const state = await run(10);
  assert.deepEqual(Object.keys(state.channels['10/30'].pending), ['2']);
  assert.deepEqual(Object.keys(state.channels['10/36'].pending), ['12']);
  assert.equal(remote.posts.length, 2);
});

test('DM channel: unmentioned standalone human messages still alert', async () => {
  const { remote, run } = await fixture();
  remote.channelMeta = { type: 1 }; // DM channel without guild_id
  await run();
  remote.messages.push(human(2, { mentions: [], content: 'direct DM question without mention' }));
  const state = await run(10);
  assert.deepEqual(Object.keys(state.channels['10/30'].pending), ['2']);
  assert.equal(remote.posts.length, 1);
  assert.deepEqual(remote.posts[0].allowed_mentions.users, ['20']);
});

// Rule 3: Reaction acknowledgement (확인 리액션 해제)
test('reaction acknowledgement: ✅ or 👀 by watched bot clears pending and suppresses alerts (inline users)', async () => {
  const { remote, run } = await ackSetup();
  await run();
  const msg2 = human(2);
  const msg3 = human(3);
  remote.messages.push(msg2, msg3);
  await run(2);
  // Bot 20 reacts with ✅ on msg2 and 👀 on msg3 before the 5m late notice / 10m nudge.
  msg2.reactions = [{ emoji: { id: null, name: '✅' }, count: 1, users: [{ id: '20' }] }];
  msg3.reactions = [{ emoji: { id: null, name: '👀' }, count: 1, user_ids: ['20'] }];
  const state = await run(35);
  assert.deepEqual(state.channels['10/30'].pending, {});
  assert.equal(remote.posts.length, 0);
});

test('reaction acknowledgement: fetches reaction users via Discord REST for unicode and custom emoji', async () => {
  const { remote, run } = await fixture();
  await run();
  const msg2 = human(2);
  const msg3 = human(3);
  remote.messages.push(msg2, msg3);
  await run(2);
  msg2.reactions = [{ emoji: { id: null, name: '✅' }, count: 1 }];
  msg3.reactions = [{ emoji: { id: '777', name: 'ack' }, count: 1 }];
  remote.reactions['2/✅'] = [{ id: '20', bot: true }];
  remote.reactions['3/ack:777'] = [{ id: '20', bot: true }];
  const state = await run(15);
  assert.deepEqual(state.channels['10/30'].pending, {});
  assert.equal(remote.posts.length, 0);
});

test('reaction acknowledgement: reaction by another user or another bot does NOT clear pending', async () => {
  const { remote, run } = await fixture();
  await run();
  const msg2 = human(2);
  remote.messages.push(msg2);
  await run(2);
  msg2.reactions = [{ emoji: { id: null, name: '✅' }, count: 2 }];
  remote.reactions['2/✅'] = [{ id: '40' }, { id: '21', bot: true }];
  const state = await run(10);
  assert.deepEqual(Object.keys(state.channels['10/30'].pending), ['2']);
  assert.equal(remote.posts.length, 1);
});

test('reaction acknowledgement: clears pending message older than 100 recent messages via single-message fetch', async () => {
  const { remote, run } = await fixture();
  await run();
  const msg2 = human(2);
  remote.messages.push(msg2);
  await run(1);
  // Push 110 unrelated messages so msg2 falls out of the latest 100-message page.
  for (let id = 3; id < 113; id++) remote.messages.push(human(id, { author: { id: '21', bot: true }, mentions: [] }));
  msg2.reactions = [{ emoji: { id: null, name: '👀' }, count: 1 }];
  remote.reactions['2/👀'] = [{ id: '20', bot: true }];
  const state = await run(12);
  assert.deepEqual(state.channels['10/30'].pending, {});
  assert.equal(remote.posts.length, 0);
});

test('reaction acknowledgement: message already reacted to by watched bot on first poll never alerts', async () => {
  const { remote, run } = await fixture();
  await run();
  remote.messages.push(human(2, { reactions: [{ emoji: { id: null, name: '✅' }, count: 1, users: ['20'] }] }));
  const state = await run(35);
  assert.deepEqual(state.channels['10/30'].pending, {});
  assert.equal(remote.posts.length, 0);
});

// Review finding 1 [CRITICAL]: 429 bailout, me/mine short-circuit, reaction fingerprint caching, 404 deletion cleanup
test('reaction polling: aborts remaining REST calls immediately on HTTP 429 and records rate_limited event', async () => {
  const { remote, run } = await fixture();
  await run();
  remote.messages.push(
    human(2, { reactions: [{ emoji: { name: '👍' }, count: 1 }] }),
    human(3, { reactions: [{ emoji: { name: '👍' }, count: 1 }] }),
    human(4, { reactions: [{ emoji: { name: '👍' }, count: 1 }] }),
  );
  remote.reactStatus = 429;
  remote.retryAfter = 12;
  remote.gets.length = 0;
  const state = await run(1);
  const reactCalls = remote.gets.filter(p => p.includes('/reactions/'));
  assert.equal(reactCalls.length, 1);
  assert.ok(remote.events.some(e => e.stage === 'reactions' && e.result === 'rate_limited' && e.retryAfter === 12));
  // Fingerprint must NOT be cached after 429 so next poll retries cleanly once rate limit lifts.
  assert.equal(state.channels['10/30'].pending['2'].reactionFp, undefined);
});

test('reaction polling: me/mine short-circuit without REST calls; unchanged counts are cached; confirmed entries skip REST', async () => {
  const { remote, run } = await fixture();
  await run();
  const msg2 = human(2, { reactions: [{ emoji: { name: '✅' }, count: 1, me: true }] });
  const msg3 = human(3, { reactions: [{ emoji: '👀', count: 1, mine: true }] });
  const msg4 = human(4, { reactions: [{ emoji: { name: '👍' }, count: 1 }] });
  remote.reactions['4/👍'] = [{ id: '40' }];
  remote.messages.push(msg2, msg3, msg4);
  remote.gets.length = 0;
  let state = await run(1);
  assert.deepEqual(Object.keys(state.channels['10/30'].pending), ['4']);
  // Only msg4 needed a reaction REST call; msg2 (me) and msg3 (mine) made zero REST calls.
  assert.equal(remote.gets.filter(p => p.includes('/reactions/')).length, 1);

  // Poll 2 with unchanged reaction count on msg4: cached fingerprint -> ZERO reaction REST calls.
  remote.gets.length = 0;
  await run(2);
  assert.equal(remote.gets.filter(p => p.includes('/reactions/')).length, 0);

  // Poll 3 after escalate is confirmed: even if reactions change, already-confirmed entry skips REST polling.
  await run(30);
  msg4.reactions[0].count = 2;
  remote.gets.length = 0;
  await run(31);
  assert.equal(remote.gets.filter(p => p.includes('/reactions/')).length, 0);
});

test('reaction polling: drops deleted pending message on HTTP 404 so it is not re-queried forever', async () => {
  const { remote, run } = await fixture();
  await run();
  remote.messages.push(human(2));
  await run(1);
  // Push 110 messages so msg2 falls out of the 100-message page, then delete msg2 from remote.
  for (let id = 3; id < 113; id++) remote.messages.push(human(id, { author: { id: '21', bot: true }, mentions: [] }));
  remote.messages = remote.messages.filter(m => m.id !== '2');
  const state = await run(2);
  assert.deepEqual(state.channels['10/30'].pending, {});
  remote.gets.length = 0;
  await run(3);
  assert.equal(remote.gets.filter(p => p.endsWith('/messages/2')).length, 0);
});

// Review finding 2 [HIGH]: compare() supports both numeric snowflakes and ULIDs
test('compare and runWatch handle both numeric snowflakes and Crockford Base32 ULIDs', async () => {
  assert.equal(compare('9', '10'), -1);
  assert.equal(compare('10', '9'), 1);
  assert.equal(compare('01J9Z000000000000000000001', '01J9Z000000000000000000002'), -1);
  assert.equal(compare('01J9Z000000000000000000002', '01J9Z000000000000000000001'), 1);
  const { remote, run } = await fixture();
  remote.messages = [human('01J9Z000000000000000000001')];
  await run();
  remote.messages.push(human('01J9Z000000000000000000002'));
  let state = await run(10);
  assert.deepEqual(Object.keys(state.channels['10/30'].pending), ['01J9Z000000000000000000002']);
  assert.equal(remote.posts.length, 1);
  remote.messages.push(human('01J9Z000000000000000000003', { author: { id: '20', bot: true }, mentions: [] }));
  state = await run(11);
  assert.deepEqual(state.channels['10/30'].pending, {});
});

// Review finding 3 [HIGH]: @everyone/@here, Korean particles after @전체, markdown/bracket/quote/slash wrapping
test('public channel gating: watches @everyone/@here, mention_everyone, Korean particles on @전체, and wrapped mentions while rejecting emails', async () => {
  const { remote, run } = await fixture();
  await run();
  remote.messages.push(
    human(2, { mentions: [], mention_everyone: true, content: 'broadcast via flag' }),
    human(3, { mentions: [], content: '@everyone deploy notice' }),
    human(4, { mentions: [], content: '@here check this' }),
    human(5, { mentions: [], content: '@전체에게 공지합니다' }),
    human(6, { mentions: [], content: '@전체님 확인 부탁드립니다' }),
    human(7, { mentions: [], content: '@전체로 공유합니다' }),
    human(8, { mentions: [], content: '@전체한테 전달' }),
    human(9, { mentions: [], content: '@전체도 봐주세요' }),
    human(10, { mentions: [], content: '@전체는 필독' }),
    human(11, { mentions: [], content: '@전체가 확인' }),
    human(12, { mentions: [], content: '**@all** please check' }),
    human(13, { mentions: [], content: '(@전체) 확인' }),
    human(14, { mentions: [], content: '"@전체" 확인' }),
    human(15, { mentions: [], content: '@전체/팀 공유' }),
    human(16, { mentions: [], content: 'email foo@all.com and all@example.com and @all.com' }),
  );
  const state = await run(10);
  const expected = ['2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12', '13', '14', '15'];
  assert.deepEqual(Object.keys(state.channels['10/30'].pending).sort((a, b) => Number(a) - Number(b)), expected);
});

// Review finding 4 [HIGH]: Direct reply parent >100 messages old fetched via REST when referenced_message omitted
test('public channel gating: resolves parent >100 messages old via REST for bot direct replies and bot-owned thread human-to-human exclusion', async () => {
  const { remote, run } = await fixture();
  remote.channelMeta = { guild_id: '10', type: 11, owner_id: '20' };
  remote.messages.push(
    human(2, { author: { id: '20', bot: true }, mentions: [], content: 'old bot post' }),
    human(3, { author: { id: '42' }, mentions: [], content: 'old human post' }),
  );
  for (let id = 4; id < 114; id++) remote.messages.push(human(id, { author: { id: '21', bot: true }, mentions: [] }));
  await run();
  // Both replies omit referenced_message and point to parents >100 messages old (not in latest 100-message page).
  remote.messages.push(
    human(115, { type: 19, mentions: [], message_reference: { message_id: '2' }, content: 'reply to old bot post' }),
    human(116, { type: 19, mentions: [], message_reference: { message_id: '3' }, content: 'reply to old human post' }),
  );
  const state = await run(12);
  assert.deepEqual(Object.keys(state.channels['10/30'].pending), ['115']);
});

// Review finding 5 [HIGH]: AX Messenger reaction schema (string emoji, mine, author_id)
test('reaction acknowledgement: supports AX Messenger schema (string emoji, mine, author_id)', async () => {
  const { remote, run } = await fixture();
  await run();
  remote.messages.push(
    human(2, { reactions: [{ emoji: '✅', count: 1 }] }),
    human(3, { reactions: [{ emoji: '👀', count: 1, users: [{ author_id: '20' }] }] }),
    human(4, { reactions: [{ emoji: '👍', count: 1, author_id: '20' }] }),
  );
  remote.reactions['2/✅'] = [{ author_id: '20' }];
  const state = await run(15);
  assert.deepEqual(state.channels['10/30'].pending, {});
  assert.equal(remote.posts.length, 0);
});

// Review finding 6 [HIGH]: Direct @mention & thread ownership support roleBotIds
test('roleBotIds: direct mentions (object, string, <@!id>) and thread ownership assign the configured role bot', async () => {
  const { config, remote, run } = await fixture();
  config.guilds[0].roles = [{ id: '50', name: 'Helper', botId: '22' }];
  config.guilds[0].channels.push({ id: '36', mode: 'mentions' });
  remote.channelsMeta = {
    30: { guild_id: '10', type: 0 },
    36: { guild_id: '10', type: 11, owner_id: '22' },
  };
  remote.channelMessages = { 30: [human(1)], 36: [human(10)] };
  await run();
  remote.channelMessages[30].push(
    human(2, { mentions: [{ id: '22', bot: true }], content: 'object mention' }),
    human(3, { mentions: ['22'], content: 'string mention' }),
    human(4, { mentions: [], content: 'ping <@!22> please' }),
  );
  remote.channelMessages[36].push(
    human(11, { mentions: [], content: 'follow-up in role-bot thread' }),
  );
  const state = await run(10);
  assert.equal(state.channels['10/30'].pending['2'].botId, '22');
  assert.equal(state.channels['10/30'].pending['3'].botId, '22');
  assert.equal(state.channels['10/30'].pending['4'].botId, '22');
  assert.equal(state.channels['10/36'].pending['11'].botId, '22');
});

// Review finding 7 [MEDIUM]: DM guild_id: null & mention_roles exclusion in bot-owned thread
test('DM channel with guild_id: null works and bot-owned thread excludes messages mentioning other roles', async () => {
  const { config, remote, run } = await fixture();
  config.guilds[0].channels.push({ id: '36', mode: 'mentions' });
  remote.channelsMeta = {
    30: { guild_id: null, type: 1 }, // DM with explicit null guild_id
    36: { guild_id: '10', type: 11, owner_id: '20' },
  };
  remote.channelMessages = { 30: [human(1)], 36: [human(10)] };
  await run();
  remote.channelMessages[30].push(human(2, { mentions: [], content: 'dm with null guild_id' }));
  remote.channelMessages[36].push(human(11, { mentions: [], mention_roles: ['999'], content: 'mentions another role' }));
  const state = await run(10);
  assert.deepEqual(Object.keys(state.channels['10/30'].pending), ['2']);
  assert.deepEqual(state.channels['10/36'].pending, {});
});

// R2 finding 1 [HIGH]: old-parent lookup rethrows on 429/5xx/transport instead of swallowing and advancing cursor
test('old-parent lookup: 503 and 429 retain cursor and mark degraded instead of dropping replies', async () => {
  const { remote, run } = await fixture();
  remote.messages.push(human(2, { author: { id: '20', bot: true }, mentions: [], content: 'old bot post' }));
  for (let id = 3; id < 113; id++) remote.messages.push(human(id, { author: { id: '21', bot: true }, mentions: [] }));
  await run();
  remote.messages.push(human(114, { type: 19, mentions: [], message_reference: { message_id: '2' }, content: 'reply to old bot post' }));

  remote.specificStatus = 503;
  let state = await run(1);
  assert.equal(state.lastRun.result, 'degraded');
  assert.equal(state.channels['10/30'].cursor, '112');
  assert.deepEqual(state.channels['10/30'].pending, {});

  remote.specificStatus = 429;
  remote.retryAfter = 7;
  state = await run(2);
  assert.equal(state.lastRun.result, 'degraded');
  assert.equal(state.channels['10/30'].cursor, '112');
  assert.ok(remote.events.some(e => e.stage === 'channel' && e.result === 'rate_limited' && e.retryAfter === 7));

  // Once transient error clears, cursor advances and reply is tracked properly.
  remote.specificStatus = null;
  state = await run(12);
  assert.equal(state.lastRun.result, 'complete');
  assert.equal(state.channels['10/30'].cursor, '114');
  assert.deepEqual(Object.keys(state.channels['10/30'].pending), ['114']);
});

// R2 finding 2 [MEDIUM]: reaction polling 429 marks degraded and defers alerts for unchecked pending entries
test('reaction polling: HTTP 429 marks run degraded, defers alerts for unchecked entries, and still resolves local me/mine', async () => {
  const { remote, run } = await ackSetup();
  await run();
  const msg2 = human(2, { reactions: [{ emoji: { name: '👍' }, count: 1 }] });
  const msg3 = human(3, { reactions: [{ emoji: { name: '✅' }, count: 1, me: true }] });
  const msg4 = human(4, { reactions: [{ emoji: { name: '👍' }, count: 1 }] });
  remote.messages.push(msg2, msg3, msg4);
  remote.reactStatus = 429;
  remote.retryAfter = 15;
  remote.gets.length = 0;
  const state = await run(15);
  assert.equal(state.lastRun.result, 'degraded');
  assert.equal(remote.gets.filter(p => p.includes('/reactions/')).length, 1);
  // msg3 was cleared locally via me:true; msg2 & msg4 stayed pending with alerts DEFERRED (0 posts).
  assert.deepEqual(Object.keys(state.channels['10/30'].pending).sort(), ['2', '4']);
  assert.equal(remote.posts.length, 0);
});

// R2 finding 3 [LOW]: author_id: null falls through to REST reaction lookup
test('reaction acknowledgement: author_id null falls through to REST lookup instead of skipping', async () => {
  const { remote, run } = await fixture();
  await run();
  remote.messages.push(human(2, { reactions: [{ emoji: '✅', count: 1, author_id: null }] }));
  remote.reactions['2/✅'] = [{ id: '20', bot: true }];
  const state = await run(15);
  assert.deepEqual(state.channels['10/30'].pending, {});
  assert.equal(remote.posts.length, 0);
});

// R2 finding 4 [LOW]: bot-owned thread excludes raw <@id> mentions in content when mentions array is empty
test('bot-owned thread: excludes messages with raw <@id> mention in content even when mentions array is empty', async () => {
  const { remote, run } = await fixture();
  remote.channelMeta = { guild_id: '10', type: 11, owner_id: '20' };
  await run();
  remote.messages.push(
    human(2, { mentions: [], content: 'cc <@999> please check this' }),
    human(3, { mentions: [], content: 'hey <@!other_user> take a look' }),
    human(4, { mentions: [], content: 'plain follow-up for thread owner' }),
  );
  const state = await run(10);
  assert.deepEqual(Object.keys(state.channels['10/30'].pending), ['4']);
});
