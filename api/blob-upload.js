/**
 * NK Global Education — upload a PDF / video / image to the media repository.
 *
 * The browser sends the file directly to this route (one request per file).
 * The file is committed to a public GitHub repository and its raw URL is
 * returned, which every device can then load. Requests are capped by Vercel's
 * 4.5 MB body limit, so larger files should be pasted as Drive/YouTube links.
 *
 * Environment: GH_SYNC_TOKEN, GH_MEDIA_REPO, GH_MEDIA_BRANCH (optional).
 *   POST /api/blob-upload?folder=images&name=poster.jpg   (raw file body)
 */
const TOKEN = process.env.NK_SYNC_TOKEN || '';
const GH_TOKEN = process.env.GH_SYNC_TOKEN || process.env.GITHUB_TOKEN || '';
const REPO = process.env.GH_MEDIA_REPO || '';
const BRANCH = process.env.GH_MEDIA_BRANCH || 'main';
const MAX_BYTES = 4300000; // under Vercel's 4.5 MB request limit

const GH = 'https://api.github.com';
const FOLDERS = new Set(['pdfs', 'videos', 'current-affairs', 'images', 'files']);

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

function readBody(req) {
  if (Buffer.isBuffer(req.body)) return Promise.resolve(req.body);
  if (typeof req.body === 'string') return Promise.resolve(Buffer.from(req.body, 'binary'));
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BYTES) { reject(new Error('File is larger than 4 MB')); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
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

  if (!GH_TOKEN || !REPO) {
    return res.status(500).json({ error: 'Media storage is not configured' });
  }

  try {
    const query = req.query || {};
    const folder = FOLDERS.has(String(query.folder)) ? String(query.folder) : 'files';
    const rawName = String(query.name || 'file');
    const safeName = rawName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-120) || 'file';
    const pathname = `media/${folder}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${safeName}`;

    const declared = Number(req.headers['content-length'] || 0);
    if (declared && declared > MAX_BYTES) {
      return res.status(413).json({
        error: 'This file is ' + (declared / 1048576).toFixed(1) + ' MB. Cloud upload supports up to 4 MB — put larger files on Google Drive/YouTube and paste the link.',
      });
    }

    const body = await readBody(req);
    if (!body.length) return res.status(400).json({ error: 'Empty file' });
    if (body.length > MAX_BYTES) {
      return res.status(413).json({
        error: 'This file is ' + (body.length / 1048576).toFixed(1) + ' MB. Cloud upload supports up to 4 MB — put larger files on Google Drive/YouTube and paste the link.',
      });
    }

    const response = await fetch(`${GH}/repos/${REPO}/contents/${pathname}`, {
      method: 'PUT',
      headers: ghHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        message: 'Upload ' + pathname,
        content: body.toString('base64'),
        branch: BRANCH,
      }),
    });

    if (!response.ok) {
      const detail = await response.text();
      console.error('Media upload failed', response.status, detail.slice(0, 300));
      return res.status(500).json({ error: 'Media upload failed (HTTP ' + response.status + ')' });
    }

    const url = `https://raw.githubusercontent.com/${REPO}/${BRANCH}/${pathname.split('/').map(encodeURIComponent).join('/')}`;
    return res.status(200).json({ ok: true, url, pathname });
  } catch (error) {
    console.error('Media upload error', error);
    return res.status(400).json({ error: error.message || 'Upload failed' });
  }
};
