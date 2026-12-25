import { constants } from 'node:zlib';
import compression from 'compression';

// Sign-in and account responses carry session secrets (CSRF token); they are never compressed so a
// BREACH-style length oracle cannot be built from them.
const uncompressedPrefixes = ['/v1/auth', '/v1/account'];

export function responseCompression({ threshold = 1024 } = {}) {
  return compression({
    threshold,
    // Brotli's default quality (11) costs far more CPU than it saves on API-sized JSON.
    brotli: { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } },
    filter(request, response) {
      if (uncompressedPrefixes.some((prefix) => request.path === prefix || request.path.startsWith(`${prefix}/`))) return false;
      const type = String(response.getHeader('content-type') ?? '');
      if (type.startsWith('text/event-stream')) return false;
      return compression.filter(request, response);
    },
  });
}
