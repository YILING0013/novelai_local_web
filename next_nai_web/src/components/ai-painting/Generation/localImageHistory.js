import { createClientId } from '@/utils/browserCapabilities.mjs';
import { sha256 } from '../utils/cryptoUtils';
import { fetchUrlAsBlob } from '@/utils/mediaAssets';

let database;
const fields = ['width', 'height', 'model', 'prompt', 'seed', 'filename', 'isComposited', 'isGenerationResult', 'comicProjectId', 'version'];

// 列表只读取这些字段。完整生成参数可能包含很大的参考图，跟原图一起留在 images。
function historyIndex(owner, id, session, created, item) {
  return { owner, id, session, created, item: Object.fromEntries(fields.filter(key => item[key] !== undefined).map(key => [key, item[key]])) };
}

/** 打开本机历史。首次升级只逐条建立索引，原图保留在原位置。 */
function openHistory() {
  if (!database) database = new Promise((resolve, reject) => {
    const request = indexedDB.open('novelai-local-image-history', 2);
    request.onupgradeneeded = ({ oldVersion }) => {
      const db = request.result;
      const images = oldVersion === 0 ? db.createObjectStore('images', { keyPath: ['owner', 'id'] }) : request.transaction.objectStore('images');
      if (oldVersion === 0) images.createIndex('owner', 'owner');
      const index = db.createObjectStore('index', { keyPath: ['owner', 'id'] });
      index.createIndex('owner', 'owner');
      db.createObjectStore('thumbnails');
      if (oldVersion === 1) {
        const rows = images.openCursor();
        rows.onsuccess = () => {
          const cursor = rows.result;
          if (!cursor) return;
          const { owner, id, session, created, item } = cursor.value;
          index.put(historyIndex(owner, id, session, created, item));
          cursor.continue();
        };
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); database = null; };
      resolve(db);
    };
    request.onerror = () => { database = null; reject(request.error); };
  });
  return database;
}

/** 为同一浏览器会话的窗口共用标识，供用户选择关闭应用后是否保留图片。 */
function historySession() {
  const cookie = document.cookie.match(/(?:^|; )nai_local_history=([\w-]+)/);
  if (cookie) return cookie[1];
  const id = sessionStorage.getItem('nai_local_history') || createClientId();
  sessionStorage.setItem('nai_local_history', id);
  document.cookie = 'nai_local_history=' + id + '; Path=/; SameSite=Strict';
  return id;
}

function historyReaders(db, owner, id) {
  const key = [owner, id];
  const read = name => new Promise((resolve, reject) => {
    const request = db.transaction(name).objectStore(name).get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return {
    readGalleryParameters: async () => (await read('images'))?.item.galleryParameters,
    readHistoryBlob: async preview => {
      if (preview) {
        const thumbnail = await read('thumbnails');
        if (thumbnail) return thumbnail;
      }
      const row = await read('images');
      if (!row) throw new Error('gallery.errors.missingImage');
      if (!preview) return row.blob;
      // 首次看见图片时才制作缩略图。浏览器无法生成缩略图时仍能查看和导出原文件。
      let bitmap;
      try {
        bitmap = await createImageBitmap(row.blob);
        const ratio = Math.min(1, 400 / Math.max(bitmap.width, bitmap.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(bitmap.width * ratio));
        canvas.height = Math.max(1, Math.round(bitmap.height * ratio));
        canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        const thumbnail = await new Promise(resolve => canvas.toBlob(resolve, 'image/webp', 0.8));
        if (!thumbnail) return row.blob;
        // 解码期间可能已删除历史；同一个事务检查索引，避免写回已删除的缩略图。
        const tx = db.transaction(['index', 'thumbnails'], 'readwrite');
        const exists = tx.objectStore('index').get(key);
        exists.onsuccess = () => { if (exists.result?.created === row.created) tx.objectStore('thumbnails').put(thumbnail, key); };
        return thumbnail;
      } catch { return row.blob; }
      finally { bitmap?.close(); }
    },
  };
}

/**
 * 恢复轻量索引，选图后才读取原图。
 * @param {string} account 当前账号或本机访客标识。
 * @param {string} directory 当前输出目录。
 * @returns {Promise<object[]>} 按生成时间排列的历史记录和文件读取函数。
 */
export async function restoreImageHistory(account, directory) {
  const owner = await sha256(JSON.stringify([account, directory]));
  const db = await openHistory();
  const session = historySession();
  const keep = localStorage.getItem('keepImageHistory') === 'true';
  const rows = await new Promise((resolve, reject) => {
    const tx = keep ? db.transaction('index') : db.transaction(['index', 'images', 'thumbnails'], 'readwrite');
    const request = tx.objectStore('index').index('owner').getAll(owner);
    let visible;
    request.onsuccess = () => {
      visible = request.result.filter(row => {
        if (keep || row.session === session) return true;
        for (const name of tx.objectStoreNames) tx.objectStore(name).delete([owner, row.id]);
        return false;
      });
    };
    tx.oncomplete = () => resolve(visible);
    tx.onabort = () => reject(tx.error);
  });
  return rows.sort((a, b) => a.created - b.created).map(row => ({
    ...row.item, id: row.id, type: 'image', ...historyReaders(db, owner, row.id),
  }));
}

/**
 * 在同一事务中保存或移除历史图片与索引。
 * @param {string} account 生成时的账号或访客标识。
 * @param {string} directory 生成时的输出目录。
 * @param {object} item 待保存或移除的历史记录。
 * @param {boolean} remove 是否移除已有记录。
 * @returns {Promise<object|null>} 保存成功后用于读取这张图片的函数，移除时返回 null。
 */
export async function writeImageHistory(account, directory, item, remove = false) {
  const owner = await sha256(JSON.stringify([account, directory]));
  const db = await openHistory();
  const key = [owner, item.id];
  const blob = remove ? null : item.cachedBlob || await fetchUrlAsBlob(item.downloadSrc || item.src);
  await new Promise((resolve, reject) => {
    const tx = db.transaction(['index', 'images', 'thumbnails'], 'readwrite');
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error);
    tx.objectStore('thumbnails').delete(key);
    if (remove) {
      tx.objectStore('images').delete(key);
      tx.objectStore('index').delete(key);
    } else {
      const index = historyIndex(owner, item.id, historySession(), Date.now(), item);
      tx.objectStore('index').put(index);
      tx.objectStore('images').put({ ...index, blob, item: { ...index.item, galleryParameters: item.galleryParameters } });
    }
  });
  return remove ? null : historyReaders(db, owner, item.id);
}
