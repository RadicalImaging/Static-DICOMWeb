import { handleHomeRelative } from '@radicalimaging/static-wado-util';
import fs from 'fs';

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
 * Answers a single `Range: bytes=` request from a file: `start-end`, `start-` or the suffix form
 * `-length` (the last bytes, which a Zarr reader uses for a shard index).
 */
async function rangeResponse(baseDir, req, res, range, extension) {
  const path = `${baseDir}/${req.staticWadoPath}${extension}`;
  if (!fs.existsSync(path)) {
    res.status(404).type('text/plain').send('Not found');
    return;
  }
  const rawdata = await fs.promises.readFile(path);
  const { length } = rawdata;
  const [first, last] = range.substring(6).split('-');
  let start = parseInt(first, 10);
  let end = parseInt(last, 10);
  if (Number.isNaN(start)) {
    start = Math.max(0, length - (Number.isNaN(end) ? length : end));
    end = length - 1;
  }
  end = Number.isNaN(end) ? length - 1 : Math.min(end, length - 1);
  res.setHeader('Content-Range', `bytes ${start}-${end}/${length}`);
  res.status(206).send(rawdata.subarray(start, end + 1));
}

/**
 * Serves the files of a volume store (`series/{uid}/volumes/**`): `application/json` for a
 * `zarr.json`, `application/octet-stream` for a shard, with HTTP Range support. A request with no
 * Range falls through to the static file handler.
 */
export function volumeFileRequest(options) {
  const baseDir = handleHomeRelative(options.dir);
  return (req, res, next) => {
    const isJson = req.staticWadoPath.endsWith('/zarr.json');
    res.setHeader('content-type', isJson ? 'application/json' : 'application/octet-stream');
    res.setHeader('Access-Control-Expose-Headers', '*');
    res.setHeader('Access-Control-Allow-Origin', '*');
    const range = req.header('Range');
    if (range) {
      return rangeResponse(baseDir, req, res, range, '');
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
    const fsiz = req.query.fsiz;
    const accept = req.header('accept') || '';
    const queryAccept = req.query.accept;
    const extension = findExtension(req.staticWadoPath, queryAccept || accept);
    const range = req.header('Range');
    res.setHeader('content-type', contentTypeForExtension[extension] || 'multipart/related');
    res.setHeader('Access-Control-Expose-Headers', '*');
    res.setHeader('Access-Control-Allow-Origin', '*');

    if (fsiz && exists(req.staticWadoPath, `fsiz`)) {
      req.url = req.staticWadoPath.replace('/frames/', '/fsiz/');
    } else if (range) {
      return rangeResponse(baseDir, req, res, range, extension);
    }
    if (extension) {
      req.url = `${req.staticWadoPath}${extension}`;
    }
    next();
  };
}
