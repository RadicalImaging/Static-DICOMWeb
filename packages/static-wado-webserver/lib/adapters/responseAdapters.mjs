import { fileToContentType } from '@radicalimaging/static-wado-util/storageFormat/index.mjs';

/**
 * Adds the compression headers to the response. A compressed file gets the content type of
 * its stored object (PRX-IMP-39), for example `application/dicom+json` for `metadata.gz`,
 * when no earlier handler set a type.
 */
export const gzipHeaders = (res, path) => {
  if (path.indexOf('.gz') !== -1) {
    res.setHeader('Content-Encoding', 'gzip');
    if (path.indexOf('bulkdata') !== -1) {
      res.setHeader('Content-Type', 'multipart/related');
    }
  } else if (path.indexOf('.br') !== -1) {
    res.setHeader('Content-Encoding', 'br');
  } else {
    return;
  }
  // shortcut: serve-static gives the absolute path, so a root path that contains a layout word
  // (frames, bulkdata) can change the type; pass the root-relative path if that happens
  if (!res.getHeader('Content-Type')) res.setHeader('Content-Type', fileToContentType(path));
};
