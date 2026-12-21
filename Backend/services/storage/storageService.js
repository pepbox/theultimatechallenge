const { Storage } = require('@google-cloud/storage');
const { Readable, Transform } = require('stream');

/**
 * Google Cloud Storage service.
 *
 * Authentication:
 *  - On GCP (Cloud Run / Compute Engine / App Engine) the runtime service account is
 *    used automatically (Application Default Credentials). No key file needed.
 *  - Locally, either run `gcloud auth application-default login` once, or set
 *    GOOGLE_APPLICATION_CREDENTIALS=/absolute/path/to/service-account.json
 *
 * Env:
 *  - GCS_BUCKET_NAME (required)
 *  - GCP_PROJECT_ID  (optional, inferred from credentials when omitted)
 *
 * Function signatures and return shapes match the old S3 service (Location / Key /
 * Bucket, Body / ContentType, [{ Key, Size, LastModified }]) so callers did not change.
 */

const storage = new Storage(
  process.env.GCP_PROJECT_ID ? { projectId: process.env.GCP_PROJECT_ID } : {}
);

const getBucketName = () => {
  const name = (process.env.GCS_BUCKET_NAME || '').replace(/['"]/g, '').trim();
  if (!name) throw new Error('GCS_BUCKET_NAME is not set');
  return name;
};

const getBucket = () => storage.bucket(getBucketName());

/** Encode each path segment, keeping "/" separators. */
const encodeKey = (key) => key.split('/').map(encodeURIComponent).join('/');

/** Public URL for an object (bucket must grant allUsers Storage Object Viewer). */
const getPublicUrl = (key) =>
  `https://storage.googleapis.com/${getBucketName()}/${encodeKey(key)}`;

/**
 * Extract the object key from a stored file URL.
 * Understands our GCS URLs and legacy S3 URLs (the files were copied with identical
 * keys), so old URLs still in the database keep resolving.
 * Returns an array of candidate keys (S3 URLs are ambiguous about "+" vs space),
 * or [] if the URL is not one of ours.
 */
const getKeyCandidatesFromUrl = (url) => {
  if (!url || typeof url !== 'string') return [];
  let parsed;
  try {
    parsed = new URL(url);
  } catch (_) {
    return [];
  }

  const host = parsed.hostname;
  const rawPath = parsed.pathname.replace(/^\/+/, '');
  let rawKey = null;

  if (host === 'storage.googleapis.com' || host === 'storage.cloud.google.com') {
    // /<bucket>/<key>
    const [bucket, ...rest] = rawPath.split('/');
    if (bucket === getBucketName() && rest.length) rawKey = rest.join('/');
  } else if (host === `${getBucketName()}.storage.googleapis.com`) {
    rawKey = rawPath;
  } else if (host.endsWith('.amazonaws.com')) {
    if (host.includes('.s3.') || host.includes('.s3-') || /^[^.]+\.s3\.amazonaws\.com$/.test(host)) {
      // virtual-hosted style: <bucket>.s3.<region>.amazonaws.com/<key>
      rawKey = rawPath;
    } else {
      // path style: s3.<region>.amazonaws.com/<bucket>/<key>
      const [, ...rest] = rawPath.split('/');
      if (rest.length) rawKey = rest.join('/');
    }
  }

  if (!rawKey) return [];

  const safeDecode = (s) => {
    try {
      return decodeURIComponent(s);
    } catch (_) {
      return s;
    }
  };

  const candidates = [safeDecode(rawKey)];
  if (rawKey.includes('+')) {
    // S3 console-style URLs write spaces as "+"
    candidates.push(safeDecode(rawKey.replace(/\+/g, '%20')));
  }
  return [...new Set(candidates)];
};

/**
 * Upload a buffer.
 * @param {Object} params
 * @param {Buffer} params.fileBuffer
 * @param {string} params.key
 * @param {string} params.contentType
 * @param {Function} [params.onProgress] ({ percentCompleted, loaded, total }) => {}
 * @returns {Promise<{ Location: string, Key: string, Bucket: string }>}
 */
const uploadFile = async ({ fileBuffer, key, contentType, onProgress }) => {
  try {
    const file = getBucket().file(key);
    const total = fileBuffer.length;

    await new Promise((resolve, reject) => {
      const writeStream = file.createWriteStream({
        resumable: total > 10 * 1024 * 1024, // resumable only for big videos
        contentType,
        metadata: { cacheControl: 'public, max-age=31536000' },
      });

      let loaded = 0;
      let lastPercent = -1;
      const progress = new Transform({
        transform(chunk, _enc, cb) {
          loaded += chunk.length;
          if (typeof onProgress === 'function') {
            const percentCompleted = total ? Math.round((loaded * 100) / total) : 100;
            if (percentCompleted !== lastPercent) {
              lastPercent = percentCompleted;
              try {
                onProgress({ percentCompleted, loaded, total });
              } catch (_) {}
            }
          }
          cb(null, chunk);
        },
      });

      // Feed the buffer in 256 KB chunks so progress is reported incrementally
      const CHUNK = 256 * 1024;
      let offset = 0;
      const source = new Readable({
        read() {
          if (offset >= total) return this.push(null);
          const end = Math.min(offset + CHUNK, total);
          this.push(fileBuffer.subarray(offset, end));
          offset = end;
        },
      });

      source.on('error', reject);
      progress.on('error', reject);
      writeStream.on('error', reject);
      writeStream.on('finish', resolve);
      source.pipe(progress).pipe(writeStream);
    });

    return { Location: getPublicUrl(key), Key: key, Bucket: getBucketName() };
  } catch (error) {
    console.error('GCS Upload Error:', error);
    throw new Error(`Failed to upload file to storage: ${error.message}`);
  }
};

/**
 * Download a whole object into memory.
 * @returns {Promise<{ Body: Buffer, ContentType: string }>}
 */
const downloadFile = async (key) => {
  try {
    const file = getBucket().file(key);
    const [[body], [metadata]] = await Promise.all([file.download(), file.getMetadata()]);
    return { Body: body, ContentType: metadata.contentType };
  } catch (error) {
    console.error('GCS Download Error:', error.message);
    throw new Error(`Failed to download file from storage: ${error.message}`);
  }
};

/** Readable stream of an object. */
const getFileStream = (key) => getBucket().file(key).createReadStream();

/**
 * List all objects under a prefix (handles pagination).
 * @returns {Promise<Array<{ Key: string, Size: number, LastModified: Date }>>}
 */
const listObjects = async (prefix) => {
  try {
    const [files] = await getBucket().getFiles({ prefix, autoPaginate: true });
    return files.map((f) => ({
      Key: f.name,
      Size: Number(f.metadata.size || 0),
      LastModified: f.metadata.updated ? new Date(f.metadata.updated) : null,
    }));
  } catch (error) {
    console.error('GCS List Objects Error:', error);
    throw new Error(`Failed to list objects from storage: ${error.message}`);
  }
};

/** Delete an object (missing objects are ignored). */
const deleteFile = async (key) => {
  try {
    await getBucket().file(key).delete({ ignoreNotFound: true });
    return { Key: key };
  } catch (error) {
    console.error('GCS Delete Error:', error);
    throw new Error(`Failed to delete file from storage: ${error.message}`);
  }
};

/** Whether an object exists. */
const fileExists = async (key) => {
  try {
    const [exists] = await getBucket().file(key).exists();
    return exists;
  } catch (error) {
    console.error('GCS Exists Error:', error);
    throw new Error(`Failed to check file existence in storage: ${error.message}`);
  }
};

module.exports = {
  storage,
  getBucketName,
  getPublicUrl,
  getKeyCandidatesFromUrl,
  uploadFile,
  downloadFile,
  getFileStream,
  listObjects,
  deleteFile,
  fileExists,
};
