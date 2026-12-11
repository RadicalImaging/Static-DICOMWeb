import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { generateSeriesVolumeStore, sourceKey } from '../lib/alternates/volumeSeries.mjs';
import { loadFrameCodec } from '../lib/alternates/frameCodec.mjs';
import { generateFrameRenditions } from '../lib/alternates/frameRenditions.mjs';
import { FileDicomWebReader } from '../lib/instance/FileDicomWebReader.mjs';
import { seriesSummary } from '../lib/instance/SeriesSummary.mjs';
import { transcodeMain } from '../lib/commands/transcodeMain.mjs';
import { alternatesMain } from '../lib/commands/alternatesMain.mjs';
import * as instanceMetadata from '../lib/alternates/instanceMetadata.mjs';

const STUDY_UID = '1.2.3';
const SERIES_UID = '1.2.3.4';
const SIZE = 32;
const SLICES = 16;
const NATIVE = '1.2.840.10008.1.2.1';

function instanceJson(index) {
  return {
    '0020000D': { vr: 'UI', Value: [STUDY_UID] },
    '0020000E': { vr: 'UI', Value: [SERIES_UID] },
    '00080018': { vr: 'UI', Value: [`${SERIES_UID}.${index}`] },
    '00080060': { vr: 'CS', Value: ['CT'] },
    '00200013': { vr: 'IS', Value: [index + 1] },
    '00280002': { vr: 'US', Value: [1] },
    '00280004': { vr: 'CS', Value: ['MONOCHROME2'] },
    '00280010': { vr: 'US', Value: [SIZE] },
    '00280011': { vr: 'US', Value: [SIZE] },
    '00280030': { vr: 'DS', Value: [1, 1] },
    '00280100': { vr: 'US', Value: [16] },
    '00280101': { vr: 'US', Value: [16] },
    '00280102': { vr: 'US', Value: [15] },
    '00280103': { vr: 'US', Value: [0] },
    '00200032': { vr: 'DS', Value: [0, 0, index] },
    '00200037': { vr: 'DS', Value: [1, 0, 0, 0, 1, 0] },
    '00083002': { vr: 'UI', Value: [NATIVE] },
    '7FE00010': { vr: 'OW', BulkDataURI: './frames' },
  };
}

/** A tree as `create` writes it: instance metadata.gz and one multipart frame per instance */
function writeTree(baseDir) {
  const seriesDir = path.join(baseDir, 'studies', STUDY_UID, 'series', SERIES_UID);
  const series = [];
  for (let index = 0; index < SLICES; index++) {
    const metadata = instanceJson(index);
    const instanceDir = path.join(seriesDir, 'instances', `${SERIES_UID}.${index}`);
    fs.mkdirSync(path.join(instanceDir, 'frames'), { recursive: true });
    fs.writeFileSync(
      path.join(instanceDir, 'metadata.gz'),
      zlib.gzipSync(JSON.stringify([metadata]))
    );
    const pixels = Buffer.from(
      new Uint16Array(SIZE * SIZE).map((_, i) => (i * 3 + index * 17) % 4096).buffer
    );
    const boundary = 'test-boundary';
    fs.writeFileSync(
      path.join(instanceDir, 'frames', '1.mht'),
      Buffer.concat([
        Buffer.from(
          `--${boundary}\r\nContent-Type: application/octet-stream;transfer-syntax=${NATIVE}\r\n\r\n`
        ),
        pixels,
        Buffer.from(`\r\n--${boundary}--`),
      ])
    );
    series.push(metadata);
  }
  return { seriesDir, series };
}

const readGzJson = file => JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString());
const volumeUri = metadata => metadata['000910E0']?.Value?.[0];

// User experience: the first run tags each instance with the store, and a rerun keeps the store
describe('generateSeriesVolumeStore', () => {
  let baseDir;
  let codec;
  beforeAll(async () => {
    codec = await loadFrameCodec();
  });
  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'volume-command-'));
  });
  afterEach(() => fs.rmSync(baseDir, { recursive: true, force: true }));

  const run = instanceMetadataArray =>
    generateSeriesVolumeStore({
      baseDir,
      studyUID: STUDY_UID,
      seriesUID: SERIES_UID,
      instanceMetadataArray,
      reader: new FileDicomWebReader(baseDir),
      codec,
      chunkSize: 8,
      log: () => {},
    });
  const instanceFile = (seriesDir, index) =>
    path.join(seriesDir, 'instances', `${SERIES_UID}.${index}`, 'metadata.gz');

  it('gives a different source key for a different chunk size', () => {
    const frames = [{ instanceUid: '1.2.3', frameNumber: 1, fileStamp: '10@1' }];
    expect(sourceKey(frames, 32)).not.toBe(sourceKey(frames, 64));
  });

  it('tags the instances on the first run, and does not rewrite the store on a rerun', async () => {
    const { seriesDir, series } = writeTree(baseDir);

    const first = await run(series);
    expect(first.generated).toBe(true);
    const uri = `series/${SERIES_UID}/volumes/1/zarr.json`;
    for (let index = 0; index < SLICES; index++) {
      const [instance] = [readGzJson(instanceFile(seriesDir, index))].flat();
      expect(volumeUri(instance)).toBe(uri);
    }
    const seriesMetadata = readGzJson(path.join(seriesDir, 'metadata.gz'));
    expect(seriesMetadata.map(volumeUri)).toEqual(Array(SLICES).fill(uri));

    const groupFile = path.join(seriesDir, 'volumes', '1', 'zarr.json');
    const before = fs.statSync(groupFile).mtimeMs;
    const marker = JSON.parse(fs.readFileSync(path.join(seriesDir, 'volumes', 'complete.json')));
    expect(marker).toMatchObject({ volumeCount: 1, taggedInstances: SLICES });
    const second = await run(series);
    expect(second.generated).toBe(false);
    expect(second.reason).toMatch(/already generated/);
    expect(fs.statSync(groupFile).mtimeMs).toBe(before);

    // A changed frame file (same SOP Instance UID) makes the store stale
    const frame = path.join(seriesDir, 'instances', `${SERIES_UID}.3`, 'frames', '1.mht');
    fs.utimesSync(frame, new Date(), new Date(Date.now() + 60000));
    expect((await run(series)).generated).toBe(true);
  });

  // User experience: a series that is no longer eligible loses its old store and the volume URI
  it('removes the store and the volume URI when the series becomes ineligible', async () => {
    const { seriesDir, series } = writeTree(baseDir);
    await run(series);
    const tagged = readGzJson(path.join(seriesDir, 'metadata.gz'));
    tagged[5]['00200037'] = { vr: 'DS', Value: [0, 1, 0, 0, 0, 1] };

    const result = await run(tagged);

    expect(result.generated).toBe(false);
    expect(fs.existsSync(path.join(seriesDir, 'volumes'))).toBe(false);
    for (let index = 0; index < SLICES; index++) {
      expect(volumeUri([readGzJson(instanceFile(seriesDir, index))].flat()[0])).toBeUndefined();
    }
    expect(readGzJson(path.join(seriesDir, 'metadata.gz')).map(volumeUri)).toEqual(
      Array(SLICES).fill(undefined)
    );
  });

  // User experience: a crash between the two renames of the swap leaves no series without a store
  it('completes a whole staged store, and rolls back an incomplete one', async () => {
    const { seriesDir, series } = writeTree(baseDir);
    await run(series);
    const volumes = path.join(seriesDir, 'volumes');
    const staging = `${volumes}.tmp`;
    const messages = [];
    const recover = () =>
      generateSeriesVolumeStore({
        baseDir,
        studyUID: STUDY_UID,
        seriesUID: SERIES_UID,
        instanceMetadataArray: series,
        reader: new FileDicomWebReader(baseDir),
        codec,
        chunkSize: 8,
        log: message => messages.push(message),
      });

    // Case A: the staging holds every volume, and volumes/ is gone
    fs.renameSync(volumes, staging);
    await recover();
    expect(messages[0]).toMatch(/completed/);
    expect(fs.existsSync(path.join(volumes, '1', 'zarr.json'))).toBe(true);
    expect(fs.existsSync(staging)).toBe(false);

    // Case B: the staging has no volume group yet, and the old store waits in volumes.old
    fs.renameSync(volumes, `${volumes}.old`);
    fs.mkdirSync(staging);
    messages.length = 0;
    const result = await recover();
    expect(messages[0]).toMatch(/rolled back/);
    expect(result.reason).toMatch(/already generated/);
    expect(fs.existsSync(staging)).toBe(false);
  });

  // User experience (CLI-U1): a store that no instance points to is an error, and is not complete
  it('fails, and writes no completion marker, when no instance metadata can get the tag', async () => {
    const { seriesDir, series } = writeTree(baseDir);
    for (let index = 0; index < SLICES; index++) {
      fs.rmSync(instanceFile(seriesDir, index));
    }

    await expect(run(series)).rejects.toThrow(/no instance metadata file got the volume URI/);
    expect(fs.existsSync(path.join(seriesDir, 'volumes', '1', 'zarr.json'))).toBe(true);
    expect(fs.existsSync(path.join(seriesDir, 'volumes', 'complete.json'))).toBe(false);
  });
});

// User experience: a crash between the two renames of a frames swap leaves no instance without
// frames, and the metadata names the transfer syntax of the frames that stay
describe('transcodeMain recovery', () => {
  let baseDir;
  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcode-'));
  });
  afterEach(() => fs.rmSync(baseDir, { recursive: true, force: true }));

  it('completes a whole staged swap, and rolls back an incomplete one', async () => {
    const { seriesDir } = writeTree(baseDir);
    fs.writeFileSync(
      path.join(baseDir, 'studies', STUDY_UID, 'series', 'index.json.gz'),
      zlib.gzipSync(JSON.stringify([{ '0020000E': { vr: 'UI', Value: [SERIES_UID] } }]))
    );
    await seriesSummary(baseDir, STUDY_UID, SERIES_UID, { force: true });
    const instanceDir = index => path.join(seriesDir, 'instances', `${SERIES_UID}.${index}`);
    const crash = index =>
      fs.renameSync(
        path.join(instanceDir(index), 'frames'),
        path.join(instanceDir(index), 'frames.replaced')
      );

    // Case A: every frame is staged, from an earlier run with another target (JPEG-LS near-lossless)
    const OTHER = '1.2.840.10008.1.2.4.81';
    crash(0);
    fs.mkdirSync(path.join(instanceDir(0), 'frames.transcoding'));
    fs.writeFileSync(
      path.join(instanceDir(0), 'frames.transcoding', '1.mht'),
      `--b\r\nContent-Type: image/jls;transfer-syntax=${OTHER}\r\n\r\nxx\r\n--b--`
    );
    // Case B: frame 1 is missing from the staging
    crash(1);
    fs.mkdirSync(path.join(instanceDir(1), 'frames.transcoding'));

    const summary = await transcodeMain(STUDY_UID, { dicomdir: baseDir });

    const [entry] = summary.series;
    expect(entry.transcoded.map(({ instanceUid }) => instanceUid)).toContain(`${SERIES_UID}.1`);
    for (const index of [0, 1]) {
      expect(fs.readdirSync(instanceDir(index)).sort()).toEqual(['frames', 'metadata.gz']);
    }
    const seriesMetadata = readGzJson(path.join(seriesDir, 'metadata.gz'));
    const syntaxOf = uid =>
      seriesMetadata.find(metadata => metadata['00080018'].Value[0] === uid)['00083002'].Value[0];
    expect(syntaxOf(`${SERIES_UID}.0`)).toBe(OTHER);
    expect(syntaxOf(`${SERIES_UID}.1`)).toBe('1.2.840.10008.1.2.4.80');
  });
});

/** Writes the series index and the series metadata, as `create` leaves them */
async function indexTree(baseDir) {
  fs.writeFileSync(
    path.join(baseDir, 'studies', STUDY_UID, 'series', 'index.json.gz'),
    zlib.gzipSync(JSON.stringify([{ '0020000E': { vr: 'UI', Value: [SERIES_UID] } }]))
  );
  await seriesSummary(baseDir, STUDY_UID, SERIES_UID, { force: true });
}

// User experience (CLI-U1): a failed metadata write stops only its own instance, and a rerun
// repairs the metadata of the frames that were swapped
describe('transcodeMain metadata failure', () => {
  let baseDir;
  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcode-'));
  });
  afterEach(() => {
    jest.restoreAllMocks();
    process.exitCode = undefined;
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  it('reports the instance, continues with the others, and repairs it on the next run', async () => {
    const { seriesDir } = writeTree(baseDir);
    await indexTree(baseDir);
    const failing = `${SERIES_UID}.2`;
    const write = instanceMetadata.writeInstanceMetadata;
    const spy = jest
      .spyOn(instanceMetadata, 'writeInstanceMetadata')
      .mockImplementation(async params => {
        if (params.instanceUid === failing) throw new Error('disk full');
        return write(params);
      });
    jest.spyOn(console, 'warn').mockImplementation(() => {});

    const [first] = (await transcodeMain(STUDY_UID, { dicomdir: baseDir })).series;
    expect(first.transcoded).toHaveLength(SLICES - 1);
    expect(first.skipped).toEqual([
      { instanceUid: failing, reason: expect.stringMatching(/could not write the metadata/) },
    ]);
    expect(process.exitCode).toBe(1);

    spy.mockRestore();
    const [second] = (await transcodeMain(STUDY_UID, { dicomdir: baseDir })).series;
    expect(second.skipped.find(entry => entry.instanceUid === failing).reason).toMatch(
      /metadata repaired/
    );
    const seriesMetadata = readGzJson(path.join(seriesDir, 'metadata.gz'));
    expect(seriesMetadata.map(metadata => metadata['00083002'].Value[0])).toEqual(
      Array(SLICES).fill('1.2.840.10008.1.2.4.80')
    );
  });
});

// User experience: an instance without a rendition does not change the ratio of the rendition
describe('alternatesMain ratios', () => {
  let baseDir;
  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alternates-'));
  });
  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  it('counts only the grayscale instances in the jls ratio', async () => {
    const { seriesDir } = writeTree(baseDir);
    const rgb = {
      ...instanceJson(5),
      '00280002': { vr: 'US', Value: [3] },
      '00280004': { vr: 'CS', Value: ['RGB'] },
      '00280100': { vr: 'US', Value: [8] },
      '00280101': { vr: 'US', Value: [8] },
      '00280102': { vr: 'US', Value: [7] },
    };
    fs.writeFileSync(
      path.join(seriesDir, 'instances', `${SERIES_UID}.5`, 'metadata.gz'),
      zlib.gzipSync(JSON.stringify([rgb]))
    );
    await indexTree(baseDir);
    jest.spyOn(console, 'log').mockImplementation(() => {});

    const [report] = (await alternatesMain(STUDY_UID, { dicomdir: baseDir, jls: true })).series;

    const jls = report.renditions.find(entry => entry.name === 'jls');
    expect(jls.uncompressedBytes).toBe((SLICES - 1) * SIZE * SIZE * 2);
    expect(jls.dimensions).toBe(`${SIZE}x${SIZE}x${SLICES - 1}`);
  });
});

// User experience: a rewritten source frame gets a new rendition, and an unchanged one does not
describe('generateFrameRenditions', () => {
  let baseDir;
  let codec;
  beforeAll(async () => {
    codec = await loadFrameCodec();
  });
  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'renditions-'));
  });
  afterEach(() => fs.rmSync(baseDir, { recursive: true, force: true }));

  it('writes the rendition again when the frames of an instance change', async () => {
    const { seriesDir, series } = writeTree(baseDir);
    const run = () =>
      generateFrameRenditions({
        baseDir,
        studyUID: STUDY_UID,
        seriesUID: SERIES_UID,
        instanceMetadataArray: series,
        reader: new FileDicomWebReader(baseDir),
        codec,
        renditions: ['jls'],
        force: false,
        log: () => {},
      });

    expect((await run()).written.jls).toBe(SLICES);
    expect((await run()).written.jls).toBe(0);

    const frame = path.join(seriesDir, 'instances', `${SERIES_UID}.3`, 'frames', '1.mht');
    fs.utimesSync(frame, new Date(), new Date(Date.now() + 60000));
    const rerun = await run();
    expect(rerun.written.jls).toBe(1);
    expect(rerun.skipped.jls).toBe(SLICES - 1);
  });
});
