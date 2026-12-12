const { v4: uuidv4 } = require('uuid');
const path = require('path');
const fs = require('fs');
const { db } = require('../db/database');
class Video {
  static removeOwnedAsset(relativePath) {
    if (!relativePath || typeof relativePath !== 'string' || !relativePath.startsWith('/uploads/')) {
      return;
    }

    const fullPath = path.join(__dirname, '..', 'public', relativePath);
    try {
      if (fs.existsSync(fullPath)) {
        fs.unlinkSync(fullPath);
      }
    } catch (error) {
      console.error('Error deleting media asset:', error);
    }
  }

  static async create(data) {
    return new Promise((resolve, reject) => {
      const id = uuidv4();
      const now = new Date().toISOString();
      db.run(
        `INSERT INTO videos (
          id, title, filepath, thumbnail_path, file_size, 
          duration, format, resolution, bitrate, fps, video_codec, audio_codec, pix_fmt, user_id, folder_id,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id, data.title, data.filepath, data.thumbnail_path, data.file_size,
          data.duration, data.format, data.resolution, data.bitrate, data.fps,
          data.video_codec || null, data.audio_codec || null, data.pix_fmt || null,
          data.user_id, data.folder_id || null,
          now, now
        ],
        function (err) {
          if (err) {
            console.error('Error creating video:', err.message);
            return reject(err);
          }
          resolve({ id, ...data, created_at: now, updated_at: now });
        }
      );
    });
  }
  static findById(id) {
    return new Promise((resolve, reject) => {
      db.get('SELECT * FROM videos WHERE id = ?', [id], (err, row) => {
        if (err) {
          console.error('Error finding video:', err.message);
          return reject(err);
        }
        resolve(row);
      });
    });
  }
  static findAll(userId = null) {
    return new Promise((resolve, reject) => {
      const query = userId ?
        'SELECT * FROM videos WHERE user_id = ? ORDER BY upload_date DESC' :
        'SELECT * FROM videos ORDER BY upload_date DESC';
      const params = userId ? [userId] : [];
      db.all(query, params, (err, rows) => {
        if (err) {
          console.error('Error finding videos:', err.message);
          return reject(err);
        }
        resolve(rows || []);
      });
    });
  }
  static findByUserAndFolder(userId, folderId = null) {
    return new Promise((resolve, reject) => {
      const isRoot = folderId === null || folderId === undefined || folderId === '';
      const query = isRoot
        ? 'SELECT * FROM videos WHERE user_id = ? AND folder_id IS NULL ORDER BY upload_date DESC'
        : 'SELECT * FROM videos WHERE user_id = ? AND folder_id = ? ORDER BY upload_date DESC';
      const params = isRoot ? [userId] : [userId, folderId];
      db.all(query, params, (err, rows) => {
        if (err) {
          console.error('Error finding videos by folder:', err.message);
          return reject(err);
        }
        resolve(rows || []);
      });
    });
  }
  static update(id, videoData) {
    const fields = [];
    const values = [];
    Object.entries(videoData).forEach(([key, value]) => {
      fields.push(`${key} = ?`);
      values.push(value);
    });
    fields.push('updated_at = CURRENT_TIMESTAMP');
    values.push(id);
    const query = `UPDATE videos SET ${fields.join(', ')} WHERE id = ?`;
    return new Promise((resolve, reject) => {
      db.run(query, values, function (err) {
        if (err) {
          console.error('Error updating video:', err.message);
          return reject(err);
        }
        resolve({ id, ...videoData });
      });
    });
  }
  static runQuery(sql, params = []) {
    return new Promise((resolve, reject) => {
      db.run(sql, params, function (err) {
        if (err) {
          return reject(err);
        }
        resolve(this.changes);
      });
    });
  }
  static async delete(id) {
    const video = await Video.findById(id);
    if (!video) {
      throw new Error('Video not found');
    }
    try {
      await Video.runQuery('DELETE FROM playlist_videos WHERE video_id = ?', [id]);
      await Video.runQuery('DELETE FROM playlist_audios WHERE audio_id = ?', [id]);
      await Video.runQuery('DELETE FROM rotation_items WHERE video_id = ?', [id]);
      await Video.runQuery('UPDATE streams SET video_id = NULL WHERE video_id = ?', [id]);
      await Video.runQuery('UPDATE stream_history SET video_id = NULL WHERE video_id = ?', [id]);
      await Video.runQuery('DELETE FROM videos WHERE id = ?', [id]);
    } catch (err) {
      console.error('Error deleting video from database:', err.message);
      throw err;
    }
    Video.removeOwnedAsset(video.filepath);
    Video.removeOwnedAsset(video.thumbnail_path);
    return { success: true, id };
  }
}
module.exports = Video;
