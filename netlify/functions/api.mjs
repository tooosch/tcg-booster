// Point d'entrée Netlify : /api/*  →  logique dans lib/core.mjs
import { getStore } from '@netlify/blobs';
import { getUser } from '@netlify/identity';
import { handle } from '../../lib/core.mjs';

export default async (req) => {
  const user = await getUser(); // lit la session Netlify Identity (cookie nf_jwt)
  const store = getStore({ name: 'tcg-booster', consistency: 'strong' });
  return handle(req, { user, store, now: Date.now() });
};

export const config = { path: '/api/*' };
