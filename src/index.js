import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Events } from 'discord.js';
import { loadConfig } from './config.js';
import { Store } from './store.js';
import { createDiscordClient } from './discord/client.js';
import { scheduleCommandRegistration, COMMAND_DEFINITIONS } from './discord/commands.js';
import { startWatcher } from './watcher.js';
import { startLogFeed } from './logfeed.js';
import { createErrorReporter } from './report.js';
import * as ap from './ap/manager.js';

// Set in main() once a log-channel poster exists; until then error reporting
// is a console-only no-op. Errors are posted to the log channel (when
// configured) in a codeblock — see src/report.js.
let reportError = async () => {};

function createHealthServer(config) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
  server.listen(config.port, () => {
    console.log(`archipelago-discord-bridge health endpoint on port ${config.port} (data dir: ${config.dataDir})`);
  });
  return server;
}

// On boot, multiworlds marked running are restarted:
// their Archipelago server is spawned again (reusing the existing multiworld)
// on their assigned port or the next free one. Games stuck in 'generating', or
// running without a multiworld, are marked stopped.
export async function restartRunningMultiworlds(config, db, apImpl = ap, report = async () => {}) {
  for (const mw of db.listMultiworlds()) {
    if (mw.status === 'generating') {
      mw.status = 'stopped';
      db.setMultiworld(mw.name, mw);
    }
  }
  const running = db.listMultiworlds().filter((g) => g.status === 'running');
  for (const mw of running) {
    if (!mw.multidata || !fs.existsSync(mw.multidata)) {
      mw.status = 'stopped';
      db.setMultiworld(mw.name, mw);
      console.warn(`[boot] multiworld "${mw.name}" is marked running but has no generated multiworld; marked stopped`);
      continue;
    }
    const used = new Set(db.listMultiworlds().filter((g) => g.name !== mw.name && g.port).map((g) => g.port));
    let port = mw.port && !used.has(mw.port) ? mw.port : config.basePort;
    while (used.has(port) || (await apImpl.isPortListening(port))) port += 1;
    try {
      const { pid, logFile } = apImpl.startMultiworld(config, db, mw, port);
      const up = await apImpl.waitForPort(port, 15000);
      if (!up) {
        const tail = ap.logTail(logFile);
        throw new Error(`server did not come up on port ${port} (see ${logFile})${tail ? `: ${tail}` : ''}`);
      }
      mw.port = port;
      mw.pid = pid;
      mw.startedAt = new Date().toISOString();
      db.setMultiworld(mw.name, mw);
      console.log(`[boot] restarted running multiworld "${mw.name}" on ${config.publicHost}:${port}`);
    } catch (err) {
      try { apImpl.stopMultiworld(config, mw); } catch { /* already dead */ }
      await report('boot', err);
      mw.status = 'stopped';
      db.setMultiworld(mw.name, mw);
      console.error(`[boot] failed to restart multiworld "${mw.name}": ${err.message}`);
    }
  }
}

async function main() {
  const config = loadConfig();
  let client; // assigned once the gateway client exists
  const postToLogChannel = async (text) => {
    const channel = await client.channels.fetch(config.logChannelId);
    if (!channel || typeof channel.send !== 'function') {
      throw new Error(`log channel ${config.logChannelId} is not a text channel the bot can send to`);
    }
    await channel.send(text);
  };
  reportError = createErrorReporter({ config, post: postToLogChannel });
  try {
    if (await ap.ensureApRequirements(config)) {
      console.log('[boot] Archipelago venv synced with docker/requirements-ap.txt');
    }
  } catch (err) {
    console.error(`[boot] failed to sync Archipelago venv with docker/requirements-ap.txt: ${err.message}`);
    await reportError('boot', err);
  }
  const db = new Store(path.join(config.dataDir, 'db.json'));
  // Settings saved via /app-admin override the env-based config at runtime.
  const settings = db.getSettings();
  if (Array.isArray(settings.guildIds) && settings.guildIds.length) config.discordGuildIds = settings.guildIds;
  if (settings.logChannelId) config.logChannelId = settings.logChannelId;
  await restartRunningMultiworlds(config, db, ap, reportError);
  client = createDiscordClient({ config, db, reportError });
  client.once(Events.ClientReady, (readyClient) => {
    scheduleCommandRegistration(readyClient, config, { guildIds: config.discordGuildIds, definitions: COMMAND_DEFINITIONS });
  });
  createHealthServer(config);
  await client.login(config.discordToken);
  startWatcher(config, db, ap, (userId, text) => client.users.send(userId, text), config.watchIntervalMs, reportError);
  console.log(`[watch] polling running games every ${config.watchIntervalMs}ms for blocked-player item DMs`);
  // The log feed timer always runs; pollLogFeed no-ops until a log channel is
  // configured (/app-admin, persisted in the db), so changing it via
  // /app-admin takes effect without a restart.
  startLogFeed(config, db, ap, postToLogChannel, config.watchIntervalMs, reportError);
  console.log(`[logfeed] running every ${config.watchIntervalMs}ms; posting item sends to log channel ${config.logChannelId || '(none configured)'}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  main().catch(async (err) => {
    console.error(err);
    await reportError('boot', err);
    process.exit(1);
  });
}
