const ffmpeg = require('fluent-ffmpeg');
const { getVideoDurationInSeconds } = require('get-video-duration');
const fs = require('fs');
const path = require('path');
const { getUniqueFilename, paths } = require('./storage');
const { configureFluentFfmpeg } = require('./ffmpegPaths');
configureFluentFfmpeg(ffmpeg);

const parseFrameRateValue = (rateStr) => {
  if (!rateStr || typeof rateStr !== 'string') {
    return null;
  }
  const trimmed = rateStr.trim();
  if (!trimmed || trimmed === '0/0') {
    return null;
  }
  if (trimmed.includes('/')) {
    const parts = trimmed.split('/');
    if (parts.length !== 2) return null;
    const num = parseFloat(parts[0]);
    const den = parseFloat(parts[1]);
    if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) {
      return null;
    }
    const fps = num / den;
    return Number.isFinite(fps) && fps > 0 ? Math.round(fps * 100) / 100 : null;
  }
  const value = parseFloat(trimmed);
  return Number.isFinite(value) && value > 0 ? Math.round(value * 100) / 100 : null;
};

const extractVideoMetadata = (filepath, timeoutMs = 30000) => {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error('ffprobe timeout'));
      }
    }, timeoutMs);

    ffmpeg.ffprobe(filepath, (err, metadata) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      if (err) {
        return reject(err);
      }

      const streams = (metadata && Array.isArray(metadata.streams)) ? metadata.streams : [];
      const formatInfo = (metadata && metadata.format) ? metadata.format : {};
      const videoStream = streams.find(s => s.codec_type === 'video') || null;
      const audioStream = streams.find(s => s.codec_type === 'audio') || null;

      const parsedDuration = parseFloat(formatInfo.duration);
      const duration = Number.isFinite(parsedDuration) ? parsedDuration : 0;
      const format = formatInfo.format_name || '';
      const resolution = (videoStream && videoStream.width && videoStream.height)
        ? `${videoStream.width}x${videoStream.height}`
        : '';

      const rawBitrate = formatInfo.bit_rate || (videoStream && videoStream.bit_rate);
      const parsedBitrate = rawBitrate ? parseInt(rawBitrate, 10) : NaN;
      const bitrate = Number.isFinite(parsedBitrate) && parsedBitrate > 0
        ? Math.round(parsedBitrate / 1000)
        : null;

      const fps = videoStream
        ? (parseFrameRateValue(videoStream.avg_frame_rate) || parseFrameRateValue(videoStream.r_frame_rate))
        : null;

      resolve({
        duration,
        format,
        resolution,
        bitrate,
        fps,
        video_codec: videoStream && videoStream.codec_name ? String(videoStream.codec_name).toLowerCase() : null,
        audio_codec: audioStream && audioStream.codec_name ? String(audioStream.codec_name).toLowerCase() : null,
        pix_fmt: videoStream && videoStream.pix_fmt ? String(videoStream.pix_fmt).toLowerCase() : null
      });
    });
  });
};

const getVideoInfo = async (filepath) => {
  try {
    const stats = fs.statSync(filepath);
    const fileSizeInBytes = stats.size;
    let duration = 0;
    try {
      const metadata = await extractVideoMetadata(filepath);
      duration = metadata.duration || 0;
      return {
        ...metadata,
        duration,
        fileSize: fileSizeInBytes
      };
    } catch (probeErr) {
      duration = await getVideoDurationInSeconds(filepath);
      return {
        duration,
        fileSize: fileSizeInBytes
      };
    }
  } catch (error) {
    console.error('Error getting video info:', error);
    throw error;
  }
};
const generateThumbnail = (videoPath, thumbnailName) => {
  return new Promise((resolve, reject) => {
    const thumbnailPath = path.join(paths.thumbnails, thumbnailName);
    ffmpeg(videoPath)
      .screenshots({
        count: 1,
        folder: paths.thumbnails,
        filename: thumbnailName,
        size: '320x180'
      })
      .on('end', () => {
        resolve(thumbnailPath);
      })
      .on('error', (err) => {
        console.error('Error generating thumbnail:', err);
        reject(err);
      });
  });
};

const generateImageThumbnail = (imagePath, thumbnailName) => {
  return new Promise((resolve, reject) => {
    const thumbnailPath = path.join(paths.thumbnails, thumbnailName);
    ffmpeg(imagePath)
      .outputOptions([
        '-vf', 'scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2'
      ])
      .output(thumbnailPath)
      .on('end', () => {
        resolve(thumbnailPath);
      })
      .on('error', (err) => {
        console.error('Error generating image thumbnail:', err);
        reject(err);
      })
      .run();
  });
};

module.exports = {
  getVideoInfo,
  extractVideoMetadata,
  parseFrameRateValue,
  generateThumbnail,
  generateImageThumbnail
};