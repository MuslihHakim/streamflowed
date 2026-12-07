const fs = require('fs-extra');
const path = require('path');
const ensureDirectories = () => {
  const dirs = [
    path.join(__dirname, '../public/uploads/videos'),
    path.join(__dirname, '../public/uploads/thumbnails'),
    path.join(__dirname, '../public/uploads/avatars'),
    path.join(__dirname, '../public/uploads/temp'),
    path.join(__dirname, '../public/uploads/temp/info'),
    path.join(__dirname, '../public/uploads/audio')
  ];
  dirs.forEach(dir => {
    fs.ensureDirSync(dir);
  });
};
const getUniqueFilename = (originalFilename) => {
  const timestamp = Date.now();
  const random = Math.floor(Math.random() * 1000000);
  const ext = path.extname(originalFilename);
  const basename = path.basename(originalFilename, ext)
    .replace(/[^a-z0-9]/gi, '-')
    .toLowerCase();
  return `${basename}-${timestamp}-${random}${ext}`;
};

const getUniqueFilenameWithNumber = (originalFilename, targetDir) => {
  const ext = path.extname(originalFilename);
  const basename = path.basename(originalFilename, ext);
  
  let finalFilename = originalFilename;
  let counter = 2;
  
  while (fs.existsSync(path.join(targetDir, finalFilename))) {
    finalFilename = `${basename} (${counter})${ext}`;
    counter++;
  }
  
  return finalFilename;
};

async function cleanupOrphanCloudTempFiles(maxAgeMs = 6 * 60 * 60 * 1000) {
  const videosDir = paths.videos;
  if (!await fs.pathExists(videosDir)) {
    return 0;
  }

  let removed = 0;
  try {
    const entries = await fs.readdir(videosDir);
    const now = Date.now();
    for (const entry of entries) {
      if (!/^temp_\d{13}_[a-z0-9]{1,12}$/.test(entry)) {
        continue;
      }
      const filePath = path.join(videosDir, entry);
      try {
        const stat = await fs.stat(filePath);
        if (stat.isFile() && (now - stat.mtimeMs) >= maxAgeMs) {
          await fs.remove(filePath).catch(() => {});
          removed++;
        }
      } catch (e) { }
    }
  } catch (error) {
    console.error('Error cleaning up orphan cloud temp files:', error);
  }
  return removed;
}

module.exports = {
  ensureDirectories,
  getUniqueFilename,
  getUniqueFilenameWithNumber,
  cleanupOrphanCloudTempFiles,
  paths: {
    videos: path.join(__dirname, '../public/uploads/videos'),
    thumbnails: path.join(__dirname, '../public/uploads/thumbnails'),
    avatars: path.join(__dirname, '../public/uploads/avatars'),
    temp: path.join(__dirname, '../public/uploads/temp'),
    tempInfo: path.join(__dirname, '../public/uploads/temp/info'),
    audio: path.join(__dirname, '../public/uploads/audio')
  }
};