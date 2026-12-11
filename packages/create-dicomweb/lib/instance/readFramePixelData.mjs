import fs from 'fs';
import path from 'path';
import { Tags, readBulkData } from '@radicalimaging/static-wado-util';

const { getValue } = Tags;

/**
 * Where the pixel data of an instance is: a directory and a name, and whether the name holds one
 * file for each frame (`{name}/{frame}.mht`). See readFramePixelData for the URI forms.
 * @returns {{dir: string, name: string, perFrame: boolean}}
 */
function frameLocation(baseDir, studyUID, seriesUID, instanceMetadata) {
  const pixelData = instanceMetadata[Tags.PixelData];
  if (!pixelData) {
    throw new Error('No PixelData found in instance metadata');
  }
  const bulkDataURI = pixelData.BulkDataURI;
  if (!bulkDataURI) {
    throw new Error('No BulkDataURI found in PixelData');
  }

  const seriesDir = path.join(baseDir, `studies/${studyUID}`, `series/${seriesUID}`);
  if (!isStoredPerFrame(instanceMetadata)) {
    return { dir: seriesDir, name: bulkDataURI, perFrame: false };
  }
  const isSeriesRelative = bulkDataURI.startsWith('./instances/');
  if (!isSeriesRelative && !getValue(instanceMetadata, Tags.SOPInstanceUID)) {
    throw new Error(
      'No SOPInstanceUID in instance metadata; cannot resolve instance-relative frames path'
    );
  }
  return {
    dir: isSeriesRelative
      ? seriesDir
      : path.join(seriesDir, 'instances', getValue(instanceMetadata, Tags.SOPInstanceUID)),
    name: isSeriesRelative ? bulkDataURI : './frames',
    perFrame: true,
  };
}

/**
 * Tells whether the pixel data of an instance is stored as one file for each frame, and not as
 * one bulkdata file for all of the frames.
 * @param {Object} instanceMetadata - Instance metadata
 * @returns {boolean}
 */
export function isStoredPerFrame(instanceMetadata) {
  return instanceMetadata[Tags.PixelData]?.BulkDataURI?.includes('frames') === true;
}

/**
 * Size and modification time of the file that holds one frame, as `{size}@{mtimeMs}`, or
 * `absent`. A changed frame file gives a different stamp. Takes the parameters of frameFileStat.
 * @returns {Promise<string>}
 */
export async function frameFileStamp(baseDir, studyUID, seriesUID, instanceMetadata, frameNumber) {
  const stat = await frameFileStat(baseDir, studyUID, seriesUID, instanceMetadata, frameNumber);
  return stat ? `${stat.size}@${stat.mtimeMs}` : 'absent';
}

/**
 * fs.Stats of the file that holds one frame, or undefined when it is absent.
 * @param {string} baseDir - Base directory of the DICOMweb structure
 * @param {string} studyUID - Study Instance UID
 * @param {string} seriesUID - Series Instance UID
 * @param {Object} instanceMetadata - Instance metadata
 * @param {number} [frameNumber=1] - 1-based frame number
 * @returns {Promise<fs.Stats|undefined>}
 */
export async function frameFileStat(
  baseDir,
  studyUID,
  seriesUID,
  instanceMetadata,
  frameNumber = 1
) {
  const { dir, name, perFrame } = frameLocation(baseDir, studyUID, seriesUID, instanceMetadata);
  const file = path.join(dir, perFrame ? `${name}/${frameNumber}.mht` : name);
  for (const candidate of [`${file}.gz`, file]) {
    try {
      return await fs.promises.stat(candidate);
    } catch {
      // try the next name
    }
  }
  return undefined;
}

/**
 * Reads one frame's pixel data out of a DICOMweb tree.
 *
 * The BulkDataURI in instance metadata is written relative to whichever level the metadata
 * was read from, so the base directory for the read depends on its shape:
 * - `./instances/<sopUID>/frames` - series relative, as SeriesSummary rewrites it
 * - `./frames` - instance relative, the legacy form, resolved from the instance directory
 * - `../../bulkdata/...` - series relative bulkdata
 *
 * @param {string} baseDir - Base directory for the DICOMweb structure
 * @param {string} studyUID - Study Instance UID
 * @param {string} seriesUID - Series Instance UID
 * @param {Object} instanceMetadata - Instance metadata object
 * @param {number} [frameNumber=1] - Frame number (1-based)
 * @returns {Promise<{binaryData: ArrayBuffer, transferSyntaxUid: string, contentType: string}>}
 */
export async function readFramePixelData(
  baseDir,
  studyUID,
  seriesUID,
  instanceMetadata,
  frameNumber = 1
) {
  const pixelData = instanceMetadata[Tags.PixelData];
  const { dir, name, perFrame } = frameLocation(baseDir, studyUID, seriesUID, instanceMetadata);
  const bulkData = perFrame
    ? await readBulkData(dir, name, frameNumber)
    : await readBulkData(dir, name);

  if (!bulkData) {
    throw new Error(`Failed to read bulk data for frame ${frameNumber}`);
  }

  return {
    binaryData: bulkData.binaryData,
    transferSyntaxUid:
      bulkData.transferSyntaxUid ||
      pixelData.transferSyntaxUid ||
      getValue(instanceMetadata, Tags.AvailableTransferSyntaxUID) ||
      getValue(instanceMetadata, Tags.TransferSyntaxUID),
    contentType: bulkData.contentType,
  };
}

/**
 * Reads one frame as a Uint8Array of the bytes as stored (codestream or native pixels).
 *
 * A multi-frame instance must be stored per frame: one bulkdata file holds every frame, and this
 * function does not slice it, so it refuses the read and does not return the wrong frame.
 * @param {string} baseDir - Base directory for the DICOMweb structure
 * @param {string} studyUID - Study Instance UID
 * @param {string} seriesUID - Series Instance UID
 * @param {Object} instanceMetadata - Instance metadata object
 * @param {number} [frameNumber=1] - Frame number (1-based)
 * @returns {Promise<{bytes: Uint8Array, transferSyntaxUid: string}>}
 */
export async function readFrameBytes(
  baseDir,
  studyUID,
  seriesUID,
  instanceMetadata,
  frameNumber = 1
) {
  const numberOfFrames = Number(getValue(instanceMetadata, Tags.NumberOfFrames) ?? 1);
  if (numberOfFrames > 1 && !isStoredPerFrame(instanceMetadata)) {
    throw new Error('multi-frame pixel data is not stored per frame');
  }
  const { binaryData, transferSyntaxUid } = await readFramePixelData(
    baseDir,
    studyUID,
    seriesUID,
    instanceMetadata,
    frameNumber
  );
  const bytes =
    binaryData instanceof Uint8Array
      ? binaryData
      : new Uint8Array(
          binaryData.buffer ?? binaryData,
          binaryData.byteOffset ?? 0,
          binaryData.byteLength
        );
  return { bytes, transferSyntaxUid };
}
