import fs from 'fs';
import path from 'path';
import { v4 as uuid } from 'uuid';
import { Tags, uids } from '@radicalimaging/static-wado-util';
import { FileDicomWebReader } from '../instance/FileDicomWebReader.mjs';
import { FileDicomWebWriter } from '../instance/FileDicomWebWriter.mjs';
import { isStoredPerFrame, readFrameBytes } from '../instance/readFramePixelData.mjs';
import { seriesSummary } from '../instance/SeriesSummary.mjs';
import {
  JLS_LOSSLESS_TRANSFER_SYNTAX_UID,
  getImageAttributes,
  isUncompressedGrayscale,
  pixelArrayType,
  toImageInfo,
  viewPixelBytes,
} from '../alternates/imageAttributes.mjs';
import {
  readInstanceMetadata,
  setFrameTransferSyntax,
  writeInstanceMetadata,
} from '../alternates/instanceMetadata.mjs';
import { loadFrameCodec } from '../alternates/frameCodec.mjs';
import { recoverReplaceDirectory, replaceDirectory } from '../alternates/replaceDirectory.mjs';

const { getValue } = Tags;

/** The new frames are written here, then renamed to `frames/` */
const STAGING_DIRECTORY = 'frames.transcoding';

/** The old frames wait here during the swap */
const RETIRED_DIRECTORY = 'frames.replaced';

/**
 * Tells whether a frames directory holds a non-empty `{n}.mht` for every frame 1..numberOfFrames.
 * @param {string} dir - Frames directory
 * @param {number} numberOfFrames - NumberOfFrames of the instance
 * @returns {Promise<boolean>}
 */
async function hasEveryFrame(dir, numberOfFrames) {
  for (let frameNumber = 1; frameNumber <= numberOfFrames; frameNumber++) {
    const stat = await fs.promises.stat(path.join(dir, `${frameNumber}.mht`)).catch(() => null);
    if (!stat?.size) {
      return false;
    }
  }
  return true;
}

/** Targets `--to` accepts, mapped to their transfer syntax */
const TRANSCODE_TARGETS = {
  jls: JLS_LOSSLESS_TRANSFER_SYNTAX_UID,
};

/**
 * Rewrites a study's primary `frames/` from uncompressed to JPEG-LS lossless, grayscale only.
 *
 * Frames are written to a staging directory beside the instance and moved into place only once
 * every frame of that instance has been encoded, so a failure part way through leaves the
 * original frames untouched rather than half rewritten.
 *
 * @param {string} studyUID - Study Instance UID
 * @param {Object} options - Options object
 * @param {string} options.dicomdir - Base directory of the DICOMweb structure
 * @param {string} [options.seriesUid] - Restrict to one series
 * @param {string} [options.to='jls'] - Target encoding
 * @returns {Promise<Object>} - Summary of what was transcoded and skipped
 */
export async function transcodeMain(studyUID, options = {}) {
  const { dicomdir, seriesUid, to = 'jls' } = options;

  if (!dicomdir) {
    throw new Error('dicomdir option is required');
  }
  if (!studyUID) {
    throw new Error('studyUID is required');
  }
  const targetTransferSyntaxUid = TRANSCODE_TARGETS[to];
  if (!targetTransferSyntaxUid) {
    throw new Error(
      `unsupported --to ${to}; expected one of ${Object.keys(TRANSCODE_TARGETS).join(', ')}`
    );
  }

  const reader = new FileDicomWebReader(dicomdir);
  const codec = await loadFrameCodec();

  const seriesIndex = await reader.readJsonFile(
    reader.getStudyPath(studyUID, { path: 'series' }),
    'index.json'
  );
  if (!Array.isArray(seriesIndex) || seriesIndex.length === 0) {
    throw new Error(`No series found for study ${studyUID}`);
  }
  let seriesList = seriesIndex;
  if (seriesUid) {
    seriesList = seriesIndex.filter(
      series => getValue(series, Tags.SeriesInstanceUID) === seriesUid
    );
    if (seriesList.length === 0) {
      throw new Error(`Series ${seriesUid} not found in study ${studyUID}`);
    }
  }

  const summary = { studyInstanceUID: studyUID, to, series: [] };

  for (const seriesEntry of seriesList) {
    const seriesUID = getValue(seriesEntry, Tags.SeriesInstanceUID);
    if (!seriesUID) {
      console.warn('Series index entry has no SeriesInstanceUID, skipping');
      continue;
    }
    summary.series.push(
      await transcodeSeries({
        baseDir: dicomdir,
        studyUID,
        seriesUID,
        reader,
        codec,
        targetTransferSyntaxUid,
      })
    );
  }

  const transcoded = summary.series.reduce((sum, entry) => sum + entry.transcoded.length, 0);
  const skipped = summary.series.reduce((sum, entry) => sum + entry.skipped.length, 0);
  console.log(
    `transcode ${studyUID}: rewrote ${transcoded} instance(s) to ${targetTransferSyntaxUid}, skipped ${skipped}`
  );

  return summary;
}

/**
 * Transcodes every eligible instance of one series.
 * @param {Object} params - Series parameters
 * @returns {Promise<Object>} - Per-series summary
 */
async function transcodeSeries({
  baseDir,
  studyUID,
  seriesUID,
  reader,
  codec,
  targetTransferSyntaxUid,
}) {
  const seriesPath = reader.getSeriesPath(studyUID, seriesUID);
  const instanceMetadataArray = await reader.readJsonFile(seriesPath, 'metadata');
  if (!Array.isArray(instanceMetadataArray) || instanceMetadataArray.length === 0) {
    console.warn(`No series metadata for series ${seriesUID}, skipping`);
    return { seriesInstanceUID: seriesUID, transcoded: [], skipped: [] };
  }

  const transcoded = [];
  const skipped = [];
  let seriesChanged = false;

  for (const seriesLevelMetadata of instanceMetadataArray) {
    const instanceUid = getValue(seriesLevelMetadata, Tags.SOPInstanceUID);
    if (!instanceUid) {
      continue;
    }
    const attributes = getImageAttributes(seriesLevelMetadata);

    // The BulkDataURI of a bulkdata instance would still point at the uncompressed pixels
    if (!isStoredPerFrame(seriesLevelMetadata)) {
      skipped.push({ instanceUid, reason: 'pixel data is not stored per frame' });
      continue;
    }

    const instanceDir = path.join(
      baseDir,
      reader.getInstancePath(studyUID, seriesUID, instanceUid)
    );
    let recovered;
    try {
      recovered = await recoverReplaceDirectory(
        path.join(instanceDir, STAGING_DIRECTORY),
        path.join(instanceDir, 'frames'),
        path.join(instanceDir, RETIRED_DIRECTORY),
        staging => hasEveryFrame(staging, attributes.numberOfFrames)
      );
    } catch (error) {
      skipped.push({ instanceUid, reason: `could not recover the frames: ${error.message}` });
      console.warn(`  ${instanceUid}: could not recover the frames: ${error.message}`);
      process.exitCode = 1;
      continue;
    }
    if (recovered) {
      console.warn(`  ${instanceUid}: an interrupted frame swap was found, ${recovered}`);
    }

    // The multipart header on frame 1 is the authority on how the frames were actually
    // written; the metadata's claim can lag behind a previous transcode.
    let sourceTransferSyntaxUid;
    try {
      ({ transferSyntaxUid: sourceTransferSyntaxUid } = await readFrameBytes(
        baseDir,
        studyUID,
        seriesUID,
        seriesLevelMetadata,
        1
      ));
    } catch (error) {
      skipped.push({ instanceUid, reason: `could not read frame 1: ${error.message}` });
      console.warn(`  ${instanceUid}: could not read frame 1: ${error.message}`);
      process.exitCode = 1; // CLI-U1: an input that the tool cannot read is not processed
      continue;
    }

    const metadataParams = { baseDir, studyUID, seriesUID, instanceUid, reader };
    let recoveryRepaired = false;
    if (recovered === 'completed') {
      // The recovered frames can have a different syntax than this run's target (an earlier run
      // with another --to), so the metadata gets the syntax of frame 1 whatever the target is.
      recoveryRepaired = await recordTransferSyntaxOrSkip(
        { ...metadataParams, targetTransferSyntaxUid: sourceTransferSyntaxUid },
        skipped,
        'could not repair the metadata'
      );
      if (recoveryRepaired === null) {
        continue;
      }
      seriesChanged = true;
    }

    if (sourceTransferSyntaxUid === targetTransferSyntaxUid) {
      // An interrupted run can leave the new frames in place and the old transfer syntax in
      // the instance or the series metadata, so the metadata is checked and repaired here.
      let repaired = await recordTransferSyntaxOrSkip(
        { ...metadataParams, targetTransferSyntaxUid },
        skipped,
        'could not repair the metadata'
      );
      if (repaired === null) {
        continue;
      }
      repaired ||= recoveryRepaired;
      if (
        repaired ||
        getValue(seriesLevelMetadata, Tags.AvailableTransferSyntaxUID) !== targetTransferSyntaxUid
      ) {
        seriesChanged = true;
      }
      skipped.push({
        instanceUid,
        reason: `already ${targetTransferSyntaxUid}${repaired ? ', metadata repaired' : ''}`,
      });
      continue;
    }

    const eligibility = isUncompressedGrayscale(attributes, sourceTransferSyntaxUid);
    if (!eligibility.ok) {
      skipped.push({ instanceUid, reason: eligibility.reason });
      continue;
    }

    let result;
    try {
      result = await transcodeInstance({
        baseDir,
        studyUID,
        seriesUID,
        instanceUid,
        instanceMetadata: seriesLevelMetadata,
        attributes,
        reader,
        codec,
        sourceTransferSyntaxUid,
        targetTransferSyntaxUid,
      });
    } catch (error) {
      skipped.push({
        instanceUid,
        reason: `transcode failed, frames left intact: ${error.message}`,
      });
      console.warn(`  ${instanceUid}: ${error.message}`);
      process.exitCode = 1; // CLI-U1: a failed input gives a non-zero exit code
      continue;
    }
    // The frames are already swapped, so the series metadata is rebuilt even when this fails
    seriesChanged = true;
    const recorded = await recordTransferSyntaxOrSkip(
      { ...metadataParams, targetTransferSyntaxUid },
      skipped,
      'frames transcoded, but could not write the metadata'
    );
    if (recorded === null) {
      continue;
    }
    transcoded.push({ instanceUid, ...result });
    console.noQuiet(
      `  transcoded ${instanceUid}: ${result.frames} frame(s), ${result.sourceBytes} -> ${result.targetBytes} bytes`
    );
  }

  if (transcoded.length > 0 || seriesChanged) {
    await seriesSummary(baseDir, studyUID, seriesUID, { force: true });
  }

  return { seriesInstanceUID: seriesUID, transcoded, skipped };
}

/**
 * Transcodes one instance's frames, staging the new frames and swapping them in atomically.
 * @param {Object} params - Instance parameters
 * @returns {Promise<{frames: number, sourceBytes: number, targetBytes: number}>}
 */
async function transcodeInstance({
  baseDir,
  studyUID,
  seriesUID,
  instanceUid,
  instanceMetadata,
  attributes,
  reader,
  codec,
  sourceTransferSyntaxUid,
  targetTransferSyntaxUid,
}) {
  const instancePath = reader.getInstancePath(studyUID, seriesUID, instanceUid);
  const instanceDir = path.join(baseDir, instancePath);
  const framesDir = path.join(instanceDir, 'frames');
  const stagingDir = path.join(instanceDir, STAGING_DIRECTORY);

  // A leftover staging directory means a previous attempt died; it is ours, so it goes.
  await fs.promises.rm(stagingDir, { recursive: true, force: true });

  const ArrayType = pixelArrayType(attributes);
  const writer = new FileDicomWebWriter(
    {
      studyInstanceUid: studyUID,
      seriesInstanceUid: seriesUID,
      sopInstanceUid: instanceUid,
      transferSyntaxUid: targetTransferSyntaxUid,
    },
    { baseDir }
  );
  const type = uids[targetTransferSyntaxUid] || uids.default || {};

  let sourceBytes = 0;
  let targetBytes = 0;

  try {
    for (let frameNumber = 1; frameNumber <= attributes.numberOfFrames; frameNumber++) {
      const { bytes, transferSyntaxUid } = await readFrameBytes(
        baseDir,
        studyUID,
        seriesUID,
        instanceMetadata,
        frameNumber
      );
      sourceBytes += bytes.byteLength;
      const raw = await codec.decodeFrameToBytes(bytes, toImageInfo(attributes), transferSyntaxUid);
      const encoded = await codec.encodeFrameFromPixelData(
        viewPixelBytes(ArrayType, raw),
        toImageInfo(attributes),
        targetTransferSyntaxUid
      );
      targetBytes += encoded.byteLength;

      const streamInfo = await writer.openInstanceStream(`${frameNumber}.mht`, {
        path: STAGING_DIRECTORY,
        gzip: false,
        multipart: true,
        boundary: `BOUNDARY_${uuid()}`,
        contentType: `${type.contentType || 'application/octet-stream'};transfer-syntax=${targetTransferSyntaxUid}`,
        streamKey: `transcode:${frameNumber}`,
      });
      streamInfo.write(encoded);
      await writer.closeStream(streamInfo.streamKey);
      const failure = streamInfo.getFailureMessage();
      if (failure) {
        throw new Error(`writing staged frame ${frameNumber}: ${failure}`);
      }
    }

    // Every frame encoded and flushed. Only now does the original get replaced, and by a
    // rename rather than a truncate, so the old frames exist right up to the swap.
    await replaceDirectory(stagingDir, framesDir, path.join(instanceDir, RETIRED_DIRECTORY));
  } catch (error) {
    await fs.promises.rm(stagingDir, { recursive: true, force: true });
    throw error;
  }

  console.verbose(
    `transcoded ${instanceUid} from ${sourceTransferSyntaxUid} to ${targetTransferSyntaxUid}`
  );

  return { frames: attributes.numberOfFrames, sourceBytes, targetBytes };
}

/**
 * Runs recordTransferSyntax, and keeps a failure with its instance: the instance goes to
 * `skipped`, the exit code becomes 1, and the other instances continue.
 * @param {Object} params - recordTransferSyntax parameters
 * @param {Object[]} skipped - Skipped instances of the series
 * @param {string} message - Text of the failure
 * @returns {Promise<boolean|null>} - True when the metadata changed, null when the write failed
 */
async function recordTransferSyntaxOrSkip(params, skipped, message) {
  try {
    return await recordTransferSyntax(params);
  } catch (error) {
    skipped.push({ instanceUid: params.instanceUid, reason: `${message}: ${error.message}` });
    console.warn(`  ${params.instanceUid}: ${message}: ${error.message}`);
    process.exitCode = 1; // CLI-U1: a failed input gives a non-zero exit code
    return null;
  }
}

/**
 * Writes the transfer syntax of the frames into the instance metadata, when it differs.
 * @param {Object} params - Instance parameters
 * @returns {Promise<boolean>} - True when the metadata changed
 */
async function recordTransferSyntax({
  baseDir,
  studyUID,
  seriesUID,
  instanceUid,
  reader,
  targetTransferSyntaxUid,
}) {
  const metadata = await readInstanceMetadata(reader, studyUID, seriesUID, instanceUid);
  if (!metadata) {
    console.warn(`Could not read the metadata of ${instanceUid} to record its transfer syntax`);
    return false;
  }
  if (!setFrameTransferSyntax(metadata, targetTransferSyntaxUid)) {
    return false;
  }
  await writeInstanceMetadata({ baseDir, studyUID, seriesUID, instanceUid, metadata });
  return true;
}
