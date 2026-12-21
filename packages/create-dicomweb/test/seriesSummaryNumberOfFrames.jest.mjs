import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { Tags } from '@radicalimaging/static-wado-util';
import { seriesSummary, seriesNumberOfFrames } from '../lib/instance/SeriesSummary.mjs';

/**
 * The series query (series-singleton.json) gives the total number of frames of the series in
 * the private attribute SeriesRelatedNumberOfFramesPrivate, creator RadicalImaging. The
 * standard NumberOfFrames (0028,0008) is an instance attribute, so the series query does not
 * use it.
 */

const STUDY_UID = '1.2.3';
const SERIES_UID = '1.2.3.4';
const { getValue } = Tags;

function instanceJson(sopUID, instanceNumber, numberOfFrames) {
  const instance = {
    '0020000D': { vr: 'UI', Value: [STUDY_UID] },
    '0020000E': { vr: 'UI', Value: [SERIES_UID] },
    '00080018': { vr: 'UI', Value: [sopUID] },
    '00080016': { vr: 'UI', Value: ['1.2.840.10008.5.1.4.1.1.3.1'] },
    '00080060': { vr: 'CS', Value: ['US'] },
    '00200013': { vr: 'IS', Value: [instanceNumber] },
    '7FE00010': { vr: 'OB', BulkDataURI: './frames' },
  };
  if (numberOfFrames !== undefined) {
    instance['00280008'] = { vr: 'IS', Value: [numberOfFrames] };
  }
  return instance;
}

function writeGzJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, zlib.gzipSync(JSON.stringify(data)));
}

function readGzJson(filePath) {
  return JSON.parse(zlib.gunzipSync(fs.readFileSync(filePath)).toString('utf-8'));
}

describe('seriesSummary number of frames', () => {
  let baseDir;
  let seriesDir;

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'series-frames-'));
    seriesDir = path.join(baseDir, 'studies', STUDY_UID, 'series', SERIES_UID);
  });

  afterEach(() => {
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  function writeInstance(sopUID, instanceNumber, numberOfFrames) {
    writeGzJson(path.join(seriesDir, 'instances', sopUID, 'metadata.gz'), [
      instanceJson(sopUID, instanceNumber, numberOfFrames),
    ]);
  }

  it('sums the frames of a multi-frame and a single-frame instance', async () => {
    writeInstance('1.2.3.4.1', 1, 30);
    writeInstance('1.2.3.4.2', 2);

    await seriesSummary(baseDir, STUDY_UID, SERIES_UID);

    const [seriesQuery] = readGzJson(path.join(seriesDir, 'series-singleton.json.gz'));
    expect(getValue(seriesQuery, Tags.SeriesRelatedNumberOfFramesPrivate)).toBe(31);
    expect(getValue(seriesQuery, Tags.NumberOfSeriesRelatedInstances)).toBe(2);
    // The standard instance attribute is not used at the series level
    expect(seriesQuery[Tags.NumberOfFrames]).toBeUndefined();
  });

  it('stores the attribute in the RadicalImaging private block as IS', async () => {
    writeInstance('1.2.3.4.1', 1, '12');

    await seriesSummary(baseDir, STUDY_UID, SERIES_UID);

    const [seriesQuery] = readGzJson(path.join(seriesDir, 'series-singleton.json.gz'));
    const xx = Tags.findPrivateBlock(seriesQuery, '0009', Tags.RadicalImagingCreator);
    expect(xx).toBeDefined();
    const block = xx.toString(16).toUpperCase().padStart(2, '0');
    expect(seriesQuery[`000900${block}`]).toEqual({ vr: 'LO', Value: ['RadicalImaging'] });
    expect(seriesQuery[`0009${block}20`]).toEqual({ vr: 'IS', Value: [12] });
  });

  it('counts an instance with no valid NumberOfFrames as one frame', () => {
    const instances = [
      instanceJson('1.2.3.4.1', 1, 5),
      instanceJson('1.2.3.4.2', 2, '7'),
      instanceJson('1.2.3.4.3', 3),
      instanceJson('1.2.3.4.4', 4, ''),
      instanceJson('1.2.3.4.5', 5, 0),
      instanceJson('1.2.3.4.6', 6, 'bad'),
    ];

    expect(seriesNumberOfFrames(instances)).toBe(5 + 7 + 1 + 1 + 1 + 1);
    expect(seriesNumberOfFrames([])).toBe(0);
  });
});
