/**
 * NK Global Education — cloud state API (GitHub-backed).
 *
 * Each app data key (`nkge3_*` in localStorage) is stored as its own file in a
 * private GitHub repository, wrapped with a server timestamp:
 *
 *   { "__nk": 1, "t": 1730000000000, "v": <actual value> }
 *
 * A small `data/manifest.json` lists the timestamp and git sha of every key, so
 * a device only downloads the keys that actually changed. Reads go through the
 * GitHub API (already in Vercel's network); writes create one commit per key.
 * Timestamps let every device merge safely: the newest value of a key wins, and
 * local edits that never reached the cloud are never thrown away.
 *
 *   GET  /api/state            -> full state  { state, meta, rev, serverTime }
 *   GET  /api/state?since=<ms> -> only keys updated after <ms>
 *   POST /api/state            -> { updates: { key: value } }
 *
 * Environment: GH_SYNC_TOKEN, GH_STATE_REPO, GH_STATE_BRANCH (optional).
 */
const TOKEN = process.env.NK_SYNC_TOKEN || '';
const GH_TOKEN = process.env.GH_SYNC_TOKEN || process.env.GITHUB_TOKEN || '';
const REPO = process.env.GH_STATE_REPO || '';
const BRANCH = process.env.GH_STATE_BRANCH || 'main';
const DATA_DIR = 'data';
const MANIFEST = DATA_DIR + '/manifest.json';
const KEY_RE = /^[A-Za-z0-9_]+$/;
const zlib = require('zlib');

const GH = 'https://api.github.com';

function authorized(req) {
  return Boolean(TOKEN) && req.headers['x-nk-token'] === TOKEN;
}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'content-type, x-nk-token, x-nk-rev');
  res.setHeader('Access-Control-Expose-Headers', 'x-nk-rev');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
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

function sinceValue(req) {
  const fromQuery = req.query && req.query.since;
  if (fromQuery !== undefined && fromQuery !== null && fromQuery !== '') {
    const n = Number(fromQuery);
    if (Number.isFinite(n) && n > 0) return n;
  }
  try {
    const url = new URL(req.url, 'https://local.invalid');
    const n = Number(url.searchParams.get('since'));
    if (Number.isFinite(n) && n > 0) return n;
  } catch (error) {}
  return 0;
}

function emptyManifest() {
  return { v: 1, meta: {}, files: {}, updatedAt: 0 };
}

// Read the manifest, using a conditional request so a device that already has
// the latest copy costs no GitHub rate limit.
async function readManifest(rev) {
  const url = `${GH}/repos/${REPO}/contents/${MANIFEST}?ref=${encodeURIComponent(BRANCH)}`;
  const headers = ghHeaders(rev ? { 'If-None-Match': '"' + String(rev).replace(/"/g, '') + '"' } : {});
  const res = await fetch(url, { headers, cache: 'no-store' });
  if (res.status === 304) return { unchanged: true, sha: String(rev).replace(/"/g, '') };
  if (res.status === 404) return { manifest: emptyManifest(), sha: null, missing: true };
  if (!res.ok) throw new Error('GitHub manifest HTTP ' + res.status);
  const data = await res.json();
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(data.content || '', 'base64').toString('utf8'));
  } catch (error) {
    parsed = emptyManifest();
  }
  const manifest = Object.assign(emptyManifest(), parsed);
  if (!manifest.meta || typeof manifest.meta !== 'object') manifest.meta = {};
  if (!manifest.files || typeof manifest.files !== 'object') manifest.files = {};
  return { manifest, sha: data.sha };
}

// Raw file text from the private repository.
async function readKeyFile(key) {
  const url = `${GH}/repos/${REPO}/contents/${DATA_DIR}/${key}.json?ref=${encodeURIComponent(BRANCH)}`;
  const res = await fetch(url, {
    headers: ghHeaders({ Accept: 'application/vnd.github.raw' }),
    cache: 'no-store',
  });
  if (!res.ok) throw new Error('GitHub file HTTP ' + res.status);
  return res.text();
}

// One commit for the whole batch. Writing 20+ files with 20+ separate commits
// makes GitHub's branch ref move under our feet and every second write fails
// with a ref conflict, so build the blobs first, then a single tree + commit.
async function ghJson(url, options) {
  const res = await fetch(url, Object.assign({ cache: 'no-store' }, options));
  if (!res.ok) {
    const detail = await res.text();
    throw new Error('GitHub HTTP ' + res.status + ' ' + detail.slice(0, 160));
  }
  return res.json();
}

async function createBlob(text) {
  const data = await ghJson(`${GH}/repos/${REPO}/git/blobs`, {
    method: 'POST',
    headers: ghHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({ content: Buffer.from(text, 'utf8').toString('base64'), encoding: 'base64' }),
  });
  return data.sha;
}

async function createTree(baseTree, entries) {
  const data = await ghJson(`${GH}/repos/${REPO}/git/trees`, {
    method: 'POST',
    headers: ghHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({ base_tree: baseTree, tree: entries }),
  });
  return data.sha;
}

async function createCommit(message, tree, parents) {
  const data = await ghJson(`${GH}/repos/${REPO}/git/commits`, {
    method: 'POST',
    headers: ghHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({ message, tree, parents }),
  });
  return data.sha;
}

async function branchHeadSha() {
  const branch = BRANCH.split('/').map(encodeURIComponent).join('/');
  const data = await ghJson(`${GH}/repos/${REPO}/git/ref/heads/${branch}`, { headers: ghHeaders() });
  return data.object && data.object.sha;
}

async function commitTreeSha(sha) {
  const data = await ghJson(`${GH}/repos/${REPO}/git/commits/${sha}`, { headers: ghHeaders() });
  return data.tree && data.tree.sha;
}

async function moveBranch(sha) {
  const branch = BRANCH.split('/').map(encodeURIComponent).join('/');
  const res = await fetch(`${GH}/repos/${REPO}/git/refs/heads/${branch}`, {
    method: 'PATCH',
    headers: ghHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({ sha, force: false }),
  });
  if (res.ok) return true;
  if (res.status === 409 || res.status === 422) return false;
  const detail = await res.text();
  throw new Error('GitHub ref HTTP ' + res.status + ' ' + detail.slice(0, 160));
}

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function unpack(parsed, fallbackT) {
  if (parsed && typeof parsed === 'object' && parsed.__nk === 1 && 'v' in parsed) {
    return { v: parsed.v, t: Number(parsed.t) || fallbackT || 0 };
  }
  return { v: parsed, t: fallbackT || 0 };
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  cors(res);

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (!authorized(req)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  if (!GH_TOKEN || !REPO) {
    return res.status(500).json({ error: 'Cloud storage is not configured' });
  }

  try {
    if (req.method === 'GET') {
      const since = sinceValue(req);
      const knownRev = req.headers['x-nk-rev'] ? String(req.headers['x-nk-rev']).replace(/"/g, '') : '';

      const head = await readManifest(knownRev);
      const serverTime = Date.now();
      res.setHeader('x-nk-rev', head.sha || '');

      if (head.unchanged) {
        return res.status(200).json({ ok: true, unchanged: true, state: {}, meta: {}, rev: head.sha, since, serverTime });
      }

      const manifest = head.manifest || emptyManifest();
      const keys = Object.keys(manifest.meta || {}).filter(key => {
        if (!KEY_RE.test(key)) return false;
        if (since && Number(manifest.meta[key]) <= since) return false;
        return true;
      });

      const state = {};
      const meta = {};
      await Promise.all(keys.map(async key => {
        try {
          const entry = unpack(JSON.parse(await readKeyFile(key)), Number(manifest.meta[key]));
          if (since && entry.t <= since) return;
          state[key] = entry.v;
          meta[key] = entry.t;
        } catch (error) {
          console.error('Failed to read state key', key, error.message);
        }
      }));

      return res.status(200).json({
        ok: true,
        state,
        meta,
        rev: head.sha || '',
        since,
        serverTime,
      });
    }

    if (req.method === 'POST') {
      const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      let updates = body.updates;
      // Large Red Diamond content is gzipped by the browser so it stays under
      // Vercel's 4.5 MB request-body limit. Plain JSON writes still work as before.
      if (!updates && body.updatesGzip) {
        try {
          updates = JSON.parse(zlib.gunzipSync(Buffer.from(String(body.updatesGzip), 'base64')).toString('utf8'));
        } catch (error) {
          return res.status(400).json({ error: 'Invalid compressed updates' });
        }
      }

      if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
        return res.status(400).json({ error: 'Expected { updates: { key: value } }' });
      }

      const keys = Object.keys(updates).filter(key => KEY_RE.test(key));
      if (!keys.length) {
        return res.status(400).json({ error: 'No valid keys to update' });
      }

      const head = await readManifest('');
      const manifest = head.manifest || emptyManifest();
      const t = Math.max(Date.now(), (Number(manifest.updatedAt) || 0) + 1);

      // Blob writes do not move the branch, so they can run in parallel.
      const blobShas = {};
      await Promise.all(keys.map(async key => {
        blobShas[key] = await createBlob(JSON.stringify({ __nk: 1, t, v: updates[key] }));
      }));

      // Build one tree + commit containing every key and the manifest. If another
      // device commits first, rebuild the commit on top of the new head.
      let manifestSha = '';
      for (let attempt = 0; attempt < 5; attempt++) {
        const parentSha = await branchHeadSha();
        const baseTree = await commitTreeSha(parentSha);
        const latestHead = await readManifest('');
        const latest = latestHead.manifest || emptyManifest();

        const files = Object.assign({}, latest.files);
        keys.forEach(key => { files[key] = blobShas[key]; });

        const nextMeta = Object.assign({}, latest.meta);
        keys.forEach(key => { nextMeta[key] = t; });
        const next = { v: 1, meta: nextMeta, files, updatedAt: t };
        manifestSha = await createBlob(JSON.stringify(next));

        const entries = keys.map(key => ({
          path: `${DATA_DIR}/${key}.json`,
          mode: '100644',
          type: 'blob',
          sha: blobShas[key],
        }));
        entries.push({ path: MANIFEST, mode: '100644', type: 'blob', sha: manifestSha });

        const treeSha = await createTree(baseTree, entries);
        const commitSha = await createCommit(
          'Sync ' + keys.length + ' key(s) @ ' + new Date().toISOString(),
          treeSha,
          [parentSha]
        );

        if (await moveBranch(commitSha)) {
          return res.status(200).json({ ok: true, keys, t, rev: manifestSha, serverTime: Date.now() });
        }
        await wait(120 + attempt * 180);
      }

      throw new Error('GitHub branch is busy, please retry');
    }

    res.setHeader('Allow', 'GET, POST, OPTIONS');
    return res.status(405).json({ error: 'Method not allowed' });
  } catch (error) {
    console.error('Cloud state error', error);
    return res.status(500).json({ error: error.message || 'Cloud storage error' });
  }
};
