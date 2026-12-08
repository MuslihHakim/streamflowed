const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const { db } = require('../db/database');
const Stream = require('../models/Stream');
const Playlist = require('../models/Playlist');
const Video = require('../models/Video');
const { ffmpegPath, ffprobePath, supportsEnhancedRtmpHevc } = require('../utils/ffmpegPaths');

function shuffleArray(array) {
  const shuffled = [...array];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
}

const activeStreams = new Map();
const streamLogs = new Map();
const streamRetryCount = new Map();
const retryTimeouts = new Map();
const manuallyStoppingStreams = new Set();
const startingStreams = new Set();
const restartingStreams = new Set();

const MAX_LOG_LINES = 50;
const MAX_RECENT_STDERR = 5;
const MAX_RETRY_ATTEMPTS = Math.max(15, parseInt(process.env.MAX_STREAM_RETRY_ATTEMPTS, 10) || 120);
const BASE_RETRY_DELAY = 2000;
const MAX_RETRY_DELAY = 30000;
const HEALTH_CHECK_INTERVAL = 30000;
const STALE_THRESHOLD_MS = Math.max(30000, parseInt(process.env.STREAM_STALE_THRESHOLD_MS, 10) || 90 * 1000);
const SYNC_INTERVAL = 60000;
const STREAM_START_TIMEOUT = Math.max(15000, parseInt(process.env.STREAM_START_TIMEOUT_MS, 10) || 45000);
const RETRY_RESET_STABLE_MS = 2 * 60 * 1000;
const RESUME_STATE_MAX_AGE_MS = Math.max(60000, parseInt(process.env.AUTO_RESUME_MAX_AGE_MS, 10) || 15 * 60 * 1000);
const RESUME_STATE_PATH = path.join(__dirname, '..', 'temp', 'resume-streams.json');

const YOUTUBE_COPY_ALLOWED_AUDIO_CODECS = new Set(['aac', 'mp3']);

let schedulerService = null;
let syncIntervalId = null;
let healthCheckIntervalId = null;
let initialized = false;

function setSchedulerService(service) {
  schedulerService = service;

  if (!initialized) {
    initialized = true;
    syncIntervalId = setInterval(syncStreamStatuses, SYNC_INTERVAL);
    healthCheckIntervalId = setInterval(healthCheckStreams, HEALTH_CHECK_INTERVAL);
  }
}

function redactStreamSecrets(text) {
  return String(text || '').replace(/(rtmps?:\/\/[^/\s]+\/[^/\s]+\/)[^\s'"]+/gi, '$1[REDACTED]');
}

function addStreamLog(streamId, message) {
  if (!streamLogs.has(streamId)) {
    streamLogs.set(streamId, []);
  }
  const safeMessage = redactStreamSecrets(message);
  const logs = streamLogs.get(streamId);
  logs.push({ timestamp: new Date().toISOString(), message: safeMessage });
  if (logs.length > MAX_LOG_LINES) {
    logs.shift();
  }
}

function logStreamEvent(streamId, message, level = 'log') {
  addStreamLog(streamId, message);
  const safe = redactStreamSecrets(message);
  const line = `[Stream ${streamId}] ${safe}`;
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

function getStreamLogs(streamId) {
  return streamLogs.get(streamId) || [];
}

function cleanupStreamData(streamId) {
  const pendingRetry = retryTimeouts.get(streamId);
  if (pendingRetry) {
    clearTimeout(pendingRetry);
    retryTimeouts.delete(streamId);
  }
  streamRetryCount.delete(streamId);
  manuallyStoppingStreams.delete(streamId);
  startingStreams.delete(streamId);
  restartingStreams.delete(streamId);
}

function getRetryDelay(retryCount) {
  const delay = Math.min(BASE_RETRY_DELAY * Math.pow(1.5, retryCount), MAX_RETRY_DELAY);
  return delay + Math.random() * 1000;
}

function getProjectRoot() {
  return path.resolve(__dirname, '..');
}

function resolvePublicFilePath(relativePath) {
  if (!relativePath) {
    throw new Error('Missing media filepath');
  }

  const relPath = relativePath.startsWith('/') ? relativePath.substring(1) : relativePath;
  return path.join(getProjectRoot(), 'public', relPath);
}

function isYouTubeDestination(stream) {
  if (stream && stream.is_youtube_api) {
    return true;
  }

  const rtmpUrl = ((stream && stream.rtmp_url) || '').toLowerCase();
  return rtmpUrl.includes('youtube.com');
}

function isProgressLogLine(line) {
  return line.includes('frame=') || line.includes('time=') || line.includes('speed=');
}

function extractProgressMarker(line) {
  if (!line) {
    return null;
  }
  const frameMatch = line.match(/frame=\s*(\d+)/i);
  const timeMatch = line.match(/time=\s*([0-9:.+-]+|N\/A)/i);
  if (!frameMatch && !timeMatch) {
    return null;
  }
  const frame = frameMatch ? frameMatch[1] : '';
  const time = timeMatch ? timeMatch[1] : '';
  if (!frame && (!time || time === 'N/A')) {
    return null;
  }
  return `${frame}|${time}`;
}

function buildMediaLabel(media, index, type) {
  if (media && media.title) {
    return `${type} "${media.title}"`;
  }

  return `${type} #${index + 1}`;
}

function getAllowedYouTubeCopyVideoCodecs(hevcSupported = supportsEnhancedRtmpHevc()) {
  return new Set(hevcSupported ? ['h264', 'hevc'] : ['h264']);
}

function isSupportedYouTubePixelFormat(pixFmt, videoCodec = 'h264') {
  const normalized = (pixFmt || '').toLowerCase();
  if (normalized === 'yuv420p' || normalized === 'yuvj420p') {
    return true;
  }
  if ((videoCodec || '').toLowerCase() === 'hevc' && normalized === 'yuv420p10le') {
    return true;
  }
  return false;
}

function parseResolution(resolution) {
  const match = typeof resolution === 'string' && resolution.trim().match(/^(\d{2,4})x(\d{2,4})$/i);
  if (!match) {
    return { width: 1280, height: 720, label: '1280x720' };
  }
  const rawW = Math.min(7680, Math.max(16, parseInt(match[1], 10)));
  const rawH = Math.min(7680, Math.max(16, parseInt(match[2], 10)));
  const width = rawW - (rawW % 2);
  const height = rawH - (rawH % 2);
  return { width, height, label: `${width}x${height}` };
}

function computeH264Level(resolution, fps = 30) {
  const { width, height } = parseResolution(resolution);
  const parsedFps = Number(fps);
  const effectiveFps = Number.isFinite(parsedFps) && parsedFps > 0
    ? Math.min(60, Math.max(1, parsedFps))
    : 30;
  const mbFrame = Math.ceil(width / 16) * Math.ceil(height / 16);
  const mbSec = mbFrame * effectiveFps;

  if (mbFrame <= 8192 && mbSec <= 245760) return '4.1';
  if (mbFrame <= 8704 && mbSec <= 522240) return '4.2';
  if (mbFrame <= 22080 && mbSec <= 589824) return '5.0';
  if (mbFrame <= 36864 && mbSec <= 983040) return '5.1';
  return '5.2';
}

function buildTranscodeScaleFilter(resolution) {
  const { width, height } = parseResolution(resolution);
  return `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1`;
}

function escapeConcatPath(filePath) {
  return String(filePath).replace(/\\/g, '/').replace(/'/g, "'\\''");
}

function parseFrameRate(videoStream) {
  if (!videoStream) {
    return null;
  }
  const candidates = [videoStream.avg_frame_rate, videoStream.r_frame_rate];
  for (const raw of candidates) {
    if (!raw || typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '0/0') continue;
    if (trimmed.includes('/')) {
      const [numStr, denStr] = trimmed.split('/');
      const num = parseFloat(numStr);
      const den = parseFloat(denStr);
      if (Number.isFinite(num) && Number.isFinite(den) && den !== 0) {
        const fps = num / den;
        if (Number.isFinite(fps) && fps > 0) {
          return fps;
        }
      }
    } else {
      const val = parseFloat(trimmed);
      if (Number.isFinite(val) && val > 0) {
        return val;
      }
    }
  }
  return null;
}

function isRtmpUrl(url) {
  return /^rtmps?:\/\//i.test(String(url || '').trim());
}

function getRtmpOutputArgs(rtmpUrl) {
  if (!isRtmpUrl(rtmpUrl)) {
    return [];
  }
  return ['-rtmp_live', 'live', '-rw_timeout', '15000000'];
}

function getPrimaryStream(probeData, codecType) {
  return (probeData && probeData.streams ? probeData.streams : []).find(stream => stream.codec_type === codecType) || null;
}

function buildCopyModeCompatibilityError(label, detail) {
  return `${label} tidak kompatibel dengan YouTube: ${detail}.`;
}

function createUnsupportedCopyModeError(message) {
  const error = new Error(message);
  error.code = 'UNSUPPORTED_COPY_MODE_MEDIA';
  return error;
}

function getRelevantStartupLog(line) {
  const trimmed = (line || '').trim();
  if (!trimmed || isProgressLogLine(trimmed)) {
    return null;
  }

  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith('press [q]') ||
    lower.startsWith('input #') ||
    lower.startsWith('output #') ||
    lower.startsWith('metadata:') ||
    lower.startsWith('stream mapping:')
  ) {
    return null;
  }

  return trimmed;
}

function buildStartupFailureMessage(startupState, fallbackMessage = null) {
  const detail = startupState.lastErrorLine || startupState.lastLogLine || fallbackMessage;
  if (detail) {
    return `FFmpeg gagal memulai stream: ${detail}`;
  }

  return 'FFmpeg gagal memulai stream';
}

function runFFprobe(filePath) {
  return new Promise((resolve, reject) => {
    const ffprobeProcess = spawn(ffprobePath, [
      '-v', 'error',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      filePath
    ], {
      detached: false,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stdout = '';
    let stderr = '';

    ffprobeProcess.stdout.on('data', (data) => {
      stdout += data.toString();
    });

    ffprobeProcess.stderr.on('data', (data) => {
      stderr += data.toString();
    });

    ffprobeProcess.on('error', (error) => {
      reject(error);
    });

    ffprobeProcess.on('exit', (code) => {
      if (code !== 0) {
        return reject(new Error(stderr.trim() || `ffprobe exited with code ${code}`));
      }

      try {
        resolve(JSON.parse(stdout));
      } catch (error) {
        reject(error);
      }
    });
  });
}

async function probeMediaSafely(filePath) {
  try {
    return await runFFprobe(filePath);
  } catch (error) {
    return null;
  }
}

function validateYouTubeCopyVideoProbe(probeData, label, options = {}) {
  const videoStream = getPrimaryStream(probeData, 'video');
  if (!videoStream) {
    return buildCopyModeCompatibilityError(label, 'video stream tidak ditemukan');
  }

  const hevcSupported = options.hevcSupported !== undefined ? options.hevcSupported : supportsEnhancedRtmpHevc();
  const allowedVideoCodecs = getAllowedYouTubeCopyVideoCodecs(hevcSupported);
  const videoCodec = (videoStream.codec_name || '').toLowerCase();
  if (!allowedVideoCodecs.has(videoCodec)) {
    return buildCopyModeCompatibilityError(
      label,
      `codec video ${videoCodec || 'unknown'} tidak didukung di copy mode (gunakan H.264${hevcSupported ? ' atau HEVC/H.265' : ''} atau aktifkan Advanced Settings — catatan: transcode 4K tanpa GPU berisiko CPU overload)`
    );
  }

  if (!isSupportedYouTubePixelFormat(videoStream.pix_fmt, videoCodec)) {
    return buildCopyModeCompatibilityError(
      label,
      `pixel format ${videoStream.pix_fmt || 'unknown'} tidak didukung (gunakan yuv420p${videoCodec === 'hevc' ? ' atau yuv420p10le' : ''})`
    );
  }

  const audioStream = getPrimaryStream(probeData, 'audio');
  if (audioStream) {
    const audioCodec = (audioStream.codec_name || '').toLowerCase();
    if (!YOUTUBE_COPY_ALLOWED_AUDIO_CODECS.has(audioCodec)) {
      return buildCopyModeCompatibilityError(
        label,
        `codec audio ${audioCodec || 'unknown'} tidak didukung (gunakan AAC atau MP3, atau aktifkan Advanced Settings)`
      );
    }
  }

  return null;
}

function validateYouTubeCopyAudioProbe(probeData, label) {
  const audioStream = getPrimaryStream(probeData, 'audio');
  if (!audioStream) {
    return buildCopyModeCompatibilityError(label, 'audio stream tidak ditemukan');
  }

  const audioCodec = (audioStream.codec_name || '').toLowerCase();
  if (!YOUTUBE_COPY_ALLOWED_AUDIO_CODECS.has(audioCodec)) {
    return buildCopyModeCompatibilityError(label, `codec audio ${audioCodec || 'unknown'} tidak didukung`);
  }

  return null;
}

function validatePlaylistCopyConsistency(
  referenceStream,
  currentStream,
  label,
  referenceAudioStream = null,
  currentAudioStream = null,
  checkAudio = false
) {
  const mismatches = [];

  if ((currentStream.codec_name || '').toLowerCase() !== (referenceStream.codec_name || '').toLowerCase()) {
    mismatches.push('codec video berbeda');
  }

  if (currentStream.width !== referenceStream.width || currentStream.height !== referenceStream.height) {
    mismatches.push('resolusi berbeda');
  }

  if ((currentStream.pix_fmt || '').toLowerCase() !== (referenceStream.pix_fmt || '').toLowerCase()) {
    mismatches.push('pixel format berbeda');
  }

  const refFps = parseFrameRate(referenceStream);
  const curFps = parseFrameRate(currentStream);
  if (refFps !== null && curFps !== null) {
    if (Math.abs(refFps - curFps) > 0.15) {
      mismatches.push('frame rate berbeda');
    }
  } else if ((referenceStream.avg_frame_rate || referenceStream.r_frame_rate || null) !== (currentStream.avg_frame_rate || currentStream.r_frame_rate || null)) {
    mismatches.push('frame rate berbeda');
  }

  if (checkAudio) {
    const hasRefAudio = Boolean(referenceAudioStream);
    const hasCurAudio = Boolean(currentAudioStream);
    if (hasRefAudio !== hasCurAudio) {
      mismatches.push('ketersediaan audio berbeda');
    } else if (hasRefAudio && hasCurAudio) {
      const refCodec = (referenceAudioStream.codec_name || '').toLowerCase();
      const curCodec = (currentAudioStream.codec_name || '').toLowerCase();
      if (
        refCodec !== curCodec ||
        String(referenceAudioStream.sample_rate || '') !== String(currentAudioStream.sample_rate || '') ||
        Number(referenceAudioStream.channels || 0) !== Number(currentAudioStream.channels || 0)
      ) {
        mismatches.push('parameter audio berbeda');
      }
    }
  }

  if (mismatches.length === 0) {
    return null;
  }

  return `${label} tidak bisa digabung aman di copy mode YouTube karena ${mismatches.join(', ')}.`;
}

async function validateCopyModeCompatibility(stream) {
  return validateCopyModeCompatibilityForInput({
    videoId: stream.video_id,
    useAdvancedSettings: stream.use_advanced_settings,
    isYouTubeApi: stream.is_youtube_api,
    rtmpUrl: stream.rtmp_url
  });
}

async function validateCopyModeCompatibilityForInput({
  videoId,
  useAdvancedSettings = false,
  isYouTubeApi = false,
  rtmpUrl = ''
}) {
  if (useAdvancedSettings || !isYouTubeDestination({ is_youtube_api: isYouTubeApi, rtmp_url: rtmpUrl })) {
    return;
  }

  const playlist = await Playlist.findByIdWithVideos(videoId);

  if (playlist) {
    if (!playlist.videos || playlist.videos.length === 0) {
      throw new Error('Playlist is empty');
    }

    const checkAudioConsistency = !playlist.audios || playlist.audios.length === 0;
    let referenceVideoStream = null;
    let referenceAudioStream = null;

    for (let index = 0; index < playlist.videos.length; index++) {
      const video = playlist.videos[index];
      const probeData = await runFFprobe(resolvePublicFilePath(video.filepath));
      const label = buildMediaLabel(video, index, 'Video');
      const compatibilityError = validateYouTubeCopyVideoProbe(probeData, label);

      if (compatibilityError) {
        throw createUnsupportedCopyModeError(compatibilityError);
      }

      const currentVideoStream = getPrimaryStream(probeData, 'video');
      const currentAudioStream = getPrimaryStream(probeData, 'audio');
      if (!referenceVideoStream) {
        referenceVideoStream = currentVideoStream;
        referenceAudioStream = currentAudioStream;
      } else {
        const consistencyError = validatePlaylistCopyConsistency(
          referenceVideoStream,
          currentVideoStream,
          label,
          referenceAudioStream,
          currentAudioStream,
          checkAudioConsistency
        );
        if (consistencyError) {
          throw createUnsupportedCopyModeError(consistencyError);
        }
      }
    }

    for (let index = 0; index < (playlist.audios || []).length; index++) {
      const audio = playlist.audios[index];
      const probeData = await runFFprobe(resolvePublicFilePath(audio.filepath));
      const label = buildMediaLabel(audio, index, 'Audio');
      const compatibilityError = validateYouTubeCopyAudioProbe(probeData, label);

      if (compatibilityError) {
        throw createUnsupportedCopyModeError(compatibilityError);
      }
    }

    return;
  }

  const video = await Video.findById(videoId);
  if (!video) {
    throw new Error('Video not found');
  }

  const compatibilityError = validateYouTubeCopyVideoProbe(
    await runFFprobe(resolvePublicFilePath(video.filepath)),
    buildMediaLabel(video, 0, 'Video')
  );

  if (compatibilityError) {
    throw createUnsupportedCopyModeError(compatibilityError);
  }
}

function waitForStreamStartup(streamId, ffmpegProcess, startupState) {
  return new Promise((resolve, reject) => {
    let settled = false;

    const finishResolve = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      startupState.started = true;
      resolve();
    };

    const finishReject = (message) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      reject(new Error(message));
    };

    const timer = setTimeout(() => {
      finishReject(buildStartupFailureMessage(
        startupState,
        `tidak ada progres FFmpeg dalam ${Math.round(STREAM_START_TIMEOUT / 1000)} detik`
      ));
    }, STREAM_START_TIMEOUT);

    startupState.resolve = finishResolve;
    startupState.reject = finishReject;
  });
}

function resolveEmbeddedAudioPlan(probeData, stream, isTranscode, audioBitrate = '128k') {
  const audioStream = probeData ? getPrimaryStream(probeData, 'audio') : null;
  const needsAudioTrack = isYouTubeDestination(stream);

  if (probeData && !audioStream) {
    if (needsAudioTrack) {
      return {
        extraInputs: ['-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000'],
        mapArgs: ['-map', '0:v:0', '-map', '1:a:0'],
        audioArgs: ['-c:a', 'aac', '-b:a', isTranscode ? audioBitrate : '128k', '-ar', '48000', '-ac', '2'],
        extraOutputFlags: stream.loop_video ? [] : ['-shortest']
      };
    }
    return {
      extraInputs: [],
      mapArgs: [],
      audioArgs: ['-an'],
      extraOutputFlags: []
    };
  }

  if (isTranscode) {
    return {
      extraInputs: [],
      mapArgs: [],
      audioArgs: ['-c:a', 'aac', '-b:a', audioBitrate, '-ar', '48000', '-ac', '2'],
      extraOutputFlags: []
    };
  }

  if (audioStream) {
    const codec = (audioStream.codec_name || '').toLowerCase();
    if (codec === 'aac') {
      return {
        extraInputs: [],
        mapArgs: [],
        audioArgs: ['-c:a', 'copy', '-bsf:a', 'aac_adtstoasc'],
        extraOutputFlags: []
      };
    }
    if (codec === 'mp3') {
      return {
        extraInputs: [],
        mapArgs: [],
        audioArgs: ['-c:a', 'copy'],
        extraOutputFlags: []
      };
    }
    return {
      extraInputs: [],
      mapArgs: [],
      audioArgs: ['-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2'],
      extraOutputFlags: []
    };
  }

  return {
    extraInputs: [],
    mapArgs: [],
    audioArgs: ['-c:a', 'copy'],
    extraOutputFlags: []
  };
}

function resolveBackgroundAudioArgs(audioProbeResults, fallbackBitrate = '192k') {
  const codecs = new Set();
  for (const probeData of audioProbeResults) {
    const audioStream = probeData ? getPrimaryStream(probeData, 'audio') : null;
    if (audioStream && audioStream.codec_name) {
      codecs.add(audioStream.codec_name.toLowerCase());
    } else {
      codecs.add('unknown');
    }
  }

  if (codecs.size === 1 && codecs.has('aac')) {
    return ['-c:a', 'copy', '-bsf:a', 'aac_adtstoasc'];
  }
  if (codecs.size === 1 && codecs.has('mp3')) {
    return ['-c:a', 'copy'];
  }
  return ['-c:a', 'aac', '-b:a', fallbackBitrate, '-ar', '48000', '-ac', '2'];
}

function buildTranscodeVideoArgs(stream) {
  const res = parseResolution(stream.resolution);
  const rawBitrate = parseInt(stream.bitrate, 10);
  const bitrate = Number.isFinite(rawBitrate) ? Math.min(60000, Math.max(500, rawBitrate)) : 2500;
  const rawFps = parseInt(stream.fps, 10);
  const fps = Number.isFinite(rawFps) ? Math.min(60, Math.max(1, rawFps)) : 30;
  const maxDim = Math.max(res.width, res.height);
  const preset = process.env.FFMPEG_TRANSCODE_PRESET || (maxDim >= 2160 ? 'ultrafast' : (maxDim >= 1440 ? 'superfast' : 'veryfast'));
  const level = computeH264Level(res.label, fps);
  const audioBitrate = maxDim >= 1440 ? '192k' : '128k';

  return {
    res,
    audioBitrate,
    videoArgs: [
      '-c:v', 'libx264',
      '-preset', preset,
      '-tune', 'zerolatency',
      '-threads', '0',
      '-profile:v', 'high',
      '-level', level,
      '-b:v', `${bitrate}k`,
      '-maxrate', `${Math.round(bitrate * 1.1)}k`,
      '-bufsize', `${bitrate * 2}k`,
      '-pix_fmt', 'yuv420p',
      '-g', String(fps * 2),
      '-keyint_min', String(fps),
      '-sc_threshold', '0',
      '-vf', buildTranscodeScaleFilter(res.label),
      '-r', String(fps)
    ]
  };
}

async function buildFFmpegArgsForPlaylist(stream, playlist) {
  if (!playlist.videos || playlist.videos.length === 0) {
    throw new Error('Playlist is empty');
  }

  const projectRoot = path.resolve(__dirname, '..');
  const rtmpUrl = `${stream.rtmp_url.replace(/\/$/, '')}/${stream.stream_key}`;
  const tempDir = path.join(projectRoot, 'temp');

  if (!fs.existsSync(tempDir)) {
    fs.mkdirSync(tempDir, { recursive: true });
  }

  const videoPaths = [];
  const videos = playlist.is_shuffle ? shuffleArray(playlist.videos) : playlist.videos;

  for (const video of videos) {
    const relPath = video.filepath.startsWith('/') ? video.filepath.substring(1) : video.filepath;
    const fullPath = path.join(projectRoot, 'public', relPath);
    if (!fs.existsSync(fullPath)) {
      throw new Error(`Video file not found: ${fullPath}`);
    }
    videoPaths.push(fullPath);
  }

  const concatFile = path.join(tempDir, `playlist_${stream.id}.txt`);
  let content = '';
  for (const vp of videoPaths) {
    content += `file '${escapeConcatPath(vp)}'\n`;
  }
  fs.writeFileSync(concatFile, content);

  const loopValue = stream.loop_video ? '-1' : '0';
  const hasAudio = playlist.audios && playlist.audios.length > 0;
  const rtmpOutputArgs = getRtmpOutputArgs(rtmpUrl);

  if (!hasAudio) {
    const firstVideoProbe = await probeMediaSafely(videoPaths[0]);
    const isTranscode = Boolean(stream.use_advanced_settings);
    const transcodeConfig = isTranscode ? buildTranscodeVideoArgs(stream) : null;
    const audioPlan = resolveEmbeddedAudioPlan(
      firstVideoProbe,
      stream,
      isTranscode,
      transcodeConfig ? transcodeConfig.audioBitrate : '128k'
    );

    const videoArgs = isTranscode ? transcodeConfig.videoArgs : ['-c:v', 'copy'];

    return [
      '-nostdin',
      '-loglevel', 'warning',
      '-stats',
      '-re',
      '-fflags', '+genpts+discardcorrupt',
      '-avoid_negative_ts', 'make_zero',
      '-stream_loop', loopValue,
      '-f', 'concat',
      '-safe', '0',
      '-i', concatFile,
      ...audioPlan.extraInputs,
      ...audioPlan.mapArgs,
      ...videoArgs,
      ...audioPlan.audioArgs,
      ...audioPlan.extraOutputFlags,
      '-max_muxing_queue_size', '4096',
      '-f', 'flv',
      '-flvflags', 'no_duration_filesize',
      ...rtmpOutputArgs,
      rtmpUrl
    ];
  }

  const audioPaths = [];
  const audios = playlist.is_shuffle ? shuffleArray(playlist.audios) : playlist.audios;

  for (const audio of audios) {
    const relPath = audio.filepath.startsWith('/') ? audio.filepath.substring(1) : audio.filepath;
    const fullPath = path.join(projectRoot, 'public', relPath);
    if (!fs.existsSync(fullPath)) {
      throw new Error(`Audio file not found: ${fullPath}`);
    }
    audioPaths.push(fullPath);
  }

  const audioConcatFile = path.join(tempDir, `playlist_audio_${stream.id}.txt`);
  let audioContent = '';
  for (const ap of audioPaths) {
    audioContent += `file '${escapeConcatPath(ap)}'\n`;
  }
  fs.writeFileSync(audioConcatFile, audioContent);

  const audioProbeResults = await Promise.all(audioPaths.map(probeMediaSafely));
  const isTranscode = Boolean(stream.use_advanced_settings);
  const transcodeConfig = isTranscode ? buildTranscodeVideoArgs(stream) : null;
  const bgAudioArgs = resolveBackgroundAudioArgs(
    audioProbeResults,
    transcodeConfig ? transcodeConfig.audioBitrate : '192k'
  );
  const videoArgs = isTranscode ? transcodeConfig.videoArgs : ['-c:v', 'copy'];
  const shortestFlags = stream.loop_video ? [] : ['-shortest'];

  return [
    '-nostdin',
    '-loglevel', 'warning',
    '-stats',
    '-re',
    '-fflags', '+genpts+discardcorrupt',
    '-avoid_negative_ts', 'make_zero',
    '-stream_loop', loopValue,
    '-f', 'concat',
    '-safe', '0',
    '-i', concatFile,
    '-re',
    '-stream_loop', '-1',
    '-f', 'concat',
    '-safe', '0',
    '-i', audioConcatFile,
    '-map', '0:v:0',
    '-map', '1:a:0',
    ...videoArgs,
    ...bgAudioArgs,
    ...shortestFlags,
    '-max_muxing_queue_size', '4096',
    '-f', 'flv',
    '-flvflags', 'no_duration_filesize',
    ...rtmpOutputArgs,
    rtmpUrl
  ];
}

async function buildFFmpegArgs(stream) {
  const streamWithVideo = await Stream.getStreamWithVideo(stream.id);

  if (streamWithVideo && streamWithVideo.video_type === 'playlist') {
    const playlist = await Playlist.findByIdWithVideos(stream.video_id);
    if (!playlist) {
      throw new Error('Playlist not found');
    }
    return await buildFFmpegArgsForPlaylist(stream, playlist);
  }

  const video = await Video.findById(stream.video_id);
  if (!video) {
    throw new Error('Video not found');
  }

  const relPath = video.filepath.startsWith('/') ? video.filepath.substring(1) : video.filepath;
  const projectRoot = path.resolve(__dirname, '..');
  const videoPath = path.join(projectRoot, 'public', relPath);

  if (!fs.existsSync(videoPath)) {
    throw new Error(`Video file not found: ${videoPath}`);
  }

  const rtmpUrl = `${stream.rtmp_url.replace(/\/$/, '')}/${stream.stream_key}`;
  const loopValue = stream.loop_video ? '-1' : '0';
  const rtmpOutputArgs = getRtmpOutputArgs(rtmpUrl);
  const videoProbe = await probeMediaSafely(videoPath);

  const isTranscode = Boolean(stream.use_advanced_settings);
  const transcodeConfig = isTranscode ? buildTranscodeVideoArgs(stream) : null;
  const audioPlan = resolveEmbeddedAudioPlan(
    videoProbe,
    stream,
    isTranscode,
    transcodeConfig ? transcodeConfig.audioBitrate : '128k'
  );
  const videoArgs = isTranscode ? transcodeConfig.videoArgs : ['-c:v', 'copy'];

  return [
    '-nostdin',
    '-loglevel', 'warning',
    '-stats',
    '-re',
    '-fflags', '+genpts+discardcorrupt',
    '-avoid_negative_ts', 'make_zero',
    '-stream_loop', loopValue,
    '-i', videoPath,
    ...audioPlan.extraInputs,
    ...audioPlan.mapArgs,
    ...videoArgs,
    ...audioPlan.audioArgs,
    ...audioPlan.extraOutputFlags,
    '-max_muxing_queue_size', '4096',
    '-f', 'flv',
    '-flvflags', 'no_duration_filesize',
    ...rtmpOutputArgs,
    rtmpUrl
  ];
}

async function killFFmpegProcess(streamId, streamData) {
  return new Promise((resolve) => {
    if (!streamData || !streamData.process) {
      resolve(true);
      return;
    }

    const proc = streamData.process;

    if (proc.exitCode !== null) {
      resolve(true);
      return;
    }

    let resolved = false;
    const cleanup = () => {
      if (!resolved) {
        resolved = true;
        resolve(true);
      }
    };

    proc.once('exit', cleanup);
    proc.once('error', cleanup);

    try {
      proc.kill('SIGTERM');
    } catch (e) { }

    setTimeout(() => {
      if (!resolved) {
        try {
          if (proc.exitCode === null) {
            proc.kill('SIGKILL');
          }
        } catch (e) { }
      }
    }, 3000);

    setTimeout(cleanup, 5000);
  });
}

function scheduleRetry(streamId, baseUrl, userId) {
  const existingRetryTimer = retryTimeouts.get(streamId);
  if (existingRetryTimer) {
    clearTimeout(existingRetryTimer);
    retryTimeouts.delete(streamId);
  }

  const retryCount = streamRetryCount.get(streamId) || 0;
  if (retryCount >= MAX_RETRY_ATTEMPTS) {
    logStreamEvent(streamId, `Max retries (${MAX_RETRY_ATTEMPTS}) reached, marking stream offline`, 'error');
    Stream.findById(streamId)
      .then((s) => (s ? saveStreamHistory(s).catch(() => {}) : null))
      .catch(() => {})
      .finally(() => {
        Stream.updateStatus(streamId, 'offline', userId).catch(() => {});
        if (schedulerService) {
          schedulerService.handleStreamStopped(streamId);
        }
        cleanupTempFiles(streamId);
        cleanupStreamData(streamId);
      });
    return;
  }

  streamRetryCount.set(streamId, retryCount + 1);
  const delay = getRetryDelay(retryCount);
  logStreamEvent(streamId, `Retry #${retryCount + 1}/${MAX_RETRY_ATTEMPTS} scheduled in ${Math.round(delay / 1000)}s`, 'warn');

  const timeoutId = setTimeout(async () => {
    retryTimeouts.delete(streamId);
    try {
      if (manuallyStoppingStreams.has(streamId)) {
        return;
      }

      const latestStream = await Stream.findById(streamId);
      if (!latestStream || latestStream.status === 'offline') {
        cleanupTempFiles(streamId);
        cleanupStreamData(streamId);
        return;
      }

      if (latestStream.end_time) {
        const endTime = new Date(latestStream.end_time);
        if (endTime.getTime() <= Date.now()) {
          await saveStreamHistory(latestStream).catch(() => {});
          await Stream.updateStatus(streamId, 'offline', latestStream.user_id);
          if (schedulerService) {
            schedulerService.handleStreamStopped(streamId);
          }
          cleanupTempFiles(streamId);
          cleanupStreamData(streamId);
          return;
        }
      }

      const result = await startStream(streamId, true, baseUrl);
      if (!result.success) {
        if (result.code === 'UNSUPPORTED_COPY_MODE_MEDIA') {
          logStreamEvent(streamId, `Stopping retries: ${result.error}`, 'error');
          await Stream.updateStatus(streamId, 'offline', latestStream.user_id);
          if (schedulerService) {
            schedulerService.handleStreamStopped(streamId);
          }
          cleanupTempFiles(streamId);
          cleanupStreamData(streamId);
        } else {
          scheduleRetry(streamId, baseUrl, latestStream.user_id);
        }
      }
    } catch (e) {
      scheduleRetry(streamId, baseUrl, userId);
    }
  }, delay);
  retryTimeouts.set(streamId, timeoutId);
}

async function startStream(streamId, isRetry = false, baseUrl = null, options = {}) {
  const isResume = Boolean(options && options.isResume);
  const preserveStartTime = options && options.preserveStartTime ? options.preserveStartTime : null;

  if (startingStreams.has(streamId)) {
    return { success: false, error: 'Stream start is already in progress' };
  }

  startingStreams.add(streamId);

  try {
    if (!isRetry) {
      const pendingRetry = retryTimeouts.get(streamId);
      if (pendingRetry) {
        clearTimeout(pendingRetry);
        retryTimeouts.delete(streamId);
      }
      streamRetryCount.set(streamId, 0);
      manuallyStoppingStreams.delete(streamId);
    }

    if (activeStreams.has(streamId)) {
      const existing = activeStreams.get(streamId);
      if (existing.process && existing.process.exitCode === null) {
        if (!isRetry) {
          return { success: false, error: 'Stream is already active' };
        }
        logStreamEvent(streamId, 'Killing existing FFmpeg process before restart...');
        manuallyStoppingStreams.add(streamId);
        await killFFmpegProcess(streamId, existing);
        manuallyStoppingStreams.delete(streamId);
      }
      activeStreams.delete(streamId);
    }

    let stream = await Stream.findById(streamId);
    if (!stream) {
      return { success: false, error: 'Stream not found' };
    }

    const originalStartTime = stream.start_time;
    const originalEndTime = stream.end_time;

    await validateCopyModeCompatibility(stream);

    if (stream.is_youtube_api) {
      if ((isRetry || isResume) && stream.youtube_broadcast_id && stream.rtmp_url && stream.stream_key) {
        logStreamEvent(streamId, `Reusing existing YouTube broadcast ${stream.youtube_broadcast_id}`);
      } else {
        const youtubeService = require('./youtubeService');
        const effectiveBaseUrl = baseUrl || process.env.BASE_URL || 'http://localhost:7575';

        logStreamEvent(streamId, 'Creating YouTube broadcast...');

        try {
          const ytResult = await youtubeService.createYouTubeBroadcast(streamId, effectiveBaseUrl);
          if (!ytResult.success) {
            logStreamEvent(streamId, `YouTube broadcast failed: ${ytResult.error}`, 'error');
            return { success: false, error: ytResult.error || 'Failed to create YouTube broadcast' };
          }
          stream = await Stream.findById(streamId);
          logStreamEvent(streamId, `YouTube broadcast created: ${ytResult.broadcastId}`);
        } catch (ytError) {
          logStreamEvent(streamId, `YouTube API error: ${ytError.message}`, 'error');
          return { success: false, error: `YouTube API error: ${ytError.message}` };
        }
      }
    }

    if (!stream.rtmp_url || !stream.stream_key) {
      return { success: false, error: 'Missing RTMP URL or stream key' };
    }

    const ffmpegArgs = await buildFFmpegArgs(stream);

    if (manuallyStoppingStreams.has(streamId)) {
      cleanupTempFiles(streamId);
      cleanupStreamData(streamId);
      return { success: false, error: 'Stream start cancelled' };
    }

    addStreamLog(streamId, 'Starting FFmpeg process');

    const ffmpegProcess = spawn(ffmpegPath, ffmpegArgs, {
      detached: false,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    const startupState = {
      lastLogLine: '',
      lastErrorLine: '',
      started: false,
      resolve: null,
      reject: null
    };

    const startupPromise = waitForStreamStartup(streamId, ffmpegProcess, startupState);

    let startTimeIso;
    if (isResume && preserveStartTime) {
      startTimeIso = preserveStartTime;
    } else if (isRetry && originalStartTime) {
      startTimeIso = originalStartTime;
    } else {
      startTimeIso = new Date().toISOString();
    }

    const nowMs = Date.now();
    activeStreams.set(streamId, {
      process: ffmpegProcess,
      userId: stream.user_id,
      title: stream.title || '',
      startTime: startTimeIso,
      endTime: originalEndTime,
      pid: ffmpegProcess.pid,
      startedAt: nowMs,
      lastActivity: nowMs,
      lastProgressMarker: null,
      recentErrors: []
    });

    let stderrBuffer = '';

    const handleStderrLine = (rawLine) => {
      const line = rawLine.trim();
      if (!line) {
        return;
      }

      if (isProgressLogLine(line)) {
        const marker = extractProgressMarker(line);
        const streamData = activeStreams.get(streamId);
        if (marker && (!streamData || marker !== streamData.lastProgressMarker)) {
          if (streamData) {
            streamData.lastProgressMarker = marker;
            if ((streamRetryCount.get(streamId) || 0) > 0 && (Date.now() - streamData.startedAt) >= RETRY_RESET_STABLE_MS) {
              streamRetryCount.set(streamId, 0);
            }
          }
          updateStreamActivity(streamId);
        }
        if (startupState.resolve) {
          startupState.resolve();
        }
        return;
      }

      addStreamLog(streamId, `[FFmpeg] ${line}`);
      const streamData = activeStreams.get(streamId);
      if (streamData && Array.isArray(streamData.recentErrors)) {
        streamData.recentErrors.push(redactStreamSecrets(line));
        if (streamData.recentErrors.length > MAX_RECENT_STDERR) {
          streamData.recentErrors.shift();
        }
      }

      const relevantLog = getRelevantStartupLog(line);
      if (relevantLog) {
        startupState.lastLogLine = relevantLog;

        if (/(error|failed|invalid|unsupported|broken pipe|connection.*refused|input\/output error|could not write header|i\/o error|timed out)/i.test(relevantLog)) {
          startupState.lastErrorLine = relevantLog;
        }
      }
    };

    ffmpegProcess.stdout.on('data', (data) => {
      const msg = data.toString().trim();
      if (msg) {
        addStreamLog(streamId, `[OUT] ${msg}`);
      }
    });

    ffmpegProcess.stderr.on('data', (data) => {
      stderrBuffer += data.toString();
      const parts = stderrBuffer.split(/\r?\n|\r/g);
      stderrBuffer = parts.pop() || '';
      for (const rawLine of parts) {
        handleStderrLine(rawLine);
      }
    });

    ffmpegProcess.on('exit', async (code, signal) => {
      if (stderrBuffer.trim()) {
        handleStderrLine(stderrBuffer);
        stderrBuffer = '';
      }

      const exitedData = activeStreams.get(streamId);
      const wasActive = activeStreams.delete(streamId);
      const isManualStop = manuallyStoppingStreams.has(streamId);
      const uptimeSec = exitedData && exitedData.startedAt ? Math.round((Date.now() - exitedData.startedAt) / 1000) : 0;
      const errTail = exitedData && exitedData.recentErrors && exitedData.recentErrors.length > 0
        ? exitedData.recentErrors.slice(-3).join(' | ')
        : 'none';

      logStreamEvent(
        streamId,
        `FFmpeg exited (code=${code}, signal=${signal}, uptime=${uptimeSec}s, manual=${isManualStop}, retry=${isRetry}, tail=${errTail})`,
        (isManualStop || code === 0) ? 'log' : 'warn'
      );

      if (isManualStop) {
        manuallyStoppingStreams.delete(streamId);
        if (!restartingStreams.has(streamId) && !isRetry) {
          cleanupStreamData(streamId);
        }
        return;
      }

      if (!startupState.started) {
        if (startupState.reject) {
          startupState.reject(buildStartupFailureMessage(
            startupState,
            `FFmpeg exited with code=${code}, signal=${signal}`
          ));
        }
        return;
      }

      const currentStream = await Stream.findById(streamId);

      if (currentStream && currentStream.end_time) {
        const endTime = new Date(currentStream.end_time);
        if (endTime.getTime() <= Date.now()) {
          logStreamEvent(streamId, 'Stream ended - scheduled end time reached');
          if (wasActive) {
            try {
              await saveStreamHistory(currentStream);
              await Stream.updateStatus(streamId, 'offline', currentStream.user_id);
              if (schedulerService) {
                schedulerService.handleStreamStopped(streamId);
              }
            } catch (e) { }
          }
          cleanupTempFiles(streamId);
          cleanupStreamData(streamId);
          return;
        }
      }

      const shouldRetry = signal === 'SIGSEGV' || signal === 'SIGKILL' || signal === 'SIGPIPE' ||
        (code !== 0 && code !== null) || (code === null && signal === null);

      if (shouldRetry && currentStream && currentStream.status !== 'offline') {
        scheduleRetry(streamId, baseUrl, currentStream.user_id);
        return;
      }

      if (wasActive && currentStream) {
        try {
          await Stream.updateStatus(streamId, 'offline', currentStream.user_id);
          if (schedulerService) {
            schedulerService.handleStreamStopped(streamId);
          }
        } catch (e) { }
        cleanupTempFiles(streamId);
        cleanupStreamData(streamId);
      }
    });

    ffmpegProcess.on('error', async (err) => {
      logStreamEvent(streamId, `Process error: ${err.message}`, 'error');
      startupState.lastErrorLine = err.message;
      if (startupState.reject) {
        startupState.reject(buildStartupFailureMessage(startupState, err.message));
      }
      activeStreams.delete(streamId);
      if (!isRetry) {
        try {
          await Stream.updateStatus(streamId, 'offline', stream.user_id);
        } catch (e) { }
        cleanupTempFiles(streamId);
        cleanupStreamData(streamId);
      }
    });

    try {
      await startupPromise;
    } catch (startupError) {
      manuallyStoppingStreams.add(streamId);
      await killFFmpegProcess(streamId, activeStreams.get(streamId));
      manuallyStoppingStreams.delete(streamId);
      activeStreams.delete(streamId);
      cleanupTempFiles(streamId);
      if (!isRetry) {
        cleanupStreamData(streamId);
      }
      throw startupError;
    }

    if (!isRetry) {
      await Stream.updateStatus(streamId, 'live', stream.user_id, { startTimeOverride: startTimeIso });
    }

    logStreamEvent(
      streamId,
      `FFmpeg started (pid=${ffmpegProcess.pid}, title="${stream.title}", mode=${stream.use_advanced_settings ? 'transcode' : 'copy'}, retry=${isRetry}, resume=${isResume})`
    );

    if (schedulerService && originalEndTime) {
      if (typeof schedulerService.scheduleStreamTerminationByEndTime === 'function') {
        schedulerService.scheduleStreamTerminationByEndTime(streamId, originalEndTime, stream.user_id);
      }
    }

    return {
      success: true,
      message: 'Stream started successfully',
      isAdvancedMode: stream.use_advanced_settings
    };
  } catch (error) {
    logStreamEvent(streamId, `Start failed: ${error.message}`, 'error');
    if (manuallyStoppingStreams.has(streamId)) {
      manuallyStoppingStreams.delete(streamId);
      cleanupTempFiles(streamId);
    }
    if (!isRetry) {
      streamRetryCount.delete(streamId);
    }
    return { success: false, error: error.message, code: error.code || null };
  } finally {
    startingStreams.delete(streamId);
  }
}

function updateStreamActivity(streamId) {
  const streamData = activeStreams.get(streamId);
  if (streamData) {
    streamData.lastActivity = Date.now();
  }
}

async function stopStream(streamId) {
  try {
    const streamData = activeStreams.get(streamId);
    const stream = await Stream.findById(streamId);

    if (!streamData) {
      if (startingStreams.has(streamId)) {
        manuallyStoppingStreams.add(streamId);
        if (stream && stream.status === 'live') {
          await Stream.updateStatus(streamId, 'offline', stream.user_id);
          if (schedulerService) {
            schedulerService.handleStreamStopped(streamId);
          }
        }
        cleanupTempFiles(streamId);
        return { success: true, message: 'Stream start cancelled' };
      }
      if (stream && stream.status === 'live') {
        await Stream.updateStatus(streamId, 'offline', stream.user_id);
        if (schedulerService) {
          schedulerService.handleStreamStopped(streamId);
        }
        cleanupTempFiles(streamId);
        cleanupStreamData(streamId);
        return { success: true, message: 'Stream status fixed' };
      }
      return { success: false, error: 'Stream is not active' };
    }

    logStreamEvent(streamId, 'Stopping stream...');
    manuallyStoppingStreams.add(streamId);

    await killFFmpegProcess(streamId, streamData);

    activeStreams.delete(streamId);
    cleanupTempFiles(streamId);

    if (stream) {
      if (stream.is_youtube_api && stream.youtube_broadcast_id) {
        try {
          const youtubeService = require('./youtubeService');
          await youtubeService.deleteYouTubeBroadcast(streamId);
        } catch (e) { }
      }

      await saveStreamHistory(stream);
      await Stream.updateStatus(streamId, 'offline', stream.user_id);
    }

    if (schedulerService) {
      schedulerService.handleStreamStopped(streamId);
    }

    cleanupStreamData(streamId);
    return { success: true, message: 'Stream stopped successfully' };
  } catch (error) {
    manuallyStoppingStreams.delete(streamId);
    return { success: false, error: error.message };
  }
}

function cleanupTempFiles(streamId) {
  const tempDir = path.join(__dirname, '..', 'temp');
  const files = [
    path.join(tempDir, `playlist_${streamId}.txt`),
    path.join(tempDir, `playlist_audio_${streamId}.txt`)
  ];

  for (const file of files) {
    try {
      if (fs.existsSync(file)) {
        fs.unlinkSync(file);
      }
    } catch (e) { }
  }
}

function cleanupOrphanTempFiles() {
  const tempDir = path.join(__dirname, '..', 'temp');
  if (!fs.existsSync(tempDir)) {
    return 0;
  }

  let removed = 0;
  try {
    const entries = fs.readdirSync(tempDir);
    for (const entry of entries) {
      const match = entry.match(/^playlist(?:_audio)?_(.+)\.txt$/);
      if (!match) {
        continue;
      }
      const streamId = match[1];
      if (!activeStreams.has(streamId) && !startingStreams.has(streamId) && !streamRetryCount.has(streamId)) {
        try {
          fs.unlinkSync(path.join(tempDir, entry));
          removed++;
        } catch (e) { }
      }
    }
  } catch (e) { }
  return removed;
}

function clearStreamLogs(streamId) {
  streamLogs.delete(streamId);
}

function writeResumeState(entries, filePath = RESUME_STATE_PATH) {
  try {
    const validEntries = Array.isArray(entries) ? entries.filter(e => e && e.id) : [];
    if (validEntries.length === 0) {
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
      return 0;
    }
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(
      filePath,
      JSON.stringify({ savedAt: Date.now(), streams: validEntries }, null, 2),
      { mode: 0o600 }
    );
    return validEntries.length;
  } catch (err) {
    console.error('Failed to write resume state:', err.message);
    return 0;
  }
}

function consumeResumeState(filePath = RESUME_STATE_PATH, maxAgeMs = RESUME_STATE_MAX_AGE_MS) {
  if (!fs.existsSync(filePath)) {
    return [];
  }

  let data = null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    data = JSON.parse(raw);
  } catch (err) {
    console.error('Failed to read resume state:', err.message);
    return [];
  } finally {
    try {
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    } catch (e) { }
  }

  if (!data || !Array.isArray(data.streams)) {
    return [];
  }
  if (typeof data.savedAt === 'number' && (Date.now() - data.savedAt) > maxAgeMs) {
    console.warn(`Discarding stale resume state (${Math.round((Date.now() - data.savedAt) / 1000)}s old)`);
    return [];
  }
  return data.streams.filter(entry => entry && typeof entry.id === 'string' && entry.id.trim());
}

async function resumeInterruptedStreams(entries, baseUrl = null) {
  const summary = { resumed: [], failed: [], skipped: [] };
  if (!Array.isArray(entries) || entries.length === 0) {
    return summary;
  }

  const deduped = new Map();
  for (const entry of entries) {
    if (!entry || !entry.id) continue;
    const prev = deduped.get(entry.id) || {};
    deduped.set(entry.id, {
      id: entry.id,
      title: entry.title || prev.title || '',
      userId: entry.userId || prev.userId || null,
      startTime: entry.startTime || prev.startTime || null,
      endTime: entry.endTime || prev.endTime || null
    });
  }

  for (const entry of deduped.values()) {
    try {
      if (entry.endTime && new Date(entry.endTime).getTime() <= Date.now()) {
        console.log(`[Stream ${entry.id}] Skipping auto-resume: end_time already passed`);
        summary.skipped.push(entry.id);
        continue;
      }

      const stream = await Stream.findById(entry.id);
      if (!stream) {
        summary.skipped.push(entry.id);
        continue;
      }
      if (stream.end_time && new Date(stream.end_time).getTime() <= Date.now()) {
        console.log(`[Stream ${stream.id}] Skipping auto-resume: end_time already passed`);
        summary.skipped.push(stream.id);
        continue;
      }
      if (isStreamActive(stream.id) || isStreamStarting(stream.id)) {
        summary.skipped.push(stream.id);
        continue;
      }

      const startTimeToKeep = entry.startTime || stream.start_time || new Date().toISOString();
      console.log(`[Stream ${stream.id}] Auto-resuming interrupted stream "${stream.title}"...`);
      const res = await startStream(stream.id, false, baseUrl, {
        isResume: true,
        preserveStartTime: startTimeToKeep
      });

      if (res && res.success) {
        summary.resumed.push(stream.id);
      } else if (res && res.code === 'UNSUPPORTED_COPY_MODE_MEDIA') {
        summary.failed.push(stream.id);
      } else {
        summary.failed.push(stream.id);
        await Stream.updateStatus(stream.id, 'live', stream.user_id, { startTimeOverride: startTimeToKeep }).catch(() => {});
        scheduleRetry(stream.id, baseUrl, stream.user_id);
      }
    } catch (err) {
      console.error(`[Stream ${entry.id}] Auto-resume error:`, err.message);
      summary.failed.push(entry.id);
    }
  }

  return summary;
}

function isStreamActive(streamId) {
  const streamData = activeStreams.get(streamId);
  if (!streamData) return false;

  if (streamData.process && streamData.process.exitCode !== null) {
    activeStreams.delete(streamId);
    return false;
  }

  return true;
}

function isStreamStarting(streamId) {
  return startingStreams.has(streamId);
}

function getStartingStreams() {
  return Array.from(startingStreams);
}

function getActiveStreams() {
  return Array.from(activeStreams.keys());
}

function getActiveStreamInfo(streamId) {
  const streamData = activeStreams.get(streamId);
  if (!streamData) return null;

  return {
    streamId,
    userId: streamData.userId,
    startTime: streamData.startTime,
    endTime: streamData.endTime,
    pid: streamData.pid,
    lastActivity: streamData.lastActivity,
    retryCount: streamRetryCount.get(streamId) || 0
  };
}

async function syncStreamStatuses() {
  try {
    const liveStreams = await Stream.findAll(null, 'live');

    for (const stream of liveStreams) {
      if (restartingStreams.has(stream.id) || startingStreams.has(stream.id)) {
        continue;
      }

      const isActive = activeStreams.has(stream.id);

      if (!isActive) {
        const retryCount = streamRetryCount.get(stream.id);
        if (retryCount !== undefined && retryCount < MAX_RETRY_ATTEMPTS) {
          continue;
        }

        if (stream.end_time) {
          const endTime = new Date(stream.end_time);
          if (endTime.getTime() <= Date.now()) {
            await Stream.updateStatus(stream.id, 'offline', stream.user_id);
            cleanupStreamData(stream.id);
            continue;
          }
        }

        await Stream.updateStatus(stream.id, 'offline', stream.user_id, { preserveEndTime: true });
        cleanupStreamData(stream.id);
      }
    }

    for (const [streamId, streamData] of activeStreams) {
      const stream = await Stream.findById(streamId);

      if (!stream) {
        const proc = streamData.process;
        if (proc && typeof proc.kill === 'function') {
          try {
            proc.kill('SIGTERM');
          } catch (e) { }
        }
        activeStreams.delete(streamId);
        cleanupTempFiles(streamId);
        cleanupStreamData(streamId);
        continue;
      }

      if (stream.status !== 'live' && !startingStreams.has(streamId)) {
        await Stream.updateStatus(streamId, 'live', stream.user_id);
      }

      if (streamData.process && streamData.process.exitCode !== null) {
        activeStreams.delete(streamId);
        cleanupTempFiles(streamId);
        await Stream.updateStatus(streamId, 'offline', stream.user_id);
        cleanupStreamData(streamId);
      }
    }
  } catch (error) { }
}

async function healthCheckStreams() {
  try {
    const now = Date.now();
    const staleThreshold = STALE_THRESHOLD_MS;

    for (const [streamId, streamData] of activeStreams) {
      if (restartingStreams.has(streamId) || startingStreams.has(streamId)) {
        continue;
      }

      if (streamData.process && streamData.process.exitCode !== null) {
        logStreamEvent(streamId, `HealthCheck found exited FFmpeg process (exitCode=${streamData.process.exitCode}), marking offline`, 'warn');
        activeStreams.delete(streamId);
        cleanupTempFiles(streamId);
        const stream = await Stream.findById(streamId);
        if (stream && stream.status === 'live') {
          if (stream.end_time) {
            const endTime = new Date(stream.end_time);
            if (endTime.getTime() <= Date.now()) {
              await Stream.updateStatus(streamId, 'offline', stream.user_id);
              cleanupStreamData(streamId);
              continue;
            }
          }
          await Stream.updateStatus(streamId, 'offline', stream.user_id, { preserveEndTime: true });
        }
        cleanupStreamData(streamId);
        continue;
      }

      if (streamData.lastActivity && (now - streamData.lastActivity) > staleThreshold) {
        logStreamEvent(
          streamId,
          `Stream stale for ${Math.round((now - streamData.lastActivity) / 1000)}s (lastProgress=${streamData.lastProgressMarker || 'none'}), restarting FFmpeg...`,
          'warn'
        );

        const stream = await Stream.findById(streamId);
        if (stream && stream.status === 'live') {
          if (stream.end_time) {
            const endTime = new Date(stream.end_time);
            if (endTime.getTime() <= Date.now()) {
              manuallyStoppingStreams.add(streamId);
              await killFFmpegProcess(streamId, streamData);
              activeStreams.delete(streamId);
              manuallyStoppingStreams.delete(streamId);
              cleanupTempFiles(streamId);
              await Stream.updateStatus(streamId, 'offline', stream.user_id);
              cleanupStreamData(streamId);
              continue;
            }
          }

          restartingStreams.add(streamId);
          manuallyStoppingStreams.add(streamId);
          await killFFmpegProcess(streamId, streamData);
          activeStreams.delete(streamId);
          manuallyStoppingStreams.delete(streamId);

          setTimeout(async () => {
            try {
              const currentStream = await Stream.findById(streamId);
              if (currentStream && currentStream.status === 'live') {
                const res = await startStream(streamId, true);
                if (!res.success) {
                  scheduleRetry(streamId, null, currentStream.user_id);
                }
              } else {
                cleanupTempFiles(streamId);
                cleanupStreamData(streamId);
              }
            } catch (e) {
              scheduleRetry(streamId, null, stream.user_id);
            } finally {
              restartingStreams.delete(streamId);
            }
          }, 3000);
        }
      }
    }
  } catch (error) { }
}

async function saveStreamHistory(stream) {
  try {
    if (!stream.start_time) {
      return false;
    }

    const startTime = new Date(stream.start_time);
    const endTime = new Date();
    const durationSeconds = Math.floor((endTime - startTime) / 1000);

    if (durationSeconds < 10) {
      return false;
    }

    let videoTitle = null;
    if (stream.video_id) {
      const videoDetails = await Video.findById(stream.video_id);
      if (videoDetails) {
        videoTitle = videoDetails.title;
      } else {
        const playlistDetails = await Playlist.findById(stream.video_id);
        if (playlistDetails) {
          videoTitle = `[Playlist] ${playlistDetails.name}`;
        }
      }
    }

    const historyData = {
      id: uuidv4(),
      stream_id: stream.id,
      title: stream.title,
      platform: stream.platform || 'Custom',
      platform_icon: stream.platform_icon,
      video_id: stream.video_id,
      video_title: videoTitle,
      resolution: stream.resolution,
      bitrate: stream.bitrate,
      fps: stream.fps,
      start_time: stream.start_time,
      end_time: endTime.toISOString(),
      duration: durationSeconds,
      use_advanced_settings: stream.use_advanced_settings ? 1 : 0,
      user_id: stream.user_id
    };

    return new Promise((resolve, reject) => {
      db.run(
        `INSERT INTO stream_history (
          id, stream_id, title, platform, platform_icon, video_id, video_title,
          resolution, bitrate, fps, start_time, end_time, duration, use_advanced_settings, user_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          historyData.id, historyData.stream_id, historyData.title,
          historyData.platform, historyData.platform_icon, historyData.video_id, historyData.video_title,
          historyData.resolution, historyData.bitrate, historyData.fps,
          historyData.start_time, historyData.end_time, historyData.duration,
          historyData.use_advanced_settings, historyData.user_id
        ],
        function (err) {
          if (err) {
            return reject(err);
          }
          resolve(historyData);
        }
      );
    });
  } catch (error) {
    return false;
  }
}

async function gracefulShutdown() {
  if (syncIntervalId) {
    clearInterval(syncIntervalId);
    syncIntervalId = null;
  }
  if (healthCheckIntervalId) {
    clearInterval(healthCheckIntervalId);
    healthCheckIntervalId = null;
  }

  for (const timer of retryTimeouts.values()) {
    clearTimeout(timer);
  }
  retryTimeouts.clear();

  const resumeMap = new Map();
  const nowMs = Date.now();
  for (const [streamId, streamData] of activeStreams) {
    if (manuallyStoppingStreams.has(streamId)) continue;
    if (streamData.endTime && new Date(streamData.endTime).getTime() <= nowMs) continue;
    resumeMap.set(streamId, {
      id: streamId,
      title: streamData.title || '',
      userId: streamData.userId || null,
      startTime: streamData.startTime || null,
      endTime: streamData.endTime || null
    });
  }
  for (const streamId of startingStreams) {
    if (manuallyStoppingStreams.has(streamId) || resumeMap.has(streamId)) continue;
    resumeMap.set(streamId, { id: streamId });
  }
  for (const streamId of streamRetryCount.keys()) {
    if (manuallyStoppingStreams.has(streamId) || resumeMap.has(streamId)) continue;
    resumeMap.set(streamId, { id: streamId });
  }

  writeResumeState(Array.from(resumeMap.values()));

  const streamIds = Array.from(activeStreams.keys());

  for (const streamId of streamIds) {
    try {
      const streamData = activeStreams.get(streamId);

      logStreamEvent(streamId, 'Stopping stream for graceful shutdown (queued for auto-resume)...');
      manuallyStoppingStreams.add(streamId);
      await killFFmpegProcess(streamId, streamData);

      const stream = await Stream.findById(streamId);
      if (stream) {
        await Stream.updateStatus(streamId, 'offline', stream.user_id, { preserveEndTime: true });
      }

      activeStreams.delete(streamId);
      cleanupTempFiles(streamId);
      cleanupStreamData(streamId);
    } catch (e) { }
  }
}

module.exports = {
  MAX_RETRY_ATTEMPTS,
  STALE_THRESHOLD_MS,
  redactStreamSecrets,
  writeResumeState,
  consumeResumeState,
  resumeInterruptedStreams,
  startStream,
  stopStream,
  validateCopyModeCompatibilityForInput,
  validateYouTubeCopyVideoProbe,
  validatePlaylistCopyConsistency,
  computeH264Level,
  parseResolution,
  buildTranscodeScaleFilter,
  escapeConcatPath,
  parseFrameRate,
  extractProgressMarker,
  getAllowedYouTubeCopyVideoCodecs,
  isSupportedYouTubePixelFormat,
  getRtmpOutputArgs,
  buildFFmpegArgs,
  buildFFmpegArgsForPlaylist,
  isStreamActive,
  isStreamStarting,
  getStartingStreams,
  getActiveStreams,
  getActiveStreamInfo,
  getStreamLogs,
  clearStreamLogs,
  cleanupOrphanTempFiles,
  syncStreamStatuses,
  healthCheckStreams,
  saveStreamHistory,
  gracefulShutdown,
  setSchedulerService
};
