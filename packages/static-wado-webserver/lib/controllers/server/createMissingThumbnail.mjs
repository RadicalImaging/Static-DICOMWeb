import { handleHomeRelative, Tags } from '@radicalimaging/static-wado-util';
import {
  RenderError,
  THUMBNAIL_OPTIONS,
  fitSize,
  hasRenderParameters,
  instanceImage,
  isImage,
  renderOptions,
  seriesImage,
  storedImage,
  studySeriesOrder,
} from '@radicalimaging/static-wado-util/render/index.mjs';
import { findRenderedFile } from '@radicalimaging/static-wado-util/renderedFile.mjs';
import { FileDicomWebReader, cs3dRender, readPixelData } from '@radicalimaging/create-dicomweb';
import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import { getBuildJobManager } from '../../util/buildJobManager.mjs';
import {
  ensureSeriesLevel,
  ensureStudyLevel,
  handleBuildError,
} from './indexOnDemandController.mjs';

const JPEG = 'image/jpeg';
const JXL = 'image/jxl';
/** The cs3d JPEG quality (0 to 1) with no `quality` parameter, as `create-dicomweb thumbnail` */
const CS3D_QUALITY = 0.6;

/**
 * The instance and frames to render (PRX-IMP-34, PRX-IMP-36), from the stored series metadata:
 * the requested frame, frame 1 of an instance, or the middle frame of the middle instance of a
 * series. A whole slide image uses the image of its pyramid. An unknown instance or frame, and a
 * series with no image, give undefined; an instance that is not an image (video, a non-image
 * modality) gives null.
 */
async function chooseImage(reader, { studyUID, seriesUID, instanceUID, frame }) {
  const series = await reader.readJsonFile(reader.getSeriesPath(studyUID, seriesUID), 'metadata');
  if (!series?.length) {
    return undefined;
  }
  if (!instanceUID) {
    return seriesImage(series);
  }
  const instance = series.find(item => Tags.getValue(item, Tags.SOPInstanceUID) === instanceUID);
  if (!instance) {
    return undefined;
  }
  if (!isImage(instance)) {
    return null;
  }
  if (!frame) {
    return instanceImage(instance, series);
  }
  const count = Number(Tags.getValue(instance, Tags.NumberOfFrames)) || 1;
  const number = Number(frame);
  return number >= 1 && number <= count ? { metadata: instance, frames: [number] } : undefined;
}

/**
 * The series to try, in order: the series of the request, or for a study the series of the
 * study index by SeriesNumber (D12), with no series of a non-image modality.
 */
async function candidateSeries(reader, { studyUID, seriesUID }) {
  if (seriesUID) {
    return [seriesUID];
  }
  const list = await reader.readJsonFile(
    reader.getStudyPath(studyUID, { path: 'series' }),
    'index.json'
  );
  return studySeriesOrder(list ?? []).map(item => Tags.getValue(item, Tags.SeriesInstanceUID));
}

/**
 * The rendered image of the request: the first series that gives one, for a study thumbnail.
 * A series that fails is skipped (PRX-IMP-9). When no series gives an image, the error of the
 * first series that failed with an error other than a RenderError is thrown (500), else a
 * RenderError (404). An instance that is not an image gives undefined.
 */
async function renderRequest(baseDir, params, options) {
  const reader = new FileDicomWebReader(baseDir);
  let failure = new RenderError('No such image');
  for (const seriesUID of await candidateSeries(reader, params)) {
    try {
      const chosen = await chooseImage(reader, { ...params, seriesUID });
      if (chosen === null) {
        return undefined;
      }
      if (chosen) {
        return await renderChosen(baseDir, { ...params, seriesUID }, chosen, options);
      }
    } catch (error) {
      if (failure.name === 'RenderError') {
        failure = error;
      }
    }
  }
  throw failure;
}

/**
 * The rendered image of the chosen frame: the stored image of rule a (PRX-IMP-33), else the
 * cs3d render of `create-dicomweb thumbnail` (PRX-IMP-35), which applies the modality and VOI
 * LUTs and PALETTE COLOR, but not pixel padding. The `window` parameter replaces the windows and
 * the VOI LUT sequence of the metadata.
 * shortcut: a whole slide level of several tiles renders its frame 1 (PRX-IMP-34); compose the
 * tiles when cs3d can render a total pixel matrix.
 */
async function renderChosen(baseDir, { studyUID, seriesUID }, chosen, options) {
  const { metadata } = chosen;
  // A frame file that is not local (a partial deployment) gives 404, as in the proxy
  const pixelData = await readPixelData(
    baseDir,
    studyUID,
    seriesUID,
    metadata,
    chosen.frames[0]
  ).catch(error => {
    const missing = error?.code === 'ENOENT' || /^Failed to read bulk data/.test(error?.message);
    throw missing ? new RenderError(error) : error;
  });
  const frames = [
    {
      body: new Uint8Array(pixelData.binaryData),
      transferSyntaxUid: pixelData.transferSyntaxUid,
    },
  ];
  // A transcode failure is a render failure, as in renderFrame of the proxy
  const stored = await storedImage({ frames, metadata, ...options }).catch(error => {
    throw new RenderError(error);
  });
  if (stored) {
    return stored;
  }
  const { viewport, window, quality } = options;
  // A source region (PRX-IMP-35) is fitted, not the whole frame
  const area = viewport?.displayedArea;
  const size = fitSize(
    area ? area.brhc.x - area.tlhc.x + 1 : Tags.getValue(metadata, Tags.Columns),
    area ? area.brhc.y - area.tlhc.y + 1 : Tags.getValue(metadata, Tags.Rows),
    viewport
  );
  const windowed = window && {
    ...metadata,
    '00281050': { vr: 'DS', Value: [window.center] },
    '00281051': { vr: 'DS', Value: [window.width] },
    '00283010': undefined,
  };
  const body = await cs3dRender(frames[0].body, windowed || metadata, frames[0].transferSyntaxUid, {
    width: size.columns,
    height: size.rows,
    quality: quality ? quality / 100 : CS3D_QUALITY,
    displayedArea: area,
  });
  return { body, contentType: JPEG };
}

/**
 * Writes a file through a temporary file and a rename, so that a reader never sees a part (as
 * the directory store of the proxy). A failure deletes the temporary file, and logs.
 * @returns {Promise<boolean>} true when the file is written
 */
async function writeAtomic(file, body) {
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(temp, body);
    await fs.promises.rename(temp, file);
    return true;
  } catch (error) {
    console.warn('Could not store', file, error?.message || error);
    await fs.promises.rm(temp, { force: true });
    return false;
  }
}

/**
 * Makes a missing thumbnail or rendered resource (PRX-USR-4, PRX-USR-21): the frame choice and
 * rule a of the proxy (`@radicalimaging/static-wado-util/render`), and the cs3d render. An upload deletes the
 * thumbnails, and also the series and study files that the render reads (SQR-D5). Thus, with
 * builds on demand, this first builds those files in the build job manager: the series level
 * for an instance, and the study level for a series. A build error gives 503 or 500
 * (handleBuildError), as for a query.
 * - A request with no render parameter (`viewport`, `window`, `quality`) is stored at its path
 *   (PRX-IMP-37), a rendered resource as `rendered.jpg`. The next handler (thumbnailMap) serves
 *   a thumbnail; a rendered resource is sent from the file of `findRenderedFile`, with the type
 *   of its extension or signature. The directory `rendered/` of an older layout goes to the
 *   next route.
 * - A request with render parameters is rendered and sent, also when a file is stored, and is
 *   not stored. A malformed parameter gives 400.
 * @param {Object} options - Server params (dir, createIndexOnDemand, studyIndex, and the job limits)
 */
export default function createMissingThumbnail(options) {
  const { dir } = options;
  const baseDir = handleHomeRelative(dir);
  const createOnDemand = options.createIndexOnDemand !== false;

  return async (req, res, next) => {
    const fullPath = `${baseDir}${req.staticWadoPath}`;
    const isRendered = req.staticWadoPath.endsWith('/rendered');
    // The raw query: Express joins a repeated key, and the proxy reads its first value
    const query = new URL(req.originalUrl ?? '', 'http://localhost').searchParams;
    const withParameters = hasRenderParameters(query);
    const stat = fs.statSync(fullPath, { throwIfNoEntry: false });
    // An instance with a PDF or a video as the first media type is for renderedMap
    // (rendered/index.pdf, index.mp4); the accept parameter wins over the header
    const instanceRendered = isRendered && !req.params.frame;
    const accept = (isRendered && (query.get('accept') ?? req.header('accept'))) || '';
    const document = instanceRendered && /^\s*(application\/pdf|video\/mp4)/i.test(accept);
    if (stat?.isDirectory() || document) {
      next('route');
      return;
    }
    // A rendered file has the extension of its type, or is an older file with no extension.
    // A JPEG XL file goes only to a request that accepts image/jxl; else it is rendered.
    const renderedFile = isRendered && findRenderedFile(fullPath);
    const sendable = renderedFile?.contentType !== JXL || /image\/jxl/i.test(accept);
    if (renderedFile && sendable && !withParameters) {
      res.setHeader('content-type', renderedFile.contentType);
      res.sendFile(path.resolve(renderedFile.file));
      return;
    }
    if (stat && !isRendered && !withParameters) {
      next();
      return;
    }
    const parameters = renderOptions(query);
    if (!parameters) {
      res.status(400).json({ error: 'Malformed viewport, window, or quality' });
      return;
    }

    const { studyUID, seriesUID, instanceUID } = req.params;
    if (createOnDemand) {
      try {
        const jobOptions = { jobs: getBuildJobManager(options), studyIndex: options.studyIndex };
        if (instanceUID && seriesUID) {
          await ensureSeriesLevel(baseDir, studyUID, seriesUID, jobOptions);
        } else {
          await ensureStudyLevel(baseDir, studyUID, jobOptions);
        }
      } catch (err) {
        handleBuildError(err, res, next, 'thumbnail: failed to build the summary files');
        return;
      }
    }

    let image;
    try {
      image = await renderRequest(baseDir, req.params, {
        ...parameters,
        ...(isRendered
          ? { accept: req.header('accept') }
          : { viewport: parameters.viewport ?? THUMBNAIL_OPTIONS.viewport, accept: JPEG }),
      });
    } catch (e) {
      console.warn('Thumbnail generation failed:', e?.message || e);
      if (!res.headersSent) {
        const status = e?.name === 'RenderError' ? 404 : 500;
        res.status(status).json({ error: e?.message || 'Thumbnail not available' });
      }
      return;
    }
    if (!image) {
      if (instanceRendered) {
        next('route');
      } else {
        res.status(404).json({ error: 'Not an image' });
      }
      return;
    }
    const body = Buffer.from(image.body);
    const stored =
      image.contentType === JPEG &&
      !withParameters &&
      (await writeAtomic(isRendered ? `${fullPath}.jpg` : fullPath, body));
    if (stored && !isRendered) {
      next();
      return;
    }
    res.setHeader('content-type', image.contentType);
    res.send(body);
  };
}
