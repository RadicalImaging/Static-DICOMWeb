/**
 * A failure of the render of a frame (decode, cs3d, encode), as against a failure to read the
 * data. A study thumbnail skips a series that fails with a RenderError, and ends on most other
 * errors (PRX-IMP-9). This file has no imports, so `create-dicomweb` can use it without cs3d.
 */
export class RenderError extends Error {
  /** @param {unknown} cause - The error of the render */
  constructor(cause) {
    super(cause?.message ?? String(cause), { cause });
    this.name = 'RenderError';
  }
}

export default RenderError;
