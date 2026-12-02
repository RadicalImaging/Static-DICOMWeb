import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { once } from 'events';
import express from 'express';
import { qidoMap } from '../../lib/adapters/requestAdapters.mjs';
import { indexingStaticController } from '../../lib/controllers/server/staticControllers.mjs';
import { defaultNotFoundController } from '../../lib/controllers/server/notFoundControllers.mjs';

// The API must do this: the Content-Type of an answer matches its body
describe('response content types', () => {
  it('answers DICOM JSON for a stored query answer, and text/plain for a missing one', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'response-headers-'));
    fs.mkdirSync(path.join(root, 'studies/1.2'), { recursive: true });
    fs.writeFileSync(path.join(root, 'studies/1.2/index.json.gz'), zlib.gzipSync('[]'));
    const app = express();
    app.use((req, res, next) => {
      req.staticWadoPath = req.path;
      next();
    });
    app.get(
      '/studies/:studyUID',
      qidoMap,
      indexingStaticController(root),
      defaultNotFoundController
    );
    const server = app.listen(0);
    await once(server, 'listening');
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    try {
      const stored = await fetch(`${baseUrl}/studies/1.2`);
      expect(stored.headers.get('content-type')).toBe('application/dicom+json; charset=utf-8');
      expect(await stored.json()).toEqual([]);

      const missing = await fetch(`${baseUrl}/studies/9.9`);
      expect(missing.status).toBe(404);
      expect(missing.headers.get('content-type')).toMatch(/^text\/plain/);
    } finally {
      server.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
