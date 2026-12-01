/**
 * NK Global Education — cloud state API
 *
 * Stores every app data key (the `nkge3_*` localStorage keys) as a small
 * JSON blob inside Vercel Blob. The browser keeps working from localStorage
 * and syncs changes here, so the app also keeps working offline.
 */
const { put, list } = require('@vercel/blob');

const PREFIX = 'state/';
const TOKEN = process.env.NK_SYNC_TOKEN || '';

function authorized(req) {
  return Boolean(TOKEN) && req.headers['x-nk-token'] === TOKEN;
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  if (!authorized(req)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    if (req.method === 'GET') {
      const { blobs } = await list({ prefix: PREFIX });
      const state = {};

      await Promise.all(
        blobs
          .filter(b => b.pathname.endsWith('.json'))
          .map(async blob => {
            const key = blob.pathname.slice(PREFIX.length, -'.json'.length);
            if (!/^[A-Za-z0-9_]+$/.test(key)) return;
            try {
              // Public store: read the blob straight from its URL. This avoids
              // depending on the SDK's streaming get() response shape.
              const response = await fetch(blob.url, { cache: 'no-store' });
              if (response.ok) {
                state[key] = JSON.parse(await response.text());
              }
            } catch (error) {
              console.error('Failed to read state key', key, error);
            }
          })
      );

      return res.status(200).json({ ok: true, state, updatedAt: new Date().toISOString() });
    }

    if (req.method === 'POST') {
      const body = req.body || {};
      const updates = body.updates;

      if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
        return res.status(400).json({ error: 'Expected { updates: { key: value } }' });
      }

      const keys = Object.keys(updates).filter(key => /^[A-Za-z0-9_]+$/.test(key));
      if (!keys.length) {
        return res.status(400).json({ error: 'No valid keys to update' });
      }

      await Promise.all(
        keys.map(key =>
          put(PREFIX + key + '.json', JSON.stringify(updates[key]), {
            access: 'public',
            addRandomSuffix: false,
            allowOverwrite: true,
            contentType: 'application/json',
            cacheControlMaxAge: 60,
          })
        )
      );

      return res.status(200).json({ ok: true, keys, updatedAt: new Date().toISOString() });
    }

    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'Method not allowed' });
  } catch (error) {
    console.error('Cloud state error', error);
    return res.status(500).json({ error: error.message || 'Cloud storage error' });
  }
};
