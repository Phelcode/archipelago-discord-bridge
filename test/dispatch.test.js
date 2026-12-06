import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.js';
import { createDispatcher, chunkContent } from '../src/discord/dispatch.js';
import { buildZip } from './zip.js';
import { MODAL_REGISTER, MODAL_UPLOAD_APWORLD, MODAL_SETUP_MULTIWORLD, MODAL_APP_ADMIN, MODAL_MANAGE } from '../src/discord/commands.js';

function makeConfig(overrides = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adb-disp-'));
  return {
    discordOwnerId: 'owner-1',
    discordGuildIds: [],
    dataDir,
    basePort: 39000,
    publicHost: 'ap.example.com',
    maxAttachmentBytes: 25 * 1024 * 1024,
    hintsEnabled: true,
    ...overrides,
  };
}

function setup(overrides = {}, download) {
  const config = makeConfig(overrides.config || {});
  const db = overrides.db || new Store(path.join(config.dataDir, 'db.json'));
  const dispatch = createDispatcher({ config, db, download: download || (async () => { throw new Error('no network in tests'); }), reportError: overrides.reportError });
  return { config, db, dispatch };
}

function baseInteraction(kind, extra = {}) {
  const calls = { reply: [], deferReply: [], editReply: [], followUp: [], showModal: [] };
  const flagSet = new Set();
  const interaction = {
    user: { id: 'user-1', username: 'tester' },
    guildId: 'guild-1',
    flags: { has: (f) => flagSet.has(Number(f)) },
    isChatInputCommand() { return kind === 'chat'; },
    isModalSubmit() { return kind === 'modal'; },
    reply: async (p) => { calls.reply.push(p); if (p?.flags !== undefined) flagSet.add(Number(p.flags)); },
    deferReply: async (p) => { calls.deferReply.push(p); if (p?.flags !== undefined) flagSet.add(Number(p.flags)); },
    editReply: async (c) => { calls.editReply.push(c); },
    followUp: async (p) => { calls.followUp.push(p); },
    showModal: async (m) => { calls.showModal.push(m); },
    ...extra,
  };
  return { interaction, calls };
}

function chat(name, { options = [], userId = 'user-1', guildId = 'guild-1', attachments = {}, users = {} } = {}) {
  return baseInteraction('chat', {
    commandName: name,
    user: { id: userId, username: 'tester' },
    guildId,
    options: {
      data: options,
      getAttachment: (n) => attachments[n] || null,
      getUser: (n) => users[n] || null,
    },
  });
}

function modal(customId, { fieldTypes = {}, textValues = {}, uploadedFiles = {}, selectValues = {}, userId = 'user-1', guildId = 'guild-1' } = {}) {
  return baseInteraction('modal', {
    customId,
    user: { id: userId, username: 'tester' },
    guildId,
    fields: {
      fields: new Map(Object.entries(fieldTypes)),
      getUploadedFiles: (id) => uploadedFiles[id],
      getTextInputValue: (id) => textValues[id],
      getStringSelectValues: (id) => selectValues[id] || [],
    },
  });
}

test('autocomplete on slot:/world: lists the user\'s registered slots', async () => {
  const { db, dispatch } = setup();
  db.setPlayer('user-1', { slot: 'Alice', game: 'Minecraft' });
  db.setPlayer('user-1', { slot: 'Alice2', game: 'ChecksFinder' });
  db.setPlayer('user-2', { slot: 'Bob', game: 'ChecksFinder' });
  const run = async (name, value) => {
    const calls = { respond: [] };
    const interaction = {
      user: { id: 'user-1', username: 'tester' },
      isAutocomplete() { return true; },
      options: { getFocused: () => ({ name, value }) },
      respond: async (c) => { calls.respond.push(c); },
    };
    await dispatch(interaction);
    return calls.respond[0];
  };
  assert.deepEqual(await run('slot', ''), [
    { name: 'Alice', value: 'Alice' },
    { name: 'Alice2', value: 'Alice2' },
  ]);
  assert.deepEqual(await run('world', 'alice2'), [{ name: 'Alice2', value: 'Alice2' }]);
});

test('autocomplete on the multiworld option lists current multiworlds, filtered by the typed text', async () => {
  const { db, dispatch } = setup();
  db.setMultiworld('alpha', { name: 'alpha', status: 'setup', userIds: [] });
  db.setMultiworld('beta', { name: 'beta', status: 'running', userIds: [] });
  db.setMultiworld('alphabet-soup', { name: 'alphabet-soup', status: 'stopped', userIds: [] });
  const run = async (value) => {
    const calls = { respond: [] };
    const interaction = {
      user: { id: 'user-1', username: 'tester' },
      isAutocomplete() { return true; },
      options: { getFocused: () => ({ name: 'multiworld', value }) },
      respond: async (c) => { calls.respond.push(c); },
    };
    await dispatch(interaction);
    return calls.respond[0];
  };
  assert.deepEqual(await run(''), [
    { name: 'alpha', value: 'alpha' },
    { name: 'beta', value: 'beta' },
    { name: 'alphabet-soup', value: 'alphabet-soup' },
  ]);
  assert.deepEqual(await run('alph'), [
    { name: 'alpha', value: 'alpha' },
    { name: 'alphabet-soup', value: 'alphabet-soup' },
  ]);
  assert.deepEqual(await run('zzz'), []);
});

test('chunkContent splits long messages on newlines under the limit', () => {
  const line = 'x'.repeat(100);
  const text = Array.from({ length: 40 }, () => line).join('\n');
  const chunks = chunkContent(text);
  assert.ok(chunks.length > 1);
  for (const c of chunks) assert.ok(c.length <= 1900);
  assert.equal(chunks.join('\n'), text);
  assert.deepEqual(chunkContent('short'), ['short']);
});

test('DM interactions (no guild) are accepted even when command guilds are configured', async () => {
  const { dispatch } = setup({ config: { discordGuildIds: ['guild-1'] } });
  const { interaction, calls } = chat('commands', { guildId: null });
  await dispatch(interaction);
  assert.equal(calls.reply.length, 0);
  assert.deepEqual(calls.deferReply, [{}]);
  assert.match(calls.editReply[0], /\*\*Commands\*\*/);
});

test('owner-only commands are denied for non-owners', async () => {
  const { dispatch } = setup();
  const { interaction, calls } = chat('app-admin');
  await dispatch(interaction);
  assert.equal(calls.reply.length, 1);
  assert.match(calls.reply[0].content, /Only the owner/);
  assert.equal(calls.deferReply.length, 0);
  assert.equal(calls.showModal.length, 0, 'no modal for non-owners');
});

test('host-only commands are denied for non-hosts (no modal shown)', async () => {
  const { dispatch } = setup();
  const { interaction, calls } = chat('setup-multiworld');
  await dispatch(interaction);
  assert.equal(calls.reply.length, 1);
  assert.match(calls.reply[0].content, /Only hosts/);
  assert.equal(calls.showModal.length, 0);
});

test('/multiworld is host-only', async () => {
  const { dispatch } = setup();
  const { interaction, calls } = chat('multiworld', { options: [{ name: 'multiworld', type: 3, value: 'g' }, { name: 'action', type: 3, value: 'stop' }] });
  await dispatch(interaction);
  assert.equal(calls.reply.length, 1);
  assert.match(calls.reply[0].content, /Only hosts/);
  assert.equal(calls.deferReply.length, 0);
});

test('always-modal commands open a modal', async () => {
  const { dispatch } = setup();
  const { interaction, calls } = chat('register');
  await dispatch(interaction);
  assert.equal(calls.showModal.length, 1);
  assert.equal(calls.showModal[0].toJSON().custom_id, MODAL_REGISTER);
  assert.equal(calls.deferReply.length, 0);
  assert.equal(calls.reply.length, 0);
});

test('regular commands defer then edit the reply with the result', async () => {
  const { dispatch } = setup();
  const { interaction, calls } = chat('commands');
  await dispatch(interaction);
  assert.deepEqual(calls.deferReply, [{}]);
  assert.equal(calls.editReply.length, 1);
  assert.match(calls.editReply[0], /\*\*Commands\*\*/);
  assert.match(calls.editReply[0], /\/register/);
});

test('private-responses preference makes every reply ephemeral', async () => {
  const { db, dispatch } = setup();
  db.setPreference('user-1', 'privateResponses', true);
  const { interaction, calls } = chat('help');
  await dispatch(interaction);
  assert.deepEqual(calls.deferReply, [{ flags: 64 }]);
});

test('app-admin opens a modal for the owner and the modal submit applies settings', async () => {
  const { config, db, dispatch } = setup();
  const { interaction, calls } = chat('app-admin', { userId: 'owner-1', guildId: null });
  await dispatch(interaction);
  assert.equal(calls.showModal.length, 1, 'app-admin always opens a modal');
  assert.equal(calls.showModal[0].toJSON().custom_id, MODAL_APP_ADMIN);

  const { interaction: sub, calls: subCalls } = modal(MODAL_APP_ADMIN, {
    userId: 'owner-1',
    guildId: null,
    fieldTypes: { guilds: { type: 4 }, log_channel: { type: 4 }, hosts: { type: 4 } },
    textValues: { guilds: '111', log_channel: '222', hosts: '<@u-9>' },
  });
  await dispatch(sub);
  assert.deepEqual(subCalls.deferReply, [{ flags: 64 }], 'app-admin reply is ephemeral');
  assert.match(subCalls.editReply[0], /command guilds set to 111/);
  assert.deepEqual(db.getSettings(), { guildIds: ['111'], logChannelId: '222' });
  assert.deepEqual(config.discordGuildIds, ['111']);
  assert.equal(config.logChannelId, '222');
  assert.equal(db.isHost('u-9'), true);
});

test('register modal submit downloads the uploaded yaml and registers the player', async () => {
  const yaml = 'name: Dave\ngame: ChecksFinder\nChecksFinder: {}\n';
  const { db, dispatch } = setup({}, async () => Buffer.from(yaml));
  const { interaction, calls } = modal(MODAL_REGISTER, {
    fieldTypes: { yaml: { type: 19 }, name: { type: 4 } },
    uploadedFiles: { yaml: new Map([['a1', { id: 'a1', name: 'dave.yaml', size: yaml.length, url: 'https://cdn/dave.yaml' }]]) },
    textValues: { name: '' },
  });
  await dispatch(interaction);
  assert.deepEqual(calls.deferReply, [{ flags: 64 }]); // register is always ephemeral
  assert.match(calls.editReply[0], /Registered world \*\*Dave\*\*/);
  assert.equal(db.getPlayer('user-1').slot, 'Dave');
});

test('register modal honors the custom slot-name field (name override beats the yaml name)', async () => {
  const yaml = 'name: Dave\ngame: ChecksFinder\nChecksFinder: {}\n';
  const { db, dispatch } = setup({}, async () => Buffer.from(yaml));
  const { interaction, calls } = modal(MODAL_REGISTER, {
    fieldTypes: { yaml: { type: 19 }, name: { type: 4 } },
    uploadedFiles: { yaml: new Map([['a1', { id: 'a1', name: 'dave.yaml', size: yaml.length, url: 'https://cdn/dave.yaml' }]]) },
    textValues: { name: 'DaveCustom' },
  });
  await dispatch(interaction);
  assert.match(calls.editReply[0], /Registered world \*\*DaveCustom\*\*/);
  assert.equal(db.getPlayer('user-1').slot, 'DaveCustom');
});

test('/register multiworld: <name> carries the option through the modal and joins on submit', async () => {
  const yaml = 'name: Dave\ngame: ChecksFinder\nChecksFinder: {}\n';
  const { db, dispatch } = setup({}, async () => Buffer.from(yaml));
  db.setMultiworld('my-game', { name: 'my-game', status: 'setup', userIds: [] });
  db.setMultiworld('other-game', { name: 'other-game', status: 'setup', userIds: [] });
  const { interaction, calls } = chat('register', { options: [{ name: 'multiworld', type: 3, value: 'my-game' }] });
  await dispatch(interaction);
  assert.equal(calls.showModal.length, 1);
  const customId = calls.showModal[0].toJSON().custom_id;
  assert.ok(customId.startsWith(`${MODAL_REGISTER}:`), 'option payload is encoded in the custom id');
  assert.ok(customId.length <= 100, 'custom id stays within Discord\'s limit');

  const { interaction: sub, calls: subCalls } = modal(customId, {
    fieldTypes: { yaml: { type: 19 }, name: { type: 4 } },
    uploadedFiles: { yaml: new Map([['a1', { id: 'a1', name: 'dave.yaml', size: yaml.length, url: 'https://cdn/dave.yaml' }]]) },
    textValues: { name: '' },
  });
  await dispatch(sub);
  assert.match(subCalls.editReply[0], /joined multiworld \*\*my-game\*\*/);
  assert.deepEqual(db.getMultiworld('my-game').userIds, ['user-1']);
  assert.deepEqual(db.getMultiworld('other-game').userIds, []);
});

test('setup-multiworld modal submit creates the game for a host', async () => {
  const { db, dispatch } = setup();
  db.addHost('host-1');
  const { interaction, calls } = modal(MODAL_SETUP_MULTIWORLD, {
    userId: 'host-1',
    fieldTypes: { name: { type: 4 }, password: { type: 4 } },
    textValues: { name: 'My Game', password: 'pw' },
  });
  await dispatch(interaction);
  assert.deepEqual(calls.deferReply, [{}]);
  assert.match(calls.editReply[0], /Created multiworld \*\*my-game\*\*/);
  assert.equal(db.getMultiworld('my-game').password, 'pw');
});

test('manage modal: multiworld select (dropdown) value is read and used to resolve the multiworld', async () => {
  const { db, dispatch } = setup();
  db.addHost('host-1');
  db.setMultiworld('g', { name: 'g', status: 'running', port: 39001, userIds: [] });
  const { interaction, calls } = modal(MODAL_MANAGE, {
    userId: 'host-1',
    fieldTypes: { player: { type: 4 }, action: { type: 4 }, multiworld: { type: 3 } },
    textValues: { player: 'Alice', action: 'release' },
    selectValues: { multiworld: ['does-not-exist'] },
  });
  await dispatch(interaction);
  assert.equal(calls.deferReply.length, 1);
  assert.match(calls.editReply[0], /Unknown multiworld "does-not-exist"/);
});

test('/manage opens a modal for hosts, not for others', async () => {
  const { db, dispatch } = setup();
  db.addHost('host-1');
  const { interaction, calls } = chat('manage', { userId: 'host-1' });
  await dispatch(interaction);
  assert.equal(calls.showModal.length, 1);
  assert.equal(calls.showModal[0].toJSON().custom_id, MODAL_MANAGE);

  const denied = chat('manage', { userId: 'user-1' });
  await dispatch(denied.interaction);
  assert.equal(denied.calls.showModal.length, 0);
  assert.match(denied.calls.reply[0].content, /Only hosts/);
});

test('host modals are denied for non-hosts', async () => {
  const { dispatch } = setup();
  const { interaction, calls } = modal(MODAL_UPLOAD_APWORLD, { fieldTypes: { file: { type: 19 } } });
  await dispatch(interaction);
  assert.equal(calls.reply.length, 1);
  assert.match(calls.reply[0].content, /Only hosts/);
  assert.equal(calls.deferReply.length, 0);
});

test('upload-apworld modal submit stores the file globally (no game field)', async () => {
  const zipBuf = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(100)]);
  const { config, db, dispatch } = setup({}, async () => zipBuf);
  db.addHost('host-1');
  const { interaction, calls } = modal(MODAL_UPLOAD_APWORLD, {
    userId: 'host-1',
    fieldTypes: { file: { type: 19 } },
    uploadedFiles: { file: new Map([['a1', { id: 'a1', name: 'cool.apworld', size: zipBuf.length, url: 'https://cdn/cool.apworld' }]]) },
  });
  await dispatch(interaction);
  assert.deepEqual(calls.deferReply, [{}]);
  assert.match(calls.editReply[0], /Uploaded \*\*cool\.apworld\*\*/);
  assert.match(calls.editReply[0], /every multiworld/);
  assert.ok(fs.existsSync(path.join(config.dataDir, 'apworlds', 'cool.apworld')));
  assert.equal(fs.existsSync(path.join(config.dataDir, 'games')), false);
});

test('unknown modal custom ids are rejected', async () => {
  const { dispatch } = setup();
  const { interaction, calls } = modal('bridge_nope');
  await dispatch(interaction);
  assert.equal(calls.reply.length, 1);
  assert.match(calls.reply[0].content, /Unknown form/);
});

test('non-command interactions are ignored', async () => {
  const { dispatch } = setup();
  const { interaction, calls } = baseInteraction('component');
  await dispatch(interaction);
  assert.deepEqual(calls, { reply: [], deferReply: [], editReply: [], followUp: [], showModal: [] });
});

test('UserError results in a ❌ editReply, unexpected errors in "Something went wrong" — both in codeblocks', async () => {
  const { dispatch } = setup();
  const stats = chat('stats', { options: [{ name: 'multiworld', type: 3, value: 'nope' }] });
  await dispatch(stats.interaction);
  assert.match(stats.calls.editReply[0], /^❌ ```\n/);
  assert.match(stats.calls.editReply[0], /Unknown multiworld/);
  assert.match(stats.calls.editReply[0], /\n```$/);

  const boom = modal(MODAL_REGISTER, {
    fieldTypes: { yaml: { type: 19 } },
    uploadedFiles: { yaml: new Map([['a1', { id: 'a1', name: 'x.yaml', size: 3, url: 'u' }]]) },
  });
  const { dispatch: dispatch2 } = setup({}, async () => { throw new Error('boom'); });
  await dispatch2(boom.interaction);
  assert.match(boom.calls.editReply[0], /^❌ Something went wrong: ```\n/);
  assert.match(boom.calls.editReply[0], /\nboom\n```$/);
});

test('unexpected interaction errors are also sent to the error reporter; UserErrors are not', async () => {
  const reported = [];
  const { dispatch } = setup({ reportError: async (scope, err) => { reported.push([scope, err]); } });
  const stats = chat('stats', { options: [{ name: 'multiworld', type: 3, value: 'nope' }] });
  await dispatch(stats.interaction);
  assert.equal(reported.length, 0); // handled UserError: reply only, no error report

  const boom = modal(MODAL_REGISTER, {
    fieldTypes: { yaml: { type: 19 } },
    uploadedFiles: { yaml: new Map([['a1', { id: 'a1', name: 'x.yaml', size: 3, url: 'u' }]]) },
  });
  const { dispatch: dispatch2 } = setup({ reportError: async (scope, err) => { reported.push([scope, err]); } }, async () => { throw new Error('boom'); });
  await dispatch2(boom.interaction);
  assert.equal(reported.length, 1);
  assert.equal(reported[0][0], 'interaction');
  assert.equal(reported[0][1].message, 'boom');
});

test('per-player files work over DM: interaction.channel null falls back to fetching channelId', async () => {
  const config = makeConfig();
  const db = new Store(path.join(config.dataDir, 'db.json'));
  const zip = path.join(config.dataDir, 'AP_9.zip');
  fs.writeFileSync(zip, buildZip([{ name: 'AP_9_P1_Alice.apmc', data: Buffer.from('apmc!') }]));
  db.setMultiworld('g', { name: 'g', status: 'running', multidata: zip, seed: '9', seedNumber: 9, userIds: ['user-1'] });
  db.setPlayer('user-1', { slot: 'Alice', game: 'Minecraft' });
  const dmPosts = [];
  const client = { channels: { fetch: async (id) => ({ send: async (p) => { dmPosts.push({ id, p }); return { attachments: new Map() }; } }) } };
  const dispatch = createDispatcher({ config, db, client });
  const { interaction, calls } = chat('profile', { options: [{ name: 'files', type: 5, value: true }] });
  interaction.channel = null; // DM interactions can arrive without a channel object
  interaction.channelId = 'dm-1';
  await dispatch(interaction);
  assert.equal(dmPosts.length, 1);
  assert.equal(dmPosts[0].id, 'dm-1');
  assert.equal(dmPosts[0].p.files[0].name, 'AP_9_P1_Alice.apmc');
  assert.match(calls.editReply[0], /Re-posted your files for \*\*g\*\*/);
});

test('long replies are chunked: one editReply plus followUps', async () => {
  const { db, dispatch } = setup();
  for (let i = 0; i < 60; i += 1) db.setPlayer(`u${i}`, { slot: `SlotNumber${i}`, game: 'ChecksFinder' });
  const { interaction, calls } = chat('players');
  await dispatch(interaction);
  assert.equal(calls.editReply.length, 1);
  assert.ok(calls.followUp.length >= 1);
  for (const p of calls.followUp) assert.ok(p.content.length <= 1900);
});

test('followUps inherit the ephemeral flag of the deferred reply', async () => {
  const { db, dispatch } = setup();
  db.setPreference('user-1', 'privateResponses', true);
  for (let i = 0; i < 60; i += 1) db.setPlayer(`u${i}`, { slot: `SlotNumber${i}`, game: 'ChecksFinder' });
  const { interaction, calls } = chat('players');
  await dispatch(interaction);
  assert.deepEqual(calls.deferReply, [{ flags: 64 }]);
  assert.ok(calls.followUp.length >= 1);
  for (const p of calls.followUp) assert.equal(p.flags, 64);
});
