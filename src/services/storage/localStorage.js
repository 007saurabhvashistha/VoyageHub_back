import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import express from 'express';

const KEY_PATTERN = /^[a-z0-9][a-z0-9/_.-]{0,400}$/i;

/**
 * Development-only connector that keeps objects on the local disk. It implements the same
 * contract as the S3 and Azure connectors, including short-lived signed download links, so the
 * document, attachment, voucher and photo workflows can be exercised end to end without a cloud
 * account. Config loading refuses it when NODE_ENV=production.
 */
export function createLocalStorage({ directory, publicUrl, signingKey = randomBytes(32) }) {
  const root = resolve(directory);

  function pathFor(key) {
    if (typeof key !== 'string' || !KEY_PATTERN.test(key) || key.split('/').some((part) => part === '..' || part === '.')) {
      throw Object.assign(new Error('Invalid storage key.'), { code: 'invalid_storage_key' });
    }
    const target = resolve(root, ...key.split('/'));
    if (!target.startsWith(root + sep)) throw Object.assign(new Error('Invalid storage key.'), { code: 'invalid_storage_key' });
    return target;
  }

  function sign(key, expires, contentDisposition, contentType) {
    return createHmac('sha256', signingKey).update([key, expires, contentDisposition ?? '', contentType ?? ''].join('\n')).digest('base64url');
  }

  async function readMetadata(key) {
    try {
      return JSON.parse(await readFile(`${pathFor(key)}.meta.json`, 'utf8'));
    } catch {
      return {};
    }
  }

  return {
    provider: 'local',
    async putObject({ key, body, contentType }) {
      const target = pathFor(key);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, body);
      await writeFile(`${target}.meta.json`, JSON.stringify({ contentType: contentType ?? 'application/octet-stream' }));
    },
    async getObject(key) {
      return readFile(pathFor(key));
    },
    async deleteObject(key) {
      const target = pathFor(key);
      await rm(target, { force: true });
      await rm(`${target}.meta.json`, { force: true });
    },
    async createDownloadUrl(key, { expiresInSeconds, contentDisposition, contentType }) {
      pathFor(key);
      const expires = Math.floor(Date.now() / 1000) + expiresInSeconds;
      const url = new URL(`${publicUrl}/v1/local-storage/object`);
      url.searchParams.set('key', key);
      url.searchParams.set('expires', String(expires));
      if (contentDisposition) url.searchParams.set('disposition', contentDisposition);
      if (contentType) url.searchParams.set('type', contentType);
      url.searchParams.set('signature', sign(key, expires, contentDisposition, contentType));
      return url.toString();
    },
    /** Serves signed download links. Mounted by the app only when this connector is active. */
    createRouter() {
      const router = express.Router();
      router.get('/object', async (request, response) => {
        const { key, expires, disposition, type, signature } = request.query;
        const expiresAt = Number(expires);
        if (typeof key !== 'string' || typeof signature !== 'string' || !Number.isInteger(expiresAt)) {
          return response.status(400).json({ error: { code: 'INVALID_LINK', message: 'This download link is not valid.' } });
        }
        const expected = Buffer.from(sign(key, expiresAt, typeof disposition === 'string' ? disposition : undefined, typeof type === 'string' ? type : undefined));
        const provided = Buffer.from(signature);
        if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
          return response.status(403).json({ error: { code: 'INVALID_LINK', message: 'This download link is not valid.' } });
        }
        if (expiresAt < Math.floor(Date.now() / 1000)) {
          return response.status(410).json({ error: { code: 'LINK_EXPIRED', message: 'This download link has expired. Open the file again to get a new link.' } });
        }
        try {
          const body = await readFile(pathFor(key));
          const metadata = await readMetadata(key);
          response.setHeader('content-type', typeof type === 'string' ? type : metadata.contentType ?? 'application/octet-stream');
          if (typeof disposition === 'string') response.setHeader('content-disposition', disposition);
          // The API-wide CSP would stop the browser's built-in PDF viewer; this response is a file, not a page.
          // Only scanned PDF/JPEG/PNG files are stored, and nosniff keeps the declared type.
          response.removeHeader('content-security-policy');
          response.setHeader('cache-control', 'private, no-store');
          response.setHeader('x-content-type-options', 'nosniff');
          return response.status(200).send(body);
        } catch {
          return response.status(404).json({ error: { code: 'NOT_FOUND', message: 'The file is no longer available.' } });
        }
      });
      return router;
    },
  };
}
