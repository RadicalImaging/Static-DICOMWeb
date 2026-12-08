import fs from 'fs';

/** The extension and the media type of each local file of a rendered resource (PRX-IMP-37) */
export const RENDERED_TYPES = { '.jpg': 'image/jpeg', '.png': 'image/png', '.jxl': 'image/jxl' };

const isFile = file => fs.statSync(file, { throwIfNoEntry: false })?.isFile();

/**
 * The extension of image bytes from their signature: JPEG (`FF D8 FF`), PNG (`89 50 4E 47`),
 * or JPEG XL (the codestream `FF 0A`, or the ISO BMFF box `JXL `).
 * @param {Uint8Array} bytes - At least the first 12 bytes of the file
 * @returns {'.jpg'|'.png'|'.jxl'|undefined}
 */
export function imageExtension(bytes) {
  const head = Buffer.from(bytes.subarray(0, 12));
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return '.jpg';
  if (head.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return '.png';
  if ((head[0] === 0xff && head[1] === 0x0a) || head.toString('latin1', 4, 8) === 'JXL ') {
    return '.jxl';
  }
  return undefined;
}

/**
 * The local file of a rendered resource (PRX-IMP-37). A writer gives the file the extension of
 * its type: `rendered.jpg`, `rendered.png` (`mkdicomweb --rendered`), or `rendered.jxl`. The
 * file with an extension wins. Else an older `rendered` file with no extension is used, with
 * the type of its signature.
 * @param {string} file - The path of the resource, ending in `rendered`, with no extension
 * @returns {{file: string, extension: string, contentType: string}|undefined} undefined when
 *   no file exists, or when the file with no extension is not an image of a known type
 */
export function findRenderedFile(file) {
  for (const [extension, contentType] of Object.entries(RENDERED_TYPES)) {
    if (isFile(file + extension)) {
      return { file: file + extension, extension, contentType };
    }
  }
  if (!isFile(file)) {
    return undefined;
  }
  const head = Buffer.alloc(12);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, head, 0, head.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  const extension = imageExtension(head);
  return extension && { file, extension, contentType: RENDERED_TYPES[extension] };
}
