import { handleHomeRelative } from '@radicalimaging/static-wado-util';
import fs from 'fs';
import path from 'path';
import { pipeline } from 'stream/promises';

const extensions = {
  'image/jphc': '.jhc',
  'image/jls': '.jls',
  'image/jpeg': '.jpeg',
  'multipart/related': '.mht',
};

const contentTypeForExtension = {};
Object.entries(extensions).forEach(([key, value]) => {
  contentTypeForExtension[value] = key;
  contentTypeForExtension[`${value}.gz`] = key;
});

/**
 * Absolute path of a request path at or under `baseDir`, or null when the path can leave the
 * root: a `..` segment (also percent-encoded), a backslash (a separator on Windows), or a NUL.
 * The root itself is accepted, so the router root still reaches its handlers.
 */
export function resolveUnderRoot(baseDir, requestPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(requestPath);
  } catch {
    return null;
  }
  if (/[\\\0]/.test(decoded) || decoded.split('/').includes('..')) {
    return null;
  }
  const root = path.resolve(baseDir);
  const full = path.resolve(root, `./${requestPath}`);
  return full === root || full.startsWith(root + path.sep) ? full : null;
}

/**
 * Parses a single `Range: bytes=` header: `start-end`, `start-` or the suffix form `-length` (the
 * last bytes, which a Zarr reader uses for a shard index). Returns null for a header that does not
 * parse (a multi-range, for example), so the caller serves the full file.
 */
export function parseRange(header) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? '');
  if (!match || (match[1] === '' && match[2] === '')) {
    return null;
  }
  return { first: match[1], last: match[2] };
}

/**
 * Answers a parsed range from a file as a stream of the bytes of the range. Sends 416 with
 * `Content-Range: bytes *\/{size}` when the range cannot be satisfied (RFC 9110 14.4).
 */
export async function rangeResponse(filePath, res, { first, last }) {
  let stats;
  try {
    stats = await fs.promises.stat(filePath);
  } catch {
    stats = null;
  }
  if (!stats?.isFile()) {
    res.status(404).type('text/plain').send('Not found');
    return;
  }
  const { size } = stats;
  let start = Number(first);
  let end = last === '' ? size - 1 : Math.min(Number(last), size - 1);
  if (first === '') {
    start = Math.max(0, size - Number(last));
    end = Number(last) === 0 ? -1 : size - 1;
  }
  if (start >= size || start > end) {
    res.setHeader('Content-Range', `bytes */${size}`);
    res.status(416).type('text/plain').send('Range Not Satisfiable');
    return;
  }
  res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
  res.setHeader('Content-Length', String(end - start + 1));
  res.status(206);
  try {
    await pipeline(fs.createReadStream(filePath, { start, end }), res);
  } catch {
    // pipeline destroys the response: the client sees a short body, not a wrong one
  }
}

/**
 * Serves the files of a volume store (`series/{uid}/volumes/**`): `application/json` for a
 * `zarr.json`, `application/octet-stream` for a shard, with HTTP Range support. A request with no
 * Range falls through to the static file handler.
 */
export function volumeFileRequest(options) {
  const baseDir = handleHomeRelative(options.dir);
  return (req, res, next) => {
    const filePath = resolveUnderRoot(baseDir, req.staticWadoPath);
    if (!filePath) {
      res.status(404).type('text/plain').send('Not found');
      return;
    }
    const isJson = req.staticWadoPath.endsWith('/zarr.json');
    res.setHeader('content-type', isJson ? 'application/json' : 'application/octet-stream');
    res.setHeader('Access-Control-Expose-Headers', '*');
    res.setHeader('Access-Control-Allow-Origin', '*');
    const range = parseRange(req.header('Range'));
    if (range) {
      return rangeResponse(filePath, res, range);
    }
    next();
  };
}

export default function byteRangeRequest(options) {
  const { dir } = options;
  const baseDir = handleHomeRelative(dir);

  function exists(path, frameName) {
    const framePath = path.replace('/frames/', `/${frameName}/`);
    const fullPath = `${baseDir}/${framePath}`;
    return fs.existsSync(fullPath);
  }

  function findExtension(path, accept) {
    const testExtension = extensions[accept] || '.mht';

    if (!testExtension) return '';
    const fullPath = `${baseDir}/${path}${testExtension}`;
    if (fs.existsSync(fullPath)) {
      return testExtension;
    }
    if (fs.existsSync(`${fullPath}.gz`)) {
      return `${testExtension}.gz`;
    }
    return '';
  }

  return (req, res, next) => {
    const filePath = resolveUnderRoot(baseDir, req.staticWadoPath);
    if (!filePath) {
      res.status(404).type('text/plain').send('Not found');
      return;
    }
    const fsiz = req.query.fsiz;
    const accept = req.header('accept') || '';
    const queryAccept = req.query.accept;
    const extension = findExtension(req.staticWadoPath, queryAccept || accept);
    const range = parseRange(req.header('Range'));
    res.setHeader('content-type', contentTypeForExtension[extension] || 'multipart/related');
    res.setHeader('Access-Control-Expose-Headers', '*');
    res.setHeader('Access-Control-Allow-Origin', '*');

    if (fsiz && exists(req.staticWadoPath, `fsiz`)) {
      req.url = req.staticWadoPath.replace('/frames/', '/fsiz/');
    } else if (range) {
      return rangeResponse(`${filePath}${extension}`, res, range);
    }
    if (extension) {
      req.url = `${req.staticWadoPath}${extension}`;
    }
    next();
  };
}
