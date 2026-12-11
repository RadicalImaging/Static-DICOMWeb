# Static DICOMweb aka `static-wado`

The Static DICOMweb project is a project to create a web-centric PACS system optimized for DICOMweb.  
The project was started out of some scripts that converted binary DICOM files into static wado (DICOMweb) files, but has been extended to cover additinal areas.

The goals of the project are to:

1. Optimize serving of DICOMweb files needed for OHIF viewing
   - Serve required DICOMweb files straight from disk
   - Compress data files on disk to minimize storage
2. Support fully distributed, eventually consistent data model
   - Incoming data can be distributed amongst any number of nodes
   - Serving of data can be done by distributing the storage of data, with or without replication
   - Network fault tolerance is supported by updating study data once network recovers
3. Deploy to a variety of cloud providers
   - AWS is currently the only one supported
   - Local current-machine provider is also done
4. Demonstrate enhanced metadata structures
   - Easier to parse/understand than DICOMweb metadata
   - Smaller than DICOMweb metadata, sometimes as small as 1/100th of the size
   - Faster to parse/display first image

See [Design](./packages/static-wado-creator/docs/design.md) for more details on the general design of Static DICOMweb.

See [File Structure](./file-structure.md) for more details on the file structure used for static-dicomweb.

# General Installation

There are two ways to install Static DICOMweb. First, the command line tools are available published in npm. This is easiest if you are just running locally. The second option is to install from source code, locally.
A third option is to run the tools and deployment in a docker container.

## Prerequisite
The command line tools run on [bun](https://www.npmjs.com/package/bun), so install it for either the pre-built version or a source build:
```bash
npm install -g bun
```

A source build also needs Node.js 22.13 or later and [pnpm](https://pnpm.io) 12, which manages the workspace:
```bash
npm install -g pnpm@12
```

## NPM Install

To install the command line tools, you need to have a current version of node and npm installed, then run:

```bash
npm install -g @radicalimaging/static-wado-creator
npm install -g @radicalimaging/static-wado-webserver
npm install -g @radicalimaging/static-wado-scp
```

## Source Install

You can install locally using git, pnpm and bun:

```bash
git clone https://github.com/RadicalImaging/Static-DICOMWeb.git static-wado
cd static-wado
pnpm install
pnpm run build
pnpm run link:exec
```

The build runs packages one at a time (`--workspace-concurrency=1`). For a faster build, use `pnpm run build:parallel`.

## Docker Usage

Released images are on Docker Hub as `braveheartsoftware/static-dicomweb`, with an `X.Y.Z` tag and `latest`.
From 1.7.7, the images are multi-arch (linux/amd64 and linux/arm64); earlier images are linux/amd64 only.
Releases after 1.7.7 are also on GHCR as `ghcr.io/radicalimaging/static-dicomweb`.

An npm release does not publish an image. A maintainer publishes the image of a release tag with the `Publish Docker images` workflow (Actions > Run workflow).
A reviewer of the `docker-hub` environment must approve each push to Docker Hub; the reviewer can be the maintainer who started the run. GHCR has no such approval: any workflow of this repository with `packages: write` can write to the GHCR image.

A local build gets the tag `static-dicomweb:dev` (`static-dicomweb:dev-arm64` for arm64), never the Docker Hub name, so that a local build cannot replace a release by accident.
`pnpm run docker:build:arm` builds a linux/arm64 image. On an amd64 host, that build needs QEMU emulation, which Docker Desktop includes, and it is slow.

There are scripts in the root package to create a new docker deployment and to run it, with port 25080 linked to the DICOMweb endpoint. The image has no DIMSE SCP (`dicomwebscp`). To create/start this, run:

```bash
pnpm run docker:build
pnpm run docker:run
```

This will drop you into a bash shell and you can run mkdicomweb create or other
commands such as dicomwebserver to convert dicom data.  The /dicom directory
will have been mounted from `/a/dicom` as an available mount point.

You can then run the dicom websererver using:

```bash
pnpm run docker:dicomwebserver
```

Another option is to use the [dcm4che](https://sourceforge.net/projects/dcm4che/files/dcm4che3/5.33.1/) stowrs command, like this:

```bash
stowrs --url http://localhost:25080/dicomweb/studies DICM_FILES
curl http://localhost:25080/dicomweb/studies
```

You can also run a docker build directly for various purpose. There are some general options that you might
want to know first:

### Persistent Data Sharing

There are a number of shared directories and files used to configure various settings, added as bind mounts.

```

// Bind mount for DICOMweb directory
--mount type=bind,source=/dicomweb,target=/dicomweb

// Bind mount for DICOM input files
--mount type=bind,source=/dicom,target=/dicom

// Bind mount for AWS credentials
--mount type=bind,source=/users/userName/.aws,target=/root/.aws,readonly

// Bind mount for persistent storage of AWS configuration
--mount type=bind,source=/dicomweb,target=/dicomweb

```

```bash
// Deploy the default build image
docker run  --mount type=bind,source=/dicomweb,target=/dicomweb -p 25080:5000 -d braveheartsoftware/static-dicomweb:latest
```

That will result in an instance running on port 25080 for dicomweb.

## Deployment to AWS

There are deployment scripts in src/s3-deploy which will create an S3 bucket for DICOMweb and optionally for OHIF as well.

### DICOMweb proxy on AWS Lambda

[`packages/static-wado-lambda`](./packages/static-wado-lambda/README.md) is a read-through
DICOMweb proxy for a CloudFront and S3 deployment. CloudFront serves the stored Static DICOMweb
files from S3. When S3 has no file for a request, a Lambda function gets the data from an
upstream DICOMweb service (default: the IDC public proxy), stores it in S3, and returns it. The
proxy stores metadata, query results, frames (compressed by a configured rule), bulkdata, Part 10
instances, and thumbnails. The next request for the same resource comes from S3.

The [package README](./packages/static-wado-lambda/README.md) explains the configuration, the
[local server](./packages/static-wado-lambda/README.md#local-server), and the
[deployment to AWS](./packages/static-wado-lambda/README.md#deploy-to-aws) with CloudFormation,
and the [requirements for the upstream, the storage, and auditing](./packages/static-wado-lambda/README.md#upstream-requirements-storage-and-auditing).
The upstream can be any DICOMweb service that meets those requirements.
The [specification](./docs/specs/lambda-proxy.md) gives the user requirements.

# Using Static DICOMweb

- [Convert DICOM Part 10 to/from DICOMweb](./packages/static-wado-creator/README.md)
- [Deploy Static DICOMweb to AWS](./packages/s3-deploy/README.md)
- [Deploy OHIF Viewer Accessible Static DICOMweb](./packages/s3-deploy/README.md#deploy-ohif)
- [Proxy an upstream DICOMweb service through AWS Lambda into S3](./packages/static-wado-lambda/README.md)
- [Storing Files to/from Cloud Server](./packages/static-wado-deploy/README.md)
- [Run local DICOMweb webserver](./packages/static-wado-webserver/README.md)
- [Run local SCP Server](./packages/static-wado-scp/README.md)
- [Serve off Nginx HTTP Server](./docs/nginx.md)
- ~~[Proxy DICOMweb to DICOM DIMSE](./packages/static-wado-webserver/dimse-proxy.md)~~
- ~~[Proxy Static DICOMweb to DICOMweb](./packages/static-wado-webserver/dicomweb-proxy.md)~~

# Alternate Renditions and Volume Stores

`createdicomweb` has two secondary operations that act on an **already created** DICOMweb tree,
addressed by study UID rather than by source directory:

- `alternates` writes additional renditions of the pixel data beside the existing `frames/`,
  and a lossless Zarr volume store under `volumes/` for off-axis (MPR) and 3D display;
- `transcode` rewrites the primary `frames/` themselves from uncompressed to JPEG-LS lossless.

Neither one touches the `create` operation, and `alternates` never writes or deletes `frames/`,
so the primary rendition stays byte identical whatever it generates. Both are single threaded,
idempotent and resumable: `alternates` skips output that already exists and is not older than
its source frames unless `--force` is passed, and `transcode` skips instances that are already
JPEG-LS, so a run interrupted part way through a study completes rather than repeating itself. A
crash in the middle of a swap of `frames/` is repaired by the next `transcode` run, and a crash in
the middle of a swap of `volumes/` by the next `alternates --zarr` run.

- What the user can do and determine: [Specification: frame renditions and transcode](docs/specs/alternate-renditions.md).
- The encoder settings, the reduction and the transcode steps:
  [Implementation: frame renditions and transcode](docs/implementation/alternate-renditions.md).

## Generating alternate renditions

```bash
createdicomweb alternates <studyUID>   [--dicomdir <path>]            # default ~/dicomweb
  [--series-uid <seriesUID>]     # default: every series in the study
  [--jls] [--jls-thumbnail] [--htj2k] [--htj2k-lossy] [--zarr]
  [--zarr-chunk-size <N>]        # default 64, positive even integer
  [--force] [--json]
```

At least one of `--jls`, `--jls-thumbnail`, `--htj2k`, `--htj2k-lossy` or `--zarr` is required.
They are independent and can all be asked for in one pass, which is what makes a comparison
across them fair: every one is built from the same decode of the same frames.

Per-frame renditions are written as `multipart/related`, the same shape `frames/` uses, so an
existing image loader reads them by substituting the path:

| Flag | Directory | Transfer syntax | Contents |
| --- | --- | --- | --- |
| `--jls` | `jls/` | `1.2.840.10008.1.2.4.80` | full resolution JPEG-LS lossless |
| `--jls-thumbnail` | `jlsThumbnail/` | `1.2.840.10008.1.2.4.80` | quarter resolution JPEG-LS lossless |
| `--htj2k` | `htj2k/` | `1.2.840.10008.1.2.4.202` | full resolution HTJ2K lossless (RPCL) |
| `--htj2k-lossy` | `htj2kLossy/` | `1.2.840.10008.1.2.4.203` | full resolution HTJ2K lossy |
| `--zarr` | `volumes/1/` (series level) | none (Zarr codecs) | lossless OME-Zarr 0.5 multiscale volume |

Per-frame renditions are grayscale only; colour instances are skipped with a logged reason and
the command still exits 0. A non-zero exit means a series or an instance errored, not that a
series was ineligible.

### Size and compression report

`alternates` finishes with a per-series and per-study summary measured from bytes actually on
disk. Each rendition's compression ratio is computed against the raw voxel count of **its own**
dimensions, so a quarter resolution thumbnail is not credited with a 16x ratio it did not earn.
A series whose instances differ in size reports its dimensions as `mixed`.
The volume store additionally reports its size as a percentage of `frames/`.

`--json` emits the same figures as a single JSON document on stdout, with the human readable
progress and summary redirected to stderr, so results can be collected across a corpus without
scraping.

## The volume store

`--zarr` writes a standard Zarr v3 / OME-Zarr 0.5 multiscale group for each eligible series at
`studies/{study}/series/{series}/volumes/1/`: JPEG-LS lossless for grayscale, JPEG XL lossless
for 8-bit RGB, in sharded arrays that a client reads with HTTP range requests. The series
metadata of each instance gets the private attribute `(0009,10E0) UR ZarrVolumeURI` with the
relative URI `series/{seriesUID}/volumes/1/zarr.json`.

- What the user can do and determine: [Specification: Zarr volume store](docs/specs/volume-store.md).
- The layout, the codec chains, the shard format and the level rule:
  [Implementation: Zarr volume store](docs/implementation/volume-store.md).

## Transcoding the primary frames

```bash
createdicomweb transcode <studyUID> [--dicomdir <path>] [--series-uid <uid>] [--to jls]
```

Rewrites `frames/` from uncompressed (`1.2.840.10008.1.2`, `.1.2.1`, `.1.2.2`, `.1.2.1.99`) to
JPEG-LS lossless, and updates `AvailableTransferSyntaxUID` on the instance. Only grayscale
(`SamplesPerPixel == 1`, `MONOCHROME1`/`MONOCHROME2`) instances are converted; colour and already
compressed instances are left untouched. Frames are staged beside the instance and moved into
place only once every frame of that instance has encoded, so a failure part way through leaves
the original frames intact.

## Note on thumbnail reduction

Reduction for thumbnail-sized renditions is now a **box average** rather than the previous
nearest-neighbour `replicate`. This changes existing `jlsThumbnail` and `alternateThumbnail`
output: nearest-neighbour decimation aliases, folding high frequency content into the displayed
band. Where the attributes are available, the average is taken over true pixel values rather than
stored words, pixel padding is left out of the average, and segmentation label maps take the
first occupied sample of each box instead of a mean - the mean of two labels is a third segment
that is in neither place.

# Configuration System for Static DICOMweb

The configuration system is based on a combination of [config-point](http://github.com/OHIF/config-point) and commander for the command line settings. The config-point definitions allow mixing default configuration values, with custom settings files, and then over-riding values with command line settings. There is a custom command line setting to load a specific additional configuration file, which is the `-c` setting, applied like this:

```
mkdicomweb -c tests/static-wado-remote.json5 create ...
```

Configuration files are JSON5 files, which allows for additional flexibility by adding comments and using more relaxed syntax.
The default configuration file is the first one found of `./static-wado.json5` and `~/static-wado.json5`
The configuration files are loaded before the remainder of the command options are generated or parsed, so that the defaults come form the configuration file.

The config-point design allows for inheritance in the configuration. There are these basic configuration settings:

- staticWadoConfig containing the default overall configuration settings
- mkdicomwebConfig containing the mkdicomweb specific configuration
- aeConfig containing AE definitions
- dicomWebServerConfig containing the configuration for the web service, inheritting from staticWadoConfig
- dicomWebScpConfig containing the configuration for the scp service, also inheritting from staticWadoConfig

The idea is that shared values can be set inside staticWadoConfig, while values specific to the other servers are located in the other configuration settings. All of them share the aeConfig values. There isn't anything special about the configuration values, they are just a set of values, so it is entirely possible to not use those, and just create the full configuration settings programatically for other purposes.  
An example configuration file, would be:

```
{
  staticWadoConfig: {
    rootDir: "/dicomweb",
  },
  dicomWebServerConfig: {
    proxyAe: "myProxyAe",
  },
  aeConfig: {
    myProxyAe: {
      description: "A proxy AE to use",
      host: "proxyAe.hospital.com",
      port: 104,
    },
  }
}
```

defines a shared root directory `/dicomweb`, used by all of mkdicomweb, dicomwebserver and dicomwebscp. However, the SCP and the mkdicomweb commands will write to the root dir, but won't proxy queries to `myProxyAe`, and thus reply with local data only. The dicomwebserver command, however, will access the proxyAe for retrieving missing data.

Additionally, this definition defines the proxy PACS AE configuration.

## Config Settings

### rootDir

The root dir defines the path for the created static DICOMweb files, and is used both for reading and writing.

### proxyAe and queryAe

The proxyAe is the AE name of a dimse service to fetch DICOM data from. This defaults to requiring a series level query in order to retrieve the study. That is, if the query `http://host/dicomweb/studies/1.2.3/series?...` is made, it will trigger a query to
`proxyAe`, to compare the current data in dicomweb with the data from the proxyAe. The queryAe is the name of the PACS system to use for querying, and will often be the same as proxyAe. This ae will also be used for studies level queries, to provide a complete list of study information.

### staticWadoAe

The static wado AE name is the name that static-wado uses when running `dicomwebscp` as the SCP name. As such, it provides both a C-Store as well as a C-Find SCP. It is also the name of the SCU used for outgoing queries to the queryAe or the proxyAe.
