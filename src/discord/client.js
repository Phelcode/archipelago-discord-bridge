import { Client, Events } from 'discord.js';
import { createDispatcher } from './dispatch.js';

// The whole Discord transport is discord.js: gateway connection (heartbeat,
// resume, sharding all handled by the library), command registration, and
// interaction dispatch. We request no intents — INTERACTION_CREATE needs none.
export function createDiscordClient({ config, db, download, reportError = async () => {} }) {
  // rejectOnRateLimit for application routes: a 429 on command registration
  // throws immediately (logged by the scheduler, retried on its timer) instead
  // of sitting silently in the REST queue for up to an hour.
  const client = new Client({ intents: [], rest: { rejectOnRateLimit: ['/applications/'] } });
  const dispatch = createDispatcher({ config, db, download, client, reportError });
  client.once(Events.ClientReady, (readyClient) => {
    console.log(`[gateway] ready as ${readyClient.user.tag} (${readyClient.user.id})`);
  });
  client.on(Events.InteractionCreate, (interaction) => {
    dispatch(interaction).catch((err) => {
      console.error('Interaction handling failed:', err);
      reportError('interaction', err);
    });
  });
  client.on(Events.Error, (err) => {
    console.error('[gateway] client error:', err.message);
    reportError('gateway', err);
  });
  client.on(Events.ShardError, (err) => {
    console.error('[gateway] shard error:', err.message);
    reportError('gateway', err);
  });
  client.on(Events.ShardDisconnect, (event) => console.warn(`[gateway] shard disconnected (${event.code}), discord.js will reconnect`));
  client.on(Events.ShardReconnecting, () => console.warn('[gateway] shard reconnecting'));
  return client;
}
