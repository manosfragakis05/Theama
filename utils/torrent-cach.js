/**
 * ==========================================
 * torrent-cache.js
 * Persistent IndexedDB cache for torrent objects and episode URLs
 * ==========================================
 */

const DB_NAME = 'theama_torrent_cache';
const DB_VERSION = 2;
const TORRENT_STORE = 'torrents';
const URL_STORE = 'episode_urls';

let dbPromise = null;
let persistenceRequested = false;
const migratedUsers = new Set();

function requestPersistentStorage() {
    if (persistenceRequested) return;
    persistenceRequested = true;
    navigator.storage?.persist?.().catch(() => {});
}

function openCacheDb() {
    if (dbPromise) return dbPromise;

    dbPromise = new Promise((resolve, reject) => {
        if (typeof indexedDB === 'undefined') {
            reject(new Error('IndexedDB is unavailable.'));
            return;
        }

        const request = indexedDB.open(DB_NAME, DB_VERSION);

        request.onupgradeneeded = () => {
            const db = request.result;

            if (!db.objectStoreNames.contains(TORRENT_STORE)) {
                const torrentStore = db.createObjectStore(TORRENT_STORE, { keyPath: ['mediaId', 'hash'] });
                torrentStore.createIndex('byMediaId', 'mediaId', { unique: false });
            }

            if (!db.objectStoreNames.contains(URL_STORE)) {
                const urlStore = db.createObjectStore(URL_STORE, { keyPath: ['userId', 'mediaId', 'episode'] });
                urlStore.createIndex('byUserMedia', ['userId', 'mediaId'], { unique: false });
            }
        };

        request.onsuccess = () => resolve(request.result);
        request.onerror = () => {
            dbPromise = null;
            reject(request.error);
        };
    });

    return dbPromise;
}

function normalizeHash(hash) {
    return typeof hash === 'string' ? hash.trim().toLowerCase() : '';
}

function normalizeMediaIds(mediaIds) {
    const list = Array.isArray(mediaIds) ? mediaIds : [mediaIds];
    return [...new Set(list.map(id => (id != null ? String(id) : '')).filter(Boolean))];
}

//#region Torrents
export async function getCachedTorrents(mediaIds) {
    const ids = normalizeMediaIds(mediaIds);
    const cached = new Map();
    if (!ids.length) return cached;

    try {
        const db = await openCacheDb();
        const tx = db.transaction(TORRENT_STORE, 'readonly');
        const index = tx.objectStore(TORRENT_STORE).index('byMediaId');

        const results = await Promise.all(ids.map(mediaId => new Promise((resolve, reject) => {
            const req = index.getAll(mediaId);
            req.onsuccess = () => resolve(req.result || []);
            req.onerror = () => reject(req.error);
        })));

        for (const records of results) {
            for (const record of records) {
                if (record?.hash && record?.torrent) {
                    cached.set(record.hash, record.torrent);
                }
            }
        }
    } catch (error) {
        console.warn('Could not read torrent cache:', error);
    }

    return cached;
}

export async function saveCachedTorrents(mediaId, torrents) {
    const id = mediaId != null ? String(mediaId) : '';
    const list = Array.isArray(torrents) ? torrents : [torrents];
    const valid = list.filter(t => t && typeof t === 'object' && normalizeHash(t.hash));
    if (!id || !valid.length) return;

    requestPersistentStorage();

    try {
        const db = await openCacheDb();
        await new Promise((resolve, reject) => {
            const tx = db.transaction(TORRENT_STORE, 'readwrite');
            const store = tx.objectStore(TORRENT_STORE);
            const updatedAt = Date.now();

            for (const torrent of valid) {
                store.put({
                    mediaId: id,
                    hash: normalizeHash(torrent.hash),
                    torrent,
                    updatedAt
                });
            }

            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
        });
    } catch (error) {
        console.warn('Could not save torrent cache:', error);
    }
}

export async function deleteCachedTorrents(mediaIds) {
    const ids = normalizeMediaIds(mediaIds);
    if (!ids.length) return;

    try {
        const db = await openCacheDb();
        await new Promise((resolve, reject) => {
            const tx = db.transaction(TORRENT_STORE, 'readwrite');
            const store = tx.objectStore(TORRENT_STORE);
            const index = store.index('byMediaId');

            for (const mediaId of ids) {
                const req = index.getAllKeys(mediaId);
                req.onsuccess = () => {
                    for (const key of req.result || []) {
                        store.delete(key);
                    }
                };
            }

            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
        });
    } catch (error) {
        console.warn('Could not delete torrent cache:', error);
    }
}
//#endregion

//#region Episode URLs
async function migrateLocalEpisodeUrls(db, userId) {
    if (!userId || migratedUsers.has(userId)) return;
    migratedUsers.add(userId);

    const storageKey = `library_episode_urls_${userId}`;
    let raw;
    try {
        raw = localStorage.getItem(storageKey);
    } catch {
        return;
    }
    if (!raw) return;

    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            localStorage.removeItem(storageKey);
            return;
        }

        await new Promise((resolve, reject) => {
            const tx = db.transaction(URL_STORE, 'readwrite');
            const store = tx.objectStore(URL_STORE);
            const updatedAt = Date.now();

            for (const [mediaId, episodes] of Object.entries(parsed)) {
                if (!episodes || typeof episodes !== 'object' || Array.isArray(episodes)) continue;
                for (const [episode, url] of Object.entries(episodes)) {
                    if (typeof url === 'string' && url.trim()) {
                        store.put({
                            userId: String(userId),
                            mediaId: String(mediaId),
                            episode: String(episode),
                            url: url.trim(),
                            updatedAt
                        });
                    }
                }
            }

            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
        });

        localStorage.removeItem(storageKey);
    } catch (error) {
        migratedUsers.delete(userId);
        console.warn('Could not migrate local episode URLs to IndexedDB:', error);
    }
}

export async function getSavedEpisodeUrls(userId, mediaIds) {
    const uid = userId != null ? String(userId) : '';
    const ids = normalizeMediaIds(mediaIds);
    const savedMedia = {};
    if (!uid || !ids.length) return savedMedia;

    try {
        const db = await openCacheDb();
        await migrateLocalEpisodeUrls(db, uid);

        const tx = db.transaction(URL_STORE, 'readonly');
        const index = tx.objectStore(URL_STORE).index('byUserMedia');

        // Reverse order so newer mediaIds overwrite older ones when merged
        const orderedIds = [...ids].reverse();
        const results = await Promise.all(orderedIds.map(mediaId => new Promise((resolve, reject) => {
            const req = index.getAll([uid, mediaId]);
            req.onsuccess = () => resolve(req.result || []);
            req.onerror = () => reject(req.error);
        })));

        for (const records of results) {
            for (const record of records) {
                if (record?.episode && record?.url) {
                    savedMedia[record.episode] = record.url;
                }
            }
        }
    } catch (error) {
        console.warn('Could not read saved episode URLs:', error);
    }

    return savedMedia;
}

export async function saveSavedEpisodeUrl(userId, mediaData, sourceKey) {
    const uid = userId != null ? String(userId) : '';
    const mediaId = mediaData?.id != null ? String(mediaData.id) : '';
    const url = typeof sourceKey === 'string' ? sourceKey.trim() : '';
    if (!uid || !mediaId || !/^https?:\/\//i.test(url)) return;

    const episode = mediaData.type === 'movie'
        ? (mediaData.tmdbId != null ? String(mediaData.tmdbId) : '')
        : (mediaData.activeSeason != null && mediaData.activeEpisode != null
            ? `${mediaData.activeSeason}:${mediaData.activeEpisode}`
            : '');

    if (!episode) return;

    requestPersistentStorage();

    try {
        const db = await openCacheDb();
        await new Promise((resolve, reject) => {
            const tx = db.transaction(URL_STORE, 'readwrite');
            tx.objectStore(URL_STORE).put({
                userId: uid,
                mediaId,
                episode,
                url,
                updatedAt: Date.now()
            });

            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
        });
    } catch (error) {
        console.warn('Could not save episode URL:', error);
    }
}

export async function deleteSavedEpisodeUrls(userId, mediaIds) {
    const uid = userId != null ? String(userId) : '';
    const ids = normalizeMediaIds(mediaIds);
    if (!uid || !ids.length) return;

    try {
        const db = await openCacheDb();
        await new Promise((resolve, reject) => {
            const tx = db.transaction(URL_STORE, 'readwrite');
            const store = tx.objectStore(URL_STORE);
            const index = store.index('byUserMedia');

            for (const mediaId of ids) {
                const req = index.getAllKeys([uid, mediaId]);
                req.onsuccess = () => {
                    for (const key of req.result || []) {
                        store.delete(key);
                    }
                };
            }

            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
        });
    } catch (error) {
        console.warn('Could not delete saved episode URLs:', error);
    }
}
//#endregion