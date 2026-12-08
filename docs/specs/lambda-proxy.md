# Specification: Lambda DICOMweb proxy between CloudFront and S3

Status: draft. The requirement sections wait for confirmation as a set. The proxy of Release 1
is in `packages/static-wado-lambda`. The pull request #162 (branch `feat/lambda-proxy-core`)
adds that package. Not implemented yet: the attach to an existing deployment (`PRX-USR-19`),
the collection query (`PRX-USR-13`), and the collection build command (`PRX-USR-17`).

## Scope

A Lambda function sits between CloudFront and the S3 buckets of a Static-DICOMweb
deployment. S3 content is the default. On a miss, the Lambda function gets the data from an
upstream DICOMweb service (default: the IDC public proxy), transforms the data, and stores the
result in S3. The Lambda function is optional: a deployment without it behaves as a static
deployment.

The main purpose is the performance of metadata and thumbnails. A typical miss fetches the
metadata and one image frame for a thumbnail. Clients can be configured to fetch the other
images directly from the upstream. Bulk transfers use a personal access token and an S3
upload, outside of the Lambda function.

The work also replaces the CDK deployment of `packages/s3-deploy` with plain CloudFormation
templates, for all deployments, and removes DocumentDB.

Releases (see D1-D3 in the section "Decisions"):

- **Release 1 (proxy only).** The proxy, and a deployment of the proxy onto an existing
  deployment. Release 1 does not redeploy the buckets, the client site, or the upload site.
  The existing CDK stack stays the owner of those resources.
- **Release 2 (deployment).** The CloudFormation templates for all components, the CDK and
  DocumentDB removal, and the stack conversion (`PRX-USR-10`, `-11`, `-12`, `PRX-IMP-13`,
  `-14`, `-19`, `-20`, `-21`).
- An Azure deployment can be necessary within 6 months. Code that touches a cloud service goes
  through an interface, with an AWS implementation only (`PRX-IMP-28`). No Azure code now.

This specification holds the user requirements (prefix `PRX-USR`). Change a user requirement
only when it describes the behaviour wrongly, or when the intended user-facing behaviour
changes. An implementation that is inconvenient is never a reason to change a user
requirement.

The implementation requirements (prefix `PRX-IMP`) and the facts of the existing code are in
[`docs/implementation/lambda-proxy.md`](../implementation/lambda-proxy.md). The decisions
below refer to them by identifier.

## § User requirements

Draft. Not yet confirmed as a set.

Retrieval:

- **PRX-USR-1** A client reads the resources of a study through the CloudFront URL. A resource
  is the answer to one DICOMweb request: a metadata document, a frame, a bulk data item, an
  instance, a thumbnail, or a query answer. When S3 holds the resource, the proxy function
  does not run.
- **PRX-USR-2** The client gets a resource through the same CloudFront URL whether S3 holds it
  or not. The client does nothing different on a miss, and cannot tell whether the response
  came from S3 or from the upstream DICOMweb service through the proxy. (Which responses have
  the same bytes: `PRX-USR-14`.)
- **PRX-USR-22** The proxy and the Static-DICOMweb web server answer a metadata document and a
  query answer with the same media type, `application/dicom+json`. In both, the `Content-Type`
  of an error response matches its body, so that a client that reads the body of an error does
  not fail. The client must accept `Content-Encoding: gzip`.
- **PRX-USR-3** The metadata that the client gets has BulkDataURI values that resolve through
  the CloudFront URL, not through the upstream, to the same bulk data as the upstream URI. This
  also applies to a BulkDataURI with a query string, and to a BulkDataURI that is not a valid
  URI. When the upstream cannot give the bulk data of a URI, the request returns an error.
  (Interaction with direct upstream frame access: Q31.)
- **PRX-USR-4** A client can get a thumbnail for a study, series, or instance, also when S3
  holds no data for that study yet. The thumbnail is the resource `thumbnail` below the study,
  series, or instance path, and is a JPEG image for a viewport of 256 x 256 pixels. A study
  thumbnail is the thumbnail of the first series that can give one (D12). The study thumbnail
  skips a series with no image to show, and a series that the deployment cannot render. A
  server-side error (a storage error, or an upstream error other than a client error, or a
  "too many requests" error) ends the request with a server error, and the deployment tries
  no later series. Known exception, until a later change removes it: the Static-DICOMweb web
  server tries the later series, and gives the server error only when no series gives a
  thumbnail. Other exceptions: the deployment creates no thumbnail for video, and none for a
  study that has only video series and series of a non-image modality (SEG, SR, DOC, PR,
  RTSTRUCT, RTPLAN, KO). A thumbnail
  request for a series or an instance of a non-image modality returns 404. For that request the
  proxy sends no upstream request, other than for metadata that S3 does not hold yet. The
  deployment renders the thumbnail itself, so the upstream needs no `rendered` resource (D16).
  The thumbnail shows the representative image of `PRX-USR-21`.
- **PRX-USR-21** A client gets a rendered image of any image frame, and a representative image
  of any image instance, series, or study. The proxy and the Static-DICOMweb web server choose
  the same frame, give the same stored image, and apply the same parameters, so a static archive
  and the proxy behave the same way (D16, which changes D14). When a frame needs a render, the
  two servers can give a different image. Both servers use the render of Cornerstone3D, but
  the size reduction and the whole slide image can differ (see the known exceptions).
  - The resource of a frame is `frames/<n>/rendered` below the instance path. The resource of
    an instance is `rendered` below the instance path, and shows the representative image of
    the instance. The thumbnail of `PRX-USR-4` shows the representative image of an instance or
    a series.
  - The answer is a JPEG image, with two exceptions. When the Accept header of the request
    names `image/jxl`, the answer can be the stored JPEG XL image. When the deployment holds a
    PNG image that `mkdicomweb --rendered` made, the answer is that PNG image. The media type
    of the answer is always the type of the image.
  - For the resource of an instance, the Static-DICOMweb web server keeps its earlier answer
    when the first media type of the Accept header, or of the `accept` parameter, is
    `application/pdf` or `video/mp4`: the stored PDF or video of the instance, not a rendered
    image. A PDF or a video type that is not first in the list does not change the answer.
  - The request can have the PS3.18 parameters `viewport` (width and height, and an optional
    source region `sx,sy,sw,sh`), `window` (center and width), and `quality`. The answer applies
    the parameters, also when the deployment holds the image of the request with no parameters
    (a change to D14). A malformed parameter gives 400.
  - With a source region, the answer shows only that region of the image, fitted into the
    viewport. A part of the region outside the image is black. For a whole slide image, the
    region is in the pixels of the image that the answer shows (the overview image or the
    level), not in the pixels of the requested instance.
  - The image fits into the viewport. A thumbnail fits into 256 x 256 pixels.
  - The representative image of a multi-frame instance is its first frame. The deployment does
    not refuse a multi-frame instance.
  - The representative image of a series or a study never shows a video, an image of a
    non-image modality, or a LABEL or OVERVIEW image.
  - The representative image of a whole slide image shows the whole slide, not one tile of it.
  - The exceptions of `PRX-USR-4` apply: video and the non-image modalities give 404. A frame
    number of 0, or over the number of frames, gives 404. A frame that the deployment holds the
    metadata of, but not the pixel data of (a partial copy of a static archive), gives 404.
  - Known exceptions, until a later change removes them:
    - A viewport smaller than 32 x 32 pixels gives 400, from the proxy and from the web server.
      The image keeps each side at 32 pixels or more, so it can be larger than a small viewport
      in one direction. An image with a side under 32 pixels can give an error.
    - A source region with a side under 32 pixels, with more than 16 M pixels, with a negative
      offset, with a negative side (a flip), or with a fraction gives 400.
    - A whole slide image with no small overview image, and with a large smallest level, shows
      one tile of that level. The web server shows one tile also for a small smallest level.
    - A PALETTE COLOR image shows in colour only when the deployment can get the palette data:
      from the metadata, or in the proxy also from the bulkdata of the upstream. Else the render
      fails.
    - The proxy and the web server do not apply a window of one frame of an enhanced
      multi-frame image, or the SIGMOID VOI LUT function. A `window` has no effect on a colour
      image.
    - The proxy and the web server do not apply pixel padding. An image with padding and with no
      window can show low contrast.
    - In the web server, a new overview image of a whole slide image does not replace the stored
      rendered images of the other images of the same slide.
- **PRX-USR-5** A client can ask for a frame as single-part or multipart data, and in a
  compressed transfer syntax. The deployment gives only the variants that its configuration
  permits. The default configuration gives the stored multipart form only. A request with an
  Accept header for a variant that the configuration does not permit gets the stored multipart
  form, with status 200. The Static-DICOMweb web server gives the same answer. (The client
  reads the transfer syntax from the response: section "Assumptions".) (D13) When the
  configuration permits a lossy variant, a request for that variant of lossless data gets
  406. Lossy data is data in a lossy transfer syntax, data that the deployment recompressed
  from a lossy syntax, or data with LossyImageCompression "01" (Q20).
- **PRX-USR-6** A query with an exact UID at study or series level returns the stored index
  file of that UID, the whole file. A query for the series of one study
  (`studies/<uid>/series`) with no filter returns the stored series list of that study, the
  whole list. When S3 has no index file or series list, the proxy gets it from the upstream
  and stores it, also when an allowlist is set and permits the study (D10). A study query with
  no parameter (`studies`) returns the stored study list when S3 holds it, the whole list.
  These queries have no stored index form:
  - an exact-UID query at instance level;
  - a query with a list of UIDs, or with another parameter (a filter, `limit`, or `offset`);
  - a study query with no parameter when S3 holds no study list.

  A collection query (`PRX-USR-13`) is not in this group. A query with no stored index form goes
  to the upstream, its answer has a cache time of 60 s, and the proxy does not store the answer
  (D8). When an allowlist is set, a query with no stored index form returns 403 (`PRX-USR-9`),
  except when the path of the query names a study that the allowlist permits (for example
  `studies/<uid>/series/<uid>/instances`). That query goes to the upstream (D10). Exception:
  when S3 holds a file at the path of the query (the URL without the query string), S3 returns
  that file, and the deployment does not apply the filters of the query. For example, after an upload of the study list
  `studies`, a query `studies?PatientName=A*` returns the whole stored study list (D14).
  A query with a stored index form that has no match returns 200 with an empty list. The series
  list of a study that does not exist (`studies/<uid>/series`) returns 404. The deployment
  stores nothing for these answers, and each answer has a cache time of 60 s, so that a study
  that the upstream gets later shows within a minute. The deployment gives the same answers
  when the upstream has no such study or series. The path forms `studies/<uid>` and
  `studies/<uid>/series/<uid>` give the answer of the query for that UID (D15). A query that
  goes to the upstream also returns 200 with an empty list when the upstream reports no match
  with 204 No Content. The Static-DICOMweb web server gives 200 with an empty list for
  `studies?StudyInstanceUID=<uid>` and `studies/<uid>/series?SeriesInstanceUID=<uid>` with one
  UID that it does not store, and 404 for `studies/<uid>/series`, when it builds the summary
  files on demand (D15).
- **PRX-USR-7** A request for one frame that S3 does not hold makes at most 3 upstream
  requests, or 4 for a variant that the deployment does not store. The number does not depend
  on the size of the series. A repeat of a request after an upstream auth refusal (401) does
  not count.
- **PRX-USR-13** (Not implemented yet.) A study query by IDC collection returns the stored
  study list of that IDC collection, in pages of 1000 studies. A collection query returns 404
  when the operator has not built the stored study list of that collection (`PRX-USR-17`),
  including when the collection ID is not an IDC collection. The proxy does not query the
  upstream for a collection query. The other details wait for the collection build command of
  `PRX-USR-17`. The proposal is:
  - A page starts at an offset that is a multiple of 1000. A query with another offset returns
    400.
  - A query for a page after the last page returns 404.
  - The order of the studies is by StudyInstanceUID.
  - Each entry is the QIDO-RS study record of the study.
  - A query for a collection that is not in the allowlist returns 403.
- **PRX-USR-14** Every successful response for a stored resource has the same bytes for every
  client that requests the same URL with an Accept header that maps to the same canonical form
  (Q8). The bytes are the bytes before `Content-Encoding`. This also applies to the first
  request. A stored resource is metadata, a single frame, bulk data, a thumbnail, an
  exact-UID index, or the series list of a study (`PRX-USR-6`). These responses are not in scope:
  - a response for a request for several frames;
  - the answer of a query with no stored index form;
  - an error response;
  - a variant that the deployment does not store.
- **PRX-USR-15** The metadata has no `AvailableTransferSyntaxUID` when the upstream gives no
  transfer syntax for the instance (D6). When the metadata has an
  `AvailableTransferSyntaxUID`, the value is a suggestion: a stored frame can have a different
  transfer syntax. The other pixel attributes of the metadata (for example
  PlanarConfiguration) describe each stored frame. One known exception: when the deployment
  cannot compress a native colour frame with PlanarConfiguration 1, the stored frame keeps
  PlanarConfiguration 1. (The related assumption about the client is in the section
  "Assumptions".)
- **PRX-USR-20** A request for a resource of an instance that does not exist in an existing
  series returns 404. The resource can be the instance, its metadata, a frame, bulk data, or a
  thumbnail. The proxy can detect an unknown instance only when the upstream reports the
  instance as missing, or answers with a server error and no retry time. Otherwise the client
  gets the status of the upstream.

Storage:

- **PRX-USR-8** The deployment stores image frames in the transfer syntax that a fixed,
  configured compression rule selects (rule: settled Q17). The default rule adds no loss: it
  keeps data that is already compressed, and changes JPEG baseline data only with a
  reversible repack (Q17). Exceptions: when the encode of a
  frame fails, the deployment stores the original frame in its own transfer syntax (Q16); and
  the rule does not apply to video (`PRX-USR-16`).
- **PRX-USR-16** The deployment stores the pixel data of a video-capable instance unchanged,
  as the upstream sends it: no re-encode of a video, and no compression of its frames. The
  metadata of the instance gets the same changes as other metadata. An instance is
  video-capable when it has a video SOP class, or a video transfer syntax.
- **PRX-USR-9** An operator can restrict population to configured studies or IDC collections.
  When the operator sets this allowlist, the proxy gets no data of other studies from the
  upstream: a request for a resource of another study that S3 does not hold, and a query with
  no stored index form (`PRX-USR-6`) whose path names no permitted study, return 403. Data that S3 already holds stays readable
  (`PRX-USR-1`). No client can store data through the proxy (no STOW-RS).
- **PRX-USR-17** An operator can build the stored study list of an IDC collection with a CLI
  command. One run per IDC release is sufficient: this is the expected frequency, not a limit.

Deployment:

- **PRX-USR-19** (Release 1, not implemented yet) An operator adds the proxy to an existing
  deployment with one command, and removes it with one command. The command does not create,
  replace, or delete the buckets, the client site, or the upload site. It changes the
  CloudFront distribution to add the proxy. The add and the removal both keep the CloudFront
  URL and the stored data. A later deploy of the existing CDK stack removes the proxy. The
  operator then runs the add command again.
- **PRX-USR-10** (Release 2) An operator deploys every Static-DICOMweb deployment (with or without the
  proxy) from CloudFormation templates, with no CDK.
- **PRX-USR-11** (Release 2) The deployment honours the configuration key names of
  `static-wado.json5` that the CDK deployment reads: `deployments` (with `name` and `oldName`),
  `s3Env` (with `account` and `region`), `rootGroup`, `clientGroup`, and `uploadGroup` (each
  with `Bucket` and `useExistingBucket`), `clientDir`, `domainName`, and `siteSubDomain`. The
  DocumentDB key `indexGroup` is not in this list (`PRX-USR-12`). The configuration keys of the
  proxy of Release 1 are new, and are in the implementation specification.
- **PRX-USR-12** (Release 2) An operator can convert an existing CDK-deployed stack to the new templates,
  and keeps the buckets, the data, and the CloudFront URL. The conversion deletes a DocumentDB
  cluster of the old stack.
- **PRX-USR-18** The default upstream is the IDC public proxy, with no auth. An operator can
  configure the Google Healthcare store of IDC (or another upstream) with a static bearer
  token. The operator keeps the token valid, for example with a scheduled job that writes a
  new token to the secret. When the upstream refuses the token (401), the proxy reads the token
  again and sends the request one more time. The proxy does no OAuth refresh in Release 1. A
  Google Healthcare access token expires after about one hour. Without such a job, each miss
  fails after that time, and the data that S3 holds stays readable.

## Assumptions

An assumption is an obligation on a client. A test of the deployment cannot show that an
assumption fails, so an assumption is not a user requirement.

- A client decodes each frame by the transfer syntax of the response (the multipart
  `Content-Type`), not by `AvailableTransferSyntaxUID` in the metadata (Q16, `PRX-USR-15`).

## Decisions

Each line gives the result of one settled design question (Q1-Q35), or of one decision after
the design questions (D1-D16). The requirement sections hold the current text. A later item
can change an earlier item, and the line then says so.

- **Q1 - Upstream scope.** The deployment has one upstream, which the configuration sets.
  The upstream auth is pluggable (`PRX-IMP-3`).
- **Q2 - Insertion.** CloudFront uses an origin group. S3 is the primary origin. A Lambda
  function URL with response streaming is the failover origin on 403 and 404 (`PRX-IMP-1`).
- **Q3 - Population.** The proxy tees frames and bulkdata, and handles metadata
  synchronously. The proxy does no series-level derived work. The proxy compresses each frame
  when the frame arrives, and stores only the frames that arrive.
- **Q4 - Granularity.** The proxy fetches only the requested resource. The viewer limits its
  concurrent requests, so this fetch pattern fits the viewer. The choice keeps the latency of
  one retrieve low, and the proxy does not fetch a full series asynchronously (`PRX-IMP-5`).
- **Q5 - Who can write.** Population is open read-through, with a configured allowlist of
  studies and collections. No client can store data (no STOW-RS). D2 removed the upstream rate
  limit of this answer.
- **Q6 - Queries.** An exact-UID query at the study, series, or instance level returns the
  whole stored index file of that UID, as Static-DICOMweb does now (`PRX-USR-6`).
- **Q7 - Compression.** The deployment can use any compression for stored instances, as a
  fixed, configured rule selects. Q17 gives the rule.
- **Q8 - Transforms on retrieval.** A CloudFront Function maps the Accept header to a
  canonical name. The deployment stores or transforms only some variants (Q20). The Lambda
  function is optional.
- **Q9 - Runtime.** The proxy is a Node.js Lambda function in a new package, with no CDK
  construct.
- **Q10 - Deployment method.** All deployments use plain CloudFormation templates, the
  existing parameter names, and OAC. An operator converts an existing stack with the method
  of Q21.
- **Q11 - Scope of the deployment rewrite.** The templates replace all of the CDK code of
  `s3-deploy`, because the CDK code no longer works reliably. D1 moved this work to Release 2.
- **Q12 - Transcoder.** dcmjs-commands does the transcode. dcmjs-commands gets a library API
  for the transcode where necessary.
- **Q13 - BulkDataURI key form.** The proxy writes keys with the `fileToKey` rules. The
  metadata rewrite emits BulkDataURI values without `.mht.gz` (`PRX-IMP-10`, `PRX-IMP-11`).
- **Q14 - Packaging.** The deployment has two functions: a zip function for metadata, frames,
  and multipart transforms, and a container image for thumbnails and compression
  (`PRX-IMP-4`).
- **Q15 - First request for a frame that the rule compresses.** The proxy fetches the
  original, compresses it, stores it, and answers from memory in the form of the Accept
  header. The proxy tees a frame only when the rule leaves the frame unchanged (`PRX-IMP-15`).
- **Q16 - Transfer syntax in the stored metadata.** A client uses the transfer syntax of the
  response, not `AvailableTransferSyntaxUID`. On an encode failure, the proxy stores the
  original frame with its own transfer syntax, and logs the failure. Q30 and Q32 changed the
  inputs of the rule: the rule also reads the transfer syntax of the frame response
  (`PRX-IMP-16`, `PRX-USR-15`).
- **Q17 - Compression rule details.** The default rule is the table `DEFAULT_RULES` of
  dcmjs-commands (`selectTargetSyntax` of `@dcmjs-org/commands/pixel`, 0.1.1). The rule uses
  first-match order, with the specific rows first:
  1. video stays unchanged;
  2. WSI with JPEG baseline (`.50`) input to JPEG XL JPEG Recompression
     (`1.2.840.10008.1.2.4.111`);
  3. uncompressed segmentation to Deflated Image Frame Compression (`1.2.840.10008.1.2.8.1`);
  4. colour with JPEG baseline input (or `.111` input) to `.111`;
  5. uncompressed colour to JPEG XL lossless (`.110`);
  6. other compressed data stays unchanged (big endian counts as compressed);
  7. uncompressed grayscale to JPEG-LS lossless (`1.2.840.10008.1.2.4.80`).

  A frame with Bits Allocated over 16, or with no Bits Allocated, stays unchanged. A frame
  stays unchanged also when the target cannot hold it exactly (for example 1-bit data, a bit
  depth over the limit of the target, or YBR_FULL). The default adds no generation of loss:
  the `.50` to `.111` step is a reversible repack. The deployment configuration can replace
  the table. (The review of #162 changed this answer: the earlier text sent colour data to
  `.110` from all lossless input and to JPEG XL `.112` from other lossy input.)
- **Q18 - Collection storage.** A query parameter selects an IDC collection. The deployment
  stores the study list of a collection at `collections/<id>/studies[/<offset>]`, in pages of
  1000 studies. The collection list is also the allowlist for population.
- **Q19 - Queries that the stored indexes do not answer.** For an exact-UID query with no
  stored index, the proxy does the upstream QIDO query, writes the index file, and returns it.
  Other queries go to the upstream with a short TTL (for example 60 s) and the query string in
  the cache key. The proxy does not store them in S3.
- **Q20 - Permitted variants.** The deployment stores the rule transfer syntax as multipart
  (default), and the single-part raw codestream of the same transfer syntax on request. The
  proxy computes the original upstream transfer syntax, and does not store it. Lossy variants
  of lossless data are not permitted, unless the configuration adds them. Without the Lambda
  function, the CloudFront Function maps only to stored variants, and maps other requests to
  the default form. The deployment configuration holds the list. D13 changed the answer for a
  variant that is not permitted.
- **Q21 - Conversion of an existing CDK stack.** The conversion uses a resource import: retain
  the resources, delete the old stack, import the resources into the new stack, and switch to
  OAC. `--dry-run` prints each step (`PRX-IMP-20`).
- **Q22 - Configuration and package layout.** The deploy script reads `static-wado.json5` with
  the existing key names. `s3-deploy` keeps `S3Ops` and drops the CDK packages. The proxy is a
  new package, and the `S3Ops` key rules move to a shared module (`PRX-IMP-21`).
- **Q23 - Resources to carry over.** The templates keep all resources of the CDK stacks except
  DocumentDB. The conversion deletes the DocumentDB cluster (`PRX-IMP-19`).
- **Q24 - Changes to dcmjs-commands.** dcmjs-commands gets three changes: a subpath export
  (for example `@dcmjs-org/commands/pixel`) of the per-frame codec API, the header helpers, and
  the transfer syntax table; JPEG-LS lossless (`.80`) and HTJ2K lossless (`.201`) in the
  target table, with tests; and the compression rule as a pure function
  `selectTargetSyntax(metadata, rules)` with a default table. D2 removed the
  `dcmjs transcode --to auto` option.
- **Q25 - Writer and metadata rewrite.** The proxy uses small functions of this repository:
  the BulkDataURI rewrite (the `SeriesSummary.updateLocation` logic), the multipart wrap
  (`MultipartStreamWriter`), and the `S3Ops` key rules. The proxy uses dcmjs-commands only for
  the codec and the rule. An alignment of the two Static-DICOMweb writers is a separate task.
- **Q26 - Upstream client.** dcmjs-commands gets a small `fetch`-based client, with
  configurable headers, streaming bodies, and a per-request `transfer-syntax` parameter. The
  proxy, the collection build command, `dicomwebjs download`, and the bulk transfer use the
  client. dicomweb-client should also change to `fetch`, because browsers and Node.js both
  have `fetch`
  ([dcmjs-org/dicomweb-client#141](https://github.com/dcmjs-org/dicomweb-client/issues/141)).
- **Q27 - Video.** The proxy detects video by SOP class and by video transfer syntax. The
  proxy keeps the upstream video data unchanged, for a video stream and for decoded frames:
  no re-encode. The Lambda functions have no `ffmpeg`, and the deployment makes no thumbnail
  for video now. A stored video is one object, and the per-frame rule does not apply.
- **Q28 - Collection query.** A CLI command builds the collection pages offline: it reads
  `idc-index`, queries the upstream by StudyInstanceUID, and writes the pages. The CloudFront
  Function maps the collection query to the stored keys, and a miss returns 404. The
  parameter name comes from configuration (`PRX-IMP-17`).
- **Q29 - Default upstream.** The IDC public proxy is the default, and the Google Healthcare
  store is an option. The 15 GB daily quota is small for a population cache, but a typical
  miss fetches only the metadata and one image frame for a thumbnail. Clients can fetch the
  other images directly from the upstream. Bulk transfers use a personal access token and an
  S3 upload.
- **Q30 - Missing incoming transfer syntax.** The rule assumes Explicit VR Little Endian for
  images and JPEG baseline (`.50`) for WSI studies. The metadata rewrite does not write
  `AvailableTransferSyntaxUID` when the upstream does not give it. The proxy does not fetch an
  extra frame.
- **Q31 - BulkDataURI and direct frame access.** The metadata rewrite always makes BulkDataURI
  values relative, so that they resolve through CloudFront. A client that fetches frames from
  the upstream sets its frame root in its own configuration. The proxy also serves frames. A
  BulkDataURI with no key form gets the hashed key of D7. (The review of #161 added the hashed
  key.)
- **Q32 - What the proxy asks the upstream for.** The proxy asks for no fixed transfer syntax
  for images. The rule decides per frame from the transfer syntax of the response. Frame
  requests prefer `multipart/related; type="image/*"`, then
  `multipart/related; type="application/octet-stream"`, with no `transfer-syntax=*`. Part 10
  requests use `multipart/related; type="application/dicom"; transfer-syntax=*`. The
  assumptions of Q30 apply only when no response gives a transfer syntax (`PRX-IMP-24`).
- **Q33 - Upstream errors and the quota.** The proxy passes the upstream status to the client,
  and stores nothing on an error. An unknown instance returns 404 (`PRX-USR-20`). CloudFront
  keeps a 404 for 5 minutes, and a 429 or 5xx for 10 seconds. The proxy passes the
  `Retry-After` header through, and logs each 429 with the request key. S3 holds no negative
  marker, and the proxy has no global stop flag (`PRX-IMP-25`).
- **Q34 - Change of upstream data.** Stored data is final, and the deployment does no
  invalidation. The IDC collections do not change per study now, so the deployment needs no
  `refresh` command now. An operator can delete a study prefix in S3 by hand (`PRX-IMP-26`).
- **Q35 - Granularity of stored metadata.** One upstream series metadata response writes the
  series metadata and every instance metadata file. The writes run in parallel, with a limit
  (`PRX-IMP-27`).
- **D1 - Releases.** Release 1 is the proxy only, and deploys the proxy onto an existing
  deployment. The replacement of the CDK moves to Release 2.
- **D2 - Removed work.** No requirement needs three items, so the design removes them: the
  upstream rate limit setting (this changes `PRX-USR-9`), `dcmjs transcode --to auto`, and the
  fix of the `dicomwebjs dump` defect. The defect is a separate issue. The upstream 429
  handling of `PRX-IMP-25` limits the load in place of a rate limit setting.
- **D3 - Cloud interfaces.** Code that touches a cloud service goes through an interface,
  because an Azure deployment can be necessary within 6 months (`PRX-IMP-28`).
- **D4 - dcmjs 1.0 beta.** The change of Static-DICOMweb to the dcmjs 1.0 beta merges before
  the proxy work completes. The proxy uses dcmjs only through `@dcmjs-org/commands`, so the
  proxy work does not wait for that change. (#159 merged the change.)
- **D5 - Frame request (changes Q32).** The stored instance metadata holds the final form of
  the frames in (0008,3002) (D6). The proxy reads that metadata for every frame miss, because
  the transform also needs it (for example the bit depth). The proxy requests the form that
  gives the final form:
  1. JPEG baseline (`.50`) for JPEG XL JPEG Recompression (`.111`).
  2. Explicit VR Little Endian for a final form that the upstream does not send.
  3. The final form itself for a final form that the upstream sends.

  Metadata with no transfer syntax gives the Q30 assumption: JPEG baseline for WSI, else
  Explicit VR Little Endian. After a 406 or 500, the proxy uses the Q32 order. The IDC check
  of 2026-11-05 showed that the Q32 order gives JPEG Lossless for every frame.
- **D6 - Transfer syntax in the stored metadata.** (0002,0010) counts as a transfer syntax
  from the upstream. The proxy never stores group 0002 elements, because DICOMweb metadata
  must not hold them. When the upstream gives a transfer syntax, in (0008,3002) or in
  (0002,0010), the proxy writes AvailableTransferSyntaxUID (0008,3002): the destination
  transfer syntax when the proxy will recompress the frames, else the stored transfer syntax.
  When the upstream gives none, the proxy does not write it (Q30, `PRX-USR-15`).
- **D7 - Key of proxied bulkdata.** Proxied non-pixel bulkdata uses the instance key
  `instances/<sop>/bulkdata/<tagpath>`, from the upstream tag path, and no content hash. A
  BulkDataURI with no key form (a query string, no `/studies/` path, or not a valid URI) uses
  the key `instances/<sop>/bulkdata/hash/<hash>` of the instance that holds the URI. The hash
  is of the whole URI, not of the content, so the proxy can make the key before the fetch
  (`PRX-USR-3`, `PRX-IMP-11`). (The review of #161 added the hashed key.)
- **D8 - Exact-UID instance query (changes Q6).** The instance level passes through to the upstream, and the
  proxy does not store it. `create-dicomweb` writes no index file for one instance.
- **D9 - One zip function (changes Q14).** The deployment has one zip function. The function
  compresses frames in process, with the WASM codecs of dcmjs-commands. The function gets a
  thumbnail from the `rendered` resource of the upstream, so it needs no `canvas`, `jsdom`, or
  `cs3d`. A container image becomes necessary only for an upstream with no `rendered`
  resource (`PRX-IMP-4`, `PRX-IMP-9`).
- **D10 - Queries with an allowlist (changes `PRX-USR-6`, `PRX-USR-9`).** The allowlist also
  applies to queries. The answer of a query with no stored index form (`PRX-USR-6`) can name
  studies outside the allowlist. So, when an allowlist is set, the proxy returns 403 for such a
  query when its path names no permitted study, and sends no upstream request. Without an allowlist, the query passes through as
  before. An exact-UID study or series query of a permitted study has a stored index form, so
  the proxy still gets and stores its index file. The series list of a permitted study
  (`studies/<s>/series` with no filter) also has a stored index form, the file
  `studies/<s>/series/index.json.gz` that `create-dicomweb` writes. A viewer reads that list
  before it opens a study, and the list names only series of one study. Every other query whose
  path names a permitted study (for example `studies/<s>/series/<x>/instances`, or
  `studies/<s>/series?Modality=CT`) goes to the upstream with no stored form, because its
  answer cannot name another study. (The reviews of #162 added the series list and the
  queries below a permitted study.)
- **D11 - Purpose and the terms of the upstream (adds to Q29).** The proxy is a general
  read-through cache for any DICOMweb upstream, not only IDC. Its purpose is faster access to the
  studies that clients open, for example a demonstration. It is not a tool to export an archive.
  A bulk copy uses the upload mechanisms of Static DICOMweb; the stored layout already serves
  such data, but the upload script for this deployment does not exist yet. The IDC proxy policy
  does not prohibit a cache, also a permanent cache. IDC refuses requests after the daily quota,
  and `PRX-IMP-25` handles that refusal. The operator checks the terms of any other upstream.
- **D12 - Study thumbnail.** A study thumbnail is the thumbnail of the first series, by
  SeriesNumber, that can give one. Series of a non-image modality (SEG, SR, DOC, PR, RTSTRUCT,
  RTPLAN, KO) are not tried (`PRX-USR-4`, `PRX-IMP-9`).
- **D13 - Variant that is not permitted (changes Q20, `PRX-USR-5`).** The default
  configuration permits no variant, so the deployment gives the stored multipart form only. A
  request with an Accept header for a variant that is not permitted gets the default form, with
  or without the Lambda function. The Static-DICOMweb web server gives the same answer. Strict
  DICOMweb behaviour (406) would refuse a request that gets a usable multipart answer now. The
  proxy returns 406 only for a request form that is not a DICOMweb form (`PRX-IMP-31`).
- **D14 - A filtered query when S3 holds a file at its path (changes `PRX-USR-6`).** S3 is the
  primary origin, and S3 does not read the query string. When S3 holds a file at the path of a
  query, S3 returns that file, and the proxy does not run. The deployment keeps this
  behaviour, because the static DICOMweb proxy of `dicomwebserver` behaves the same way. A
  client that needs the filter must not expect it from a path that S3 holds.
- **D15 - A query with no match (changes `PRX-USR-6`).** Before this decision, an exact-UID
  study or series query, or the series list of a study, with no match returned 404 for 5
  minutes. A client reads a 404 of a query as a failure. The current PS3.18 (2026e) gives two
  rules:
  - Search, Table 10.6.3-1, row 200: "This status code is also to be used to indicate a
    successful search that yields zero results, in which case the payload includes an empty
    list of results." The table has no 204 row. An earlier edition named 204, and the upstream
    (the IDC public proxy) still returns 204.
  - Table 8.5-1, row 404: "The origin server did not find a representation for the Target
    Resource". The target resource of `studies/<uid>/series` includes the study, so 404 fits
    when the study does not exist. This part is a reading of §8.5, not a quoted rule.

  Thus a query with no match returns 200 with an empty list, and the series list of a study
  that does not exist returns 404. Both answers have a cache time of 60 seconds, not 5 minutes,
  so that a study that arrives later shows. For a query with a stored index form, the
  deployment treats an upstream 204, an empty list, and an upstream 404 the same way, because
  any DICOMweb upstream can be set (D11). A query with no stored index form goes to the
  upstream: an upstream 204 gives 200 with an empty list, and the deployment sends an upstream
  404 on to the client as an upstream error (`PRX-IMP-25`).

  Known limits of the deployment:
  - The edge gives `studies?StudyInstanceUID=<uid>` and `studies/<uid>` one CloudFront and S3
    key, and also `studies/<s>/series?SeriesInstanceUID=<x>` and `studies/<s>/series/<x>`
    (`PRX-IMP-2`). One key has one answer, so the two forms cannot get different answers. Thus
    the proxy also returns 200 with an empty list for the path forms `studies/<uid>` and
    `studies/<s>/series/<x>` with no match, and not the 404 of a target resource that does not
    exist.
  - The series query by SeriesInstanceUID does not check that the study exists. A series query
    on a study that does not exist returns 200 with an empty list, in the proxy and in the web
    server.

  The web server returned 404 with a text body for these queries. The web server now gives the
  same status codes, so that a static archive and the proxy give the same answer. Limits of the
  web server:
  - It returns 200 with an empty list only when a build on demand looked for the data. With
    `createIndexOnDemand: false` or `hashStudyUidPath`, data can exist with no summary file, so
    a query with no summary file still gets 404.
  - With a `proxyAe` configuration, the server does not send a study query to the remote AE,
    so it cannot know that the study query has no match. It keeps 404 for the study query,
    because the data can exist at the remote AE.
  - With a `proxyAe` configuration, the server sends a series query and a series list request
    with no local data to the remote AE. The server asks the remote AE for the series of the
    study, asks the remote AE to send these series to the server, and answers 200 with the
    series that the remote AE found. The answer lists all series of the study, also for a
    series query by SeriesInstanceUID. When the remote AE is not reachable, the answer is 200
    with an empty list.
  - The path forms `studies/<uid>` and `studies/<uid>/series/<uid>` get 404. The proxy gives
    200 with an empty list for these forms, because of the shared key.
  - A query with a list of UIDs (`1.2,1.3`, or a repeated key) gets 404. The proxy sends such
    a query to the upstream, and gives the answer of the upstream.
  - A study or a series that the server stores, but that has no readable data, gets 404 and
    not an empty list, because the data exists.
- **D16 - Local render (changes D9, `PRX-USR-4`).** The proxy renders thumbnails and the
  `rendered` resources itself, from the stored or fetched frames. It does not use the
  `rendered` resource of the upstream: the upstream test of 2026-12-02 showed that the proxy had
  no `rendered` route (404 for every modality), and that the upstream answers 400 for the
  `rendered` resource of a multi-frame instance. The Static-DICOMweb web server uses the same
  frame choice, the stored-image rule, and the parameters, so that a static archive and the
  proxy answer the same way (`PRX-USR-21`). When a frame needs a render, the web server keeps
  the `cs3d` canvas render (decision of 2026-12-03). Neither render applies pixel padding. The proxy uses the canvas-free CPU render of Cornerstone3D, with
  the same image creation as the web server, so that its image stays close to the image of the
  viewer. The zip function keeps D9: no `canvas`, no container image (`PRX-IMP-38`). D16 changes D14 for the `rendered`
  and `thumbnail` resources: a request with a render parameter never gets the held file,
  because the CloudFront Function sends it to the proxy (`PRX-IMP-37`).
