/**
 * ===================================
 * app-library.js
 * Keep track of media added in Theama
 * ===================================
 */

import { supabase } from '../user-data/db.js';
import { appState, showToast } from '../services/config.js';

import { createLibraryCard } from './library-renderer.js';
import { openPicker } from '../metadata/picker.js';
import { getTorrentObjectFromHash } from '../utils/streams.js';
import { emitStremioLibraryEvent } from '../user-addons/stremio-events.js';
import {
    buildSourceFingerprint,
    deleteCachedMediaFolder,
    getCachedMediaFolder,
    removeCachedSource,
    saveCachedMediaFolder,
    saveSavedEpisodeUrl
} from '../utils/media-cache.js';
import { isLibrarySubTabActive } from './library.js';
import { markClean, markDirty, resetPageState, shouldFetch } from '../utils/page-manager.js';

const HTTP_URL_FILTER = 'added_hash.ilike.http://%,added_hash.ilike.https://%';

function getLookupIds(media) {
    const mainId = media.id || media.mediaIds?.[0];
    return [...new Set([
        mainId,
        ...(media.mediaIds || []),
        media.tmdb_id != null ? `tmdb:${media.tmdb_id}` : null
    ].filter(Boolean).map(String))];
}

//#region Manage Library
export async function addToGlobalMedia(mediaData) {
    if (!appState.currentUser) return;

    const row = {
        media_id: mediaData.id,
        tmdb_id: mediaData.tmdbId,
        media_type: mediaData.type,
        title: mediaData.title,
        poster_path: mediaData.poster,
        base_url: mediaData.baseUrl
    };

    const { error } = await supabase.from('global_media').upsert(row,
        { onConflict: 'media_id', ignoreDuplicates: true });

    // A duplicate means the media already exists, so source linking can continue.
    if (error && error.code !== '23505') throw error;
}

export async function linkHashToMedia(mediaData, sourceKey = null) {
    if (!appState.currentUser || typeof sourceKey !== 'string' || !sourceKey) return;
    const userId = appState.currentUser.id;

    let sourceEpisode = '';
    if (mediaData.activeEpisode != null && mediaData.activeSeason != null) {
        sourceEpisode = `${mediaData.activeSeason}:${mediaData.activeEpisode}`;
    }

    if (/^https?:\/\//i.test(sourceKey)) {
        const { data: urls, error: readError } = await supabase.from('added_sources')
            .select('added_hash')
            .eq('user_id', userId)
            .eq('media_id', mediaData.id)
            .or(HTTP_URL_FILTER)
            .order('created_at', { ascending: false });
        if (readError) throw readError;

        // Reuse the incoming URL's row if already saved to avoid a unique-key conflict.
        const existing = urls.find(row => row.added_hash === sourceKey) || urls[0];
        const source = { added_hash: sourceKey, source_episode: sourceEpisode || null };
        const { error: saveError } = existing
            ? await supabase.from('added_sources').update(source)
                .eq('user_id', userId)
                .eq('media_id', mediaData.id)
                .eq('added_hash', existing.added_hash)
                .or(HTTP_URL_FILTER)
            : await supabase.from('added_sources').insert({
                user_id: userId, media_id: mediaData.id, ...source
            });
        if (saveError) throw saveError;

        // Clean up older URL duplicates only after the new URL has been saved.
        if (urls.length > 1) {
            const { error: cleanupError } = await supabase.from('added_sources').delete()
                .eq('user_id', userId)
                .eq('media_id', mediaData.id)
                .or(HTTP_URL_FILTER)
                .neq('added_hash', sourceKey);
            if (cleanupError) throw cleanupError;
        }
        return;
    }
    await notifyAppLibraryChanged();

    // Link the source hash to the global media item.
    const { error } = await supabase.from('added_sources').insert({
        user_id: userId,
        media_id: mediaData.id,
        added_hash: sourceKey,
        source_episode: sourceEpisode || null
    });

    if (error?.code === '23505' && sourceKey) {
        const { error: updateError } = await supabase.from('added_sources')
            .update({ media_id: mediaData.id })
            .eq('user_id', userId)
            .eq('added_hash', sourceKey);
        if (updateError) throw updateError;
    } else if (error) {
        throw error;
    }
}

export async function addToAppLibrary(item, sourceKey) {
    if (!item || !sourceKey) return;

    const mediaData = {
        id: item.id,
        tmdbId: item.tmdbId,
        imdbId: item.imdbId,
        type: item.type,
        title: item.title,
        poster: item.poster || null,
        baseUrl: item.baseUrl || null
    };
    if (!mediaData.id || !mediaData.type) return;

    const userId = appState.currentUser?.id;
    if (!userId) throw new Error('Sign in to add cloud items to your library.');

    if (await isMediaInAppLibrary(mediaData, sourceKey)) {
        showToast(`${mediaData.title} is already in your library.`, 'info');
        return false;
    }

    await addToGlobalMedia(mediaData);

    mediaData.activeEpisode = item.activeEpisode ?? null;
    mediaData.activeSeason = item.activeSeason ?? null;

    try {
        await Promise.all([
            saveSavedEpisodeUrl(userId, mediaData, sourceKey),
            linkHashToMedia(mediaData, sourceKey)
        ]);

        emitStremioLibraryEvent(mediaData, 'libraryAdd');
        showToast(`Added ${mediaData.title} to library`, 'success');
    } catch (error) {
        showToast(error.message || 'Could not add this source.', 'error');
        return;
    }

    await notifyAppLibraryChanged();
    return true;
}

export async function isMediaInAppLibrary(mediaObject, sourceKey = null) {
    const userId = appState.currentUser?.id;
    const tmdbId = mediaObject?.tmdbId;
    if (!userId || !tmdbId) return false;

    let query = supabase
        .from('added_sources')
        .select('media_id, global_media!inner(tmdb_id)')
        .eq('user_id', userId)
        .eq('global_media.tmdb_id', tmdbId);

    const key = typeof sourceKey === 'string' ? sourceKey.trim() : '';
    if (key) {
        query = /^https?:\/\//i.test(key)
            ? query.eq('added_hash', key)
            : query.ilike('added_hash', key);
    }

    const { data } = await query.limit(1);
    return Boolean(data?.length);
}

async function removeFromAppLibrary(mediaIds, { message = 'Remove this media and its sources from your library?', userId = appState.currentUser?.id } = {}) {
    if (!userId || userId !== appState.currentUser?.id || !confirm(message)) return;
    try {
        const { error } = await supabase.from('added_sources')
            .delete()
            .eq('user_id', userId)
            .in('media_id', mediaIds);
        if (error) throw error;
        if (userId !== appState.currentUser?.id) return;

        await deleteCachedMediaFolder(userId, mediaIds);
        emitStremioLibraryEvent(mediaIds[0], 'libraryRemove');

        await notifyAppLibraryChanged();
        showToast('Removed from your library.', 'success');
    } catch (error) {
        showToast(error.message || 'Could not remove this media.', 'error');
    }
}

export async function removeSourceFromAppLibrary(
    mediaIds,
    source,
    { message = 'Remove this source from your library?', userId = appState.currentUser?.id } = {}
) {
    if (!userId || userId !== appState.currentUser?.id || !source || !confirm(message)) return false;

    try {
        if (source.sourceType === 'url') {
            const { error } = await supabase.from('added_sources')
                .delete()
                .eq('user_id', userId)
                .in('media_id', mediaIds)
                .or(HTTP_URL_FILTER);
            if (error) throw error;

            await removeCachedSource(userId, mediaIds, { removeUrls: true });
        } else {
            let query = supabase.from('added_sources')
                .delete()
                .eq('user_id', userId)
                .in('media_id', mediaIds);

            const hash = source.hash || (source.id != null ? String(source.id) : '');
            if (hash) {
                query = query.eq('added_hash', hash);
            }

            const { error } = await query;
            if (error) throw error;

            await removeCachedSource(userId, mediaIds, { hash: source.hash || null });
        }

        if (userId !== appState.currentUser?.id) return false;

        const { count, error: countError } = await supabase.from('added_sources')
            .select('*', { count: 'exact', head: true })
            .eq('user_id', userId)
            .in('media_id', mediaIds);

        if (!countError && count === 0) {
            await deleteCachedMediaFolder(userId, mediaIds);
        }

        await notifyAppLibraryChanged();
        showToast('Source removed from your library.', 'success');
        return true;
    } catch (error) {
        showToast(error.message || 'Could not remove this source.', 'error');
        return false;
    }
}

async function notifyAppLibraryChanged() {
    if (isLibrarySubTabActive('library-panel')) {
        await loadAppLibrary({ force: true });
    } else {
        markDirty('library:app');
    }
}

export function searchAppLibrary() {
    const list = document.getElementById('app-library-list');
    const info = document.getElementById('app-library-info-text');
    if (!list || !info || !appState.currentUser || list.getAttribute('aria-busy') === 'true') return;
    const query = document.getElementById('library-search-input')?.value.trim().toLowerCase() || '';
    let visible = 0;
    for (const card of list.children) {
        const matches = card.querySelector('.library-title').textContent.toLowerCase().includes(query);
        card.classList.toggle('hidden', !matches);
        if (matches) visible++;
    }
    info.textContent = query ? 'No saved titles match your search.' : 'Your library is empty.';
    info.classList.toggle('hidden', visible > 0);
}
//#endregion


//#region Load Library
let loadedAppLibraryUserId = null;

export function markAppLibraryDirty() {
    markDirty('library:app');
}

export async function refreshAppLibraryIfNeeded() {
    await loadAppLibrary();
}

export async function loadAppLibrary({ force = false } = {}) {
    const userId = appState.currentUser?.id ?? null;
    const list = document.getElementById('app-library-list');
    const info = document.getElementById('app-library-info-text');
    if (!list || !info) return;
    document.getElementById('app-library-login-btn')?.classList.toggle('hidden', Boolean(userId));

    if (loadedAppLibraryUserId !== userId) {
        loadedAppLibraryUserId = userId;
        resetPageState('library:app');
    }

    if (!userId) {
        list.replaceChildren();
        list.setAttribute('aria-busy', 'false');
        info.textContent = 'Sign in to view your library.';
        info.classList.remove('hidden');
        return;
    }

    if (!shouldFetch('library:app', { force })) return;

    list.replaceChildren();
    list.setAttribute('aria-busy', 'true');
    info.textContent = 'Loading your library...';
    info.classList.remove('hidden');

    try {
        const items = await fetchAppLibraryData();
        if (userId !== appState.currentUser?.id) return;
        renderAppLibrary(items);
        markClean('library:app');
        window.dispatchEvent(new CustomEvent('app-library:updated', { detail: { userId } }));
    } catch (error) {
        if (userId !== appState.currentUser?.id) return;
        console.error('App library load failed:', error);
        list.setAttribute('aria-busy', 'false');
        info.textContent = 'Could not load your library. Select Library to try again.';
        info.classList.remove('hidden');
    }
}

export async function fetchAppLibraryData() {
    const userId = appState.currentUser?.id;
    if (!userId) return [];

    const rows = [];
    const pageSize = 1000;
    for (let offset = 0; ; offset += pageSize) {
        const { data, error } = await supabase
            .from('added_sources')
            .select(`
                media_id,
                added_hash,
                created_at,
                source_episode,
                global_media (
                    tmdb_id,
                    media_type,
                    title,
                    poster_path,
                    base_url
                )
            `)
            .eq('user_id', userId)
            .order('created_at', { ascending: false })
            .range(offset, offset + pageSize - 1);
        if (error) throw error;
        rows.push(...data || []);
        if (!data || data.length < pageSize) break;
    }

    const items = [];
    const mediaGroups = new Map();
    for (const row of rows) {
        const value = typeof row.added_hash === 'string' ? row.added_hash.trim() : '';
        const isUrl = /^https?:\/\//i.test(value);
        const source = {
            [isUrl ? 'url' : 'hash']: value,
            addedAt: row.created_at
        };

        const tmdbId = row.global_media?.tmdb_id;
        const groupKey = tmdbId ? `tmdb:${tmdbId}` : `media:${row.media_id}`;
        let media = mediaGroups.get(groupKey);
        if (!media) {
            media = {
                ...row.global_media,
                id: row.media_id,
                sourceEpisode: {},
                mediaIds: [],
                media_type: row.global_media?.media_type === 'series' ? 'tv' : row.global_media?.media_type,
                sources: []
            };
            items.push(media);
            mediaGroups.set(groupKey, media);
        }
        if (!media.mediaIds.includes(row.media_id)) media.mediaIds.push(row.media_id);
        const sourceEpisode = row.global_media?.media_type === 'movie' ? tmdbId : row.source_episode;
        if (sourceEpisode && isUrl) {
            media.sourceEpisode[sourceEpisode] ??= value;
        }
        if (value) media.sources.push(source);
    }

    return items;
}

export function renderAppLibrary(items) {
    const list = document.getElementById('app-library-list');
    if (!list) return;
    const userId = appState.currentUser?.id;
    const cards = document.createDocumentFragment();

    for (const media of items) {
        const hashes = media.sources.filter(source => source.hash);
        const url = media.sources.find(source => source.url)?.url;

        const lookupIds = getLookupIds(media);
        const mainMediaId = lookupIds[0];
        const mediaIds = media.mediaIds || [media.id];
        const mediaText = media.media_type === 'tv' ? 'Series' : 'Movie';

        const card = createLibraryCard(
            media.title || 'Untitled movie',
            media.poster_path,
            mediaText
        );

        let busy = false;
        card.addEventListener('click', async event => {
            const action = event.target.closest('button')?.dataset.action;
            if (action) event.stopPropagation();
            if (busy || userId !== appState.currentUser?.id) return;

            if (action === 'delete') {
                await removeFromAppLibrary(lookupIds, { userId });
                return;
            }
            if (action === 'download' && url) return;

            busy = true;
            card.style.opacity = '0.5';

            try {
                const cachedFolder = await getCachedMediaFolder(userId, lookupIds);
                const savedUrls = {
                    ...(cachedFolder?.sources?.savedUrls || {}),
                    ...media.sourceEpisode
                };
                const currentFingerprint = buildSourceFingerprint({
                    hashes: hashes.map(s => s.hash),
                    sourceEpisodes: media.sourceEpisode,
                    savedUrls,
                    baseUrl: media.base_url
                });

                const isCacheHit = Boolean(
                    cachedFolder?.pickerData
                    && cachedFolder?.formattedMetadata
                    && cachedFolder.sourceFingerprint === currentFingerprint
                );

                let torrents = [];
                let activeFolder = cachedFolder;

                if (isCacheHit) {
                    const cachedByHash = cachedFolder.sources?.torrentsByHash || {};
                    torrents = hashes
                        .map(s => cachedByHash[s.hash.trim().toLowerCase()])
                        .filter(Boolean);
                } else if (hashes.length > 0) {
                    const cachedByHash = cachedFolder?.sources?.torrentsByHash || {};
                    const nextTorrentsByHash = {};
                    const missingHashes = [];

                    for (const source of hashes) {
                        const normalized = source.hash.trim().toLowerCase();
                        const hit = cachedByHash[normalized];
                        if (hit) {
                            nextTorrentsByHash[normalized] = hit;
                            torrents.push(hit);
                        } else {
                            missingHashes.push(source.hash);
                        }
                    }

                    if (missingHashes.length > 0) {
                        const results = await Promise.allSettled(
                            missingHashes.map(hash => getTorrentObjectFromHash(hash))
                        );
                        for (const result of results) {
                            if (result.status !== 'fulfilled' || !result.value) continue;
                            const torrent = result.value;
                            const normalized = typeof torrent.hash === 'string' ? torrent.hash.trim().toLowerCase() : '';
                            if (normalized) nextTorrentsByHash[normalized] = torrent;
                            torrents.push(torrent);
                        }
                    }

                    activeFolder = await saveCachedMediaFolder(userId, lookupIds, {
                        replaceSources: true,
                        torrentsByHash: nextTorrentsByHash,
                        savedUrls,
                        tmdbId: media.tmdb_id ?? null,
                        mediaType: media.media_type ?? null,
                        sourceFingerprint: '',
                        pickerData: null
                    });
                } else if (cachedFolder || Object.keys(savedUrls).length > 0) {
                    activeFolder = await saveCachedMediaFolder(userId, lookupIds, {
                        replaceSources: true,
                        torrentsByHash: {},
                        savedUrls,
                        tmdbId: media.tmdb_id ?? null,
                        mediaType: media.media_type ?? null,
                        sourceFingerprint: '',
                        pickerData: null
                    });
                }

                if (userId !== appState.currentUser?.id) return;

                const failedCount = hashes.length - torrents.length;
                if (failedCount > 0) {
                    showToast(`${failedCount} torrent source${failedCount === 1 ? '' : 's'} could not be loaded.`, 'info');
                }

                const libraryData = {
                    id: mainMediaId,
                    lookupIds,
                    mediaIds,
                    type: media.media_type,
                    baseUrl: media.base_url,
                    poster: media.poster_path,
                    sourceEpisodes: media.sourceEpisode,
                    ...(Object.keys(savedUrls).length ? { savedEpisodes: savedUrls } : {}),
                    ...(hashes.length > 0 ? { torrents } : {}),
                    cachedFolder: activeFolder,
                    sourceFingerprint: currentFingerprint,
                    isCacheHit,
                    hasMissingSources: failedCount > 0
                };

                await openPicker(
                    libraryData,
                    media.tmdb_id,
                    media.title
                );
            } catch (error) {
                showToast(error.message || 'Could not open this media.', 'error');
            } finally {
                busy = false;
                card.style.opacity = '1';
            }
        });
        cards.append(card);
    }
    list.replaceChildren(cards);
    list.setAttribute('aria-busy', 'false');
    searchAppLibrary();
}
//#endregion