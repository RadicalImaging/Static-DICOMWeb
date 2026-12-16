import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { once } from 'events';
import express from 'express';
import { qidoMap, otherJsonMap, thumbnailMap } from '../../lib/adapters/requestAdapters.mjs';
import { indexingStaticController } from '../../lib/controllers/server/staticControllers.mjs';
import { defaultGetStaticController } from '../../lib/controllers/client/staticControllers.mjs';
import { defaultNotFoundController } from '../../lib/controllers/server/notFoundControllers.mjs';

// The API must do this: the Content-Type of an answer matches its body
describe('response content types', () => {
  it('answers DICOM JSON for stored DICOM JSON, and text/plain for a missing file', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'response.dcm-frames-'));
    const store = (file, json) => {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), zlib.gzipSync(JSON.stringify(json)));
    };
    store('studies/1.2/index.json.gz', []);
    store('studies/1.2/series/3/instances/4/metadata.gz', [{}]);
    store('studies/1.2/metadataTree.json.gz', {});
    store('studies/1.2/series/3/instances/4/thumbnail.gz', {});
    // The root folder name (.dcm, frames) must not change the type of a file
    store('studies/1.2/other.gz', {});
    store('client/frames/app.js.gz', {});
    store('studies/1.2/bulkdata/ab/cd/ef.mht.gz', {});
    const app = express();
    app.use((req, res, next) => {
      req.staticWadoPath = req.path;
      next();
    });
    app.get('/studies/:studyUID/metadataTree.json', otherJsonMap);
    app.get('/studies/:studyUID/series/:seriesUID/instances/:sopUID/thumbnail', thumbnailMap);
    app.get('/studies/:studyUID', qidoMap);
    app.use('/client', defaultGetStaticController(path.join(root, 'client')));
    app.use(indexingStaticController(root), defaultNotFoundController);
    const server = app.listen(0);
    await once(server, 'listening');
    const typeOf = async url => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}${url}`);
      await response.text();
      return [response.status, response.headers.get('content-type')];
    };
    try {
      expect(await typeOf('/studies/1.2')).toEqual([200, 'application/dicom+json']);
      expect(await typeOf('/studies/1.2/series/3/instances/4/metadata')).toEqual([
        200,
        'application/dicom+json',
      ]);
      expect(await typeOf('/studies/1.2/metadataTree.json')).toEqual([200, 'application/json']);
      expect(await typeOf('/studies/1.2/other')).toEqual([200, 'application/json']);
      // The BulkDataURI has no extension; metadata of older releases has `.mht.gz`
      for (const name of ['ef', 'ef.mht.gz']) {
        expect(await typeOf(`/studies/1.2/bulkdata/ab/cd/${name}`)).toEqual([
          200,
          'multipart/related',
        ]);
      }
      const [, script] = await typeOf('/client/frames/app.js.gz');
      expect(script).toMatch(/javascript/);
      // A route whose handler set a type keeps it
      expect(await typeOf('/studies/1.2/series/3/instances/4/thumbnail')).toEqual([
        200,
        'image/jpeg',
      ]);
      const [status, type] = await typeOf('/studies/9.9');
      expect(status).toBe(404);
      expect(type).toMatch(/^text\/plain/);
    } finally {
      server.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
