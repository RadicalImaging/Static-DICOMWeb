/**
 * A failure of the render of a frame (decode, cs3d, encode), as against a failure to read the
 * data. A study thumbnail skips a series that fails with a RenderError, and ends on most other
 * errors (PRX-IMP-9). This file has no imports, so `create-dicomweb` can use it without cs3d.
 * Check `error?.name === 'RenderError'`: a second copy of this module fails `instanceof`.
 */
export class RenderError extends Error {
  /**
   * @param {unknown} cause - A message, or the error of the render. A RenderError is returned
   *   as it is, not wrapped.
   */
  constructor(cause) {
    if (cause?.name === 'RenderError') {
      return cause;
    }
    if (typeof cause === 'string') {
      super(cause);
    } else {
      super(cause?.message ?? String(cause), { cause });
    }
    this.name = 'RenderError';
  }
}

export default RenderError;
