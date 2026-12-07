const fs = require('fs');
const { execFileSync } = require('child_process');
const ffmpegInstaller = require('@ffmpeg-installer/ffmpeg');
const ffprobeInstaller = require('@ffprobe-installer/ffprobe');

function resolveBinary(envVar, systemCandidates, fallbackPath) {
  const configured = process.env[envVar];
  if (configured && fs.existsSync(configured)) {
    return configured;
  }
  for (const candidate of systemCandidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return fallbackPath;
}

const ffmpegPath = resolveBinary(
  'FFMPEG_PATH',
  ['/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg'],
  ffmpegInstaller.path
);

const ffprobePath = resolveBinary(
  'FFPROBE_PATH',
  ['/usr/bin/ffprobe', '/usr/local/bin/ffprobe'],
  ffprobeInstaller.path
);

let cachedFFmpegVersion;

function configureFluentFfmpeg(ffmpegInstance) {
  ffmpegInstance.setFfmpegPath(ffmpegPath);
  ffmpegInstance.setFfprobePath(ffprobePath);
  return ffmpegInstance;
}

function getFFmpegVersion() {
  if (cachedFFmpegVersion !== undefined) {
    return cachedFFmpegVersion;
  }

  try {
    const output = execFileSync(ffmpegPath, ['-version'], {
      encoding: 'utf8',
      timeout: 5000
    });
    const firstLine = (output || '').split(/\r?\n/)[0] || '';
    const match = firstLine.match(/ffmpeg version\s+(?:[a-zA-Z0-9]+:)?(\d+)\.(\d+)(?:\.(\d+))?/i);
    if (!match) {
      cachedFFmpegVersion = null;
      return cachedFFmpegVersion;
    }

    cachedFFmpegVersion = {
      major: parseInt(match[1], 10),
      minor: parseInt(match[2], 10),
      patch: match[3] ? parseInt(match[3], 10) : 0,
      raw: firstLine.trim()
    };
    return cachedFFmpegVersion;
  } catch (error) {
    cachedFFmpegVersion = null;
    return cachedFFmpegVersion;
  }
}

function supportsEnhancedRtmpHevc() {
  const version = getFFmpegVersion();
  if (!version) {
    return false;
  }
  return version.major > 6 || (version.major === 6 && version.minor >= 1);
}

module.exports = {
  ffmpegPath,
  ffprobePath,
  configureFluentFfmpeg,
  getFFmpegVersion,
  supportsEnhancedRtmpHevc
};
