/**
 * NK Global Education — delete an uploaded file from Vercel Blob.
 */
const { del } = require('@vercel/blob');

const TOKEN = process.env.NK_SYNC_TOKEN || '';

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  if (!TOKEN || req.headers['x-nk-token'] !== TOKEN) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const url = req.body && req.body.url;
  let parsed;
  try {
    parsed = new URL(url);
  } catch (error) {
    return res.status(400).json({ error: 'A valid blob URL is required' });
  }

  const allowedHost =
    parsed.hostname.endsWith('.public.blob.vercel-storage.com') ||
    parsed.hostname.endsWith('.blob.vercel-storage.com');

  if (parsed.protocol !== 'https:' || !allowedHost) {
    return res.status(400).json({ error: 'URL is not a Vercel Blob file' });
  }

  try {
    await del(url);
    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error('Blob delete failed', error);
    return res.status(500).json({ error: error.message || 'Delete failed' });
  }
};
