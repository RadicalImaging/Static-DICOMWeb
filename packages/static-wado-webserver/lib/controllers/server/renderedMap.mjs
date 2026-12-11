import { handleHomeRelative } from '@radicalimaging/static-wado-util';
import fs from 'fs';
import { parseRange, rangeResponse, resolveUnderRoot } from './byteRangeRequest.mjs';

const renderedTypes = {
  'image/jpeg': '/1.jpg',
  'video/mp4': '/index.mp4',
  'application/pdf': '/index.pdf',
};

const testTypes = ['video/mp4', 'image/jpeg', 'application/pdf'];

export default function byteRangeRequest(options) {
  const { dir } = options;
  const baseDir = handleHomeRelative(dir);

  function exists(path, testType) {
    const testPath = renderedTypes[testType];
    if (!testPath) {
      return;
    }
    const framePath = path.replace('/rendered', `/rendered${testPath}`);
    const fullPath = `${baseDir}${framePath}`;
    return fs.existsSync(fullPath);
  }

  function findType(path, accept) {
    if (renderedTypes[accept]) return accept;
    for (const testType of testTypes) {
      if (exists(path, testType)) {
        return testType;
      }
    }
    return '';
  }

  return (req, res, next) => {
    const filePath = resolveUnderRoot(baseDir, req.path);
    if (!filePath) {
      res.status(404).type('text/plain').send('Not found');
      return;
    }
    const accept = req.header('accept') || '';
    const queryAccept = req.query.accept;
    const contentType = findType(req.path, queryAccept || accept);
    const range = parseRange(req.header('Range'));
    const filePart = renderedTypes[contentType];
    if (!filePart) {
      console.log("Didn't find type", filePart, accept);
      next();
      return;
    }
    res.setHeader('content-type', contentType);
    res.setHeader('Access-Control-Expose-Headers', '*');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Age', '65147');
    res.setHeader('Cache-Control', 'public, max-age=65147');

    if (range) {
      console.log('Returning rendered byte range request', range, req.path);
      return rangeResponse(`${filePath}${filePart}`, res, range);
    }
    req.url = `${req.path}${filePart}`;
    console.log('Retrieving', filePart, renderedTypes[filePart], req.url);
    next();
  };
}
