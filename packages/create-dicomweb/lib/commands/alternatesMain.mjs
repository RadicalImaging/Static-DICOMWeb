import path from 'path';
import { Tags } from '@radicalimaging/static-wado-util';
import { FileDicomWebReader } from '../instance/FileDicomWebReader.mjs';
import { getImageAttributes, uncompressedBytes } from '../alternates/imageAttributes.mjs';
import {
  HTJ2K_LOSSY_RENDITION,
  HTJ2K_RENDITION,
  JLS_RENDITION,
  JLS_THUMBNAIL_RENDITION,
  generateFrameRenditions,
  renditionDimensions,
  renditionEligibility,
  resolveRenditions,
} from '../alternates/frameRenditions.mjs';
import { VOLUMES_DIRECTORY, generateSeriesVolumeStore } from '../alternates/volumeSeries.mjs';
import { DEFAULT_CHUNK_SIZE } from '../alternates/chunkStore.mjs';
import {
  directorySize,
  formatSummary,
  instanceRenditionSize,
  rendition,
  summarizeStudy,
} from '../alternates/sizeReport.mjs';
import { loadFrameCodec } from '../alternates/frameCodec.mjs';

const { getValue } = Tags;

/**
 * Generates alternate renditions beside an existing DICOMweb tree's `frames/`.
 *
 * `frames/` is never read for anything but its pixels and never written, so the primary
 * rendition stays byte identical whatever this does.
 *
 * @param {string} studyUID - Study Instance UID
 * @param {Object} options - Options object
 * @param {string} options.dicomdir - Base directory of the DICOMweb structure
 * @param {string} [options.seriesUid] - Restrict to one series
 * @param {boolean} [options.jls] - Generate the full resolution JPEG-LS rendition
 * @param {boolean} [options.jlsThumbnail] - Generate the reduced resolution JPEG-LS rendition
 * @param {boolean} [options.htj2k] - Generate the full resolution lossless HTJ2K rendition
 * @param {boolean} [options.htj2kLossy] - Generate the full resolution lossy HTJ2K rendition
 * @param {boolean} [options.zarr] - Generate the Zarr volume store under `volumes/`
 * @param {boolean} [options.force] - Regenerate output that already exists
 * @param {number} [options.chunkSize=64] - Inner chunk edge length of the volume store
 * @param {boolean} [options.json] - Emit the report as JSON on stdout
 * @returns {Promise<Object>} - The report
 */
export async function alternatesMain(studyUID, options = {}) {
  const {
    dicomdir,
    seriesUid,
    jls = false,
    jlsThumbnail = false,
    htj2k = false,
    htj2kLossy = false,
    zarr = false,
    force = false,
    chunkSize = DEFAULT_CHUNK_SIZE,
    json = false,
  } = options;

  if (!dicomdir) {
    throw new Error('dicomdir option is required');
  }
  if (!studyUID) {
    throw new Error('studyUID is required');
  }
  // The five outputs are independent and can all be asked for in one pass, which is what makes
  // a comparison across them fair: every one is built from the same decode of the same frames.
  const renditionNames = [
    ...(jls ? [JLS_RENDITION] : []),
    ...(jlsThumbnail ? [JLS_THUMBNAIL_RENDITION] : []),
    ...(htj2k ? [HTJ2K_RENDITION] : []),
    ...(htj2kLossy ? [HTJ2K_LOSSY_RENDITION] : []),
  ];
  if (renditionNames.length === 0 && !zarr) {
    throw new Error(
      'nothing to do: pass at least one of --jls, --jls-thumbnail, --htj2k, --htj2k-lossy or --zarr'
    );
  }

  // With --json, stdout carries exactly one JSON document so it can be collected across a
  // corpus without scraping; the human readable progress and summary go to stderr.
  const log = json ? (...args) => console.error(...args) : (...args) => console.log(...args);

  const reader = new FileDicomWebReader(dicomdir);
  const codec = await loadFrameCodec();

  const seriesList = await selectSeries(reader, studyUID, seriesUid);
  log(`Generating alternates for ${seriesList.length} series in study ${studyUID}`);

  const seriesReports = [];
  const failures = [];
  for (const seriesEntry of seriesList) {
    const seriesUID = getValue(seriesEntry, Tags.SeriesInstanceUID);
    let report;
    try {
      report = await processSeries({
        baseDir: dicomdir,
        studyUID,
        seriesEntry,
        reader,
        codec,
        renditionNames,
        zarr,
        force,
        chunkSize,
        log,
      });
    } catch (error) {
      // A study is a mixture of acquisitions and one of them failing should not cost the
      // rest, so the run continues and the failure is reported at the end instead.
      const message = error?.message ?? String(error);
      failures.push({ seriesInstanceUID: seriesUID, error: message });
      console.error(`series ${seriesUID}: failed - ${message}`);
    }
    if (report) {
      seriesReports.push(report);
    }
  }

  const totals = summarizeStudy(seriesReports);
  const result = {
    studyInstanceUID: studyUID,
    renditions: renditionNames,
    chunkSize,
    series: seriesReports,
    failures,
    total: totals,
  };

  for (const line of formatSummary(seriesReports, totals)) {
    log(line);
  }
  for (const failure of failures) {
    log(`  FAILED ${failure.seriesInstanceUID}: ${failure.error}`);
  }
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  }

  return result;
}

/**
 * Reads the series index and narrows it to the requested series.
 * @param {Object} reader - FileDicomWebReader
 * @param {string} studyUID - Study Instance UID
 * @param {string} [seriesUid] - Series to restrict to
 * @returns {Promise<Object[]>} - Series query entries
 */
async function selectSeries(reader, studyUID, seriesUid) {
  const seriesIndex = await reader.readJsonFile(
    reader.getStudyPath(studyUID, { path: 'series' }),
    'index.json'
  );

  if (!seriesIndex || !Array.isArray(seriesIndex) || seriesIndex.length === 0) {
    throw new Error(`No series found for study ${studyUID}`);
  }

  if (!seriesUid) {
    return seriesIndex;
  }

  const selected = seriesIndex.filter(
    series => getValue(series, Tags.SeriesInstanceUID) === seriesUid
  );
  if (selected.length === 0) {
    throw new Error(`Series ${seriesUid} not found in study ${studyUID}`);
  }
  return selected;
}

/**
 * Generates the requested renditions for one series and measures the result.
 * @param {Object} params - Processing parameters
 * @returns {Promise<Object|undefined>} - The series report, or undefined when unreadable
 */
async function processSeries({
  baseDir,
  studyUID,
  seriesEntry,
  reader,
  codec,
  renditionNames,
  zarr,
  force,
  chunkSize,
  log,
}) {
  const seriesUID = getValue(seriesEntry, Tags.SeriesInstanceUID);
  if (!seriesUID) {
    console.warn('Series index entry has no SeriesInstanceUID, skipping');
    return undefined;
  }

  const seriesPath = reader.getSeriesPath(studyUID, seriesUID);
  const instanceMetadataArray = await reader.readJsonFile(seriesPath, 'metadata');
  if (!Array.isArray(instanceMetadataArray) || instanceMetadataArray.length === 0) {
    console.warn(`No series metadata for series ${seriesUID}, skipping`);
    return undefined;
  }

  const attributes = getImageAttributes(instanceMetadataArray[0]);
  const modality = getValue(seriesEntry, Tags.Modality);
  log(`series ${seriesUID} (${modality ?? '??'}), ${instanceMetadataArray.length} instance(s)`);

  const skipped = [];
  let volumeResult;

  if (renditionNames.length > 0) {
    const renditionResult = await generateFrameRenditions({
      baseDir,
      studyUID,
      seriesUID,
      instanceMetadataArray,
      reader,
      codec,
      renditions: renditionNames,
      force,
      log,
    });
    for (const instanceSkip of renditionResult.skippedInstances) {
      skipped.push({
        rendition: renditionNames.join('/'),
        reason: `instance ${instanceSkip.instanceUid}: ${instanceSkip.reason}`,
      });
    }
    log(
      `  wrote ${renditionNames.map(name => `${renditionResult.written[name]} ${name}`).join(', ')} frames ` +
        `(already present: ${renditionNames.map(name => `${renditionResult.skipped[name]} ${name}`).join(', ')})`
    );
  }

  if (zarr) {
    volumeResult = await generateSeriesVolumeStore({
      baseDir,
      studyUID,
      seriesUID,
      instanceMetadataArray,
      reader,
      codec,
      chunkSize,
      force,
      log,
    });
    if (!volumeResult.generated) {
      skipped.push({ rendition: VOLUMES_DIRECTORY, reason: volumeResult.reason });
      log(`  volumes: skipped - ${volumeResult.reason}`);
    }
  }

  return measureSeries({
    baseDir,
    studyUID,
    seriesUID,
    modality,
    attributes,
    instanceMetadataArray,
    reader,
    renditionNames,
    zarr,
    volumeLevels: volumeResult?.levels,
    skipped,
  });
}

/**
 * Measures what is on disk for a series and turns it into a report.
 *
 * Ratios are computed against the raw voxel count of each rendition's own dimensions, so a
 * quarter resolution thumbnail is not credited with a 16x ratio it did not earn.
 *
 * @param {Object} params - Measurement parameters
 * @returns {Promise<Object>} - The series report
 */
async function measureSeries({
  baseDir,
  studyUID,
  seriesUID,
  modality,
  attributes,
  instanceMetadataArray,
  reader,
  renditionNames,
  zarr,
  volumeLevels,
  skipped,
}) {
  const seriesDir = path.join(baseDir, reader.getSeriesPath(studyUID, seriesUID));
  const instanceUids = instanceMetadataArray
    .map(metadata => getValue(metadata, Tags.SOPInstanceUID))
    .filter(Boolean);
  const instanceAttributes = instanceMetadataArray.map(getImageAttributes);
  // A rendition holds only the instances that generateFrameRenditions encodes
  const renditionAttributes = instanceAttributes.filter(
    (instance, index) => renditionEligibility(instanceMetadataArray[index], instance).ok
  );
  const frameCount = list => list.reduce((sum, entry) => sum + entry.numberOfFrames, 0);
  const totalFrames = frameCount(instanceAttributes);
  const { samplesPerPixel, bitsAllocated } = attributes;
  // Summed per instance, because a series can mix image sizes (a localiser and the acquisition)
  const seriesUncompressedBytes = entry =>
    (entry ? renditionAttributes : instanceAttributes).reduce((sum, instance) => {
      const size = entry ? renditionDimensions(instance, entry) : instance;
      return (
        sum +
        uncompressedBytes({
          rows: size.rows,
          columns: size.columns,
          frames: instance.numberOfFrames,
          bitsAllocated: instance.bitsAllocated,
          samplesPerPixel: instance.samplesPerPixel,
        })
      );
    }, 0);
  // `{columns}x{rows}x{frames}`, or `mixed` when the instances differ in size
  const seriesDimensions = entry => {
    const list = entry ? renditionAttributes : instanceAttributes;
    const sizes = new Set(
      list.map(instance => {
        const size = entry ? renditionDimensions(instance, entry) : instance;
        return `${size.columns}x${size.rows}`;
      })
    );
    return sizes.size === 1 ? `${[...sizes][0]}x${frameCount(list)}` : 'mixed';
  };

  const renditions = [];

  const framesBytes = await instanceRenditionSize(seriesDir, instanceUids, 'frames');
  renditions.push(
    rendition({
      name: 'frames',
      bytes: framesBytes,
      uncompressedBytes: seriesUncompressedBytes(),
      dimensions: seriesDimensions(),
    })
  );

  // Each rendition is measured at its own dimensions, so a quarter resolution thumbnail is not
  // credited with the 16x ratio that comparing it against full resolution voxels would give it.
  for (const entry of resolveRenditions(renditionNames)) {
    const bytes = await instanceRenditionSize(seriesDir, instanceUids, entry.name);
    renditions.push(
      rendition({
        name: entry.name,
        bytes,
        uncompressedBytes: seriesUncompressedBytes(entry),
        dimensions: seriesDimensions(entry),
        lossy: entry.lossy,
      })
    );
  }

  let volumeOverheadOfFrames = null;
  if (zarr && volumeLevels?.length) {
    // Volume 1 only: the levels below describe it, and a 4D series repeats it per volume
    const volumeDir = path.join(seriesDir, VOLUMES_DIRECTORY, '1');
    const levels = [];
    let uncompressed = 0;
    for (const [index, level] of volumeLevels.entries()) {
      const levelBytes = await directorySize(path.join(volumeDir, String(index)));
      const [sizeX, sizeY, sizeZ] = level.size;
      const levelUncompressed = uncompressedBytes({
        rows: sizeY,
        columns: sizeX,
        frames: sizeZ,
        bitsAllocated,
        samplesPerPixel,
      });
      levels.push({
        name: String(index),
        size: level.size,
        chunks: level.chunks,
        bytes: levelBytes,
        uncompressedBytes: levelUncompressed,
        ratio: levelBytes > 0 ? levelUncompressed / levelBytes : null,
      });
      uncompressed += levelUncompressed;
    }
    const bytes = await directorySize(volumeDir);
    renditions.push(
      rendition({
        name: VOLUMES_DIRECTORY,
        bytes,
        uncompressedBytes: uncompressed,
        dimensions: volumeLevels[0].size.join('x'),
        levels,
      })
    );
    volumeOverheadOfFrames = framesBytes > 0 ? bytes / framesBytes : null;
  }

  const seriesBytes = renditions.reduce((sum, entry) => sum + entry.bytes, 0);
  const seriesUncompressed = renditions.reduce((sum, entry) => sum + entry.uncompressedBytes, 0);

  return {
    seriesInstanceUID: seriesUID,
    modality,
    dimensions: seriesDimensions(),
    instances: instanceUids.length,
    frames: totalFrames,
    bitsAllocated: attributes.bitsAllocated,
    renditions,
    volumeOverheadOfFrames,
    bytes: seriesBytes,
    uncompressedBytes: seriesUncompressed,
    ratio: seriesBytes > 0 ? seriesUncompressed / seriesBytes : null,
    skipped,
  };
}
