import {
  selectTargetSyntax,
  photometricAfter,
  resolveOutputSyntax,
  updatePixelHeader,
} from '@dcmjs-org/commands/pixel';
import {
  rewriteBulkDataUris,
  splitSeriesMetadata,
} from '@radicalimaging/static-wado-util/storageFormat/index.mjs';
import { errorResponse } from '../handle.mjs';
import { storedJson } from '../stores/decodedBody.mjs';
import { storeJson } from './storeJson.mjs';

/**
 * Removes the group 0002 (file meta) elements, which DICOMweb metadata must not hold, and
 * writes AvailableTransferSyntaxUID (0008,3002) when the upstream gives a transfer syntax
 * (PRX-IMP-16, D6): the destination of the compression rule when the rule recompresses, else
 * the upstream syntax. The upstream (0008,3002) wins over (0002,0010). When the rule
 * recompresses, PhotometricInterpretation and PlanarConfiguration get the values of the
 * stored frames (`updatePixelHeader`).
 * @param {Object[]} metadata
 * @param {Object[]} [rules] - The rule table of the configuration; default `DEFAULT_RULES`
 */
export const withoutFileMeta = (metadata, rules) =>
  metadata.map(instance => {
    const transferSyntax = instance['00083002']?.Value?.[0] ?? instance['00020010']?.Value?.[0];
    const result = Object.fromEntries(
      Object.entries(instance).filter(([tag]) => !tag.startsWith('0002'))
    );
    if (transferSyntax) {
      const { target } = selectTargetSyntax(result, {
        incomingTransferSyntax: transferSyntax,
        rules,
      });
      result['00083002'] = { vr: 'UI', Value: [target ?? transferSyntax] };
      if (target) {
        const output = resolveOutputSyntax(target);
        updatePixelHeader({
          meta: {},
          dict: result,
          sourceUid: transferSyntax,
          target: output,
          photometric: photometricAfter({
            photometric: result['00280004']?.Value?.[0],
            sourceUid: transferSyntax,
            target: output,
          }),
        });
      }
    }
    return result;
  });

/**
 * Series metadata miss (PRX-IMP-6, PRX-IMP-27): gets the series metadata from the upstream,
 * rewrites the BulkDataURI values (PRX-USR-3), and stores the series metadata and the
 * metadata of each instance, in the files that `create-dicomweb` writes:
 * `studies/<s>/series/<x>/metadata.gz` and `.../instances/<sop>/metadata.gz`.
 * Returns the series metadata. An empty upstream answer is 404.
 */
export async function seriesMetadata({ studyUID, seriesUID }, request, context) {
  const metadata = withoutFileMeta(
    await context.upstream.retrieveMetadata(studyUID, seriesUID),
    context.config.rules
  );
  if (!metadata.length) {
    return errorResponse({ status: 404 });
  }
  const dir = `studies/${studyUID}/series/${seriesUID}`;
  return storeJson(context.store, [
    [`${dir}/metadata.gz`, rewriteBulkDataUris(metadata, 'series')],
    ...splitSeriesMetadata(metadata).map(instance => [
      `${dir}/instances/${instance.sopInstanceUID}/metadata.gz`,
      instance.metadata,
    ]),
  ]);
}

/**
 * Stores the metadata of one instance, as `instanceMetadata` does.
 * @returns {Promise<{response: Response, upstream?: Object}>} The response, and the upstream
 *   instance before the rewrite, which holds the header of the upstream frames
 */
export async function storeInstanceMetadata({ studyUID, seriesUID, sopUID }, context) {
  const upstream = await context.upstream.retrieveMetadata(studyUID, seriesUID, sopUID);
  const metadata = withoutFileMeta(upstream, context.config.rules);
  if (!metadata.length) {
    return { response: errorResponse({ status: 404 }) };
  }
  const response = await storeJson(context.store, [
    [
      `studies/${studyUID}/series/${seriesUID}/instances/${sopUID}/metadata.gz`,
      rewriteBulkDataUris(metadata, 'instance'),
    ],
  ]);
  return { response, upstream: upstream[0] };
}

/**
 * True when the series of `route` has no instance `sopUID` (PRX-IMP-25), from the stored series
 * metadata, else from the series metadata handler, which stores it. False when the proxy holds
 * the instance metadata, or cannot read the series metadata.
 */
export async function isUnknownInstance(route, context) {
  const { studyUID, seriesUID, sopUID } = route;
  const dir = `studies/${studyUID}/series/${seriesUID}`;
  try {
    if (await context.store.get(`${dir}/instances/${sopUID}/metadata`)) {
      return false;
    }
    const series =
      (await context.store.get(`${dir}/metadata`)) ?? (await seriesMetadata(route, null, context));
    if (series.status === 404) {
      return true;
    }
    return !(await storedJson(series)).some(i => i['00080018']?.Value?.[0] === sopUID);
  } catch {
    return false;
  }
}

/**
 * Instance metadata miss: the same as `seriesMetadata` for one instance, stored in
 * `studies/<s>/series/<x>/instances/<sop>/metadata.gz`.
 */
export async function instanceMetadata(route, request, context) {
  return (await storeInstanceMetadata(route, context)).response;
}
