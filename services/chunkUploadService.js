const fs = require('fs-extra');
const path = require('path');
const crypto = require('crypto');
const { once } = require('events');

const CHUNK_SIZE = 50 * 1024 * 1024;
const TEMP_DIR = path.join(__dirname, '../public/uploads/temp');
const INFO_DIR = path.join(__dirname, '../public/uploads/temp/info');
const VIDEOS_DIR = path.join(__dirname, '../public/uploads/videos');

fs.ensureDirSync(TEMP_DIR);
fs.ensureDirSync(INFO_DIR);
fs.ensureDirSync(VIDEOS_DIR);

function isValidUploadId(uploadId) {
  return typeof uploadId === 'string' && /^[a-f0-9]{32}$/i.test(uploadId);
}

function assertValidUploadId(uploadId) {
  if (!isValidUploadId(uploadId)) {
    throw new Error('Invalid upload ID');
  }
}

function generateFileHash(filename, fileSize, userId) {
  return crypto.createHash('md5').update(`${filename}-${fileSize}-${userId}`).digest('hex');
}

function getInfoPath(uploadId) {
  assertValidUploadId(uploadId);
  return path.join(INFO_DIR, `${uploadId}.json`);
}

function getChunkPath(uploadId, chunkIndex) {
  assertValidUploadId(uploadId);
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0) {
    throw new Error('Invalid chunk index');
  }
  return path.join(TEMP_DIR, `${uploadId}_chunk_${chunkIndex}`);
}

async function findExistingUpload(filename, fileSize, userId) {
  const fileHash = generateFileHash(filename, fileSize, userId);
  const infoPath = getInfoPath(fileHash);
  if (await fs.pathExists(infoPath)) {
    const info = await fs.readJson(infoPath);
    if (info.status === 'uploading' || info.status === 'paused') {
      return info;
    }
  }
  return null;
}

async function initUpload(filename, fileSize, totalChunks, userId, options = {}) {
  const existingUpload = await findExistingUpload(filename, fileSize, userId);
  if (existingUpload) {
    existingUpload.folderId = options.folderId || existingUpload.folderId || null;
    existingUpload.status = 'uploading';
    existingUpload.lastActivity = Date.now();
    await fs.writeJson(getInfoPath(existingUpload.uploadId), existingUpload);
    return existingUpload;
  }
  const uploadId = generateFileHash(filename, fileSize, userId);
  const info = {
    uploadId,
    filename,
    fileSize,
    totalChunks,
    uploadedChunks: [],
    userId,
    folderId: options.folderId || null,
    createdAt: Date.now(),
    lastActivity: Date.now(),
    status: 'uploading'
  };
  await fs.writeJson(getInfoPath(uploadId), info);
  return info;
}

async function getUploadInfo(uploadId) {
  if (!isValidUploadId(uploadId)) {
    return null;
  }
  const infoPath = getInfoPath(uploadId);
  if (await fs.pathExists(infoPath)) {
    return await fs.readJson(infoPath);
  }
  return null;
}

async function saveChunk(uploadId, chunkIndex, chunkData) {
  assertValidUploadId(uploadId);
  const info = await getUploadInfo(uploadId);
  if (!info) {
    throw new Error('Upload session not found');
  }
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= info.totalChunks) {
    throw new Error('Invalid chunk index');
  }
  if (info.uploadedChunks.includes(chunkIndex)) {
    return {
      uploadedChunks: info.uploadedChunks,
      totalChunks: info.totalChunks,
      isComplete: info.uploadedChunks.length === info.totalChunks,
      skipped: true
    };
  }
  const chunkPath = getChunkPath(uploadId, chunkIndex);
  await fs.writeFile(chunkPath, chunkData);
  info.uploadedChunks.push(chunkIndex);
  info.uploadedChunks.sort((a, b) => a - b);
  info.lastActivity = Date.now();
  await fs.writeJson(getInfoPath(uploadId), info);
  return {
    uploadedChunks: info.uploadedChunks,
    totalChunks: info.totalChunks,
    isComplete: info.uploadedChunks.length === info.totalChunks,
    skipped: false
  };
}

async function pauseUpload(uploadId) {
  assertValidUploadId(uploadId);
  const info = await getUploadInfo(uploadId);
  if (info) {
    info.status = 'paused';
    info.lastActivity = Date.now();
    await fs.writeJson(getInfoPath(uploadId), info);
  }
}

async function mergeChunks(uploadId) {
  assertValidUploadId(uploadId);
  const info = await getUploadInfo(uploadId);
  if (!info) {
    throw new Error('Upload session not found');
  }
  if (info.uploadedChunks.length !== info.totalChunks) {
    throw new Error('Not all chunks uploaded');
  }
  const ext = path.extname(info.filename);
  const basename = path.basename(info.filename, ext)
    .replace(/[^a-z0-9]/gi, '-')
    .toLowerCase();
  const timestamp = Date.now();
  const random = Math.floor(Math.random() * 1000000);
  const finalFilename = `${basename}-${timestamp}-${random}${ext}`;
  const finalPath = path.join(VIDEOS_DIR, finalFilename);
  const writeStream = fs.createWriteStream(finalPath);
  const streamErrorPromise = new Promise((_, reject) => {
    writeStream.once('error', reject);
  });
  streamErrorPromise.catch(() => {});

  try {
    for (let i = 0; i < info.totalChunks; i++) {
      const chunkPath = getChunkPath(uploadId, i);
      const readStream = fs.createReadStream(chunkPath);
      try {
        for await (const chunkData of readStream) {
          if (!writeStream.write(chunkData)) {
            await Promise.race([once(writeStream, 'drain'), streamErrorPromise]);
          }
        }
      } catch (readErr) {
        readStream.destroy();
        throw readErr;
      }
    }

    await new Promise((resolve, reject) => {
      writeStream.once('finish', resolve);
      writeStream.once('error', reject);
      writeStream.end();
    });
  } catch (err) {
    writeStream.destroy();
    await fs.remove(finalPath).catch(() => {});
    throw err;
  }

  info.status = 'completed';
  info.lastActivity = Date.now();
  info.finalFilename = finalFilename;
  await fs.writeJson(getInfoPath(uploadId), info);
  return {
    filename: finalFilename,
    filepath: `/uploads/videos/${finalFilename}`,
    fullPath: finalPath,
    originalName: info.filename,
    fileSize: info.fileSize
  };
}

async function cleanupUpload(uploadId) {
  if (!isValidUploadId(uploadId)) {
    return;
  }
  const info = await getUploadInfo(uploadId);
  if (info) {
    for (let i = 0; i < info.totalChunks; i++) {
      const chunkPath = getChunkPath(uploadId, i);
      if (await fs.pathExists(chunkPath)) {
        await fs.remove(chunkPath);
      }
    }
    await fs.remove(getInfoPath(uploadId));
  }
}

async function cleanupOldUploads(maxAgeMs = 24 * 60 * 60 * 1000, options = {}) {
  const {
    completedMaxAgeMs = 15 * 60 * 1000,
    orphanMaxAgeMs = 10 * 60 * 1000
  } = options;
  const validUploadIds = new Set();
  let cleanedInfos = 0;
  let cleanedOrphanChunks = 0;

  try {
    const now = Date.now();

    if (await fs.pathExists(INFO_DIR)) {
      const files = await fs.readdir(INFO_DIR);
      for (const file of files) {
        if (!file.endsWith('.json')) {
          continue;
        }
        const infoPath = path.join(INFO_DIR, file);
        try {
          const info = await fs.readJson(infoPath);
          if (!info || !isValidUploadId(info.uploadId)) {
            await fs.remove(infoPath).catch(() => {});
            cleanedInfos++;
            continue;
          }
          const lastActivity = info.lastActivity || info.createdAt || 0;
          if (info.status === 'completed') {
            if ((now - lastActivity) >= completedMaxAgeMs) {
              await cleanupUpload(info.uploadId);
              cleanedInfos++;
            } else {
              validUploadIds.add(info.uploadId);
            }
          } else if ((now - lastActivity) > maxAgeMs) {
            await cleanupUpload(info.uploadId);
            cleanedInfos++;
          } else {
            validUploadIds.add(info.uploadId);
          }
        } catch (e) {
          await fs.remove(infoPath).catch(() => {});
          cleanedInfos++;
        }
      }
    }

    if (await fs.pathExists(TEMP_DIR)) {
      const tempEntries = await fs.readdir(TEMP_DIR);
      for (const entry of tempEntries) {
        const match = entry.match(/^([a-f0-9]{32})_chunk_\d+$/i);
        if (!match) {
          continue;
        }
        const uploadId = match[1];
        if (validUploadIds.has(uploadId)) {
          continue;
        }
        if (await fs.pathExists(getInfoPath(uploadId))) {
          continue;
        }
        const chunkFilePath = path.join(TEMP_DIR, entry);
        try {
          const stat = await fs.stat(chunkFilePath);
          if (stat.isFile() && (now - stat.mtimeMs) >= orphanMaxAgeMs) {
            await fs.remove(chunkFilePath).catch(() => {});
            cleanedOrphanChunks++;
          }
        } catch (statErr) {
          if (statErr.code !== 'ENOENT') {
            console.error('Error checking orphan chunk:', statErr);
          }
        }
      }
    }
  } catch (error) {
    console.error('Error cleaning up old uploads:', error);
  }

  return { cleanedInfos, cleanedOrphanChunks };
}

const cleanupInterval = setInterval(() => {
  cleanupOldUploads(24 * 60 * 60 * 1000);
}, 60 * 60 * 1000);
if (typeof cleanupInterval.unref === 'function') {
  cleanupInterval.unref();
}

module.exports = {
  CHUNK_SIZE,
  isValidUploadId,
  initUpload,
  getUploadInfo,
  saveChunk,
  pauseUpload,
  mergeChunks,
  cleanupUpload,
  cleanupOldUploads,
  findExistingUpload
};
