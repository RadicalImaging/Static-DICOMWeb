import fs from 'fs';
import os from 'os';
import path from 'path';
import { gzipSync } from 'zlib';
import { Tags } from '@radicalimaging/static-wado-util';
import { setVolumeUri } from '@radicalimaging/static-wado-util/volumeUri.mjs';
import { deleteStudyFiles } from '../lib/instance/deleteStudyFiles.mjs';
import { seriesMain } from '../lib/commands/seriesMain.mjs';
import { studyMain } from '../lib/commands/studyMain.mjs';
import { indexMain } from '../lib/commands/indexMain.mjs';
import { FileDicomWebReader } from '../lib/instance/FileDicomWebReader.mjs';

const { getValue, setValue } = Tags;
const tree = { 1.2: ['5', '55'], 1.23: ['6'] };

describe('deleteStudyFiles', () => {
  let dicomdir;
  const full = relative => path.join(dicomdir, 'studies', relative);
  const read = (relative, name) =>
    new FileDicomWebReader(dicomdir).readJsonFile(`studies/${relative}`, name);
  const write = (relative, data) => {
    fs.mkdirSync(path.dirname(full(relative)), { recursive: true });
    fs.writeFileSync(full(relative), gzipSync(JSON.stringify(data)));
  };
  const remove = selection => deleteStudyFiles(dicomdir, '1', selection);

  beforeEach(async () => {
    dicomdir = fs.mkdtempSync(path.join(os.tmpdir(), 'delete-main-'));
    for (const [series, sops] of Object.entries(tree)) {
      for (const sop of sops) {
        const metadata = {};
        setValue(metadata, Tags.StudyInstanceUID, '1');
        setValue(metadata, Tags.SeriesInstanceUID, series);
        setValue(metadata, Tags.SOPInstanceUID, sop);
        setValue(metadata, Tags.Modality, series === '1.2' ? 'CT' : 'SR');
        setVolumeUri(metadata, `series/${series}/volumes/1/zarr.json`);
        write(`1/series/${series}/instances/${sop}/metadata.gz`, [metadata]);
      }
      write(`1/series/${series}/volumes/1/zarr.json`, {});
      write(`1/series/${series}/thumbnail`, {});
    }
    write('1/bulkdata/ab/c.gz', {});
    await seriesMain('1', { dicomdir });
    await studyMain('1', { dicomdir });
    await indexMain([], { dicomdir });
  });

  afterEach(() => fs.rmSync(dicomdir, { recursive: true, force: true }));

  it('deletes a series and updates the study and the studies list', async () => {
    expect(await remove({ series: ['1.2', '9'] })).toMatchObject({ missing: ['9'] });

    expect(fs.existsSync(full('1/series/1.2'))).toBe(false);
    expect(fs.existsSync(full('1/series/1.23/instances/6'))).toBe(true);
    expect(await read('1/series', 'index.json')).toHaveLength(1);
    const [study] = await read('', 'index.json');
    expect(getValue(study, Tags.NumberOfStudyRelatedInstances)).toBe(1);
    expect(getValue(study, Tags.ModalitiesInStudy)).toBe('SR');
  });

  it('changes nothing when no UID matches and no series has data', async () => {
    write('1/thumbnail', {});
    for (const series of Object.keys(tree)) {
      fs.rmSync(full(`1/series/${series}`), { recursive: true });
      fs.mkdirSync(full(`1/series/${series}`));
    }

    expect(await remove({ series: ['9'] })).toMatchObject({ missing: ['9'], emptyStudy: false });

    expect(fs.existsSync(full('1/thumbnail'))).toBe(true);
    expect(await read('1/series', 'index.json')).toHaveLength(2);
    for (const directory of ['1', '']) {
      const [study] = await read(directory, 'index.json');
      expect(getValue(study, Tags.NumberOfStudyRelatedInstances)).toBe(3);
    }
  });

  it('deletes an instance, and the thumbnail and the volume store that can show it', async () => {
    await remove({ instance: ['5'] });

    for (const name of ['instances/5', 'thumbnail', 'volumes']) {
      expect(fs.existsSync(full(`1/series/1.2/${name}`))).toBe(false);
    }
    expect(fs.existsSync(full('1/series/1.23/volumes'))).toBe(true);
    const metadata = await read('1/series/1.2', 'metadata');
    expect(metadata.map(it => getValue(it, Tags.SOPInstanceUID))).toEqual(['55']);
    expect(JSON.stringify(metadata)).not.toContain('volumes');
    const [study] = await read('', 'index.json');
    expect(getValue(study, Tags.NumberOfStudyRelatedInstances)).toBe(2);
  });

  it('keeps the rest of a study that has no series left, without deleteEmptyStudy', async () => {
    expect(await remove({ series: ['1.2', '1.23'] })).toMatchObject({ missing: [] });
    expect(await remove({ series: ['1.2'] })).toMatchObject({ missing: ['1.2'] });

    expect(fs.existsSync(full('1/bulkdata/ab/c.gz'))).toBe(true);
    expect(fs.readdirSync(full('1/series'))).toEqual(['index.json.gz']);
    expect(await read('1/series', 'index.json')).toEqual([]);
    for (const [study] of [await read('', 'index.json'), await read('1', 'index.json')]) {
      expect(getValue(study, Tags.NumberOfStudyRelatedSeries)).toBe(0);
      expect(getValue(study, Tags.ModalitiesInStudy)).toBeUndefined();
    }

    await remove({ series: ['1.2'], deleteEmptyStudy: true });
    expect(fs.existsSync(full('1'))).toBe(false);
    expect(await read('', 'index.json')).toEqual([]);
  });

  it('updates the counts when the index lists a series that has no directory', async () => {
    fs.rmSync(full('1/series/1.2'), { recursive: true });
    await remove({ series: ['1.23'] });
    expect(await read('1/series', 'index.json')).toEqual([]);
    const [study] = await read('', 'index.json');
    expect(getValue(study, Tags.NumberOfStudyRelatedSeries)).toBe(0);
  });

  it('updates the counts when the series that stays has no data', async () => {
    fs.mkdirSync(full('1/series/1.9'));
    await remove({ series: ['1.2', '1.23'], deleteEmptyStudy: true });
    expect(fs.existsSync(full('1/series/1.9'))).toBe(true);
    expect(await read('1/series', 'index.json')).toEqual([]);
    const [study] = await read('', 'index.json');
    expect(getValue(study, Tags.NumberOfStudyRelatedSeries)).toBe(0);
  });

  it('keeps the entry of another study that has no directory at its path', async () => {
    const other = { [Tags.StudyInstanceUID]: { vr: 'UI', Value: ['2'] } };
    write('index.json.gz', [...(await read('', 'index.json')), other]);
    await remove({ series: ['1.2'] });
    expect(await read('', 'index.json')).toHaveLength(2);
    await remove({ allSeries: true });
    expect(await read('', 'index.json')).toEqual([other]);
  });

  it('completes an interrupted delete of the last instance of a series', async () => {
    fs.rmSync(full('1/series/1.23/instances'), { recursive: true });
    fs.rmSync(full('1/series/1.23/metadata.gz'));
    await remove({ instance: ['6'] });
    expect(fs.existsSync(full('1/series/1.23'))).toBe(false);
    expect(await read('1/series', 'index.json')).toHaveLength(1);
  });

  it('deletes the deduplicated metadata with the study', async () => {
    write('../deduplicated/1/hash.gz', []);
    await remove({ allSeries: true });
    expect(fs.existsSync(path.join(dicomdir, 'deduplicated/1'))).toBe(false);
  });

  it('gives an error for a study that is a link', async () => {
    fs.renameSync(full('1'), path.join(dicomdir, 'target'));
    fs.symlinkSync(path.join(dicomdir, 'target'), full('1'), 'junction');
    await expect(remove({ allSeries: true })).rejects.toThrow('is a link');
  });

  it('completes an interrupted delete in a second run', async () => {
    fs.rmSync(full('1/series/1.2/instances/5'), { recursive: true });
    expect(await remove({ instance: ['5'] })).toMatchObject({ missing: [] });
    expect(await read('1/series/1.2', 'metadata')).toHaveLength(1);
  });

  it('keeps the studies list when the study has no data at its path', async () => {
    fs.renameSync(full('1'), full('hashed'));
    const index = fs.readFileSync(full('index.json.gz'));
    expect(await remove({ series: ['1.2'] })).toMatchObject({ missing: ['1.2'] });
    expect(fs.readFileSync(full('index.json.gz'))).toEqual(index);
  });

  it('reports a stale file that it cannot delete, and keeps the data', async () => {
    const unlink = jest.spyOn(fs, 'unlinkSync').mockImplementation(() => {
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    });
    try {
      await expect(remove({ instance: ['5'] })).rejects.toThrow('Could not delete');
    } finally {
      unlink.mockRestore();
    }
    expect(fs.existsSync(full('1/series/1.2/instances/5'))).toBe(true);
  });

  it('deletes nothing when the new series metadata would lose another instance', async () => {
    const metadata = await read('1/series/1.2', 'metadata');
    write('1/series/1.2/metadata.gz', [...metadata, { [Tags.SOPInstanceUID]: { Value: ['7'] } }]);
    await expect(remove({ instance: ['5'] })).rejects.toThrow('Nothing deleted');
    // Also for a series that the caller does not name, when a missing file starts its build
    fs.rmSync(full('1/series/1.2/series-singleton.json.gz'));
    await expect(remove({ series: ['1.23'] })).rejects.toThrow('Nothing deleted');
    expect(fs.existsSync(full('1/series/1.23'))).toBe(true);
    expect(fs.existsSync(full('1/series/1.2/instances/5'))).toBe(true);
  });
});
