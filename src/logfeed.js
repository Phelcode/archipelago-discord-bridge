import fs from 'node:fs';
import path from 'node:path';

// Running log feed: with a log channel configured (/app-admin, persisted in
// the db), every new item send
// ("check") from each running multiworld's MultiServer log is posted to that
// dedicated Discord channel, batched per poll — a running log the group can
// scroll back through to see progress since their last session. Only item
// sends are forwarded (no chat/join/leave noise). Each multiworld's read
// position is kept in mw.logFeedOffset, separate from the watcher's
// mw.logOffset, and only advances after the lines were posted successfully.
const MAX_LINES_PER_POST = 100;

export function formatSend(s) {
  return `• ${s.at ? `[${s.at}] ` : ''}**${s.sender}** sent **${s.item}** to **${s.receiver}** (${s.location})`;
}

export function chunkText(text, max = 1900) {
  if (text.length <= max) return [text];
  const chunks = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max / 2) cut = max;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, '');
  }
  if (rest.length) chunks.push(rest);
  return chunks;
}

export async function pollLogFeed(config, db, apImpl, post, state = {}, reportError = async () => {}) {
  if (!config.logChannelId) return;
  // A channel the bot cannot access (Missing Access, 50001) is retried once
  // per change, not per tick: pause the feed for it until the channel is
  // changed via /app-admin. Offsets are kept, so no lines are lost.
  if (state.brokenChannelId === config.logChannelId) return;
  // Announce once per channel (at boot and whenever /app-admin changes it):
  // a single "connected" line, never a replay of the existing log.
  if (state.announcedChannelId !== config.logChannelId) {
    try {
      await post(`📜 Running log connected — new item sends from running multiworlds will be posted to <#${config.logChannelId}>.`);
      state.announcedChannelId = config.logChannelId;
    } catch (err) {
      if (err?.code === 50001 || /Missing Access/i.test(String(err?.message))) {
        state.brokenChannelId = config.logChannelId;
        console.error(`[logfeed] cannot post to log channel ${config.logChannelId}: Missing Access. ` +
          'The bot must be installed in the channel\'s guild and have View Channel + Send Messages there ' +
          '(if the app is only added to your user account, guild channels are invisible to it). ' +
          'Feed paused for this channel until it is changed via /app-admin; pending lines are kept (offset not advanced).');
      } else {
        console.error(`[logfeed] could not post the connect announcement to the log channel: ${err.message}`);
        reportError('logfeed', err);
      }
      return;
    }
  }
  for (const mw of db.listMultiworlds()) {
    if (mw.status !== 'running' || !apImpl.isServerProcessAlive(mw)) continue;
    const logFile = path.join(apImpl.multiworldDir(config, mw), 'server.log');
    let text;
    try {
      text = fs.readFileSync(logFile, 'utf8');
    } catch {
      continue;
    }
    const lastNl = text.lastIndexOf('\n');
    if (lastNl < 0) continue;
    const end = lastNl + 1; // ignore a partially written last line
    let start = mw.logFeedOffset;
    if (start === undefined || start === null || start === 0 || start > end) {
      // First sighting of this log (or the log was truncated/rotated since):
      // start at the end so a bridge restart never floods the channel with
      // the whole previous session. 0 counts as uninitialized and must not
      // replay from byte 0.
      mw.logFeedOffset = end;
      db.setMultiworld(mw.name, mw);
      continue;
    }
    if (start >= end) continue;
    const sends = apImpl.parseItemSendsText(text.slice(start, end));
    if (sends.length) {
      const shown = sends.slice(-MAX_LINES_PER_POST);
      const dropped = sends.length - shown.length;
      const header = `📜 **Running log — multiworld "${mw.name}"** (${sends.length} new item send${sends.length === 1 ? '' : 's'}):`;
      const body = [
        ...(dropped ? [`• … ${dropped} earlier send${dropped === 1 ? '' : 's'} not shown`] : []),
        ...shown.map(formatSend),
      ].join('\n');
      try {
        for (const chunk of chunkText(`${header}\n${body}`)) await post(chunk);
      } catch (err) {
        if (err?.code === 50001 || /Missing Access/i.test(String(err?.message))) {
          state.brokenChannelId = config.logChannelId;
          console.error(`[logfeed] cannot post to log channel ${config.logChannelId}: Missing Access. ` +
            'The bot must be installed in the channel\'s guild and have View Channel + Send Messages there ' +
            '(if the app is only added to your user account, guild channels are invisible to it). ' +
            'Feed paused for this channel until it is changed via /app-admin; pending lines are kept (offset not advanced).');
          return;
        }
        console.error(`[logfeed] could not post to the log channel for "${mw.name}": ${err.message}`);
        reportError('logfeed', err);
        continue; // keep the offset: these lines are retried on the next tick
      }
    }
    mw.logFeedOffset = end;
    db.setMultiworld(mw.name, mw);
  }
}

export function startLogFeed(config, db, apImpl, post, intervalMs = config.watchIntervalMs || 30000, reportError = async () => {}) {
  // The timer always runs; pollLogFeed no-ops while no log channel is set, so
  // a channel configured later (/app-admin) is picked up live. `state` carries
  // the paused-channel marker across ticks.
  const state = {};
  const timer = setInterval(() => {
    pollLogFeed(config, db, apImpl, post, state, reportError).catch((err) => {
      console.error('[logfeed] tick failed:', err.message);
      return reportError('logfeed tick', err);
    });
  }, intervalMs);
  if (timer.unref) timer.unref();
  return () => clearInterval(timer);
}
