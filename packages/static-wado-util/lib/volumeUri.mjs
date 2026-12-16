import { Tags } from './dictionary/Tags.mjs';

const { getValue, setValue } = Tags;

/** Private creator for this repository's private attributes */
export const PRIVATE_CREATOR = 'RadicalImaging';

/**
 * (0009,10E0) UR ZarrVolumeURI: the study relative URI of the group `zarr.json` of the first
 * volume store of the series (`series/{uid}/volumes/1/zarr.json`).
 *
 * Group 0009 block 10 is already reserved in this repository - (0009,1001) carries
 * Content-Location - so this extends a block already in use rather than claiming a new
 * private group. The layout of the store is in its Zarr metadata, not in DICOM.
 */
export const ZARR_VOLUME_URI = { creator: PRIVATE_CREATOR, tag: '000910E0', vr: 'UR' };

/** Each directory that can hold pixel data of a volume store, with those of an interrupted run */
export const VOLUME_STORE_DIRECTORIES = ['volumes', 'volumes.tmp', 'volumes.old'];

/**
 * Sets the volume URI on an instance's metadata, reserving the private block if needed.
 * @param {Object} instanceMetadata - Instance metadata, mutated in place
 * @param {string} uri - URI of the group zarr.json, study relative
 * @returns {boolean} - True when the metadata changed
 */
export function setVolumeUri(instanceMetadata, uri) {
  if (getValue(instanceMetadata, ZARR_VOLUME_URI) === uri) {
    return false;
  }
  setValue(instanceMetadata, ZARR_VOLUME_URI, uri);
  // Tags.findPrivate reserves the block with a CS private creator; PS3.5 requires LO.
  const creatorTag = findPrivateCreatorTag(instanceMetadata, PRIVATE_CREATOR);
  if (creatorTag) {
    instanceMetadata[creatorTag].vr = 'LO';
  }
  return true;
}

/**
 * Removes the volume URI from an instance's metadata. The private creator stays, because the
 * block also holds other attributes.
 * @param {Object} instanceMetadata - Instance metadata, mutated in place
 * @returns {boolean} - True when the metadata changed
 */
export function clearVolumeUri(instanceMetadata) {
  const creatorTag = findPrivateCreatorTag(instanceMetadata, PRIVATE_CREATOR);
  const tag = creatorTag && `${creatorTag.slice(0, 4)}${creatorTag.slice(6)}E0`;
  if (!tag || !(tag in instanceMetadata)) {
    return false;
  }
  delete instanceMetadata[tag];
  return true;
}

/**
 * Finds the private creator element that reserves a block for a creator.
 * @param {Object} item - DICOM JSON item
 * @param {string} creator - Private creator string
 * @returns {string|undefined} - The creator element's tag
 */
function findPrivateCreatorTag(item, creator) {
  for (const [tag, value] of Object.entries(item)) {
    if (/^\d{4}00[1-9a-fA-F][0-9a-fA-F]$/.test(tag) && value?.Value?.[0] === creator) {
      return tag;
    }
  }
  return undefined;
}
