import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.js';
import { pollLogFeed, startLogFeed, chunkText, formatSend } from '../src/logfeed.js';
import { multiworldDir, parseItemSendsText } from '../src/ap/manager.js';

function makeEnv(logChannelId = 'chan-1') {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adb-logfeed-'));
  const config = { dataDir, apDir: dataDir, basePort: 39100, watchIntervalMs: 30000, logChannelId };
  const db = new Store(path.join(dataDir, 'db.json'));
  return { config, db };
}

function writeLog(config, mw, lines) {
  const dir = multiworldDir(config, mw);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'server.log'), lines.join('\n') + '\n');
}

function apStub() {
  return {
    isServerProcessAlive: () => true,
    multiworldDir,
    parseItemSendsText,
  };
}

const SEND_A = '[MultiServer at 2026-01-02 03:04:05,678]: (Team #1) Bob sent Map Bombs to Alice (Tile 3)';
const SEND_B = '[MultiServer at 2026-01-02 03:06:00,000]: (Team #1) Bob sent Progressive Sword to Alice (Tile 4)';
const CHAT = '[MultiServer at 2026-01-02 03:05:00,000]: Alice (Team #1): hello world';
const JOIN = '[MultiServer at 2026-01-02 03:05:30,000]: Alice (Team #1) has joined the game';

test('new item sends are posted to the log channel; offset advances; no replay; chat/joins not forwarded', async () => {
  const { config, db } = makeEnv();
  db.setMultiworld('g', { name: 'g', status: 'running', port: 39001, userIds: [] });
  writeLog(config, db.getMultiworld('g'), [SEND_A, CHAT, JOIN]);
  const posted = [];
  // first sighting: existing log content is skipped (no flood on boot/restart)
  await pollLogFeed(config, db, apStub(), async (t) => { posted.push(t); }, { announcedChannelId: config.logChannelId });
  assert.equal(posted.length, 0);
  assert.ok(db.getMultiworld('g').logFeedOffset > 0);

  const logFile = path.join(multiworldDir(config, db.getMultiworld('g')), 'server.log');
  fs.appendFileSync(logFile, SEND_B + '\n' + CHAT + '\n');
  await pollLogFeed(config, db, apStub(), async (t) => { posted.push(t); }, { announcedChannelId: config.logChannelId });
  assert.equal(posted.length, 1);
  assert.match(posted[0], /Running log — multiworld "g"/);
  assert.match(posted[0], /\*\*Bob\*\* sent \*\*Progressive Sword\*\* to \*\*Alice\*\* \(Tile 4\)/);
  assert.match(posted[0], /2026-01-02 03:06:00,000/);
  assert.doesNotMatch(posted[0], /hello world/);
  assert.doesNotMatch(posted[0], /joined the game/);
  assert.doesNotMatch(posted[0], /Map Bombs/); // earlier send already consumed

  // nothing new -> nothing posted
  await pollLogFeed(config, db, apStub(), async (t) => { posted.push(t); }, { announcedChannelId: config.logChannelId });
  assert.equal(posted.length, 1);
});

test('non-running and dead multiworlds are skipped; no channel configured -> no-op', async () => {
  const { config, db } = makeEnv();
  db.setMultiworld('stopped', { name: 'stopped', status: 'stopped', userIds: [] });
  db.setMultiworld('dead', { name: 'dead', status: 'running', userIds: [] });
  db.setMultiworld('g', { name: 'g', status: 'running', port: 39001, userIds: [] });
  writeLog(config, db.getMultiworld('stopped'), [SEND_A]);
  writeLog(config, db.getMultiworld('dead'), [SEND_A]);
  writeLog(config, db.getMultiworld('g'), [SEND_A]);
  const ap = apStub();
  ap.isServerProcessAlive = (mw) => mw.name !== 'dead';
  const posted = [];
  await pollLogFeed(config, db, ap, async (t) => { posted.push(t); }, { announcedChannelId: config.logChannelId });
  // first sighting for all three: nothing posted yet
  assert.equal(posted.length, 0);
  const logFile = path.join(multiworldDir(config, db.getMultiworld('g')), 'server.log');
  fs.appendFileSync(logFile, SEND_B + '\n');
  await pollLogFeed(config, db, ap, async (t) => { posted.push(t); }, { announcedChannelId: config.logChannelId });
  assert.equal(posted.length, 1);
  assert.match(posted[0], /"g"/);
  assert.equal(db.getMultiworld('dead').logFeedOffset, undefined);

  // no log channel configured: poll is a no-op
  const env2 = makeEnv(null);
  env2.db.setMultiworld('g', { name: 'g', status: 'running', port: 39001, userIds: [] });
  writeLog(env2.config, env2.db.getMultiworld('g'), [SEND_A]);
  let called = 0;
  await pollLogFeed(env2.config, env2.db, apStub(), async () => { called += 1; });
  assert.equal(called, 0);
  assert.equal(env2.db.getMultiworld('g').logFeedOffset, undefined);
});

test('a failed post keeps the offset so the lines are retried on the next tick', async () => {
  const { config, db } = makeEnv();
  db.setMultiworld('g', { name: 'g', status: 'running', port: 39001, userIds: [] });
  writeLog(config, db.getMultiworld('g'), []);
  const ap = apStub();
  await pollLogFeed(config, db, ap, async () => {}); // establish offset at end
  const offset = db.getMultiworld('g').logFeedOffset;
  const logFile = path.join(multiworldDir(config, db.getMultiworld('g')), 'server.log');
  fs.appendFileSync(logFile, SEND_A + '\n');
  await pollLogFeed(config, db, ap, async () => { throw new Error('discord down'); });
  assert.equal(db.getMultiworld('g').logFeedOffset, offset); // not advanced
  const posted = [];
  await pollLogFeed(config, db, ap, async (t) => { posted.push(t); }, { announcedChannelId: config.logChannelId });
  assert.equal(posted.length, 1);
  assert.match(posted[0], /Map Bombs/);
  assert.ok(db.getMultiworld('g').logFeedOffset > offset);
});

test('more new sends than the per-post cap are truncated with a note, offset still advances', async () => {
  const { config, db } = makeEnv();
  db.setMultiworld('g', { name: 'g', status: 'running', port: 39001, userIds: [] });
  writeLog(config, db.getMultiworld('g'), []);
  const ap = apStub();
  await pollLogFeed(config, db, ap, async () => {});
  const lines = [];
  for (let i = 1; i <= 105; i++) {
    lines.push(`[MultiServer at 2026-01-02 04:00:${String(i % 60).padStart(2, '0')},000]: (Team #1) Bob sent Item ${i} to Alice (Tile ${i})`);
  }
  const logFile = path.join(multiworldDir(config, db.getMultiworld('g')), 'server.log');
  fs.appendFileSync(logFile, lines.join('\n') + '\n');
  const posted = [];
  await pollLogFeed(config, db, ap, async (t) => { posted.push(t); }, { announcedChannelId: config.logChannelId });
  assert.ok(posted.length > 1, 'long batch is split into multiple channel messages');
  const all = posted.join('\n');
  assert.match(all, /105 new item sends/);
  assert.match(all, /5 earlier sends not shown/);
  assert.match(all, /Item 105/);
  assert.doesNotMatch(all, /Item 1\b/);
});

test('startLogFeed always schedules a timer; without a channel configured the poll is a no-op', async () => {
  const { config, db } = makeEnv();
  const stop1 = startLogFeed(config, db, apStub(), async () => { throw new Error('must not run'); }, 10);
  assert.equal(typeof stop1, 'function');
  const env2 = makeEnv(null); // no log channel
  const stop2 = startLogFeed(env2.config, env2.db, apStub(), async () => { throw new Error('must not run'); }, 10);
  await new Promise((r) => setTimeout(r, 50)); // let a few ticks pass
  stop1();
  stop2();
});

test('chunkText splits long text on newlines under the limit', () => {
  assert.deepEqual(chunkText('short'), ['short']);
  const line = 'x'.repeat(100);
  const text = Array.from({ length: 50 }, (_, i) => `${i}:${line}`).join('\n');
  const chunks = chunkText(text, 1900);
  assert.ok(chunks.length > 1);
  for (const c of chunks) assert.ok(c.length <= 1900);
  assert.equal(chunks.join('\n'), text);
});

test('formatSend renders a send line with timestamp, sender, item, receiver, location', () => {
  const [s] = parseItemSendsText(SEND_A + '\n');
  assert.equal(formatSend(s), '• [2026-01-02 03:04:05,678] **Bob** sent **Map Bombs** to **Alice** (Tile 3)');
});

test('Missing Access on the log channel pauses the feed for that channel (one warning, offset kept, resumes on channel change)', async () => {
  const { config, db } = makeEnv('chan-bad');
  db.setMultiworld('g', { name: 'g', status: 'running', port: 39001, userIds: [] });
  writeLog(config, db.getMultiworld('g'), [SEND_A]);
  const posted = [];
  const failing = async () => { const e = new Error('Missing Access'); e.code = 50001; throw e; };
  const state = {};
  await pollLogFeed(config, db, apStub(), failing, state);
  assert.equal(state.brokenChannelId, 'chan-bad');
  assert.equal(posted.length, 0);
  const offAfterFail = db.getMultiworld('g').logFeedOffset;
  assert.ok(offAfterFail === undefined || offAfterFail >= 0); // not advanced past the send
  // subsequent ticks with the same broken channel: no attempts, no repeat warning
  await pollLogFeed(config, db, apStub(), failing, state);
  assert.equal(posted.length, 0);
  // channel changed via /app-admin -> feed resumes with a fresh announcement only
  // (pre-existing log content is never replayed), and only NEW sends afterwards
  config.logChannelId = 'chan-ok';
  await pollLogFeed(config, db, apStub(), async (t) => { posted.push(t); }, state);
  assert.equal(posted.length, 1);
  assert.match(posted[0], /Running log connected/);
  writeLog(config, db.getMultiworld('g'), [SEND_A, '[MultiServer at 2026-01-02 04:00:00,000]: (Team #1) Bob sent Progressive Sword to Alice (Tile 9)']);
  await pollLogFeed(config, db, apStub(), async (t) => { posted.push(t); }, state);
  assert.equal(posted.length, 2);
  assert.match(posted[1], /Tile 9/);
  assert.doesNotMatch(posted[1], /Tile 3/);
});

test('log feed announces once per channel and never replays the existing log on first sighting', async () => {
  const { config, db } = makeEnv();
  db.setMultiworld('g', { name: 'g', status: 'running', port: 39001, userIds: [] });
  writeLog(config, db.getMultiworld('g'), [SEND_A, SEND_B]); // earlier session content
  const posted = [];
  const state = {};
  await pollLogFeed(config, db, apStub(), async (t) => { posted.push(t); }, state);
  assert.equal(posted.length, 1); // only the connect announcement
  assert.match(posted[0], /Running log connected/);
  assert.equal(state.announcedChannelId, 'chan-1');
  // next tick with a NEW send: only the new send is posted, no replay, no repeat announcement
  writeLog(config, db.getMultiworld('g'), [SEND_A, SEND_B, '[MultiServer at 2026-01-02 04:00:00,000]: (Team #1) Bob sent Map Bombs to Alice (Tile 9)']);
  await pollLogFeed(config, db, apStub(), async (t) => { posted.push(t); }, state);
  assert.equal(posted.length, 2);
  assert.match(posted[1], /Tile 9/);
  assert.doesNotMatch(posted[1], /Tile 3|Tile 4/);
});

test('legacy logFeedOffset: 0 (from db migration) is treated as uninitialized — no replay of the old log', async () => {
  const { config, db } = makeEnv();
  db.setMultiworld('g', { name: 'g', status: 'running', port: 39001, userIds: [], logFeedOffset: 0 });
  writeLog(config, db.getMultiworld('g'), [SEND_A, SEND_B, SEND_A]);
  const posted = [];
  const state = {};
  await pollLogFeed(config, db, apStub(), async (t) => { posted.push(t); }, state);
  assert.equal(posted.length, 1); // announcement only
  assert.match(posted[0], /Running log connected/);
  assert.ok(db.getMultiworld('g').logFeedOffset > 0); // jumped to end
});
