import { smartFetch, showToast } from '../services/config.js';
import { getPlayableSource } from '../utils/streams.js';

//#region OPFS

let persistRequested = false;
export let storageSupport = {};
export const activeDownloads = new Map();
export const ACTIVE_DOWNLOAD_PROGRESS_EVENT = 'active-download-progress';
// Fired once when a download stops for any reason: detail = { downloadId, outcome: 'completed' | 'cancelled' | 'failed' }
export const ACTIVE_DOWNLOAD_END_EVENT = 'active-download-end';

export function getActiveDownloadKey(mediaObject) {
    const seasonNumber = mediaObject?.seasonNumber == null ? null : Number(mediaObject.seasonNumber);
    const episodeNumber = mediaObject?.episodeNumber == null ? null : Number(mediaObject.episodeNumber);
    return JSON.stringify([
        mediaObject?.seriesTitle ?? '',
        mediaObject?.id == null ? null : String(mediaObject.id),
        seasonNumber,
        episodeNumber,
    ]);
}

async function checkOPFSSupport() {
    if (!navigator.storage?.getDirectory) {
        throw new Error('This browser does not support OPFS.');
    }

    const root = await navigator.storage.getDirectory();
    if (
        typeof root.getFileHandle !== 'function' ||
        typeof root.getDirectoryHandle !== 'function' ||
        typeof root.removeEntry !== 'function'
    ) {
        throw new Error('OPFS directory methods are missing.');
    }

    const fileHandle = await root.getFileHandle('__opfs_test__.txt', { create: true });
    storageSupport = {
        getFile: typeof fileHandle.getFile === 'function',
        createWritable: typeof fileHandle.createWritable === 'function',
        createSyncAccessHandle: typeof fileHandle.createSyncAccessHandle === 'function',
        canCreateWritable: false,
        error: null,
    };

    if (storageSupport.createWritable) {
        try {
            const writable = await fileHandle.createWritable();
            await writable.write('ok');
            await writable.close();
            storageSupport.canCreateWritable = true;
        } catch (err) {
            storageSupport.error = `${err.name}: ${err.message}`;
        }
    }

    await root.removeEntry('__opfs_test__.txt').catch(() => { });
    return storageSupport;
}

function createCancelError() {
    return new DOMException('Download cancelled.', 'AbortError');
}

function throwIfCancelled(signal) {
    if (signal?.aborted) throw createCancelError();
}

// Non-recursive removeEntry only succeeds on empty folders, so anything still in use is kept
async function removeEmptyFolders({ mediaFolderName, seasonFolderName }) {
    try {
        const root = await navigator.storage.getDirectory();
        if (seasonFolderName) {
            const mediaFolder = await root.getDirectoryHandle(mediaFolderName);
            await mediaFolder.removeEntry(seasonFolderName).catch(() => { });
        }
        await root.removeEntry(mediaFolderName).catch(() => { });
    } catch { }
}

async function ensurePersistentStorage() {
    if (persistRequested || !navigator.storage?.persist) return;
    persistRequested = true; // only ask once per page load

    try {
        if (await navigator.storage.persisted()) return;
        const granted = await navigator.storage.persist();
        if (!granted) {
            console.warn('Persistent storage not granted; downloads may be evicted under storage pressure.');
            showToast('Downloads may be removed by your browser if storage runs low');
        }
    } catch (error) {
        console.warn('Could not request persistent storage:', error);
    }
}

// Cancels an in-progress download and deletes everything it wrote
export function cancelActiveDownload(mediaObject) {
    activeDownloads.get(getActiveDownloadKey(mediaObject))?.controller.abort();
}

export async function triggerMediaDownload(mediaObject, onProgress, externalSignal) {
    const downloadId = getActiveDownloadKey(mediaObject);
    if (activeDownloads.has(downloadId)) {
        showToast('This episode is already downloading.', 'info');
        return;
    }

    // Every download owns its controller so cancelActiveDownload() works without the caller passing a signal
    const controller = new AbortController();
    const signal = controller.signal;
    const abortFromOutside = () => controller.abort();
    externalSignal?.addEventListener('abort', abortFromOutside, { once: true });
    if (externalSignal?.aborted) controller.abort();

    const downloadState = { mediaObject, progress: 0, controller };
    activeDownloads.set(downloadId, downloadState);
    let outcome = 'failed';
    const reportProgress = progress => {
        downloadState.progress = progress;
        window.dispatchEvent(new CustomEvent(ACTIVE_DOWNLOAD_PROGRESS_EVENT, {
            detail: { downloadId, progress },
        }));
        onProgress?.(progress);
    };

    ensurePersistentStorage();
    try {
        throwIfCancelled(signal);

        let source = await getPlayableSource(mediaObject);
        if (!source) throw new Error('Could not resolve a download source.');
        throwIfCancelled(signal);

        const response = await smartFetch(source, { proxyMode: 'resolve' });
        const result = await response.json();
        throwIfCancelled(signal);

        if (response.ok && result.success && typeof result.data === 'string') {
            source = result.data;
        }

        if (Object.keys(storageSupport).length === 0) await checkOPFSSupport();
        console.log(storageSupport);

        if (storageSupport.canCreateWritable) {
            await downloadToOPFS(source, mediaObject, reportProgress, signal);
        } else if (storageSupport.createSyncAccessHandle) {
            await downloadToOPFSWithWorker(source, mediaObject, reportProgress, signal);
        } else {
            throw new Error('This browser does not support OPFS writing in this context.');
        }
        outcome = 'completed';

    } catch (error) {
        if (error?.name === 'AbortError') {
            outcome = 'cancelled';
            // The download function already deleted its partial file; drop the folders it created
            try { await removeEmptyFolders(resolveMediaPath(mediaObject)); } catch { }
            showToast('Download cancelled.', 'info');
            return;
        }
        console.error('Download error:', error);
        showToast(error.message || 'Could not save this download.', 'error');
    } finally {
        externalSignal?.removeEventListener('abort', abortFromOutside);
        if (activeDownloads.get(downloadId) === downloadState) {
            activeDownloads.delete(downloadId);
        }
        window.dispatchEvent(new CustomEvent(ACTIVE_DOWNLOAD_END_EVENT, {
            detail: { downloadId, outcome },
        }));
    }
}

function cleanSegment(value) {
    return String(value ?? '').replace(/[\\/:*?"<>|]/g, '_').trim();
}

// Validation only, no OPFS calls
function resolveMediaPath(mediaObject) {
    if (!navigator.storage?.getDirectory) {
        throw new Error('This browser does not support OPFS.');
    }

    const mediaType = String(mediaObject?.mediaType || mediaObject?.media_type || 'media').toLowerCase();
    const rawFolderName =
        mediaObject?.seriesTitle ||
        mediaObject?.title ||
        mediaObject?.fileName ||
        (mediaObject?.id != null ? `Item ${mediaObject.id}` : null);
    if (!rawFolderName) throw new Error('Missing title or id to create OPFS folder.');

    const season = mediaObject?.seasonNumber == null ? null : Number(mediaObject.seasonNumber);
    if (mediaType !== 'movie' && (!Number.isInteger(season) || season < 0)) {
        throw new Error('Missing seasonNumber for non-movie media.');
    }

    return {
        mediaFolderName: cleanSegment(rawFolderName),
        seasonFolderName: mediaType === 'movie' ? null : `Season ${String(season).padStart(2, '0')}`,
    };
}

// Creates the folders
async function ensureDirectories({ mediaFolderName, seasonFolderName }) {
    const root = await navigator.storage.getDirectory();
    const mediaFolder = await root.getDirectoryHandle(mediaFolderName, { create: true });
    const targetFolder = seasonFolderName
        ? await mediaFolder.getDirectoryHandle(seasonFolderName, { create: true })
        : mediaFolder;
    return { root, mediaFolder, targetFolder };
}

//#endregion

//#region Create Writable
async function downloadToOPFS(source, mediaObject, onProgress, signal) {
    if (!source || !mediaObject?.id) {
        throw new Error('Missing source or media ID.');
    }

    const displayName =
        mediaObject.seriesTitle ||
        mediaObject.title ||
        mediaObject.fileName ||
        `Item ${mediaObject.id}`;

    const episode =
        mediaObject.episodeNumber == null ? null : Number(mediaObject.episodeNumber);

    const episodePrefix = Number.isInteger(episode)
        ? `E${String(episode).padStart(2, '0')} - `
        : '';

    const response = await fetch(source, { signal });
    if (!response.ok || !response.body) {
        throw new Error(`Download failed (HTTP ${response.status}).`);
    }

    const { mediaFolderName, seasonFolderName } = resolveMediaPath(mediaObject);

    const rawName = `${episodePrefix}${mediaObject.title || mediaObject.fileName || displayName}`;
    const { base, ext: nameExt } = splitVideoExtension(rawName.trim());

    const sourceExt = guessExtension(response, source);
    const fileNameExt = splitVideoExtension(String(mediaObject.fileName || '').trim()).ext;
    const extension = sourceExt ?? fileNameExt ?? nameExt ?? '.mkv';

    const cleanBase = cleanSegment(base.replace(/[.\s]+$/g, '')) || '_';
    const fileName = `${cleanBase}${extension}`;
    const relativeFileName = seasonFolderName
        ? `${mediaFolderName}/${seasonFolderName}/${fileName}`
        : `${mediaFolderName}/${fileName}`;

    // Only now touch OPFS
    const { root, mediaFolder, targetFolder } = await ensureDirectories({ mediaFolderName, seasonFolderName });

    // Remember whether this file was already there (a re-download)
    let existed = true;
    try { await targetFolder.getFileHandle(fileName); } catch { existed = false; }

    const fileHandle = await targetFolder.getFileHandle(fileName, { create: true });
    const total = Number(response.headers.get('Content-Length')) || null;
    const reader = response.body.getReader();
    let writer;

    let received = 0;
    let lastLoggedAt = Date.now();
    let lastPercent = null;
    onProgress?.(0);

    try {
        writer = await fileHandle.createWritable();

        while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            await writer.write(value);
            received += value.byteLength;

            const percent = total ? Math.floor((received / total) * 100) : null;
            if (percent !== null && percent !== lastPercent) {
                onProgress?.(percent);
                lastPercent = percent;
            }

            if (Date.now() - lastLoggedAt >= 1000) {
                console.log('Download progress', {
                    receivedBytes: received,
                    totalBytes: total,
                    percent,
                });
                lastLoggedAt = Date.now();
            }
        }

        await writer.close();
        if (total) {
            onProgress?.(100);
        }
        onDownloadFinish();
    } catch (error) {
        reader.cancel().catch(() => { });                         // stop the network transfer
        await writer?.abort(error).catch(() => { });              // discard the swap file
        if (!existed) await targetFolder.removeEntry(fileName).catch(() => { }); // remove the empty file
        throw error;
    }

    try {
        await cacheThumbnail(mediaFolder, mediaObject.thumbnail, relativeFileName);
    } catch (error) {
        console.warn('Could not cache thumbnail:', error);
    }

    return {
        root,
        mediaFolder,
        targetFolder,
        fileHandle,
        fileName,
        relativeFileName,
    };
}

function onDownloadFinish() {
    showToast('Download saved for offline use.', 'success');
}

async function cacheThumbnail(showFolder, thumbnailSource, relativeFileName, writeMethod = 'writable') {
    if (!showFolder || !relativeFileName) return null;
    if (!thumbnailSource) return null;

    let validUrl = null;
    try {
        const image = new Image();
        image.src = thumbnailSource;
        await image.decode();
        validUrl = thumbnailSource;
        storeThumbnailInCache(validUrl).catch(error => {
            console.warn('Could not store thumbnail in cache:', error);
        });
    } catch (error) {
        console.warn(`Failed loading thumbnail for "${relativeFileName}":`, error);
        return null;
    }

    const metaHandle = await showFolder.getFileHandle('metadata.json', { create: true });

    let metadata = {};
    try {
        const file = await metaHandle.getFile();
        const text = await file.text();
        if (text) {
            metadata = JSON.parse(text);
        }
    } catch {
        metadata = {};
    }

    metadata[relativeFileName] = validUrl;

    const metadataText = JSON.stringify(metadata, null, 2);
    if (writeMethod === 'worker') {
        await writeTextWithWorker(showFolder.name, 'metadata.json', metadataText);
    } else {
        const writer = await metaHandle.createWritable();
        await writer.write(metadataText);
        await writer.close();
    }

    return validUrl;
}

const THUMB_CACHE = 'downloaded-thumbnails-v1';
async function storeThumbnailInCache(url) {
    // Validate: decode() only succeeds for a real image (an HTML error page would throw)
    const img = new Image();
    img.src = url;
    await img.decode();

    // Opaque response; cache.add() rejects these, so use fetch + put
    const res = await fetch(url, { mode: 'no-cors' });
    const cache = await caches.open(THUMB_CACHE);
    await cache.put(url, res);
}

const EXT_BY_MIME = {
    'video/mp4': '.mp4',
    'video/webm': '.webm',
    'video/x-matroska': '.mkv',
    'video/matroska': '.mkv',
    'application/x-matroska': '.mkv',
    'video/quicktime': '.mov',
    'video/x-m4v': '.m4v',
    'application/mp4': '.mp4',
    'video/x-msvideo': '.avi',
    'video/mp2t': '.ts',
    'video/mpeg': '.mpeg',
    'video/ogg': '.ogv',
    'application/ogg': '.ogv',
    'video/x-flv': '.flv',
    'video/x-ms-asf': '.asf',
    'video/x-ms-wmv': '.wmv',
};
const VIDEO_EXT_RE = /\.(mp4|m4v|mkv|webm|mov|qt|avi|ts|m2ts|mts|mpeg|mpg|ogg|ogv|flv|asf|wmv)$/i;
// Error pages, JSON/XML answers and playlists: never a direct video file, whatever the URL looks like
const NON_VIDEO_TYPE_RE = /^text\/|json|xml|mpegurl|dash/i;

function guessExtension(response, source) {
    const type = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() ?? '';

    // Addon playback URLs usually have no extension, so the URL is not proof of a video
    if (NON_VIDEO_TYPE_RE.test(type)) {
        throw new Error('Source is not a direct video file.');
    }

    if (EXT_BY_MIME[type]) return EXT_BY_MIME[type];

    try {
        const match = new URL(source, location.href).pathname.match(VIDEO_EXT_RE);
        if (match) return match[0].toLowerCase();
    } catch { }

    return null;
}

function splitVideoExtension(name) {
    const normalizedName = name.trim().replace(/[.\s]+$/g, '');
    const match = normalizedName.match(VIDEO_EXT_RE);
    return match
        ? {
            base: normalizedName.slice(0, -match[0].length).replace(/[.\s]+$/g, ''),
            ext: match[0].toLowerCase(),
        }
        : { base: normalizedName, ext: null };
}
//#endregion

//#region WebWorker
async function downloadToOPFSWithWorker(source, mediaObject, onProgress, signal) {
    if (!source || !mediaObject?.id) {
        throw new Error('Missing source or media ID.');
    }

    const displayName =
        mediaObject.seriesTitle ||
        mediaObject.title ||
        mediaObject.fileName ||
        `Item ${mediaObject.id}`;

    const episode =
        mediaObject.episodeNumber == null ? null : Number(mediaObject.episodeNumber);

    const episodePrefix = Number.isInteger(episode)
        ? `E${String(episode).padStart(2, '0')} - `
        : '';
    const rawName = `${episodePrefix}${mediaObject.title || mediaObject.fileName || displayName}`;
    const { base, ext: nameExt } = splitVideoExtension(rawName.trim());
    const fileNameExt = splitVideoExtension(String(mediaObject.fileName || '').trim()).ext;

    // Validation only, no OPFS calls. Folders are created inside the worker,
    // after the fetch succeeded, so a failed request leaves nothing behind.
    const { mediaFolderName, seasonFolderName } = resolveMediaPath(mediaObject);

    // Only plain strings go to the worker (no FileSystem handles): handle cloning
    // via postMessage is not reliable in every browser, notably Safari.
    const { fileName } = await createWebWorker({
        source: new URL(source, location.href).href, // a blob: worker cannot resolve relative URLs
        mediaFolderName,
        seasonFolderName,
        base: cleanSegment(base.replace(/[.\s]+$/g, '')) || '_',
        nameExt,
        fileNameExt,
    }, onProgress, signal);

    const relativeFileName = seasonFolderName
        ? `${mediaFolderName}/${seasonFolderName}/${fileName}`
        : `${mediaFolderName}/${fileName}`;

    // The video is saved at this point; a thumbnail problem must not turn that into an error.
    onDownloadFinish();
    try {
        const { mediaFolder } = await ensureDirectories({ mediaFolderName, seasonFolderName });
        await cacheThumbnail(mediaFolder, mediaObject.thumbnail, relativeFileName, 'worker');
    } catch (error) {
        console.warn('Could not cache thumbnail:', error);
    }
}

async function createWebWorker(download, onProgress, signal) {
    throwIfCancelled(signal);
    // Shared constants are injected so the worker and the main thread use one definition.
    const workerCode = `
        const EXT_BY_MIME = ${JSON.stringify(EXT_BY_MIME)};
        const VIDEO_EXT_RE = new RegExp(${JSON.stringify(VIDEO_EXT_RE.source)}, 'i');
        const NON_VIDEO_TYPE_RE = new RegExp(${JSON.stringify(NON_VIDEO_TYPE_RE.source)}, 'i');

        const controller = new AbortController();
        
        self.onmessage = async ({ data }) => {
            if (data.cancel) {
                controller.abort();
                return;
            }
            
            let reader;
            let accessHandle;
            let targetFolder;
            let fileName;
            let existed = true;
            let fileWasTruncated = false;
            try {
                const { source, mediaFolderName, seasonFolderName, base, nameExt, fileNameExt } = data;

                const response = await fetch(source, { signal: controller.signal });
                if (!response.ok || !response.body) {
                    throw new Error('Download failed (HTTP ' + response.status + ').');
                }

                const type = (response.headers.get('Content-Type') || '')
                    .split(';')[0].trim().toLowerCase();
                if (NON_VIDEO_TYPE_RE.test(type)) {
                    throw new Error('Source is not a direct video file.');
                }

                let sourceExt = EXT_BY_MIME[type] || null;
                if (!sourceExt) {
                    try {
                        const match = new URL(source).pathname.match(VIDEO_EXT_RE);
                        if (match) sourceExt = match[0].toLowerCase();
                    } catch {}
                }

                const extension = sourceExt || fileNameExt || nameExt || '.mkv';
                fileName = base + extension;

                // Only now touch OPFS
                const root = await navigator.storage.getDirectory();
                targetFolder = await root.getDirectoryHandle(mediaFolderName, { create: true });
                if (seasonFolderName) {
                    targetFolder = await targetFolder.getDirectoryHandle(seasonFolderName, { create: true });
                }

                try {
                    await targetFolder.getFileHandle(fileName);
                } catch {
                    existed = false;
                }
                const fileHandle = await targetFolder.getFileHandle(fileName, { create: true });
                accessHandle = await fileHandle.createSyncAccessHandle();
                accessHandle.truncate(0);
                fileWasTruncated = true;

                const total = Number(response.headers.get('Content-Length')) || null;
                reader = response.body.getReader();
                let received = 0;
                let lastPercent = null;
                self.postMessage({ progress: 0 });

                while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;

                    let chunkOffset = 0;
                    while (chunkOffset < value.byteLength) {
                        const written = accessHandle.write(value.subarray(chunkOffset), {
                            at: received + chunkOffset,
                        });
                        if (written <= 0) throw new Error('Could not write video data to OPFS.');
                        chunkOffset += written;
                    }
                    received += value.byteLength;

                    const percent = total ? Math.min(100, Math.floor((received / total) * 100)) : null;
                    if (percent !== null && percent !== lastPercent) {
                        self.postMessage({ progress: percent });
                        lastPercent = percent;
                    }
                }

                if (received === 0) {
                    throw new Error('The video source returned an empty file.');
                }

                accessHandle.flush();
                accessHandle.close();
                accessHandle = null;
                if (total && lastPercent !== 100) self.postMessage({ progress: 100 });
                self.postMessage({ complete: true, fileName });
            } catch (error) {
                reader?.cancel().catch(() => {});
                try {
                    accessHandle?.close(); // must be closed before removeEntry
                } catch {}
                accessHandle = null;
                if (targetFolder && fileName && (!existed || fileWasTruncated)) {
                    try {
                        await targetFolder.removeEntry(fileName);
                    } catch {}
                }
                // Report only after the cleanup above has finished
                if (controller.signal.aborted) {
                    self.postMessage({ cancelled: true });
                    return;
                }
                self.postMessage({
                    error: error?.name === 'QuotaExceededError'
                        ? 'Not enough storage space for this download.'
                        : (error?.message || 'Could not save this download.'),
                });
            }
        };
    `;
    const workerUrl = URL.createObjectURL(new Blob([workerCode], { type: 'text/javascript' }));
    const worker = new Worker(workerUrl);
    const requestCancel = () => worker.postMessage({ cancel: true });
    signal?.addEventListener('abort', requestCancel, { once: true });

    try {
        return await new Promise((resolve, reject) => {
            worker.onmessage = ({ data }) => {
                if (data?.cancelled) reject(createCancelError());
                else if (data?.error) reject(new Error(data.error));
                else if (data?.progress !== undefined) onProgress?.(data.progress);
                else if (data?.complete) resolve(data);
            };
            worker.onmessageerror = () => reject(new Error('Could not read a message from the download worker.'));
            worker.onerror = event => reject(new Error(event.message || 'The download worker crashed.'));
            worker.postMessage(download);
            if (signal?.aborted) requestCancel();
        });
    } finally {
        signal?.removeEventListener('abort', requestCancel);
        worker.terminate();
        URL.revokeObjectURL(workerUrl);
    }
}

// Safari has no createWritable, so metadata.json is written through a sync access handle too.
// Takes names, not handles, and re-opens the file inside the worker.
export async function writeTextWithWorker(folderName, fileName, text) {
    const workerCode = `
        self.onmessage = async ({ data: { folderName, fileName, text } }) => {
            let accessHandle;
            try {
                const root = await navigator.storage.getDirectory();
                const folder = await root.getDirectoryHandle(folderName);
                const fileHandle = await folder.getFileHandle(fileName, { create: true });
                accessHandle = await fileHandle.createSyncAccessHandle();

                const bytes = new TextEncoder().encode(text);
                accessHandle.truncate(0);

                let offset = 0;
                while (offset < bytes.length) {
                    const written = accessHandle.write(bytes.subarray(offset), { at: offset });
                    if (written <= 0) throw new Error('Could not write metadata to OPFS.');
                    offset += written;
                }

                accessHandle.flush();
                accessHandle.close();
                accessHandle = null;
                self.postMessage({ complete: true });
            } catch (error) {
                try {
                    accessHandle?.close();
                } catch {}
                self.postMessage({ error: error?.message || 'Could not save thumbnail metadata.' });
            }
        };
    `;
    const workerUrl = URL.createObjectURL(new Blob([workerCode], { type: 'text/javascript' }));
    const worker = new Worker(workerUrl);

    try {
        return await new Promise((resolve, reject) => {
            worker.onmessage = ({ data }) => {
                if (data?.error) reject(new Error(data.error));
                else if (data?.complete) resolve();
            };
            worker.onmessageerror = () => reject(new Error('Could not read a message from the metadata worker.'));
            worker.onerror = event => reject(new Error(event.message || 'The metadata worker crashed.'));
            worker.postMessage({ folderName, fileName, text });
        });
    } finally {
        worker.terminate();
        URL.revokeObjectURL(workerUrl);
    }
}
//#endregion