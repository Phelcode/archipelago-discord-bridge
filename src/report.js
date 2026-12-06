// Central error reporting. Errors are always logged to the console at the
// call site; on top of that, reportError() posts them to the configured log
// channel (when one is set via /app-admin) inside a codeblock, so multi-line
// messages and stack traces stay readable in Discord. Posting never throws —
// a broken/unreachable log channel must not take the bot down or loop.

// Wraps text in a code fence, widening the fence if the text itself contains
// triple backticks, and truncating so the result fits a Discord message.
export function codeBlock(text, max = 1900) {
  let body = String(text ?? '');
  if (body.length > max) body = `${body.slice(0, max)}…`;
  const fence = body.includes('```') ? '````' : '```';
  return `${fence}\n${body}\n${fence}`;
}

// reportError(scope, err): scope is a short tag like 'watch tick' or
// 'interaction'. `post` sends a message to the log channel. Without a log
// channel configured (or without `post`) this is a no-op — the console.error
// at the call site remains the source of truth.
export function createErrorReporter({ config, post } = {}) {
  return async function reportError(scope, err) {
    if (!config?.logChannelId || typeof post !== 'function') return;
    try {
      const detail = err?.stack || err?.message || String(err);
      await post(`🚨 **Error in \`${scope}\`**:\n${codeBlock(detail, 1700)}`);
    } catch (postErr) {
      console.error(`[report] could not post error to log channel ${config.logChannelId}: ${postErr?.message || postErr}`);
    }
  };
}
