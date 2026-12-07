import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createMain } from '../lib/index.mjs';

const instanceJson = (study, series) => ({
  '00080016': { vr: 'UI', Value: ['1.2.840.10008.5.1.4.1.1.2'] },
  '00080018': { vr: 'UI', Value: [`${series}.1`] },
  '00080020': { vr: 'DA', Value: ['20260101'] },
  '00080060': { vr: 'CS', Value: ['CT'] },
  '00100010': { vr: 'PN', Value: [{ Alphabetic: 'Doe^Jane' }] },
  '00100020': { vr: 'LO', Value: ['MRN-1'] },
  '0020000D': { vr: 'UI', Value: [study] },
  '0020000E': { vr: 'UI', Value: [series] },
  '00200013': { vr: 'IS', Value: [1] },
});

describe('createMain', () => {
  it('FED-U-7: the single layout lists both studies of one patient', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'federated-'));
    const dicomdir = path.join(tmp, 'dicomweb');
    const output = path.join(tmp, 'out');
    try {
      for (const study of ['1.2.840.99.7', '1.2.840.99.8']) {
        const series = `${study}.1`;
        const dir = path.join(dicomdir, 'studies', study, 'series', series);
        fs.mkdirSync(dir, { recursive: true });
        const metadata = JSON.stringify([instanceJson(study, series)]);
        fs.writeFileSync(path.join(dir, 'metadata.gz'), zlib.gzipSync(metadata));
      }
      createMain([], { dicomdir, output, layout: 'single' });
      const [key] = fs.readdirSync(path.join(output, 'patients'));
      const file = path.join(output, 'patients', key, 'index.json.gz');
      const patient = JSON.parse(zlib.gunzipSync(fs.readFileSync(file)));
      expect(patient._studies.map(s => s.StudyInstanceUID).sort()).toEqual([
        '1.2.840.99.7',
        '1.2.840.99.8',
      ]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
