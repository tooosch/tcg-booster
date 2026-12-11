// Point d'entrée Netlify : /api/*  →  logique dans lib/core.mjs
import { getStore } from '@netlify/blobs';
import { getUser } from '@netlify/identity';
import { handle } from '../../lib/core.mjs';
import { pushKit } from '../../lib/push.mjs';

export default async (req) => {
  const user = await getUser(); // lit la session Netlify Identity (cookie nf_jwt)
  const store = getStore({ name: 'tcg-booster', consistency: 'strong' });
  const env = {
    VAPID_PUBLIC_KEY: Netlify.env.get('VAPID_PUBLIC_KEY'),
    VAPID_PRIVATE_KEY: Netlify.env.get('VAPID_PRIVATE_KEY'),
    VAPID_SUBJECT: Netlify.env.get('VAPID_SUBJECT'),
  };
  return handle(req, { user, store, now: Date.now(), push: pushKit(store, env) });
};

export const config = { path: '/api/*' };
