/**
 * Shared Redis pub/sub hub so ALL connected SSE tracking streams reuse a single
 * Redis subscriber connection instead of opening one connection per client.
 */
function createSharedSubscriberHub({ createSubscriber } = {}) {
  let subscriber = null;
  let attachPromise = null;
  const listenersByChannel = new Map(); // channel -> Set<fn(rawMessage)>

  async function ensureSubscriber() {
    if (subscriber) return subscriber;
    if (!createSubscriber) return null;
    if (!attachPromise) {
      attachPromise = Promise.resolve().then(async () => {
        const sub = createSubscriber();
        let hasConnectedOnce = false;
        sub.on('message', (channel, rawMessage) => {
          const listeners = listenersByChannel.get(channel);
          if (!listeners) return;
          for (const listener of listeners) {
            listener(rawMessage);
          }
        });
        // Resubscribe all active channels automatically after a Redis reconnect/restart
        // so live SSE /track streams keep receiving events without client reconnects.
        if (typeof sub.on === 'function') {
          sub.on('ready', () => {
            if (!hasConnectedOnce) {
              hasConnectedOnce = true;
              return;
            }
            const channels = [...listenersByChannel.keys()];
            if (channels.length > 0 && typeof sub.subscribe === 'function') {
              sub.subscribe(...channels).catch((err) => {
                console.error(
                  JSON.stringify({
                    level: 'error',
                    component: 'tracking-pubsub',
                    message: `Resubscribe failed: ${err.message}`,
                  }),
                );
              });
            }
          });
        }
        subscriber = sub;
        return sub;
      });
    }
    return attachPromise;
  }

  async function subscribe(channel, listener) {
    const sub = await ensureSubscriber();
    if (!sub) return () => {};

    let listeners = listenersByChannel.get(channel);
    const isFirst = !listeners;
    if (!listeners) {
      listeners = new Set();
      listenersByChannel.set(channel, listeners);
    }
    listeners.add(listener);

    if (isFirst) {
      await sub.subscribe(channel);
    }

    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      const set = listenersByChannel.get(channel);
      if (!set) return;
      set.delete(listener);
      if (set.size === 0) {
        listenersByChannel.delete(channel);
        sub.unsubscribe(channel).catch(() => {});
      }
    };
  }

  async function close() {
    listenersByChannel.clear();
    if (subscriber && typeof subscriber.quit === 'function') {
      const sub = subscriber;
      subscriber = null;
      attachPromise = null;
      await sub.quit().catch(() => {});
    }
  }

  return { subscribe, close };
}

module.exports = { createSharedSubscriberHub };
