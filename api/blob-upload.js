/**
 * NK Global Education — client upload token endpoint.
 *
 * The browser uploads PDFs and videos straight to Vercel Blob (so large video
 * files bypass the serverless body-size limit). This route authorises the
 * upload and returns a short-lived client token.
 */
const { handleUpload } = require('@vercel/blob/client');

const TOKEN = process.env.NK_SYNC_TOKEN || '';

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const body = req.body || {};

  // The token-generation request comes from our app. The completion webhook
  // from Vercel Blob is verified by handleUpload itself.
  if (body.type === 'blob.generate-client-token') {
    if (!TOKEN || req.headers['x-nk-token'] !== TOKEN) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
  }

  try {
    const jsonResponse = await handleUpload({
      body,
      request: req,
      onBeforeGenerateToken: async pathname => {
        const isMedia =
          pathname.startsWith('pdfs/') ||
          pathname.startsWith('videos/') ||
          pathname.startsWith('current-affairs/') ||
          pathname.startsWith('images/');

        if (!isMedia) {
          throw new Error('Upload path is not allowed');
        }

        return {
          allowedContentTypes: [
            'application/pdf',
            'video/*',
            'image/*',
            'application/octet-stream',
          ],
          maximumSizeInBytes: 1024 * 1024 * 1024, // 1 GB per file
          addRandomSuffix: true,
          allowOverwrite: false,
        };
      },
    });

    return res.status(200).json(jsonResponse);
  } catch (error) {
    console.error('Blob upload authorisation failed', error);
    return res.status(400).json({ error: error.message || 'Upload failed' });
  }
};
