import Dicer from '../../vendor/dicer/Dicer.js';
import { randomUUID } from 'node:crypto';
import { data } from 'dcmjs';
import { parse as parseContentType } from 'content-type';

const LISTENER_WAIT_TIMEOUT_MS = 5 * 60 * 1000;
const STOPPED_LISTENER_WAIT_MS = 60 * 1000;
/**
 * Retry-After (seconds) of a 503 for an upload whose result is unknown. The storage was stuck
 * for at least the wait above, so a retry after a few seconds only adds load.
 */
const RETRY_AFTER_SECONDS = 5 * 60;

/**
 * Waits for a promise, an abort, or a timeout.
 * @returns {Promise<boolean>} true when the promise settled first
 */
async function settlesWithin(promise, timeoutMs, abortPromise) {
  let timeoutId;
  const timeout = new Promise(resolve => {
    timeoutId = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([promise.then(() => true), abortPromise.then(() => false), timeout]);
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Dicer-based multipart parser middleware for DICOMweb STOW-RS.
 *
 * @param {object} opts
 * @param {(fileInfo: object, stream: any) => Promise<any>} opts.listener
 * @param {object} [opts.limits]
 * @param {number} [opts.limits.fileSize]  Max bytes per DICOM part (optional)
 * @param {number} [opts.limits.parts]     Max number of parts (optional)
 * @param {number} [opts.limits.totalSize] Max total bytes across all parts (optional)
 * @param {(err: any, fileInfo?: object) => void} [opts.onStreamError]
 * @param {(req: object) => Promise<void>} [opts.beforeProcessPart] Await before processing each DICOM part (for back pressure)
 * @param {(req: object, fileInfo: object, headers: object) => import('./TrackableReadBufferStream.mjs').TrackableReadBufferStream} opts.createBufferStream Create buffer stream for each part (return value must have addBuffer, setComplete; optional shouldPause/waitForBackPressure for backpressure)
 * @param {(req: object) => void} [opts.onRequestStart] Called when multipart request is accepted (before parsing)
 * @param {(req: object, partNumber: number) => void} [opts.onPart] Called when a part is detected
 * @param {(req: object, deltaBytes: number, totalBytes: number) => void} [opts.onBytes] Called when bytes are received
 * @param {(req: object, info: { partCount: number, totalBytes: number, totalTimeMs: number }) => void} [opts.onRequestEnd] Called when all parts are done and request is complete
 * @param {(req: object, err: Error) => void} [opts.onRequestAbort] Called when the request is aborted (client disconnect, kill, etc.) so the app can end status jobs
 * @param {ReturnType<import('../../util/stalledStowListeners.mjs').createStalledStowListeners>} [opts.stalledListeners] Server-wide count of the listeners that did not settle within the wait
 * @param {(err: Error) => Error|null} [opts.stopOnError] Gives the stop reason for the error of a listener, or null to let the other parts continue (see the stop below)
 *
 * After the last part, the middleware waits in three phases:
 * 1. While stream writes settle. Each round waits up to LISTENER_WAIT_TIMEOUT_MS. The phase
 *    ends when no write is open, or after a round in which no write settled. Thus it has no
 *    limit while the writes progress, and ends at once when the last open write settles.
 * 2. LISTENER_WAIT_TIMEOUT_MS for the listeners. Then it counts the listeners in
 *    opts.stalledListeners, and stops the parts that still parse.
 * 3. STOPPED_LISTENER_WAIT_MS more.
 * The request then goes to next(), which reports each instance, so an instance that committed
 * is reported as stored. When a listener still has not settled, its result is unknown, and the
 * request gets 503 with Retry-After. An aborted request also counts its listeners in
 * opts.stalledListeners.
 *
 * When opts.stalledListeners is full, a new request gets 503 with Retry-After at once, before
 * the middleware reads its body (SQR-D20). The response has no `Connection: close`, because
 * a close while the client still sends the body resets the connection, and the client gets
 * ECONNRESET and not the 503. The middleware does not parse the body. The runtime decides how
 * much of the body it reads, and when it closes the connection (SQR-I10): Node.js 24 stops
 * after some 64 to 128 KB and closes after keepAliveTimeout (5 s); bun reads the rest of the
 * body. A client that reads the response while it sends the body thus gets the 503.
 *
 * When opts.stopOnError gives a reason for the error of a listener (on the server: the storage
 * cannot be written, SQR-D21), the request stops at once. The middleware stops the read of the
 * body (unpipe and pause), and starts no new part. Each part whose body did not arrive in full
 * stops with that reason (setAborted). A part whose body arrived settles as usual, so it can
 * still commit. The request then waits for the listeners in the three phases above, and goes
 * to next() with req.uploadStopReason. The read of the body ends as after the 503 above.
 */
export function multipartStream(opts) {
  const {
    listener,
    limits,
    onStreamError,
    beforeProcessPart,
    createBufferStream,
    onRequestStart,
    onPart,
    onBytes,
    onRequestEnd,
    onRequestAbort,
    stalledListeners,
    stopOnError,
  } = opts;

  if (typeof listener !== 'function') {
    throw new Error('multipartStream: opts.listener must be a function');
  }
  if (typeof createBufferStream !== 'function') {
    throw new Error('multipartStream: opts.createBufferStream must be a function');
  }

  return function middleware(req, res, next) {
    req.uploadStreams = [];
    req.uploadListenerPromises = [];
    req.body = req.body ?? {};

    const contentTypeHeader = req.headers['content-type'] || '';
    if (!contentTypeHeader.toLowerCase().startsWith('multipart/')) {
      return next();
    }

    let boundary;
    let topType;
    let topParams;

    try {
      const parsed = parseContentType(contentTypeHeader);
      topType = parsed.type; // e.g. multipart/related
      topParams = parsed.parameters; // boundary, type, start, ...
      boundary = parsed.parameters?.boundary;
    } catch (err) {
      const e = Object.assign(new Error('Invalid Content-Type header'), { cause: err });
      res.status(400).type('text/plain').send(e.message);
      return;
    }

    if (!boundary) {
      res.status(400).type('text/plain').send('Multipart request missing boundary parameter');
      return;
    }

    if (stalledListeners?.isFull()) {
      console.warn('[multipartStream] Too many stalled STOW listeners, the request is refused');
      res.setHeader('Retry-After', String(stalledListeners.retryAfterSeconds));
      // No Connection: close (see the doc comment), so the client gets the 503
      res
        .status(503)
        .type('text/plain')
        .send('Service Unavailable: too many stalled uploads, retry later');
      return;
    }

    // Remove quotes from boundary if present (some clients quote the boundary value)
    let cleanBoundary = boundary.replace(/^["']|["']$/g, '');

    // Dicer expects the boundary value that appears in the Content-Type header parameter.
    // Standard multipart: boundary="abc123", body has "--abc123\r\n", Dicer needs "abc123"
    // Dicer automatically adds "--" when looking for delimiters in the body.
    //
    // However, some clients may include dashes in the boundary parameter itself.
    // If boundary="----abc" and body uses "--${boundary}", the body has "------abc".
    // In this case, Dicer should receive "----abc" and will look for "--" + "----abc" = "------abc".
    //
    // Since we're seeing empty headers (parts not being recognized), there might be a mismatch.
    // Let's try the original boundary first (for backward compatibility), but also prepare
    // a normalized version in case we need to fall back.
    const boundaryCore = cleanBoundary.replace(/^-+/, '');
    const hasLeadingDashes = cleanBoundary !== boundaryCore;

    // Keep the original boundary - Dicer should handle it correctly
    // If the body format matches (i.e., body uses "--${boundary}" where boundary may have dashes),
    // Dicer will find the parts. If not, we'll see empty headers and can investigate further.

    // If you only want to accept STOW-RS:
    // if (topType.toLowerCase() !== "multipart/related") return next();

    req._statusMonitorStartTime = Date.now();
    if (onRequestStart) onRequestStart(req);

    const dicer = new Dicer({ boundary: cleanBoundary });

    let partCount = 0;
    let totalBytes = 0;
    let aborted = false;
    let completedParts = 0; // Track how many parts have completed
    let dicerFinished = false; // Track if Dicer has finished parsing
    let nextCalled = false; // Prevent multiple calls to next()
    let bodyEnded = false; // The body ended without its closing boundary (onBodyError)
    let truncatedPart = 0; // Number of the part that the body error cut, or 0
    let truncatedReason = null; // Abort reason of that part (failureReason C000)
    let waiting = false; // waitForListeners runs once
    let counted = false; // The listener promises go to stalledListeners once
    let stopped = false; // stopOnError stopped the request (stopRequest)

    // Counts the listeners that did not settle yet in the server-wide stalled count
    const countStalled = () => {
      if (counted) return;
      counted = true;
      stalledListeners?.add(req.uploadListenerPromises);
    };

    // Resolved when abort() is called so checkAllPartsComplete's Promise.race settles immediately
    let abortResolve = null;
    const abortWhenCalled = new Promise(resolve => {
      abortResolve = resolve;
    });

    // Marks the part streams as aborted, so the listeners that still parse stop. With
    // incompleteOnly, only the parts whose body did not arrive in full.
    const stopParts = (err, incompleteOnly = false) => {
      for (const entry of req.uploadStreams || []) {
        const stream = entry?.stream;
        if (stream && !(incompleteOnly && stream.isComplete)) {
          try {
            if (typeof stream.setAborted === 'function') {
              stream.setAborted(err);
            } else {
              stream.setComplete?.();
            }
          } catch (e) {
            // ignore
          }
        }
      }
    };

    const abort = err => {
      if (aborted) return;
      aborted = true;
      console.trace('abort', err);
      if (onRequestAbort) onRequestAbort(req, err);

      // Mark all part streams (also those still in checkAllPartsComplete) as aborted
      stopParts(err);
      // The listeners can still hold their writes, and nothing waits for them now
      countStalled();

      // Let checkAllPartsComplete's race settle immediately so it doesn't wait on allSettled
      if (abortResolve) {
        abortResolve();
        abortResolve = null;
      }

      // Stop reading more request data
      try {
        req.unpipe(dicer);
      } catch {}
      try {
        dicer.removeAllListeners();
      } catch {}

      // After next(), completePostController owns the response. A destroy or a close while the
      // client still sends resets the connection, so drop the rest of the body instead.
      if (!res.headersSent && !nextCalled) {
        req.resume?.();
        res
          .status(400)
          .type('text/plain')
          .send(err?.message ?? String(err));
      } else {
        try {
          req.destroy?.(err);
        } catch {}
      }
    };

    /** Stops the request after a listener error (opts.stopOnError, see the doc comment) */
    const stopRequest = reason => {
      if (aborted || stopped || nextCalled) return;
      stopped = true;
      req.uploadStopReason = reason;
      console.warn(`[multipartStream] The upload stops: ${reason?.message ?? reason}`);
      try {
        req.unpipe(dicer);
        req.pause();
      } catch {}
      stopParts(reason, true);
      waitForListeners();
    };

    dicer.on('part', part => {
      if (aborted || stopped) {
        part.resume();
        return;
      }

      partCount += 1;
      const partNumber = partCount;
      if (onPart) onPart(req, partCount);
      console.verbose(`[multipartStream] Part ${partCount} detected`);
      // Dicer can emit a part error before errorHandler is attached; onBodyError handles it
      part.on('error', () => {});

      if (limits?.parts && partCount > limits.parts) {
        // Count the drained part as done, or checkAllPartsComplete never calls next()
        part.on('end', () => {
          completedParts += 1;
          checkAllPartsComplete();
        });
        part.resume();
        return;
      }

      // Dicer's PartStream doesn't expose headers as a property
      // Headers are emitted via 'header' events on the part stream
      // We need to pause the part and wait for headers before processing
      let headers = {};
      let headersCollected = false;
      let partProcessed = false; // Ensure we only process each part once

      // Pause the part stream until we have headers
      part.pause();

      // Function to process the part once we have headers
      const processPart = () => {
        if (aborted || stopped || partProcessed) {
          part.resume();
          return;
        }
        partProcessed = true;

        if (aborted) {
          part.resume();
          return;
        }

        // Continue with processing (part stays paused until continuePartProcessing resumes it after back pressure)
        continuePartProcessing();
      };

      // Listen for header events on the part stream
      part.on('header', header => {
        // Dicer provides headers as an object with lowercase keys and array values
        if (header && typeof header === 'object' && !partProcessed) {
          console.verbose(
            `[multipartStream] Part ${partCount} headers received:`,
            Object.keys(header)
          );
          headers = header;
          headersCollected = true;
          processPart();
        }
      });

      // Also check if headers are available immediately (some versions might)
      if (part.headers && Object.keys(part.headers).length > 0) {
        headers = part.headers;
        headersCollected = true;
        processPart();
        return; // Exit early since we have headers
      }

      // If headers aren't available, try to resume after a short delay
      // This handles cases where headers might come via data events
      // Increased timeout to ensure headers are collected for all parts
      setTimeout(() => {
        if (!headersCollected && !partProcessed) {
          console.warn(`[multipartStream] Part ${partCount} processing without headers (timeout)`);
          processPart();
        }
      }, 100);

      // Function to continue processing the part once headers are available
      // This creates a fresh buffer stream for each part
      const continuePartProcessing = async () => {
        // Await back pressure hook before accepting data (part stays paused)
        if (beforeProcessPart) {
          await beforeProcessPart(req);
        }
        // A part that the stop cut before its listener gets no item
        if (aborted || stopped) {
          part.resume();
          return;
        }
        // Resume the part stream now that we have capacity
        part.resume();

        const getHeader = name => {
          const lowerName = name.toLowerCase();

          // First try direct lookup (Dicer lowercases header names)
          let v = headers[lowerName];

          // If not found, try case-insensitive search through all keys
          if (!v) {
            for (const key of Object.keys(headers)) {
              if (key.toLowerCase() === lowerName) {
                v = headers[key];
                break;
              }
            }
          }

          if (!v) {
            return undefined;
          }

          // Handle array values (Dicer provides arrays)
          if (Array.isArray(v)) {
            return v.join(', ').trim();
          }

          return String(v).trim();
        };

        const rawContentType = getHeader('content-type');
        const contentId = getHeader('content-id');
        const contentLocation = getHeader('content-location');

        console.verbose(
          `[multipartStream] Part ${partCount} headers - content-type: ${rawContentType}, content-location: ${contentLocation}, headers keys: ${Object.keys(headers).join(', ')}`
        );

        // If Content-Type is missing, try to infer from Content-Location
        let inferredContentType = rawContentType;
        if (!inferredContentType && contentLocation) {
          // If Content-Location has .dcm extension, likely DICOM
          if (contentLocation.toLowerCase().endsWith('.dcm')) {
            inferredContentType = 'application/dicom';
          }
        }

        const partContentType = (inferredContentType || 'application/octet-stream')
          .toLowerCase()
          .trim();

        // Accept DICOM parts by content type. Many browsers and upload tools
        // send parts as application/octet-stream rather than application/dicom.
        // In a STOW-RS context, treat octet-stream as DICOM since unknown types
        // are not images, and thus can be considered to be Part 10 files.
        // This implementation only deals with Part 10 at this time.
        const isDicomPart =
          partContentType.startsWith('application/dicom') ||
          partContentType === 'application/octet-stream';

        // Skip non-DICOM parts (e.g. metadata JSON):
        if (!isDicomPart) {
          console.warn(
            `[multipartStream] Part ${partCount} skipped - not DICOM (content-type: ${partContentType})`
          );
          // Set up handler to track when skipped part completes
          const skippedEndHandler = () => {
            completedParts += 1;
            console.verbose(
              `[multipartStream] Skipped part ${partCount} completed. Completed: ${completedParts}/${partCount}`
            );
            part.removeListener('end', skippedEndHandler);
            checkAllPartsComplete();
          };
          part.on('end', skippedEndHandler);
          // Drain the stream so the request can complete cleanly
          part.resume();
          return;
        }

        console.verbose(`[multipartStream] Part ${partCount} processing as DICOM file`);
        const fileId = randomUUID();

        // You won't have Busboy's fieldname/filename concept in STOW-RS,
        // so we build a "fileInfo" from MIME headers.
        const fileInfo = {
          fileId,
          fieldname: contentId || contentLocation || `part-${partCount}`,
          filename: undefined, // STOW-RS doesn't usually provide this
          encoding: undefined, // not meaningful here
          mimeType: partContentType,
          headers: {
            'content-type': getHeader('content-type'),
            'content-id': contentId,
            'content-location': contentLocation,
          },
        };

        // Create buffer stream for this part (required option; e.g. streamPostController passes tracker via req)
        const readBufferStream = createBufferStream(req, fileInfo, headers);

        // Kick off your listener (do NOT await)
        try {
          const p = Promise.resolve(listener(fileInfo, readBufferStream, req));
          // Add error handler to prevent unhandled promise rejections
          // The error will still be caught by Promise.allSettled in completePostController
          p.catch(err => {
            readBufferStream.setComplete();
            if (onStreamError) onStreamError(err, fileInfo);
            // Resume part so it drains and emits 'end' – otherwise a paused part never completes
            // and blocks subsequent parts from being processed (e.g. good file after bad one).
            part.resume();
            const reason = stopOnError?.(err);
            if (reason) stopRequest(reason);
          });
          req.uploadListenerPromises.push(p);
          console.verbose(
            `[multipartStream] Part ${partCount} added to uploadListenerPromises (total: ${req.uploadListenerPromises.length})`
          );
        } catch (err) {
          readBufferStream.setComplete();
          if (onStreamError) onStreamError(err, fileInfo);
          part.resume();
        }

        req.uploadStreams.push({ fileInfo, stream: readBufferStream });
        console.verbose(
          `[multipartStream] Part ${partCount} added to uploadStreams (total: ${req.uploadStreams.length})`
        );

        // Create a closure-scoped variable to track bytes for this specific part
        let partBytes = 0;

        // Set up event handlers for this specific part and buffer stream
        // These handlers are scoped to this part instance only
        const dataHandler = chunk => {
          if (aborted) return;
          // If stream was marked complete (e.g. listener threw), discard further data and skip backpressure.
          // Explicitly resume so the part drains (Dicer needs this to parse the next boundary and emit Part 2+).
          if (readBufferStream.isComplete) {
            part.resume();
            return;
          }

          partBytes += chunk.length;
          totalBytes += chunk.length;
          if (onBytes) onBytes(req, chunk.length, totalBytes);

          if (limits?.fileSize && partBytes > limits.fileSize) {
            const err = Object.assign(new Error('File too large'), { statusCode: 413 });
            if (onStreamError) onStreamError(err, fileInfo);
            readBufferStream.setComplete();
            part.removeListener('data', dataHandler);
            part.resume();
            return;
          }

          if (limits?.totalSize && totalBytes > limits.totalSize) {
            const err = Object.assign(new Error('Request too large'), { statusCode: 413 });
            if (onStreamError) onStreamError(err, fileInfo);
            readBufferStream.setComplete();
            part.removeListener('data', dataHandler);
            part.resume();
            return;
          }

          try {
            // Copy exactly the chunk bytes: dcmjs addBuffer uses the whole underlying ArrayBuffer
            // and ignores byteOffset, and a small Buffer is a view of the shared Node.js pool
            const chunkCopy = chunk.buffer.slice(
              chunk.byteOffset,
              chunk.byteOffset + chunk.byteLength
            );
            readBufferStream.addBuffer(chunkCopy);

            // Backpressure: delegated to stream (shouldPause / waitForBackPressure)
            const resumeWhenReady = () => {
              if (!aborted) part.resume();
            };
            if (readBufferStream.shouldPause?.()) {
              part.pause();
              readBufferStream
                .waitForBackPressure()
                .then(resumeWhenReady)
                .catch(() => resumeWhenReady());
            }
          } catch (err) {
            if (onStreamError) onStreamError(err, fileInfo);
            readBufferStream.setComplete();
            part.removeListener('data', dataHandler);
            part.resume();
            return;
          }
        };

        const endHandler = () => {
          // Clean up event listeners for this part
          part.removeListener('data', dataHandler);
          part.removeListener('end', endHandler);
          try {
            // Mark this part's buffer stream as complete
            console.verbose(' Setting file complete');
            completePart(partNumber, readBufferStream);
            console.verbose(
              `[multipartStream] Part ${partCount} completed. Completed: ${completedParts}/${partCount}`
            );
            checkAllPartsComplete();
          } catch (err) {
            if (onStreamError) onStreamError(err, fileInfo);
            // Don't increment completedParts or check completion on error - abort immediately
            return abort(err);
          }
        };

        const errorHandler = err => {
          console.warn('errorHandler:', err);
          // Clean up event listeners for this part
          part.removeListener('data', dataHandler);
          part.removeListener('end', endHandler);
          part.removeListener('error', errorHandler);
          if (onStreamError) onStreamError(err, fileInfo);
          if (!bodyEnded) {
            abort(err);
            return;
          }
          completePart(partNumber, readBufferStream);
          checkAllPartsComplete();
        };

        part.on('data', dataHandler);
        part.on('end', endHandler);
        part.on('error', errorHandler);
      }; // end of continuePartProcessing
    });

    /**
     * A Dicer error. Only "Unexpected end of multipart data" comes after the request body ended
     * (req.readableEnded): the body ended without its closing boundary, so the parts before the
     * current part (dicer._part) are complete. Then, when a part is complete, those parts
     * continue, the cut part fails with C000 (completePart), and next() reports each instance
     * (SQR-U5). Each other error (a malformed part header) comes while the body still arrives,
     * and the pipe to Dicer stops, so the later parts are lost: the request gets 400 (abort),
     * as does a body with no complete part.
     */
    const onBodyError = err => {
      if (aborted || bodyEnded || nextCalled) return;
      const cut = dicer._part && !dicer._ignoreData ? partCount : 0;
      if (!req.readableEnded || (cut ? partCount - 1 : partCount) === 0) {
        abort(err);
        return;
      }
      bodyEnded = true;
      truncatedPart = cut;
      truncatedReason = Object.assign(new Error(err?.message ?? String(err)), {
        failureReason: 0xc000,
      });
      console.warn(
        `[multipartStream] Request body error after a complete part: ${err?.message ?? err}`
      );
      dicerFinished = true;
      checkAllPartsComplete();
    };

    /**
     * Marks the buffer stream of a part as complete, or as aborted with C000 when the body
     * error cut that part, and counts the part as done.
     */
    const completePart = (partNumber, readBufferStream) => {
      if (bodyEnded && partNumber === truncatedPart) {
        readBufferStream.setAborted?.(truncatedReason);
      } else {
        readBufferStream.setComplete();
      }
      completedParts += 1;
    };

    dicer.on('error', onBodyError);

    // Function to check if all parts have completed and call next() if ready
    // This now waits for listener promises to ensure streams are fully processed
    const checkAllPartsComplete = async () => {
      if (aborted || nextCalled) return;

      // If no parts were detected, proceed immediately when Dicer finishes
      if (dicerFinished && partCount === 0) {
        console.warn(`[multipartStream] Dicer finished with no parts detected`);
        nextCalled = true;
        next();
        return;
      }

      // Only proceed if Dicer has finished parsing AND all parts have completed
      if (dicerFinished && completedParts >= partCount && partCount > 0) {
        await waitForListeners();
      }
    };

    /**
     * Waits for the listeners, and then calls next() (see the doc comment of multipartStream
     * for the timeout). Runs once.
     */
    const waitForListeners = async () => {
      if (aborted || nextCalled || waiting) return;
      waiting = true;
      console.verbose(
        `[multipartStream] All parts completed. Total parts: ${partCount}, Completed: ${completedParts}, uploadStreams: ${req.uploadStreams.length}, uploadListenerPromises: ${req.uploadListenerPromises.length}`
      );

      // Wait for all listener promises to complete before calling next(). See
      // the doc comment of multipartStream for what happens when they do not complete in time.
      if (req.uploadListenerPromises && req.uploadListenerPromises.length > 0) {
        try {
          console.verbose(
            `[multipartStream] Waiting for ${req.uploadListenerPromises.length} listener promise(s) to complete...`
          );
          // While progress is being made, wait for it to complete
          let initialCount = req.streamWritePromiseTracker?.getSettledCount?.() ?? 0;
          while (req.streamWritePromiseTracker?.getUnsettledCount?.() > 0) {
            await req.streamWritePromiseTracker.limitUnsettled(1, LISTENER_WAIT_TIMEOUT_MS);
            const currentSettled = req.streamWritePromiseTracker.getSettledCount();
            if (currentSettled === initialCount) {
              break;
            }
            initialCount = currentSettled;
          }
          const allSettled = Promise.allSettled(req.uploadListenerPromises);
          if (!(await settlesWithin(allSettled, LISTENER_WAIT_TIMEOUT_MS, abortWhenCalled))) {
            if (aborted) return;
            // Past their deadline: a new request is refused while too many such listeners run
            countStalled();
            stopParts(new Error(`STOW listener wait timeout (${LISTENER_WAIT_TIMEOUT_MS} ms)`));
            if (!(await settlesWithin(allSettled, STOPPED_LISTENER_WAIT_MS, abortWhenCalled))) {
              if (aborted || nextCalled) return;
              // A listener can still commit its instance, so the result is unknown
              nextCalled = true;
              const err = new Error('STOW listeners did not complete, the result is unknown');
              console.warn(`[multipartStream] ${err.message}`);
              if (onRequestAbort) onRequestAbort(req, err);
              if (!res.headersSent) {
                res.setHeader('Retry-After', String(RETRY_AFTER_SECONDS));
                res
                  .status(503)
                  .type('text/plain')
                  .send(`Service Unavailable: ${err.message}, retry later`);
              }
              return;
            }
          }
          if (aborted) return;
          console.verbose(`[multipartStream] All listener promises completed`);
        } catch (err) {
          if (aborted) return;
          // Errors in individual promises are handled by completePostController
          console.warn(
            `[multipartStream] Some listener promises had errors (will be handled by completePostController)`
          );
        }
      }

      if (!nextCalled) {
        nextCalled = true;
        const totalTimeMs = Date.now() - (req._statusMonitorStartTime ?? 0);
        if (onRequestEnd) onRequestEnd(req, { partCount, totalBytes, totalTimeMs });
        next();
      }
    };

    // Dicer signals "no more parts" with finish.
    // This means all parts have been detected, but individual part streams may still be active.
    dicer.on('finish', () => {
      if (aborted) return;
      dicerFinished = true;
      console.verbose(
        `[multipartStream] Dicer finished parsing. Total parts: ${partCount}, Completed: ${completedParts}, uploadStreams: ${req.uploadStreams.length}, uploadListenerPromises: ${req.uploadListenerPromises.length}`
      );
      // Check if all parts have already completed (might happen if parts finish before Dicer finishes)
      checkAllPartsComplete();
    });

    // When the client kills the request (e.g. Ctrl+C, disconnect), treat as abort so streams
    // are marked complete/aborted and instanceFromStream's ensureAvailable rejects.
    req.on('aborted', () => {
      console.noQuiet('Request aborted');
      // After a stop, the server closes the connection of the body that it did not read
      if (!aborted && !stopped) abort(new Error('Request aborted by req.aborted'));
    });
    req.on('close', () => {
      console.verbose('client closed connection');
    });
    req.on('error', err => {
      console.noQuiet('Request error:', err);
      // if (!aborted) abort(err);
    });

    // Pipe request directly to Dicer
    req.pipe(dicer);
  };
}
