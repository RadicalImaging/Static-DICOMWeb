import {
  S3Client,
  PutObjectCommand,
  ListObjectsV2Command,
  GetObjectCommand,
  DeleteObjectsCommand,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import fs from 'fs';
import path from 'path';
import { gunzipSync, gzipSync } from 'zlib';
import { configGroup, endsWith } from '@radicalimaging/static-wado-util';
import { renameLegacyMultipart } from '@radicalimaging/static-wado-util/multipartFile.mjs';
import {
  findRenderedFile,
  RENDERED_TYPES,
} from '@radicalimaging/static-wado-util/renderedFile.mjs';
import * as storageFormat from '@radicalimaging/static-wado-util/storageFormat/index.mjs';
import ConfigPoint from 'config-point';
import { createHash } from 'crypto';
import { createReadStream } from 'fs';

import copyTo from './copyTo.mjs';

/** A path inside a bulkdata directory, for either separator */
const bulkdataRe = /(^|[\\/])bulkdata[\\/]/;

const multipartRelated = 'multipart/related';

const isRenderedName = fileName => path.win32.basename(fileName) === 'rendered';

/** How often updateJson reads the object again after another writer changed it */
const MAX_UPDATE_ATTEMPTS = 5;

/** Key patterns to not cache */
const noCachePattern =
  /(index.html)|(index.js)|(index.umd.js)|(studies$)|(theme\/)|(^[a-zA-Z0-9\-_]+\.js)|(config\/)/;

// const prefixSlash = (str) => (str && str[0] !== "/" ? `/${str}` : str);
const noPrefixSlash = str => (str && str[0] === '/' ? str.substring(1) : str);

/**
 * The base name a guessed "<key>.gz" file would have if its content turns out to be
 * multipart, or undefined when the name cannot be a stripped multipart name. Used both
 * to rename a retrieved object and to list the local names it may already be under, so
 * the two always agree.
 *
 * Two shapes qualify: an extension-less key (fileToKey strips ".mht"), and the
 * "index.json" directory-index guess made for a key that also has children - e.g. the
 * instance-level Part 10 rendition at .../instances/<sop>, whose content belongs at
 * <dir>/index.mht rather than <dir>/index.json.
 * @param {string} fileName - Local file name or path, either separator
 * @returns {string|undefined}
 */
function multipartBase(fileName) {
  if (!endsWith(fileName, '.gz')) return undefined;
  const base = fileName.substring(0, fileName.length - 3);
  const segment = path.win32.basename(base);
  if (segment.indexOf('.') === -1) return base;
  if (segment === 'index.json') return base.substring(0, base.length - '.json'.length);
  return undefined;
}

class S3Ops {
  constructor(config, name, options) {
    this.group = configGroup(config, name, options);
    this.config = config;
    this.options = options;
  }

  get client() {
    if (!this._client) {
      this._client = new S3Client({ region: this.group.region });
    }
    return this._client;
  }

  /**
   * Converts a file name into a path name for s3, with the storageFormat key rules and
   * the group path as prefix.
   * @param {string} file - assumes relative to the group directory name
   * @returns path name in s3 as an absolute path
   */
  fileToKey(file) {
    let fileName = file.replaceAll('\\', '/');
    if (fileName === this.config.indexFullName) {
      console.verbose?.('Is index', fileName);
      const lastSlash = fileName.lastIndexOf('/');
      fileName = `${fileName.substring(0, lastSlash + 1)}index.json.gz`;
    }
    const key = storageFormat.fileToKey(fileName);
    const groupPath =
      this.group.path && this.group.path != '/' ? noPrefixSlash(this.group.path) : '';
    const fullKey = groupPath && key ? `${groupPath}/${key}` : groupPath || key;
    if (!fullKey) {
      throw new Error(`No filename defined for ${file}`);
    }
    return fullKey;
  }

  /**
   * Generates the content type for the file name
   * @param {string} file
   */
  fileToContentType(file) {
    return storageFormat.fileToContentType(file);
  }

  fileToContentEncoding(file) {
    return storageFormat.fileToContentEncoding(file);
  }

  fileToMetadata(file, hash) {
    if (hash) return { hash };
    return undefined;
  }

  toFile(dir, file) {
    if (!dir) return file;
    return `${dir}/${file}`;
  }

  remoteRelativeToUri(uri) {
    if (uri === undefined) return;
    if (uri.length > 5 && uri.substring(0, 5) === 's3://') return uri;
    return this.group.path
      ? `s3://${this.group.Bucket}${this.group.path}/${uri}`
      : `s3://${this.group.Bucket}/${uri}`;
  }

  async calculateMD5(filePath) {
    return new Promise((resolve, reject) => {
      const hash = createHash('md5');
      const stream = createReadStream(filePath);

      stream.on('data', data => hash.update(data));
      stream.on('end', () => resolve(hash.digest('hex')));
      stream.on('error', error => reject(error));
    });
  }

  async shouldSkip(item, fileName) {
    if (!item) return false;
    if (!fs.existsSync(fileName)) {
      console.verbose("Doesn't exist, not skipping", fileName);
      return false;
    }
    const info = fs.statSync(fileName);
    if (item.size !== info.size) {
      console.verbose('Size different', item.size, info.size);
      return false;
    }
    // Files larger than a mb are compared ONLY on size
    if (info.size > 1024 * 1024) return true;

    if (fileName.indexOf('json') === -1) {
      // Skip MD5 check everything but JSON files
      return true;
    }
    const { ETag } = item;
    if (!ETag) return true;

    try {
      const md5 = await this.calculateMD5(fileName);
      const etagMd5 = ETag.replace(/['"]/g, ''); // Remove quotes from ETag
      return md5 === etagMd5;
    } catch (error) {
      console.warn('Error calculating MD5:', error);
      return false;
    }
  }

  /**
   * Restores the local file name for a multipart object whose ".mht"
   * extension was stripped by fileToKey on upload. The directory listing
   * can only guess "<key>.gz" for extension-less keys; the object's
   * content type and encoding (known once it is fetched) determine the
   * real name: <key>.mht for plain multipart, <key>.mht.gz when the
   * object is gzip encoded. A `rendered` object gets the extension of its image type
   * (PRX-IMP-37), as the writers name the file.
   */
  retrieveFileName(destFile, contentType, contentEncoding) {
    if (isRenderedName(destFile)) {
      const [extension] =
        Object.entries(RENDERED_TYPES).find(([, type]) => type === contentType) ?? [];
      return extension ? `${destFile}${extension}` : destFile;
    }
    if (!contentType || !contentType.startsWith(multipartRelated)) return destFile;
    const base = multipartBase(destFile);
    if (!base) return destFile;
    return contentEncoding === 'gzip' ? `${base}.mht.gz` : `${base}.mht`;
  }

  /**
   * The local file names a listed object may be stored under. An
   * extension-less key guessed as "<key>.gz" may really be a multipart
   * file stored locally as <key>.mht or <key>.mht.gz. A `rendered` object may be stored with
   * the extension of its type.
   */
  localCandidates(fileName) {
    const candidates = [fileName];
    if (isRenderedName(fileName)) {
      candidates.push(...Object.keys(RENDERED_TYPES).map(extension => fileName + extension));
    }
    const base = multipartBase(fileName);
    if (base) {
      candidates.push(`${base}.mht`, `${base}.mht.gz`);
    }
    return candidates;
  }

  /**
   * Finds the local file a listed object is already stored under, from every name in
   * localCandidates: a multipart object's real name is only known from the response
   * headers, so testing the guessed name alone would download it again.
   *
   * A file at the guessed name may be multipart content that an older retrieve left
   * there. It is renamed to its .mht name by content, since nothing reads it at the
   * guessed name. Bulkdata is never renamed (see renameLegacyMultipart).
   * @param {string} destFile - Full path the listing guessed for the object
   * @returns {Promise<string|undefined>} Full path of the existing file
   */
  async findExistingLocal(destFile) {
    const candidates = this.localCandidates(destFile);
    const existing = candidates.find(name => fs.existsSync(name));
    const mayRename =
      existing === destFile &&
      multipartBase(destFile) &&
      !this.options.dryRun &&
      !bulkdataRe.test(destFile);
    if (!mayRename) return existing;
    return (await renameLegacyMultipart(existing, multipartBase(existing))) ?? existing;
  }

  /** Retrieves the given s3 URI to the specified destination path */
  async retrieve(uri, destFile, options = { force: false }) {
    const remoteUri = this.remoteRelativeToUri(uri);
    const bucketStart = 5;
    const bucketEnd = remoteUri.indexOf('/', bucketStart + 1);
    const Bucket = remoteUri.substring(
      bucketStart,
      bucketEnd === -1 ? remoteUri.length : bucketEnd
    );
    const Key = remoteUri.substring(bucketEnd + 1);
    const command = new GetObjectCommand({
      Bucket,
      Key,
    });
    if (options?.force !== true) {
      const existing = await this.findExistingLocal(destFile);
      if (existing) {
        console.info('Already exists', Key, existing);
        return existing;
      }
    }

    if (this.options.dryRun) {
      console.log('Dry run - no retrieve', Bucket, Key, destFile);
      return '';
    }

    try {
      const result = await this.client.send(command);
      const { Body, ContentType, ContentEncoding } = result;
      destFile = this.retrieveFileName(destFile, ContentType, ContentEncoding);
      await copyTo(Body, destFile);
      console.info('Retrieved', Key);
    } catch (e) {
      console.warn('Error retrieving', Bucket, Key, e);
    }

    return destFile;
  }

  /** Gets a relative path from a response to the directory */
  getPath(contentItem) {
    return this.group.path ? contentItem.Key.substring(this.group.path.length) : contentItem.Key;
  }

  contentItemToFileName(contentItem, isDirectory = false) {
    const s = this.getPath(contentItem);
    if (endsWith(s, 'thumbnail') || endsWith(s, '/rendered')) return s;
    if (endsWith(s, '/')) return `${s}index.json.gz`;
    if (
      isDirectory ||
      endsWith(s, '/series') ||
      endsWith(s, '/studies') ||
      endsWith(s, '/instances')
    )
      return `${s}/index.json.gz`;
    if (endsWith(s, '.gz') || endsWith(s, '.jls')) return s;
    return `${s}.gz`;
  }

  /**
   * Assigns the local fileName to each listed item. An object whose key also
   * has children in the listing (e.g. "studies/<uid>" alongside
   * "studies/<uid>/series/...") is a directory index object created by
   * fileToKey stripping "/index.json.gz" on upload, so it maps back to
   * <key>/index.json.gz rather than <key>.gz. A rendered child alone (`frames/<n>/rendered`)
   * does not make its parent a directory.
   */
  assignFileNames(results) {
    const keys = results.map(it => it.Key).sort();
    const hasChildren = key => {
      const childPrefix = `${key}/`;
      let lo = 0;
      let hi = keys.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (keys[mid] < childPrefix) lo = mid + 1;
        else hi = mid;
      }
      if (/\/frames\/\d+$/.test(key) && keys[lo] === `${key}/rendered`) lo++;
      return lo < keys.length && keys[lo].startsWith(childPrefix);
    };
    for (const item of results) {
      item.fileName = this.contentItemToFileName(item, hasChildren(item.Key));
    }
    return results;
  }

  async dir(uri) {
    const remoteUri = this.remoteRelativeToUri(uri);
    if (!remoteUri) {
      throw new Error(`No remoteURI found for ${uri}`);
    }
    const bucketStart = 5;
    const bucketEnd = remoteUri.indexOf('/', bucketStart + 1);
    const Bucket = remoteUri.substring(bucketStart, bucketEnd);
    const Prefix = noPrefixSlash(remoteUri.substring(bucketEnd));
    let ContinuationToken;
    const results = [];

    for (let continuation = 0; continuation < 1000; continuation++) {
      console.verbose('continuation', continuation, ContinuationToken);
      const command = new ListObjectsV2Command({
        Bucket,
        Prefix,
        MaxKeys: 25000,
        ContinuationToken,
      });
      try {
        const result = await this.client.send(command);
        (result?.Contents || []).forEach(it => {
          results.push({
            ...it,
            size: it.Size,
            relativeUri: this.getPath(it),
          });
        });
        if (!result.IsTruncated) {
          return this.assignFileNames(results);
        }
        ContinuationToken = result.NextContinuationToken;
        if (!ContinuationToken) {
          throw new Error('No continuation token');
        }
      } catch (e) {
        console.log('Error sending', Bucket, remoteUri, e);
        return this.assignFileNames(results);
      }
    }
    return this.assignFileNames(results);
  }

  /**
   * Lists one prefix page by page. Unlike dir, an error throws: a delete must not take a part
   * of the list for the whole list.
   * @param {string} Prefix - Full key prefix in the bucket
   * @param {string} [Delimiter]
   */
  async *listPages(Prefix, Delimiter) {
    let ContinuationToken;
    do {
      const page = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.group.Bucket,
          Prefix,
          Delimiter,
          ContinuationToken,
        })
      );
      yield page;
      ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (ContinuationToken);
  }

  /**
   * The names of the directories in a directory, for example the series UIDs of a study.
   * @param {string} directory - Relative to the group directory, as for fileToKey
   * @returns {Promise<string[]>}
   */
  async listDirectories(directory) {
    const prefix = `${this.fileToKey(directory)}/`;
    const names = [];
    for await (const { CommonPrefixes = [] } of this.listPages(prefix, '/')) {
      names.push(...CommonPrefixes.map(it => it.Prefix.slice(prefix.length, -1)));
    }
    return names;
  }

  /**
   * True when the object of a path, or an object below it, exists.
   * @param {string} directory - Relative to the group directory, as for fileToKey
   */
  async hasTree(directory) {
    const root = this.fileToKey(directory);
    for await (const { Contents = [], CommonPrefixes = [] } of this.listPages(root, '/')) {
      if (Contents.some(it => it.Key === root)) return true;
      if (CommonPrefixes.some(it => it.Prefix === `${root}/`)) return true;
    }
    return false;
  }

  /**
   * Deletes the object of a path and every object below it. `series/1.2` does not delete
   * `series/1.23`. The object of the path goes first: listDirectories finds only the others,
   * so a second run could not find it.
   * @param {string} directory - Relative to the group directory, as for fileToKey
   * @returns {Promise<number>} The number of deleted objects
   */
  async deleteTree(directory) {
    const root = this.fileToKey(directory);
    // fileToKey gives the parent for some names, for example `index.json`
    if (!root.endsWith(`/${directory}`) && root !== directory) {
      throw new Error(`Not a directory to delete: ${directory}`);
    }
    let count = 0;
    const removeKeys = async keys => {
      count += keys.length;
      if (this.options.dryRun) {
        keys.forEach(Key => console.log('Dry run - not deleted', Key));
        return;
      }
      if (!keys.length) return;
      const { Errors = [] } = await this.client.send(
        new DeleteObjectsCommand({
          Bucket: this.group.Bucket,
          Delete: { Objects: keys.map(Key => ({ Key })), Quiet: true },
        })
      );
      if (Errors.length) {
        const [{ Key, Code, Message }] = Errors;
        throw new Error(
          `Could not delete ${Errors.length} objects, first ${Key}: ${Code} ${Message}`
        );
      }
    };
    // The delimiter keeps the keys below other UIDs with the same start out of the list
    for await (const { Contents = [] } of this.listPages(root, '/')) {
      await removeKeys(Contents.map(it => it.Key).filter(Key => Key === root));
    }
    for await (const { Contents = [] } of this.listPages(`${root}/`)) {
      await removeKeys(Contents.map(it => it.Key));
    }
    if (count && !this.options.dryRun) console.log('Deleted', count, 'objects of', root);
    return count;
  }

  /**
   * Reads a JSON object. Any error other than a missing object throws.
   * @param {string} file - As for fileToKey
   * @returns {Promise<{data: *, response: Object}|undefined>} undefined when it does not exist
   */
  async readJson(file) {
    let response;
    try {
      response = await this.client.send(
        new GetObjectCommand({ Bucket: this.group.Bucket, Key: this.fileToKey(file) })
      );
    } catch (e) {
      if (e.name === 'NoSuchKey' || e.$metadata?.httpStatusCode === 404) return undefined;
      throw e;
    }
    const body = Buffer.from(await response.Body.transformToByteArray());
    const isGzip = body[0] === 0x1f && body[1] === 0x8b;
    return { data: JSON.parse((isGzip ? gunzipSync(body) : body).toString('utf-8')), response };
  }

  /**
   * Changes a JSON object. The write has the condition that the object did not change since the
   * read, so it never loses the change of another writer: it then reads the object again.
   * @param {string} file - As for fileToKey
   * @param {(data: *) => *} update - Gives the new data; can change its argument
   * @returns {Promise<*>} The new data, or undefined when the object does not exist
   */
  async updateJson(file, update) {
    const Key = this.fileToKey(file);
    for (let attempt = 1; ; attempt++) {
      const current = await this.readJson(file);
      if (!current) return undefined;
      const { ETag, ContentType, ContentEncoding, CacheControl } = current.response;
      const before = JSON.stringify(current.data);
      const data = update(current.data);
      const json = JSON.stringify(data);
      if (json === before) return data;
      if (this.options.dryRun) {
        console.log('Dry run - not updated', Key);
        return data;
      }
      try {
        await this.client.send(
          new PutObjectCommand({
            Bucket: this.group.Bucket,
            Key,
            Body: ContentEncoding === 'gzip' ? gzipSync(json) : json,
            ContentType,
            ContentEncoding,
            CacheControl,
            IfMatch: ETag,
          })
        );
        console.verbose?.('Updated', Key);
        return data;
      } catch (e) {
        // 412: the object changed. 409: a concurrent conditional write.
        const status = e.$metadata?.httpStatusCode;
        if ((status !== 412 && status !== 409) || attempt >= MAX_UPDATE_ATTEMPTS) throw e;
      }
    }
  }

  /**
   * The name to upload for an older `rendered` file with no extension (PRX-IMP-37): renamed to
   * the extension of its signature, so that the upload sets the content type of an image
   * (`rendered.png` gets `image/png`). A `rendered` file with an extension next to it wins.
   * When the rename fails (for example a read-only source), the file keeps its name, and the
   * upload uses the type of its signature.
   * @returns {{file: string, contentType: string}|null|undefined} The relative name and the
   *   type to upload, null to skip the file, or undefined to upload it unchanged (not an older
   *   rendered file, or a dry run)
   */
  async renameRendered(dir, file) {
    const fileName = this.toFile(dir, file);
    if (!isRenderedName(file) || !fs.statSync(fileName, { throwIfNoEntry: false })?.isFile()) {
      return undefined;
    }
    const found = findRenderedFile(fileName);
    if (found?.file !== fileName) {
      return found ? null : undefined;
    }
    if (this.options.dryRun) return undefined;
    // A writer can add a rendered file with an extension meanwhile: that file wins
    if (findRenderedFile(fileName)?.file !== fileName) return null;
    try {
      await fs.promises.rename(fileName, `${fileName}${found.extension}`);
    } catch (e) {
      console.warn('Cannot rename', fileName, e.code || e.message, '- upload as', found.contentType);
      return { file, contentType: found.contentType };
    }
    console.noQuiet?.('Renamed', fileName, 'to', `${fileName}${found.extension}`);
    return { file: `${file}${found.extension}`, contentType: found.contentType };
  }

  async upload(dir, file, hash, excludeExisting = {}) {
    if (!file || !dir) {
      throw new Error('File and directory are required');
    }

    if (file.indexOf('.DS_STORE') !== -1) return false;

    if (!fs.existsSync(this.toFile(dir, file))) {
      throw new Error(`File not found: ${this.toFile(dir, file)}`);
    }
    const renamed = await this.renameRendered(dir, file);
    if (renamed === null) return 'exists';
    file = renamed?.file ?? file;

    const Key = this.fileToKey(file);
    const fileName = this.toFile(dir, file);

    const stats = await fs.promises.stat(fileName);
    const ContentSize = stats.size;

    if (await this.shouldSkip(excludeExisting[Key], fileName)) {
      console.verbose('Exists', Key);
      return 'exists';
    }

    if (this.options.dryRun) {
      console.log('Dry run - not stored', Key);
      return 'dryrun';
    }

    const ContentType = renamed?.contentType ?? this.fileToContentType(file);
    const Metadata = this.fileToMetadata(file, hash);
    const ContentEncoding = this.fileToContentEncoding(file);
    const isNoCacheKey = Key.match(noCachePattern);
    const CacheControl = isNoCacheKey ? 'no-cache' : undefined;

    const maxRetries = 3;
    let retryCount = 0;
    let lastError;

    while (retryCount < maxRetries) {
      let fileStream;

      try {
        fileStream = fs.createReadStream(fileName);

        const upload = new Upload({
          client: this.client,
          params: {
            Bucket: this.group.Bucket,
            Key,
            Body: fileStream,
            ContentType,
            ContentEncoding,
            Metadata,
            CacheControl,
          },
          queueSize: 4, // concurrency
          partSize: 5 * 1024 * 1024, // 5MB parts (S3 minimum)
          leavePartsOnError: false,
        });

        upload.on('httpUploadProgress', progress => {
          console.verbose(`Uploading ${Key}: ${progress.loaded} bytes`);
        });

        await upload.done();
        console.verbose('Successfully uploaded', Key);
        return true;
      } catch (error) {
        lastError = error;
        retryCount++;

        const isStreamError =
          error.message.includes('Failed to read file') ||
          error.message.includes('empty or unreadable');

        if (isStreamError) {
          console.error(`Stream error for ${Key}:`, error.message);
          throw error;
        }

        if (retryCount < maxRetries) {
          const delay = Math.pow(2, retryCount) * 1000;
          console.warn(
            `Upload failed for ${Key} (attempt ${retryCount}/${maxRetries}). ` +
              `Retrying in ${delay / 1000}s. Error: ${error.message}`
          );
          await new Promise(resolve => setTimeout(resolve, delay));
        }
      } finally {
        if (fileStream) {
          fileStream.destroy();
        }
      }
    }

    const errorMsg = `Failed to upload ${Key} after ${maxRetries} attempts. Last error: ${lastError?.message || 'Unknown error'}`;
    console.error(errorMsg);
    throw new Error(errorMsg);
  }
}

ConfigPoint.createConfiguration('s3Plugin', S3Ops);

export default S3Ops;
