import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { Tags } from '@radicalimaging/static-wado-util';
import { FileDicomWebWriter } from '../instance/FileDicomWebWriter.mjs';
import { frameFileStamp, readFrameBytes } from '../instance/readFramePixelData.mjs';
import { seriesSummary } from '../instance/SeriesSummary.mjs';
import {
  JLS_LOSSLESS_TRANSFER_SYNTAX_UID,
  pixelArrayType,
  toImageInfo,
  toPixelValueModel,
  viewPixelBytes,
} from './imageAttributes.mjs';
import { buildSeriesGeometry } from './seriesGeometry.mjs';
import { DEFAULT_CHUNK_SIZE, generateChunkStore, planLevels } from './chunkStore.mjs';
import { CHUNK_ORDER_PLANE_MAJOR, CHUNK_ORDER_Z_MINOR } from './chunkPacking.mjs';
import {
  JPEGXL_EFFORT,
  arrayMetadata,
  colourCodecs,
  encodeShard,
  grayscaleCodecs,
  groupMetadata,
  shardKey,
} from './zarrFormat.mjs';
import { encodeJpegXLLossless } from './jpegxlCodec.mjs';
import {
  ZARR_VOLUME_URI,
  clearVolumeUri,
  readInstanceMetadata,
  setVolumeUri,
  writeInstanceMetadata,
} from './instanceMetadata.mjs';
import { recoverReplaceDirectory, replaceDirectory } from './replaceDirectory.mjs';

const { getValue } = Tags;

/** Directory under a series that holds its volume stores, `volumes/{n}/` */
export const VOLUMES_DIRECTORY = 'volumes';

/** Name of the Zarr metadata file of a group or an array */
export const ZARR_JSON = 'zarr.json';

/** Marker of a complete store, written last: `volumes/complete.json` */
export const COMPLETE_JSON = 'complete.json';

/** The writer writes a new store here, then renames it to `volumes/` */
const STAGING_DIRECTORY = `${VOLUMES_DIRECTORY}.tmp`;

/** Each directory that can hold pixel data of a volume store, with those of an interrupted run */
export const VOLUME_STORE_DIRECTORIES = [
  VOLUMES_DIRECTORY,
  STAGING_DIRECTORY,
  `${VOLUMES_DIRECTORY}.old`,
];

/**
 * Packing order of a grayscale level: `z-minor` when the slice spacing is at most sqrt(2) times
 * the in-plane spacing, else `plane-major`.
 * @param {number[]} spacing - [sx, sy, sz] of the level, mm
 * @returns {string}
 */
export function chooseOrder([sx, sy, sz]) {
  return sz <= Math.SQRT2 * Math.max(sx, sy) ? CHUNK_ORDER_Z_MINOR : CHUNK_ORDER_PLANE_MAJOR;
}

/** Version of the store layout; a change to the layout changes it, so old stores regenerate */
const STORE_FORMAT_VERSION = 2;

/**
 * Key of the source data and the settings of a store: a SHA-256 of the store format version, the
 * chunk size, and the SOP Instance UID, the frame number and the frame file stamp (size and
 * modification time) of each frame. A new, removed or changed instance, or a different chunk
 * size, changes it.
 * @param {Object[]} frames - geometry.frames, each with `fileStamp`
 * @param {number} [chunkSize=64] - Inner chunk edge length
 * @returns {string}
 */
export function sourceKey(frames, chunkSize = DEFAULT_CHUNK_SIZE) {
  const entries = frames
    .map(frame => `${frame.instanceUid}/${frame.frameNumber} ${frame.fileStamp ?? ''}`)
    .sort();
  entries.unshift(`format ${STORE_FORMAT_VERSION} chunk ${chunkSize}`);
  return crypto.createHash('sha256').update(entries.join('\n')).digest('hex');
}

/**
 * Writes the Zarr store of one volume: the shards and the array metadata of each level, then the
 * group `zarr.json` last, so the group file marks a complete store.
 *
 * @param {Object} params
 * @param {Object} params.geometry - SeriesGeometry
 * @param {Object} params.volume - One entry of geometry.volumes
 * @param {Object} params.dicom - Series level fields of `attributes.dicom`
 * @param {number} [params.chunkSize=64] - Inner chunk edge length
 * @param {(frame: Object) => Promise<ArrayBufferView>} params.readPlane - One frame, planar
 * @param {Object} params.codec - { encodeFrameFromPixelData }
 * @param {(relativePath: string, data: Uint8Array) => Promise<void>} params.writeFile
 * @param {(message: string) => void} [params.onProgress]
 * @returns {Promise<{levels: Object[], plan: Object[], chunksWritten: number}>}
 */
export async function writeVolumeStore({
  geometry,
  volume,
  dicom,
  chunkSize = DEFAULT_CHUNK_SIZE,
  readPlane,
  codec,
  writeFile,
  onProgress,
}) {
  const { attributes, colour } = geometry;
  const spacing = geometry.voxelSpacing;
  const plan = planLevels([attributes.columns, attributes.rows, geometry.sizeZ], {
    chunkSize,
    spacing,
  });
  if (plan.length === 0) {
    throw new Error(
      `volume ${attributes.columns}x${attributes.rows}x${geometry.sizeZ} is smaller than one ${chunkSize}³ chunk on every axis`
    );
  }
  const levels = plan.filter(level => level.store);
  const samples = colour ? 3 : 1;
  const { model, toSampleValues } = storeValueModel(attributes);
  const orderOf = level => (colour ? CHUNK_ORDER_PLANE_MAJOR : chooseOrder(level.spacing));

  const encodeChunk = (level, packed) => {
    const [cx, cy, cz] = level.chunkSize;
    if (colour) {
      return encodeJpegXLLossless(
        packed,
        { width: cx, height: cy * cz, bitsPerSample: 8, componentCount: 3 },
        JPEGXL_EFFORT
      );
    }
    return codec.encodeFrameFromPixelData(
      packed,
      toImageInfo(attributes, { rows: cy * cz, columns: cx }),
      JLS_LOSSLESS_TRANSFER_SYNTAX_UID
    );
  };

  const chunksWritten = await generateChunkStore({
    plan,
    frames: volume.frames,
    samples,
    model,
    ArrayType: colour ? Uint8Array : pixelArrayType(attributes),
    readPlane: async frame => toSampleValues(await readPlane(frame)),
    orderOf,
    encodeChunk,
    writeShard: ({ level, indices, chunks }) =>
      writeFile(shardKey(levels.indexOf(level), indices, colour), encodeShard(chunks)),
    onProgress,
  });

  const signed = !colour && attributes.signed;
  const dataType = colour ? 'uint8' : `${signed ? 'int' : 'uint'}${attributes.bitsAllocated}`;
  const withChannel = shape => (colour ? [3, ...shape] : shape);
  for (const [index, level] of levels.entries()) {
    const [cx, cy, cz] = level.chunkSize;
    const [kx, ky, kz] = level.shardChunks;
    const metadata = arrayMetadata({
      shape: withChannel([level.size[2], level.size[1], level.size[0]]),
      dataType,
      shardShape: withChannel([cz * kz, cy * ky, cx * kx]),
      chunkShape: withChannel([cz, cy, cx]),
      codecs: colour ? colourCodecs() : grayscaleCodecs(orderOf(level), signed),
    });
    await writeFile(`${index}/${ZARR_JSON}`, toJsonBytes(metadata));
  }

  const group = groupMetadata({
    spacing,
    levels,
    colour,
    dicom: {
      ...dicom,
      ImageOrientationPatient: geometry.orientation,
      ImagePositionPatient: volume.frames[0].position,
      slices: volume.frames.map(frame => ({
        SOPInstanceUID: frame.instanceUid,
        frame: frame.frameNumber,
      })),
    },
  });
  await writeFile(ZARR_JSON, toJsonBytes(group));
  return { levels, plan, chunksWritten };
}

/**
 * Generates the volume store of one series, or explains why it did not.
 *
 * Ineligible series are reported rather than failed: a study is a mixture of acquisitions, and
 * a localiser having no use for a volume store is not an error. A store whose source key does
 * not match the series (an upload changed the instances) is regenerated.
 *
 * @param {Object} params - Generation parameters
 * @param {string} params.baseDir - Base directory for the DICOMweb structure
 * @param {string} params.studyUID - Study Instance UID
 * @param {string} params.seriesUID - Series Instance UID
 * @param {Object[]} params.instanceMetadataArray - Series metadata
 * @param {Object} params.reader - FileDicomWebReader
 * @param {Object} params.codec - { decodeFrameToBytes, encodeFrameFromPixelData, isUncompressedTransferSyntax }
 * @param {number} [params.chunkSize=64] - Inner chunk edge length
 * @param {boolean} [params.force] - Regenerate even when a current store exists
 * @param {(message: string) => void} params.log - Progress logger
 * @returns {Promise<{generated: boolean, reason?: string, levels?: Object[], chunksWritten?: number}>}
 */
export async function generateSeriesVolumeStore({
  baseDir,
  studyUID,
  seriesUID,
  instanceMetadataArray,
  reader,
  codec,
  chunkSize = DEFAULT_CHUNK_SIZE,
  force = false,
  log,
}) {
  const seriesPath = reader.getSeriesPath(studyUID, seriesUID);
  const seriesDir = path.join(baseDir, seriesPath);
  const volumesDir = path.join(seriesDir, VOLUMES_DIRECTORY);
  const instances = { baseDir, studyUID, seriesUID, instanceMetadataArray, reader };

  const recovered = await recoverReplaceDirectory(
    path.join(seriesDir, STAGING_DIRECTORY),
    volumesDir,
    `${volumesDir}.old`,
    isWholeStore
  );
  if (recovered === 'removed') {
    log('  removed an incomplete volume store that an interrupted run left');
  } else if (recovered) {
    log(`  an interrupted volume store swap was found, ${recovered}`);
  }

  const geometry = buildSeriesGeometry(instanceMetadataArray);
  if (!geometry.eligible) {
    // A store of an earlier, eligible form of the series no longer agrees with the frames
    const hadStore = fs.existsSync(volumesDir);
    const changed = await removeVolumeStore({
      ...instances,
      select: metadata => getValue(metadata, ZARR_VOLUME_URI) !== undefined,
    });
    if (hadStore || changed > 0) {
      await seriesSummary(baseDir, studyUID, seriesUID, { force: true });
      log(`  removed the volume store and the volume URI of ${changed} instance(s)`);
    }
    return { generated: false, reason: geometry.reason };
  }

  for (const frame of geometry.frames) {
    frame.fileStamp = await frameFileStamp(
      baseDir,
      studyUID,
      seriesUID,
      frame.instanceMetadata,
      frame.frameNumber
    );
  }
  const key = sourceKey(geometry.frames, chunkSize);
  const complete = await readJson(path.join(volumesDir, COMPLETE_JSON));
  if (complete?.sourceKey === key && !force) {
    return { generated: false, reason: 'already generated (pass --force to regenerate)' };
  }
  if (complete && complete.sourceKey !== key) {
    log('  the volume store is stale (the instances changed), regenerating');
  }
  const stagingDir = path.join(seriesDir, STAGING_DIRECTORY);
  await fs.promises.rm(stagingDir, { recursive: true, force: true });

  const { attributes, colour } = geometry;
  const ArrayType = colour ? Uint8Array : pixelArrayType(attributes);
  const area = attributes.rows * attributes.columns;
  const samples = colour ? 3 : 1;
  const planar = new ArrayType(area * samples);

  const readPlane = async frame => {
    const { bytes, transferSyntaxUid } = await readFrameBytes(
      baseDir,
      studyUID,
      seriesUID,
      frame.instanceMetadata,
      frame.frameNumber
    );
    const raw = await codec.decodeFrameToBytes(bytes, toImageInfo(attributes), transferSyntaxUid);
    const plane = viewPixelBytes(ArrayType, raw);
    if (plane.length !== area * samples) {
      throw new Error(
        `frame ${frame.instanceUid}/${frame.frameNumber} decoded to ${plane.length} samples, expected ${area * samples}`
      );
    }
    // Native PlanarConfiguration 1 frames are planar already; decoders return interleaved pixels
    if (
      !colour ||
      (attributes.planarConfiguration === 1 &&
        codec.isUncompressedTransferSyntax(transferSyntaxUid))
    ) {
      return plane;
    }
    for (let i = 0; i < area; i++) {
      planar[i] = plane[i * 3];
      planar[area + i] = plane[i * 3 + 1];
      planar[2 * area + i] = plane[i * 3 + 2];
    }
    return planar;
  };

  const writer = new FileDicomWebWriter(
    { studyInstanceUid: studyUID, seriesInstanceUid: seriesUID },
    { baseDir }
  );
  const first = instanceMetadataArray[0];
  const dicom = {
    StudyInstanceUID: studyUID,
    SeriesInstanceUID: seriesUID,
    FrameOfReferenceUID: getValue(first, Tags.FrameOfReferenceUID),
    RescaleSlope: geometry.rescale.slope,
    RescaleIntercept: geometry.rescale.intercept,
    PhotometricInterpretation: attributes.photometricInterpretation,
    BitsAllocated: attributes.bitsAllocated,
    // The store holds values that storeValueModel already shifted and sign-extended
    BitsStored: attributes.bitsStored,
    HighBit: attributes.bitsStored - 1,
    PixelRepresentation: attributes.pixelRepresentation,
    sourceKey: key,
    volumeCount: geometry.volumes.length,
  };

  log(
    `  volume store ${attributes.columns}x${attributes.rows}x${geometry.sizeZ}` +
      `${geometry.volumes.length > 1 ? ` x ${geometry.volumes.length} volumes` : ''}` +
      ` ${colour ? 'RGB, JPEG XL' : 'JPEG-LS'}, chunk ${chunkSize}` +
      ` (spacing ${geometry.voxelSpacing.map(value => value.toFixed(3)).join('/')} mm)`
  );

  let chunksWritten = 0;
  let levels;
  for (const [index, volume] of geometry.volumes.entries()) {
    const volumePath = `${STAGING_DIRECTORY}/${index + 1}`;
    const writeFile = async (relativePath, data) => {
      const parts = `${volumePath}/${relativePath}`.split('/');
      const filename = parts.pop();
      const stream = await writer.openSeriesStream(filename, {
        path: parts.join('/'),
        gzip: false,
        streamKey: `volume:${volumePath}/${relativePath}`,
      });
      stream.write(data);
      await writer.closeStream(stream.streamKey);
      const failure = stream.getFailureMessage();
      if (failure) {
        throw new Error(`Failed writing ${volumePath}/${relativePath}: ${failure}`);
      }
    };
    const result = await writeVolumeStore({
      geometry,
      volume,
      dicom: { ...dicom, volume: index + 1 },
      chunkSize,
      readPlane,
      codec,
      writeFile,
      onProgress: message => log(`    ${message}`),
    });
    chunksWritten += result.chunksWritten;
    levels = result.levels;
    if (index === 0) {
      for (const level of result.plan) {
        log(
          `    ${level.name}: ${level.size.join('x')} chunk ${level.chunkSize.join('x')}` +
            ` shard ${level.shardChunks.join('x')} chunks` +
            (level.store ? '' : ' (computed only, not stored - too close in size to level 0)')
        );
      }
    }
  }

  await replaceDirectory(stagingDir, volumesDir);

  const uri = `series/${seriesUID}/${VOLUMES_DIRECTORY}/1/${ZARR_JSON}`;
  const { found: tagged } = await updateInstances({
    ...instances,
    update: metadata => setVolumeUri(metadata, uri),
  });
  // Rebuild the series metadata from the instance files. force: the instance set did not change,
  // so without it seriesSummary keeps the old series metadata.
  await seriesSummary(baseDir, studyUID, seriesUID, { force: true });
  if (tagged === 0) {
    // CLI-U1: no client can find a store that no instance points to. No marker, so a rerun retries.
    throw new Error(`no instance metadata file got the volume URI ${uri}`);
  }
  await fs.promises.writeFile(
    path.join(volumesDir, COMPLETE_JSON),
    toJsonBytes({ sourceKey: key, volumeCount: geometry.volumes.length, taggedInstances: tagged })
  );
  log(`  wrote ${chunksWritten} chunks, tagged ${tagged} instance(s) with ${uri}`);

  return { generated: true, levels, chunksWritten };
}

/**
 * The value model of the store, and the step that turns a decoded frame into store values. The
 * store keeps sample values: BitsStored, HighBit and PixelRepresentation are applied once, when
 * a frame is read, so a signed sample is sign-extended at every level (`int16` -1000, also for
 * BitsStored 12). The box average then works on the values directly.
 * @param {Object} attributes - Image attributes
 * @returns {{model: Object, toSampleValues: (plane: ArrayBufferView) => ArrayBufferView}}
 */
export function storeValueModel(attributes) {
  const source = toPixelValueModel(attributes);
  if (source.isIdentity) {
    return { model: source, toSampleValues: plane => plane };
  }
  const identity = value => value;
  return {
    model: { ...source, isIdentity: true, normalize: identity, pack: identity },
    toSampleValues: plane => {
      for (let i = 0; i < plane.length; i++) {
        plane[i] = source.normalize(plane[i]);
      }
      return plane;
    },
  };
}

/**
 * Removes the volume store of a series, also the leftovers of an interrupted run, and the volume
 * URI of its instances. The caller then builds the series files. The store goes last, so a run
 * after an interruption finds the store and clears the other instances.
 * @param {Object} params - Parameters of updateInstances, without `update`
 * @returns {Promise<number>} - Number of instance files that changed
 */
export async function removeVolumeStore(params) {
  const { changed } = await updateInstances({ ...params, update: clearVolumeUri });
  const seriesDir = path.join(
    params.baseDir,
    params.reader.getSeriesPath(params.studyUID, params.seriesUID)
  );
  for (const name of VOLUME_STORE_DIRECTORIES) {
    await fs.promises.rm(path.join(seriesDir, name), { recursive: true, force: true });
  }
  return changed;
}

/**
 * Applies `update` to the metadata file of each selected instance of the series.
 * @param {Object} params - Update parameters
 * @param {(metadata: Object) => boolean} [params.select] - Picks instances by the series metadata
 * @param {(metadata: Object) => boolean} params.update - Changes the metadata, true when changed
 * @returns {Promise<{found: number, changed: number}>} - Instance files read, and files written
 */
async function updateInstances({
  baseDir,
  studyUID,
  seriesUID,
  instanceMetadataArray,
  reader,
  select = () => true,
  update,
}) {
  let found = 0;
  let changed = 0;
  for (const seriesLevelMetadata of instanceMetadataArray) {
    const instanceUid = getValue(seriesLevelMetadata, Tags.SOPInstanceUID);
    if (!instanceUid || !select(seriesLevelMetadata)) {
      continue;
    }
    // The instance's own file is the source of truth; the series level copy has rewritten
    // BulkDataURIs and would put series relative paths into the instance file if written back.
    const metadata = await readInstanceMetadata(reader, studyUID, seriesUID, instanceUid);
    if (!metadata) {
      console.warn(`No instance metadata for ${instanceUid}, cannot update the volume URI`);
      continue;
    }
    found += 1;
    if (update(metadata)) {
      await writeInstanceMetadata({ baseDir, studyUID, seriesUID, instanceUid, metadata });
      changed += 1;
    }
  }
  return { found, changed };
}

/**
 * Tells whether a staged store holds every volume. The writer writes the volumes in order, and
 * the group `zarr.json` of a volume last, so a group file for each of the `volumeCount` volumes
 * that volume 1 declares proves that every shard is written. complete.json is not part of a
 * staged store: it is written after the swap.
 * @param {string} dir - Store directory
 * @returns {Promise<boolean>}
 */
async function isWholeStore(dir) {
  const count = (await readJson(path.join(dir, '1', ZARR_JSON)))?.attributes?.dicom?.volumeCount;
  if (!(count > 0)) {
    return false;
  }
  for (let volume = 2; volume <= count; volume++) {
    if (!fs.existsSync(path.join(dir, String(volume), ZARR_JSON))) {
      return false;
    }
  }
  return true;
}

/**
 * @param {string} file - JSON file
 * @returns {Promise<Object|undefined>} - The parsed file, or undefined when absent or not JSON
 */
async function readJson(file) {
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/**
 * @param {Object} value - JSON value
 * @returns {Uint8Array}
 */
function toJsonBytes(value) {
  return Buffer.from(JSON.stringify(value, null, 2));
}
