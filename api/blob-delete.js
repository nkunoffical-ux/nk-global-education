/**
 * NK Global Education — delete an uploaded media file from the media repository.
 *
 * Environment: GH_SYNC_TOKEN, GH_MEDIA_REPO, GH_MEDIA_BRANCH (optional).
 *   POST /api/blob-delete  { url: "https://raw.githubusercontent.com/..." }
 */
const TOKEN = process.env.NK_SYNC_TOKEN || '';
const GH_TOKEN = process.env.GH_SYNC_TOKEN || process.env.GITHUB_TOKEN || '';
const REPO = process.env.GH_MEDIA_REPO || '';
const BRANCH = process.env.GH_MEDIA_BRANCH || 'main';

const GH = 'https://api.github.com';

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'content-type, x-nk-token');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function ghHeaders(extra) {
  return Object.assign({
    Authorization: 'Bearer ' + GH_TOKEN,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'nk-global-education',
  }, extra || {});
}

module.exports = async function handler(req, res) {
  cors(res);

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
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
    return res.status(400).json({ error: 'A valid file URL is required' });
  }

  // Files from the old (suspended) Vercel Blob store cannot be deleted; the UI
  // should still be able to remove the record.
  if (/\.blob\.vercel-storage\.com$/i.test(parsed.hostname)) {
    return res.status(200).json({ ok: true, skipped: 'old store' });
  }

  if (!GH_TOKEN || !REPO) {
    return res.status(500).json({ error: 'Media storage is not configured' });
  }

  const parts = parsed.pathname.replace(/^\//, '').split('/');
  const isRaw = parsed.hostname === 'raw.githubusercontent.com';
  const ownerRepo = isRaw ? parts.slice(0, 2).join('/') : '';
  const branch = isRaw ? parts[2] : '';
  let pathname = isRaw ? parts.slice(3).join('/') : '';

  if (!isRaw || ownerRepo !== REPO || branch !== BRANCH || !pathname.startsWith('media/')) {
    return res.status(400).json({ error: 'URL is not a file in the media repository' });
  }

  try {
    const meta = await fetch(`${GH}/repos/${REPO}/contents/${pathname}?ref=${encodeURIComponent(BRANCH)}`, {
      headers: ghHeaders(), cache: 'no-store',
    });
    if (meta.status === 404) return res.status(200).json({ ok: true, missing: true });
    if (!meta.ok) throw new Error('GitHub read HTTP ' + meta.status);
    const info = await meta.json();
    if (!info || !info.sha) return res.status(200).json({ ok: true, missing: true });

    const del = await fetch(`${GH}/repos/${REPO}/contents/${pathname}`, {
      method: 'DELETE',
      headers: ghHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({ message: 'Delete ' + pathname, sha: info.sha, branch: BRANCH }),
    });
    if (!del.ok) throw new Error('GitHub delete HTTP ' + del.status);
    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error('Media delete failed', error);
    return res.status(500).json({ error: error.message || 'Delete failed' });
  }
};
