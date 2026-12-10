/**
 * ==========================================
 * media-cache.js
 * Unified IndexedDB folder cache per [userId, mainMediaId]
 * ==========================================
 */

const DB_NAME = 'theama_media_cache';
const DB_VERSION = 1;
const MEDIA_STORE = 'media_cache';

let dbPromise = null;
let persistenceRequested = false;

function requestPersistentStorage() {
    if (persistenceRequested) return;
    persistenceRequested = true;
    navigator.storage?.persist?.().catch(() => { });
}

function normalizeHash(hash) {
    return typeof hash === 'string' ? hash.trim().toLowerCase() : '';
}

function normalizeMediaIds(mediaIds) {
    const list = Array.isArray(mediaIds) ? mediaIds : [mediaIds];
    return [...new Set(list.map(id => (id != null ? String(id).trim() : '')).filter(Boolean))];
}

function createEmptyFolder(userId, mediaId, aliasMediaIds = [mediaId]) {
    return {
        userId: String(userId),
        mediaId: String(mediaId),
        aliasMediaIds: normalizeMediaIds([mediaId, ...aliasMediaIds]),
        tmdbId: null,
        mediaType: null,
        sourceFingerprint: '',
        sources: {
            torrentsByHash: {},
            savedUrls: {}
        },
        formattedMetadata: null,
        seasonMetadata: null,
        animeMapping: undefined, // undefined = not fetched yet; null = fetched with no match
        pickerData: null,
        preferredSourceKey: null,
        updatedAt: Date.now()
    };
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
            if (!db.objectStoreNames.contains(MEDIA_STORE)) {
                const store = db.createObjectStore(MEDIA_STORE, { keyPath: ['userId', 'mediaId'] });
                store.createIndex('byAliasId', 'aliasMediaIds', { unique: false, multiEntry: true });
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

//#region Fingerprint & Lookup Helpers
export function buildSourceFingerprint({ hashes = [], sourceEpisodes = {}, savedUrls = {}, baseUrl = '' } = {}) {
    const normalizedHashes = [...new Set(hashes.map(normalizeHash).filter(Boolean))].sort();

    const mergedUrls = { ...savedUrls, ...sourceEpisodes };
    const normalizedUrlEntries = Object.entries(mergedUrls)
        .filter(([ep, url]) => ep && typeof url === 'string' && url.trim())
        .map(([ep, url]) => `${String(ep).trim()}=${url.trim()}`)
        .sort();

    const normalizedBaseUrl = typeof baseUrl === 'string' ? baseUrl.trim() : '';

    return JSON.stringify({
        h: normalizedHashes,
        u: normalizedUrlEntries,
        b: normalizedBaseUrl
    });
}

function findMatchingFoldersInStore(store, userId, ids) {
    return new Promise((resolve, reject) => {
        const found = new Map();
        const aliasIndex = store.index('byAliasId');
        let pending = ids.length * 2;

        if (pending === 0) {
            resolve([]);
            return;
        }

        const done = () => {
            if (--pending === 0) {
                const ordered = [...found.values()].sort((a, b) => {
                    if (a.mediaId === ids[0]) return -1;
                    if (b.mediaId === ids[0]) return 1;
                    return (b.updatedAt || 0) - (a.updatedAt || 0);
                });
                resolve(ordered);
            }
        };

        for (const id of ids) {
            const pkReq = store.get([userId, id]);
            pkReq.onsuccess = () => {
                const rec = pkReq.result;
                if (rec) found.set(`${rec.userId}\0${rec.mediaId}`, rec);
                done();
            };
            pkReq.onerror = () => reject(pkReq.error);

            const idxReq = aliasIndex.getAll(id);
            idxReq.onsuccess = () => {
                for (const rec of idxReq.result || []) {
                    if (rec?.userId === userId) {
                        found.set(`${rec.userId}\0${rec.mediaId}`, rec);
                    }
                }
                done();
            };
            idxReq.onerror = () => reject(idxReq.error);
        }
    });
}
//#endregion

//#region Folder CRUD
export async function getCachedMediaFolder(userId, mediaIds) {
    const uid = userId != null ? String(userId) : '';
    const ids = normalizeMediaIds(mediaIds);
    if (!uid || !ids.length) return null;

    try {
        const db = await openCacheDb();
        const tx = db.transaction(MEDIA_STORE, 'readonly');
        const matches = await findMatchingFoldersInStore(tx.objectStore(MEDIA_STORE), uid, ids);
        return matches[0] || null;
    } catch (error) {
        console.warn('Could not read media cache folder:', error);
        return null;
    }
}

export async function saveCachedMediaFolder(userId, mediaIds, patch = {}) {
    const uid = userId != null ? String(userId) : '';
    const ids = normalizeMediaIds(mediaIds);
    const mainMediaId = ids[0];
    if (!uid || !mainMediaId) return null;

    requestPersistentStorage();

    try {
        const db = await openCacheDb();
        return await new Promise((resolve, reject) => {
            const tx = db.transaction(MEDIA_STORE, 'readwrite');
            const store = tx.objectStore(MEDIA_STORE);
            let savedFolder = null;

            findMatchingFoldersInStore(store, uid, ids).then(matches => {
                const base = matches[0] || createEmptyFolder(uid, mainMediaId, ids);

                const mergedAliases = new Set([...(base.aliasMediaIds || []), ...ids]);
                const mergedTorrents = patch.replaceSources ? {} : { ...(base.sources?.torrentsByHash || {}) };
                const mergedUrls = patch.replaceSources ? {} : { ...(base.sources?.savedUrls || {}) };

                for (const extra of matches.slice(1)) {
                    for (const alias of extra.aliasMediaIds || []) mergedAliases.add(alias);
                    if (!patch.replaceSources) {
                        Object.assign(mergedTorrents, extra.sources?.torrentsByHash || {});
                        Object.assign(mergedUrls, extra.sources?.savedUrls || {});
                    }
                    if (extra.mediaId !== mainMediaId) {
                        store.delete([uid, extra.mediaId]);
                    }
                }

                if (base.mediaId && base.mediaId !== mainMediaId) {
                    store.delete([uid, base.mediaId]);
                }

                if (patch.torrentsByHash) {
                    for (const [hash, torrent] of Object.entries(patch.torrentsByHash)) {
                        const cleanHash = normalizeHash(hash);
                        if (cleanHash && torrent) mergedTorrents[cleanHash] = torrent;
                    }
                }

                if (patch.savedUrls) {
                    for (const [ep, url] of Object.entries(patch.savedUrls)) {
                        if (ep && typeof url === 'string' && url.trim()) {
                            mergedUrls[String(ep)] = url.trim();
                        }
                    }
                }

                savedFolder = {
                    ...base,
                    userId: uid,
                    mediaId: mainMediaId,
                    aliasMediaIds: [...mergedAliases],
                    tmdbId: patch.tmdbId !== undefined ? patch.tmdbId : base.tmdbId,
                    mediaType: patch.mediaType !== undefined ? patch.mediaType : base.mediaType,
                    sourceFingerprint: patch.sourceFingerprint !== undefined
                        ? patch.sourceFingerprint
                        : base.sourceFingerprint,
                    sources: {
                        torrentsByHash: mergedTorrents,
                        savedUrls: mergedUrls
                    },
                    formattedMetadata: patch.formattedMetadata !== undefined
                        ? patch.formattedMetadata
                        : base.formattedMetadata,
                    seasonMetadata: patch.seasonMetadata !== undefined
                        ? patch.seasonMetadata
                        : base.seasonMetadata,
                    animeMapping: patch.animeMapping !== undefined
                        ? patch.animeMapping
                        : base.animeMapping,
                    pickerData: patch.pickerData !== undefined
                        ? patch.pickerData
                        : base.pickerData,
                    preferredSourceKey: patch.preferredSourceKey !== undefined
                        ? patch.preferredSourceKey
                        : base.preferredSourceKey,
                    updatedAt: Date.now()
                };

                store.put(savedFolder);
            }).catch(reject);

            tx.oncomplete = () => resolve(savedFolder);
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
        });
    } catch (error) {
        console.warn('Could not save media cache folder:', error);
        return null;
    }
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

    const aliasIds = normalizeMediaIds([
        mediaId,
        mediaData.tmdbId != null ? `tmdb:${mediaData.tmdbId}` : null
    ]);

    await saveCachedMediaFolder(uid, aliasIds, {
        tmdbId: mediaData.tmdbId ?? undefined,
        mediaType: mediaData.type ?? undefined,
        savedUrls: { [episode]: url },
        sourceFingerprint: '',
        pickerData: null
    });
}

export async function removeCachedSource(userId, mediaIds, { hash = null, removeUrls = false } = {}) {
    const uid = userId != null ? String(userId) : '';
    const ids = normalizeMediaIds(mediaIds);
    if (!uid || !ids.length) return { deleted: false };

    try {
        const db = await openCacheDb();
        let deleted = false;

        await new Promise((resolve, reject) => {
            const tx = db.transaction(MEDIA_STORE, 'readwrite');
            const store = tx.objectStore(MEDIA_STORE);

            findMatchingFoldersInStore(store, uid, ids).then(matches => {
                const folder = matches[0];
                if (!folder) return;

                const nextTorrents = { ...(folder.sources?.torrentsByHash || {}) };
                const nextUrls = removeUrls ? {} : { ...(folder.sources?.savedUrls || {}) };

                if (hash) {
                    delete nextTorrents[normalizeHash(hash)];
                }

                const hasAnySources = Object.keys(nextTorrents).length > 0 || Object.keys(nextUrls).length > 0;
                if (!hasAnySources) {
                    for (const match of matches) {
                        store.delete([uid, match.mediaId]);
                    }
                    deleted = true;
                    return;
                }

                folder.sources = {
                    torrentsByHash: nextTorrents,
                    savedUrls: nextUrls
                };
                folder.sourceFingerprint = '';
                folder.pickerData = null;
                folder.updatedAt = Date.now();
                store.put(folder);
            }).catch(reject);

            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
        });

        return { deleted };
    } catch (error) {
        console.warn('Could not update cached source:', error);
        return { deleted: false };
    }
}

export async function deleteCachedMediaFolder(userId, mediaIds) {
    const uid = userId != null ? String(userId) : '';
    const ids = normalizeMediaIds(mediaIds);
    if (!uid || !ids.length) return;

    try {
        const db = await openCacheDb();
        await new Promise((resolve, reject) => {
            const tx = db.transaction(MEDIA_STORE, 'readwrite');
            const store = tx.objectStore(MEDIA_STORE);

            findMatchingFoldersInStore(store, uid, ids).then(matches => {
                for (const match of matches) {
                    store.delete([uid, match.mediaId]);
                }
            }).catch(reject);

            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
        });
    } catch (error) {
        console.warn('Could not delete media cache folder:', error);
    }
}
//#endregion