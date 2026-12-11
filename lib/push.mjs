// Notifications sur téléphone (Web Push). Les clés VAPID sont créées une seule
// fois puis gardées dans le stockage du site : rien à configurer à la main.
// On peut aussi les fournir par variables d'environnement VAPID_PUBLIC_KEY /
// VAPID_PRIVATE_KEY (et VAPID_SUBJECT, une adresse mailto: ou https:).
import webpush from 'web-push';

export function pushKit(store, env = {}) {
  let keys = null;
  async function vapid() {
    if (keys) return keys;
    if (env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY) {
      keys = { publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY };
      return keys;
    }
    const cur = await store.get('config/vapid', { type: 'json' });
    if (cur && cur.publicKey && cur.privateKey) { keys = cur; return keys; }
    const fresh = webpush.generateVAPIDKeys();
    const res = await store.setJSON('config/vapid', fresh, { onlyIfNew: true });
    if (res && res.modified === false) {
      // un autre appel vient de les créer : on reprend les siennes
      keys = await store.get('config/vapid', { type: 'json' });
    } else keys = fresh;
    return keys;
  }
  return {
    async publicKey() { return (await vapid()).publicKey; },
    async send(sub, payload) {
      const k = await vapid();
      const res = await webpush.sendNotification(sub, JSON.stringify(payload), {
        TTL: 12 * 3600,
        timeout: 4000,
        urgency: 'normal',
        vapidDetails: { subject: env.VAPID_SUBJECT || 'mailto:booster-club@example.com', publicKey: k.publicKey, privateKey: k.privateKey },
      });
      return res.statusCode;
    },
  };
}
