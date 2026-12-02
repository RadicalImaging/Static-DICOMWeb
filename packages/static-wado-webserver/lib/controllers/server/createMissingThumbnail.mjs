import { handleHomeRelative, Tags } from '@radicalimaging/static-wado-util';
import {
  THUMBNAIL_OPTIONS,
  hasRenderParameters,
  instanceImage,
  isImage,
  isPaletteColor,
  renderFrame,
  renderOptions,
  seriesImage,
  studySeriesOrder,
} from '@radicalimaging/static-wado-util/render/index.mjs';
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

/**
 * The instance and frames to render (PRX-IMP-34, PRX-IMP-36), from the stored series metadata:
 * the requested frame, frame 1 of an instance, or the middle frame of the middle instance of a
 * series. A whole slide image uses the image of its pyramid. Video and the non-image modalities
 * give undefined.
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
  if (!instance || !isImage(instance)) {
    return undefined;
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
 * A series that fails is skipped, as in the proxy (PRX-IMP-9).
 */
async function renderRequest(baseDir, params, options) {
  const reader = new FileDicomWebReader(baseDir);
  let failure = new Error('No such image');
  for (const seriesUID of await candidateSeries(reader, params)) {
    try {
      const chosen = await chooseImage(reader, { ...params, seriesUID });
      if (chosen) {
        return await renderChosen(baseDir, { ...params, seriesUID }, chosen, options);
      }
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
}

/**
 * The rendered image of the chosen frames. PALETTE COLOR uses the cs3d render of
 * `create-dicomweb thumbnail`, which applies the palette (256 x 256, no parameters).
 */
async function renderChosen(baseDir, { studyUID, seriesUID }, chosen, options) {
  const frames = [];
  for (const number of chosen.frames) {
    const pixelData = await readPixelData(baseDir, studyUID, seriesUID, chosen.metadata, number);
    frames.push({
      body: new Uint8Array(pixelData.binaryData),
      transferSyntaxUid: pixelData.transferSyntaxUid,
    });
  }
  if (isPaletteColor(chosen.metadata)) {
    const [{ body, transferSyntaxUid }] = frames;
    return { body: await cs3dRender(body, chosen.metadata, transferSyntaxUid), contentType: JPEG };
  }
  return renderFrame({ frames, metadata: chosen.metadata, ...options });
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
 * Makes a missing thumbnail or rendered resource (PRX-USR-4, PRX-USR-21) with the render rules
 * that the proxy uses (`@radicalimaging/static-wado-util/render`). An upload deletes the
 * thumbnails, and also the series and study files that the render reads (SQR-D5). Thus, with
 * builds on demand, this first builds those files in the build job manager: the series level
 * for an instance, and the study level for a series. A build error gives 503 or 500
 * (handleBuildError), as for a query.
 * - A request with no render parameter (`viewport`, `window`, `quality`) is stored at its path
 *   (PRX-IMP-37). The next handler (thumbnailMap) serves a thumbnail; a rendered resource is
 *   sent. The directory `rendered/` of an older layout goes to the next route.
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
    const query = new URLSearchParams(req.query ?? {});
    const withParameters = hasRenderParameters(query);
    const stat = fs.statSync(fullPath, { throwIfNoEntry: false });
    if (stat?.isDirectory()) {
      next('route');
      return;
    }
    if (stat && !withParameters) {
      if (isRendered) {
        res.setHeader('content-type', JPEG);
        res.sendFile(path.resolve(fullPath));
        return;
      }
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
        res.status(404).json({ error: e?.message || 'Thumbnail not available' });
      }
      return;
    }
    const body = Buffer.from(image.body);
    const stored =
      image.contentType === JPEG && !withParameters && (await writeAtomic(fullPath, body));
    if (stored && !isRendered) {
      next();
      return;
    }
    res.setHeader('content-type', image.contentType);
    res.send(body);
  };
}
