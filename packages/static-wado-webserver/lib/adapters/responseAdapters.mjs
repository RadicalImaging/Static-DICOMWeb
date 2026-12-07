import path from 'path';
import mime from 'mime-types';
import { fileToContentType } from '@radicalimaging/static-wado-util/storageFormat/index.mjs';

/** A compressed bulkdata file is multipart; another file gets the type of its stored object */
const dicomwebContentType = file =>
  file.includes('bulkdata') ? 'multipart/related' : fileToContentType(file);

/**
 * The `setHeaders` of a static handler of `root`: the compression headers, and the content type
 * of a compressed file when no earlier handler set a type. The type comes from the path relative
 * to `root`, so that the name of the root folder cannot change it.
 * @param {string} root - The folder of the static handler
 * @param {(file: string) => string|false} [contentType] - The type of the relative name. The
 *   default is the type of the stored object of the DICOMweb layout (PRX-IMP-39), for example
 *   `application/dicom+json` for `metadata.gz`.
 */
export const gzipHeaders =
  (root, contentType = dicomwebContentType) =>
  (res, file) => {
    if (file.endsWith('.gz')) {
      res.setHeader('Content-Encoding', 'gzip');
    } else if (file.endsWith('.br')) {
      res.setHeader('Content-Encoding', 'br');
    } else {
      return;
    }
    const type = !res.getHeader('Content-Type') && contentType(path.relative(root, file));
    if (type) res.setHeader('Content-Type', type);
  };

/** The type of a client (viewer) file from its name without the compression extension */
export const clientContentType = file =>
  mime.contentType(path.basename(file.replace(/\.(gz|br)$/, '')));
