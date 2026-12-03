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

export async function pollLogFeed(config, db, apImpl, post) {
  if (!config.logChannelId) return;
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
    if (start === undefined || start === null || start > end) {
      // First sighting of this log (or the log was truncated/rotated since):
      // start at the end so a bridge restart never floods the channel with
      // the whole previous session.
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
        console.error(`[logfeed] could not post to the log channel for "${mw.name}": ${err.message}`);
        continue; // keep the offset: these lines are retried on the next tick
      }
    }
    mw.logFeedOffset = end;
    db.setMultiworld(mw.name, mw);
  }
}

export function startLogFeed(config, db, apImpl, post, intervalMs = config.watchIntervalMs || 30000) {
  // The timer always runs; pollLogFeed no-ops while no log channel is set, so
  // a channel configured later (env or /app-admin) is picked up live.
  const timer = setInterval(() => {
    pollLogFeed(config, db, apImpl, post).catch((err) => console.error('[logfeed] tick failed:', err.message));
  }, intervalMs);
  if (timer.unref) timer.unref();
  return () => clearInterval(timer);
}
