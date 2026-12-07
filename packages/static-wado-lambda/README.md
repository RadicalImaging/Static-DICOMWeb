# @radicalimaging/static-wado-lambda

The DICOMweb read-through proxy between CloudFront and S3: the platform-neutral core. See the
[specification](../../docs/specs/lambda-proxy.md) and the
[implementation requirements](../../docs/implementation/lambda-proxy.md).

The proxy runs only when the storage has no object for a request (CloudFront origin group
failover). It gets the resource from the upstream DICOMweb service, stores it, and returns it.

The upstream can be any DICOMweb service that meets the requirements below. The default is the
IDC public proxy. The proxy is a read-through cache for fast access to the studies that clients
open. It is not a tool to export a whole archive: for a bulk copy, upload the data to the bucket
with the Static DICOMweb upload tools.

## Layout

| File | Purpose |
|---|---|
| `lib/router.mjs` | `route(path, query)`: the path relative to the DICOMweb root to `{ kind, studyUID, seriesUID, sopUID, frames, variant, tagPath, collection, offset, query }` |
| `lib/handle.mjs` | `handle(Request, context) -> Response`: route, allowlist, handler table, error mapping (`PRX-IMP-25`) |
| `lib/handlers/index.mjs` | The handler table, route kind to handler |
| `lib/context.mjs` | `loadConfig()` and `createContext({ config, store })` |
| `lib/upstream.mjs` | The upstream client (`@dcmjs-org/commands/dicomweb-fetch`), token, and allowlist |
| `lib/stores/s3.mjs`, `lib/stores/directory.mjs` | Object store: `get`, `put`, `exists` |
| `lib/stores/putFile.mjs` | Writes a file of the local layout with the storage-format key, type, and encoding |
| `lib/secrets/awsSecretsManager.mjs`, `lib/secrets/env.mjs` | Secret source: `getToken()` |
| `lib/entries/awsFunctionUrl.mjs` | Lambda function URL entry, with response streaming |
| `lib/edge/mapRequest.mjs` | The edge mapping of a request to the storage key (`PRX-IMP-2`) |
| `lib/edge/cloudfrontFunction.mjs` | `buildCloudFrontFunction(options)`: the CloudFront Function code of the edge mapping |
| `lib/localServer.mjs`, `bin/local.mjs` | A local server: the edge mapping, the directory store, then `handle` |

## Handlers

A handler is `async (route, request, context) => Response`. Add it to the table in
`lib/handlers/index.mjs` under its route kind. A kind with no handler returns 404. `handle`
checks the allowlist for `route.studyUID` before the handler runs. A handler throws the
`DicomWebFetchError` of the upstream unchanged.

`context` holds:

- `config`: the configuration below.
- `store`: the object store. Keys are relative to the DICOMweb root.
- `upstream`: a `DicomWebFetch` (`search`, `retrieveMetadata`, `retrieveFrames`,
  `retrieveInstance`, `retrieveBulkData`), and `isAllowed(studyUID)`.
- `secrets`: the secret source, or undefined.
- `compute`: `encode({ frame, imageInfo, sourceUid, targetUid })`. The default is the
  in-process implementation (`lib/compute/inProcess.mjs`).

The handlers store the files that `create-dicomweb` writes, gzipped, through `putFile`:

| Route kind | Request | Stored file |
|---|---|---|
| `seriesMetadata` | `studies/<s>/series/<x>/metadata` | `studies/<s>/series/<x>/metadata.gz`, and `instances/<sop>/metadata.gz` of each instance |
| `instanceMetadata` | `.../instances/<sop>/metadata` | `studies/<s>/series/<x>/instances/<sop>/metadata.gz` |
| `studyQuery` | `studies/<s>`, `studies?StudyInstanceUID=<s>` | `studies/<s>/index.json.gz` |
| `seriesQuery` | `studies/<s>/series` (no filter) | `studies/<s>/series/index.json.gz`, the series list of the study |
| `seriesQuery` | `studies/<s>/series/<x>`, `[studies/<s>/]series?SeriesInstanceUID=<x>` | `studies/<s>/series/<x>/series-singleton.json.gz` |
| `frames` | `.../instances/<sop>/frames/<n>` | `.../frames/<n>`: multipart, in the syntax of the compression rule |
| `frames` | `.../frames/<n>.<extension>` (a permitted variant) | `.../frames/<n>.<extension>`: single-part, only for the stored syntax |
| `bulkdata` | `.../instances/<sop>/bulkdata/<tagpath>`, or `.../bulkdata/hash/<hash>` for an upstream BulkDataURI with no key form (a query string) | the same key, multipart |
| `part10` | `.../instances/<sop>` | `.../instances/<sop>/index.mht.gz` |
| `thumbnail` | `studies/<s>[/series/<x>[/instances/<sop>]]/thumbnail` | the same key, `image/jpeg`, rendered locally from the stored frames (`PRX-IMP-9`). A study uses the first series, by SeriesNumber, that gives a thumbnail; it skips `NON_IMAGE_MODALITIES` (SEG, SR, DOC, PR, RTSTRUCT, RTPLAN, KO). A series or instance of these modalities, and video, give 404. A whole slide image uses its THUMBNAIL instance (`PRX-IMP-34`) |
| `rendered` | `.../instances/<sop>/rendered`, `.../instances/<sop>/frames/<n>/rendered` | the same key, `image/jpeg`, rendered locally (`PRX-IMP-33` to `PRX-IMP-37`). An instance renders frame 1, or the pyramid image of a whole slide image |
| `thumbnail`, `rendered` | the same paths with `viewport`, `window`, or `quality`; the edge maps them to `<path>/parameters` | not stored: S3 never holds the key, so the parameters always apply |

A frame miss asks the upstream for a form of the final syntax in (0008,3002) of the stored
metadata: JPEG baseline for `.111`, the syntax itself when the upstream sends it
(`upstreamSyntaxes`), else Explicit VR Little Endian. Metadata with no (0008,3002) asks for JPEG
baseline for WSI, else Explicit VR Little Endian. A video-capable instance (a video SOP class,
or a video syntax in (0008,3002)) asks for `transfer-syntax=*`, and skips the rule. After a 406
or 500 it asks with the default `Accept`. The rule (`selectTargetSyntax` of
`@dcmjs-org/commands/pixel`) then reads the syntax of the response: the `transfer-syntax`
parameter, else the requested syntax, else the syntax of the media type (the SOF marker for
`image/jpeg`). The metadata handlers write the
destination syntax of the rule to (0008,3002) when the rule recompresses.

The metadata handlers rewrite the BulkDataURI values to the relative storage form. A stored
object is read with its `Content-Encoding`, and the proxy never writes over it: a stored frame
that is not multipart gives 500. A query with a parameter other than one UID of the table
(the `onlyFilter` rule of the edge mapping; `limit` and `offset` count), and every instance
query, pass through with `Cache-Control: max-age=60` and are not stored. When `allow` is set,
these pass-through queries get 403, because their answer can name studies outside the
allowlist, unless the path names a permitted study (for example
`studies/<s>/series/<x>/instances`). A collection query (`collectionParameter`) that reaches
the proxy gets 404, with no upstream request. When S3 holds an object
at the path of a query (for example `studies` after an upload), S3 answers, the proxy does not
run, and the filters do not apply.

## Configuration

One JSON object in the environment variable `STATIC_WADO_PROXY_CONFIG`:

| Key | Default | Meaning |
|---|---|---|
| `root` | `/dicomweb` | The path of the DICOMweb root, and the S3 key prefix |
| `upstream` | the IDC public proxy | The upstream DICOMweb root |
| `auth` | none | `{ "source": "env", "variable": "<NAME>" }` or `{ "source": "secretsManager", "secretId": "<name or ARN>" }`. The upstream gets `Authorization: Bearer <token>`. The token is static: keep it valid, for example with a scheduled job that writes a new token to the secret |
| `allow` | none (all studies) | `{ "studies": [<uid>], "collections": [<id>] }`. A collection permits the studies of its stored pages `collections/<id>/studies[/<offset>]`. With `allow`, a request for another study, a query with no stored index form, and a series query that names no study, get 403 |
| `bucket` | | The S3 bucket (Lambda entry only) |
| `variants` | none | The permitted single-part frame extensions, for example `["jls"]`. An `Accept` for another variant gets the stored multipart form; a path `frames/<n>.<extension>` with another extension, or with a lossy syntax for lossless stored data, gets 406. The AWS template does not set it (see "Deploy to AWS") |
| `collectionParameter` | none | The query key of a collection query, `studies?<key>=<id>` (edge mapping). Collection pages need the build command, which does not exist yet (`PRX-USR-13`). The AWS template does not set it |
| `upstreamSyntaxes` | the IDC list | The frame syntaxes that the upstream sends, `{ "<uid>": "<media type>" }` |
| `rules` | `DEFAULT_RULES` | The compression rule table, in the shape of `DEFAULT_RULES` of `@dcmjs-org/commands/pixel` |

## Local server

```sh
STATIC_WADO_PROXY_CONFIG='{"allow":{"studies":["1.2.3"]}}' pnpm start -- --dir ./proxy-store --port 5050
```

The server answers `http://localhost:5050/dicomweb/...`. A GET or HEAD of a path that the
store holds comes from the store, as S3 serves it (the query string does not count). Other
requests go to `handle`. The local server applies `variants` and `collectionParameter` to the
edge mapping.

## Deploy to AWS

`deploy/proxy-site.yaml` creates a new S3 bucket and a CloudFront distribution. The bucket is
the primary origin, and the proxy function URL is the failover origin on 403 and 404. The
template also creates the function (`nodejs24.x`, response streaming), the OACs, the edge
function, and a cache policy with the query string in the cache key. Use a region that has
Lambda function URLs; not every region has them.

```sh
pnpm build:lambda   # dist/lambda (bundle + codecs) and dist/proxy-site.yaml (edge code inlined)
aws cloudformation package --region <region> --template-file dist/proxy-site.yaml \
  --s3-bucket <artifact bucket in that region> --output-template-file dist/proxy-site.packaged.yaml
aws cloudformation deploy --region <region> --template-file dist/proxy-site.packaged.yaml \
  --stack-name <name> --capabilities CAPABILITY_IAM \
  [--parameter-overrides AllowStudies=<uid>,<uid> UpstreamSecretArn=<secret ARN> ReservedConcurrency=<n>]
```

Deploy the whole stack for each update: Lambda code, CloudFront Function, and cache policy.
Do not update only the Lambda code. The build inlines `lib/edge/mapRequest.mjs` into the
CloudFront Function, so the edge mapping and the proxy must come from the same build. The
function also answers the CORS preflight. Its `access-control-allow-headers` must name
`Authorization` for a request with a bearer token, because `*` does not cover `Authorization`
under the Fetch standard.

`ReservedConcurrency` (default 20) limits the concurrent runs of the function, so that a burst
of pass-through queries cannot use all of the Lambda concurrency of the account, and limits the
load on the upstream. Set 0 for no limit, for example in an account with the low default
concurrency limit, where a reservation fails.

The template sets no `variants` and no `collectionParameter`: the edge function and the proxy
of an AWS deployment map no single-part variant and no collection query. An `Accept` for a
variant gets the stored multipart form, and a query with a collection key is an ordinary
filtered query. Add these keys to the template only together with the same options of
`buildCloudFrontFunction` in `bin/build-lambda.mjs`, so that the edge and the proxy agree.

`UpstreamSecretArn` is optional. With it, the proxy sends the `SecretString` of the secret as
the bearer token (`auth` with `secretsManager`), and the function role can read that secret.
The role has no `kms:Decrypt`, so the secret must use the AWS managed key.

The output `DicomWebRoot` is the DICOMweb root for a client. The bucket has
`DeletionPolicy: Retain`, so a stack delete keeps the stored data.

The proxy renders thumbnails and the `rendered` resources itself, from the stored frames, with
the WASM codecs of `@dcmjs-org/commands/pixel` (D16). It sends no `rendered` request to the
upstream.

## Upstream requirements, storage, and auditing

### What the upstream must support

| Use | Upstream request | Needed for |
|---|---|---|
| Metadata | WADO-RS `studies/<s>/series/<x>[/instances/<sop>]/metadata` | every resource; the frame and thumbnail handlers read the stored metadata |
| Queries | QIDO-RS `studies`, `series`, `instances`, with `StudyInstanceUID` and `SeriesInstanceUID` | exact-UID indexes, pass-through queries, study thumbnails |
| Frames | WADO-RS `frames/<n>` with `multipart/related; type=...; transfer-syntax=...`, and a fallback with the default `Accept` after a 406 or 500 | frames, the source of the compression rule, and the source of thumbnails and rendered resources. List the syntaxes that the upstream sends in `upstreamSyntaxes` |
| Bulkdata | the BulkDataURI values of the upstream metadata | non-pixel bulkdata |
| Part 10 | WADO-RS instance with `transfer-syntax=*` | Part 10 retrieve |
| Auth | none, or `Authorization: Bearer <token>` | `auth` in the configuration. A 401 reads the token again and repeats the request one time. The proxy does no OAuth refresh: for a short-lived token (the Google Healthcare store, about one hour), a scheduled job must write a new token to the secret |

The proxy sends the bearer token only to the origin of the `upstream` URL. An absolute
BulkDataURI on another host gets no token.

### What the operator must check

- **Terms of the upstream.** The proxy stores what clients request, permanently. Check that the
  terms of the upstream permit a cache. The IDC public proxy permits a cache, and refuses
  requests after its daily quota (about 15 GB). The proxy passes a 429 or 5xx to the client with
  `max-age=10` and stores nothing.
- **Data in the bucket.** Stored data is final: there is no expiry and no invalidation. Delete a
  study prefix (`dicomweb/studies/<uid>/`) by hand to get a fresh copy. The bucket has the S3
  default encryption (SSE-S3) and `DeletionPolicy: Retain`. For identifiable data, add the
  encryption, retention, and bucket policies that your rules require.
- **Who can read.** The distribution has no viewer authentication. Any client with the URL can
  read the stored data, and can cause the proxy to fetch and store a study. Set `AllowStudies`
  (or `allow`) to limit the studies that the proxy fetches. For data that is not public, put
  viewer authentication in front of the distribution (for example a CloudFront signed URL or
  signed cookie, or an authorizing edge function).
- **Auditing.** The template keeps the Lambda logs for 30 days (`/aws/lambda/<function>`). The
  logs hold each upstream 429 with the request key, each encode failure, and each proxy failure.
  The template enables no access log. For an audit trail of who read what, enable the CloudFront
  standard logs, the S3 server access logs or CloudTrail data events on the bucket, and set
  their retention.
