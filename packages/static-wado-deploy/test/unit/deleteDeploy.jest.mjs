import { gunzipSync, gzipSync } from 'zlib';
import { Tags, createVerboseLog } from '@radicalimaging/static-wado-util';
import S3Ops from '@radicalimaging/s3-deploy';
import { setVolumeUri } from '@radicalimaging/static-wado-util/volumeUri.mjs';
import { deleteFromOps } from '../../lib/deleteDeploy.mjs';

createVerboseLog(false, { quiet: true });

const { getValue, setValue } = Tags;
const root = 'dicomweb/studies';

/** An S3 client on a Map of key to body, with pages of 3 keys */
function memoryClient(objects) {
  const error = (name, httpStatusCode) =>
    Object.assign(new Error(name), { name, $metadata: { httpStatusCode } });
  const etag = key => `"${objects.get(key).toString('base64')}"`;
  const handlers = {
    ListObjectsV2Command({ Prefix, Delimiter, ContinuationToken = '' }) {
      const entries = new Map();
      for (const key of [...objects.keys()].sort()) {
        if (!key.startsWith(Prefix)) continue;
        const end = Delimiter ? key.indexOf(Delimiter, Prefix.length) : -1;
        const name = end === -1 ? key : key.slice(0, end + 1);
        if (name > ContinuationToken) entries.set(name, end !== -1);
      }
      const page = [...entries].slice(0, 3);
      return {
        Contents: page.filter(([, dir]) => !dir).map(([Key]) => ({ Key })),
        CommonPrefixes: page.filter(([, dir]) => dir).map(([Prefix]) => ({ Prefix })),
        IsTruncated: entries.size > 3,
        NextContinuationToken: page.at(-1)?.[0],
      };
    },
    GetObjectCommand({ Key }) {
      if (!objects.has(Key)) throw error('NoSuchKey', 404);
      return {
        Body: { transformToByteArray: async () => objects.get(Key) },
        ETag: etag(Key),
        ContentEncoding: 'gzip',
      };
    },
    PutObjectCommand({ Key, Body, IfMatch }) {
      if (etag(Key) !== IfMatch) throw error('PreconditionFailed', 412);
      objects.set(Key, Body);
      return {};
    },
    DeleteObjectsCommand({ Delete }) {
      Delete.Objects.forEach(({ Key }) => objects.delete(Key));
      return {};
    },
  };
  return { send: jest.fn(async command => handlers[command.constructor.name](command.input)) };
}

const item = values =>
  Object.entries(values).reduce((it, [name, value]) => {
    setValue(it, Tags[name], value);
    return it;
  }, {});

describe('deleteFromOps', () => {
  let objects;
  let ops;
  const put = (key, data) => objects.set(key, gzipSync(JSON.stringify(data)));
  const read = key => JSON.parse(gunzipSync(objects.get(key)).toString());
  const keysBelow = prefix => [...objects.keys()].filter(key => key.startsWith(prefix));
  const run = (options, studyUID = '1') => {
    ops.options = options;
    return deleteFromOps(ops, studyUID, options);
  };

  beforeEach(() => {
    objects = new Map();
    const config = { rootGroup: { Bucket: 'b', path: '/dicomweb', dir: '/does-not-exist' } };
    ops = new S3Ops(config, 'root', {});
    ops._client = memoryClient(objects);

    // Series 1.2 and 1.23, and studies 1 and 12: a UID that is the start of another UID
    const tree = { 1.2: ['5', '55'], 1.23: ['6'] };
    const studyOf = uid =>
      item({
        StudyInstanceUID: uid,
        NumberOfStudyRelatedSeries: 2,
        NumberOfStudyRelatedInstances: 3,
      });
    put(root, [studyOf('1'), studyOf('12')]);
    put(`${root}/12`, [studyOf('12')]);
    put(`${root}/1`, [studyOf('1')]);
    put(`${root}/1/bulkdata/ab/c`, {});
    put(
      `${root}/1/series`,
      Object.entries(tree).map(([uid, sops]) =>
        item({
          SeriesInstanceUID: uid,
          Modality: uid === '1.2' ? 'CT' : 'SR',
          NumberOfSeriesRelatedInstances: sops.length,
        })
      )
    );
    for (const [uid, sops] of Object.entries(tree)) {
      const series = `${root}/1/series/${uid}`;
      const instances = sops.map(sop => item({ SOPInstanceUID: sop }));
      put(`${series}/instances`, instances);
      put(`${series}/series-singleton.json`, [
        item({ NumberOfSeriesRelatedInstances: sops.length }),
      ]);
      put(`${series}/thumbnail`, {});
      instances.forEach(it => setVolumeUri(it, 'series/x/volumes/1/zarr.json'));
      put(`${series}/volumes/1/zarr.json`, {});
      put(`${series}/metadata`, instances);
      for (const [i, sop] of sops.entries()) {
        put(`${series}/instances/${sop}`, {});
        put(`${series}/instances/${sop}/metadata`, [instances[i]]);
        put(`${series}/instances/${sop}/frames/1`, {});
      }
    }
  });

  it('deletes a series, and not a series whose UID starts with its UID', async () => {
    const other = keysBelow(`${root}/1/series/1.23/`);
    expect(await run({ series: ['1.2', '9'] })).toEqual({ missing: ['9'] });

    expect(keysBelow(`${root}/1/series/1.2/`)).toEqual([]);
    expect(keysBelow(`${root}/1/series/1.23/`)).toEqual(other);
    expect(read(`${root}/1/series`).map(it => getValue(it, Tags.SeriesInstanceUID))).toEqual([
      '1.23',
    ]);
    for (const study of [read(`${root}/1`)[0], read(root)[0]]) {
      expect(getValue(study, Tags.NumberOfStudyRelatedSeries)).toBe(1);
      expect(getValue(study, Tags.NumberOfStudyRelatedInstances)).toBe(1);
      expect(getValue(study, Tags.ModalitiesInStudy)).toBe('SR');
    }
    expect(getValue(read(root)[1], Tags.NumberOfStudyRelatedInstances)).toBe(3);
  });

  it('deletes an instance, and the thumbnails and the volume store that can show it', async () => {
    await run({ instance: ['5'] });

    const series = `${root}/1/series/1.2`;
    expect(keysBelow(`${series}/`).sort()).toEqual([
      `${series}/instances`,
      `${series}/instances/55`,
      `${series}/instances/55/frames/1`,
      `${series}/instances/55/metadata`,
      `${series}/metadata`,
      `${series}/series-singleton.json`,
    ]);
    for (const metadata of [read(`${series}/metadata`), read(`${series}/instances/55/metadata`)]) {
      expect(metadata.map(it => getValue(it, Tags.SOPInstanceUID))).toEqual(['55']);
      expect(JSON.stringify(metadata)).not.toContain('volumes');
    }
    expect(read(`${series}/instances`)).toHaveLength(1);
    expect(getValue(read(root)[0], Tags.NumberOfStudyRelatedInstances)).toBe(2);
  });

  it('deletes the whole study, and not a study whose UID starts with its UID', async () => {
    await run({ allSeries: true });
    expect([...objects.keys()].sort()).toEqual([root, `${root}/12`]);
    expect(read(root).map(it => getValue(it, Tags.StudyInstanceUID))).toEqual(['12']);
  });

  it('keeps the rest of a study that has no series left, without deleteEmptyStudy', async () => {
    for (let i = 0; i < 2; i++) {
      await run({ series: ['1.2', '1.23'] });
      expect(keysBelow(`${root}/1`).sort()).toEqual([
        `${root}/1`,
        `${root}/1/bulkdata/ab/c`,
        `${root}/1/series`,
        `${root}/12`,
      ]);
      expect(getValue(read(root)[0], Tags.NumberOfStudyRelatedSeries)).toBe(0);
    }
    await run({ series: ['1.2'], deleteEmptyStudy: true });
    expect([...objects.keys()].sort()).toEqual([root, `${root}/12`]);
  });

  it('completes a delete of an instance after a stop at any request', async () => {
    const before = new Map(objects);
    const { send } = ops._client;
    await run({ instance: ['5'] });
    const after = [...objects.keys()].sort();
    let isStopped = true;
    for (let stop = 1; isStopped; stop++) {
      objects.clear();
      before.forEach((body, key) => objects.set(key, body));
      let count = 0;
      isStopped = false;
      ops._client = {
        send: async command => {
          if (/^(Put|Delete)/.test(command.constructor.name) && ++count === stop) {
            isStopped = true;
            throw new Error('stopped');
          }
          return send(command);
        },
      };
      await run({ instance: ['5'] }).catch(() => {});
      ops._client = { send };
      await run({ instance: ['5'] });
      expect([...objects.keys()].sort()).toEqual(after);
    }
  });

  it('completes an interrupted delete of the last instance of a series', async () => {
    const { send } = ops._client;
    ops._client = {
      send: async command => {
        const keys = command.input.Delete?.Objects.map(it => it.Key) ?? [];
        if (keys.some(key => key.includes('/volumes/'))) return { Errors: [{ Key: keys[0] }] };
        return send(command);
      },
    };
    await expect(run({ instance: ['6'] })).rejects.toThrow('Could not delete');
    keysBelow(`${root}/1/series/1.23/`)
      .filter(key => !key.includes('/volumes/'))
      .forEach(key => objects.delete(key));

    ops._client = { send };
    expect(await run({ instance: ['6'] })).toEqual({ missing: ['6'] });
    expect(keysBelow(`${root}/1/series/1.23/`)).toEqual([]);
  });

  it('deletes the deduplicated metadata with the study, and reports it for a part', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    put('dicomweb/deduplicated/1/hash', {});
    put('dicomweb/deduplicated/12/hash', {});
    await run({ series: ['1.2'] });
    expect(warn.mock.calls.flat().join()).toContain('Kept deduplicated/1:');
    warn.mockRestore();
    await run({ allSeries: true });
    expect(keysBelow('dicomweb/deduplicated')).toEqual(['dicomweb/deduplicated/12/hash']);
  });

  it('gives an error when the study has no series index to update the counts from', async () => {
    objects.delete(`${root}/1/series`);
    await expect(run({ series: ['1.2'] })).rejects.toThrow('counts are not updated');
    expect(keysBelow(`${root}/1/series/1.2/`)).toEqual([]);
  });

  it('keeps the studies list when the study has no data at its path', async () => {
    put(root, [...read(root), item({ StudyInstanceUID: '77' })]);
    expect(await run({ series: ['1'] }, '77')).toEqual({ missing: ['1'] });
    await run({ allSeries: true }, '77');
    expect(read(root)).toHaveLength(3);
  });

  it('never takes the parent of a name for the name', async () => {
    const before = new Map(objects);
    await expect(ops.deleteTree('studies/index.json')).rejects.toThrow('Not a directory');
    expect(objects).toEqual(before);
  });

  it('changes nothing in a dry run', async () => {
    const before = new Map(objects);
    await run({ allSeries: true, dryRun: true });
    await run({ instance: ['5'], dryRun: true });
    expect(objects).toEqual(before);
  });

  it('keeps the change of another writer to the studies list', async () => {
    const { send } = ops._client;
    let raced = false;
    ops._client = {
      send: async command => {
        if (
          command.constructor.name === 'PutObjectCommand' &&
          command.input.Key === root &&
          !raced
        ) {
          raced = true;
          put(root, [...read(root), item({ StudyInstanceUID: '77' })]);
        }
        return send(command);
      },
    };
    await run({ allSeries: true });
    expect(read(root).map(it => getValue(it, Tags.StudyInstanceUID))).toEqual(['12', '77']);
  });

  it('deletes nothing when a list or an index update fails', async () => {
    const { send } = ops._client;
    for (const name of ['ListObjectsV2Command', 'PutObjectCommand']) {
      const keys = [...objects.keys()];
      ops._client = {
        send: async command => {
          if (command.constructor.name === name) throw new Error('AccessDenied');
          return send(command);
        },
      };
      await expect(run({ series: ['1.2'] })).rejects.toThrow('AccessDenied');
      expect([...objects.keys()]).toEqual(keys);
    }
  });
});
