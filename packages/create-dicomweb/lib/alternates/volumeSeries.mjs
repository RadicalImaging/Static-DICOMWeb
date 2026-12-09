import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { Tags } from '@radicalimaging/static-wado-util';
import { FileDicomWebWriter } from '../instance/FileDicomWebWriter.mjs';
import { readFrameBytes } from '../instance/readFramePixelData.mjs';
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
import { readInstanceMetadata, setVolumeUri, writeInstanceMetadata } from './instanceMetadata.mjs';

const { getValue } = Tags;

/** Directory under a series that holds its volume stores, `volumes/{n}/` */
export const VOLUMES_DIRECTORY = 'volumes';

/** Name of the Zarr metadata file of a group or an array */
export const ZARR_JSON = 'zarr.json';

/**
 * Packing order of a grayscale level: `z-minor` when the slice spacing is at most sqrt(2) times
 * the in-plane spacing, else `plane-major`.
 * @param {number[]} spacing - [sx, sy, sz] of the level, mm
 * @returns {string}
 */
export function chooseOrder([sx, sy, sz]) {
  return sz <= Math.SQRT2 * Math.max(sx, sy) ? CHUNK_ORDER_Z_MINOR : CHUNK_ORDER_PLANE_MAJOR;
}

/**
 * Key of the source data of a series: a SHA-256 of the SOP Instance UID and frame number of each
 * frame. A new or removed instance changes it.
 * @param {Object[]} frames - geometry.frames
 * @returns {string}
 */
export function sourceKey(frames) {
  const entries = frames.map(frame => `${frame.instanceUid}/${frame.frameNumber}`).sort();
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
    model: toPixelValueModel(attributes),
    ArrayType: colour ? Uint8Array : pixelArrayType(attributes),
    readPlane,
    orderOf,
    encodeChunk,
    writeShard: ({ level, indices, chunks }) =>
      writeFile(shardKey(levels.indexOf(level), indices, colour), encodeShard(chunks)),
    onProgress,
  });

  // JPEG-LS has no signed mode: signed samples are stored as their 16 bit pattern
  const dataType = colour || attributes.bitsAllocated === 8 ? 'uint8' : 'uint16';
  const withChannel = shape => (colour ? [3, ...shape] : shape);
  for (const [index, level] of levels.entries()) {
    const [cx, cy, cz] = level.chunkSize;
    const [kx, ky, kz] = level.shardChunks;
    const metadata = arrayMetadata({
      shape: withChannel([level.size[2], level.size[1], level.size[0]]),
      dataType,
      shardShape: withChannel([cz * kz, cy * ky, cx * kx]),
      chunkShape: withChannel([cz, cy, cx]),
      codecs: colour ? colourCodecs() : grayscaleCodecs(orderOf(level)),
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
  const volumesDir = path.join(baseDir, seriesPath, VOLUMES_DIRECTORY);

  const geometry = buildSeriesGeometry(instanceMetadataArray);
  if (!geometry.eligible) {
    return { generated: false, reason: geometry.reason };
  }

  const key = sourceKey(geometry.frames);
  const existing = await reader.readJsonFile(`${seriesPath}/${VOLUMES_DIRECTORY}/1`, ZARR_JSON);
  if (existing) {
    if (existing.attributes?.dicom?.sourceKey === key && !force) {
      return { generated: false, reason: 'already generated (pass --force to regenerate)' };
    }
    if (existing.attributes?.dicom?.sourceKey !== key) {
      log('  the volume store is stale (the instances changed), regenerating');
    }
  }
  if (fs.existsSync(volumesDir)) {
    // A regenerated store can have fewer levels or shards, and leftovers would contradict it
    await fs.promises.rm(volumesDir, { recursive: true, force: true });
  }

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
    BitsStored: attributes.bitsStored,
    HighBit: attributes.highBit,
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
    const volumePath = `${VOLUMES_DIRECTORY}/${index + 1}`;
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

  const uri = `series/${seriesUID}/${VOLUMES_DIRECTORY}/1/${ZARR_JSON}`;
  const tagged = await tagInstances({
    baseDir,
    studyUID,
    seriesUID,
    instanceMetadataArray,
    reader,
    uri,
  });
  // Rebuild the series metadata from the instance files. force: the instance set did not change,
  // so without it seriesSummary keeps the old series metadata.
  await seriesSummary(baseDir, studyUID, seriesUID, { force: true });
  log(`  wrote ${chunksWritten} chunks, tagged ${tagged} instance(s) with ${uri}`);

  return { generated: true, levels, chunksWritten };
}

/**
 * Adds the volume URI private attribute to every instance of the series.
 * @param {Object} params - Tagging parameters
 * @returns {Promise<number>} - Number of instances whose metadata changed
 */
async function tagInstances({ baseDir, studyUID, seriesUID, instanceMetadataArray, reader, uri }) {
  let changed = 0;
  for (const seriesLevelMetadata of instanceMetadataArray) {
    const instanceUid = getValue(seriesLevelMetadata, Tags.SOPInstanceUID);
    if (!instanceUid) {
      continue;
    }
    // The instance's own file is the source of truth; the series level copy has rewritten
    // BulkDataURIs and would put series relative paths into the instance file if written back.
    const metadata = await readInstanceMetadata(reader, studyUID, seriesUID, instanceUid);
    if (!metadata) {
      console.warn(`No instance metadata for ${instanceUid}, cannot record the volume URI`);
      continue;
    }
    if (!setVolumeUri(metadata, uri)) {
      continue;
    }
    await writeInstanceMetadata({ baseDir, studyUID, seriesUID, instanceUid, metadata });
    changed += 1;
  }
  return changed;
}

/**
 * @param {Object} value - JSON value
 * @returns {Uint8Array}
 */
function toJsonBytes(value) {
  return Buffer.from(JSON.stringify(value, null, 2));
}
