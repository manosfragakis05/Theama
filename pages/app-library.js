/**
 * ===================================
 * Keep track of media added in Theama
 * ===================================
 */

import { supabase } from '../user-data/db.js';
import { appState, showToast } from '../services/config.js';

import { createLibraryCard } from './library-renderer.js';
import { openPicker } from '../metadata/picker.js';
import { getTorrentObjectFromHash } from '../utils/streams.js';
import { emitStremioLibraryEvent } from '../user-addons/stremio-events.js';
import { deleteCachedTorrents, deleteSavedEpisodeUrls, getCachedTorrents, getSavedEpisodeUrls, saveCachedTorrents, saveSavedEpisodeUrl } from '../utils/torrent-cach.js';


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

    let sourceEpisode = "";
    if (mediaData.activeEpisode != null && mediaData.activeSeason != null) {
        sourceEpisode = `${mediaData.activeSeason}:${mediaData.activeEpisode}`;
    }

    if (typeof sourceKey === 'string' && /^https?:\/\//i.test(sourceKey)) {
        const urlFilter = 'added_hash.ilike.http://%,added_hash.ilike.https://%';
        const { data: urls, error: readError } = await supabase.from('added_sources')
            .select('added_hash')
            .eq('user_id', userId)
            .eq('media_id', mediaData.id)
            .or(urlFilter)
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
                .or(urlFilter)
            : await supabase.from('added_sources').insert({
                user_id: userId, media_id: mediaData.id, ...source
            });
        if (saveError) throw saveError;

        // Clean up older URL duplicates only after the new URL has been saved.
        if (urls.length > 1) {
            const { error: cleanupError } = await supabase.from('added_sources').delete()
                .eq('user_id', userId)
                .eq('media_id', mediaData.id)
                .or(urlFilter)
                .neq('added_hash', sourceKey);
            if (cleanupError) throw cleanupError;
        }
        return;
    }

    // Link the source hash or URL to the global media item.
    const { error } = await supabase.from('added_sources').insert({
        user_id: userId,
        media_id: mediaData.id,
        added_hash: sourceKey,
        source_episode: sourceEpisode ? sourceEpisode : null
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

    // Existing check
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

    const isLibraryVisible = !document.getElementById('library-panel')?.classList.contains('hidden');
    if (isLibraryVisible) {
        await loadAppLibrary();
    } else {
        appLibraryDirty = true;
    }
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
        try {
            await Promise.all([
                deleteCachedTorrents(mediaIds),
                deleteSavedEpisodeUrls(userId, mediaIds)
            ]);
            emitStremioLibraryEvent(mediaIds[0], 'libraryRemove');
        } catch (error) {
            console.warn('Could not clear local library URLs:', error);
        }
        await loadAppLibrary();
        showToast('Removed from your library.', 'success');
    } catch (error) {
        showToast(error.message || 'Could not remove this media.', 'error');
    }
}

// Remove single sources
export async function removeSourceFromAppLibrary(
    mediaIds,
    source,
    { message = 'Remove this source from your library?', userId = appState.currentUser?.id } = {}
) {
    if (!userId || userId !== appState.currentUser?.id || !source || !confirm(message)) return false;

    try {
        if (source.sourceType === 'url') {
            await deleteSavedEpisodeUrls(userId, mediaIds);
            const { error } = await supabase.from('added_sources')
                .delete()
                .eq('user_id', userId)
                .in('media_id', mediaIds)
                .is('added_hash', null);
            if (error) throw error;
        } else {
            let query = supabase.from('added_sources')
                .delete()
                .eq('user_id', userId)
                .in('media_id', mediaIds);

            if (source.hash) {
                query = query.eq('added_hash', source.hash);
            } else if (source.id != null) {
                query = query.eq('added_hash', source.id);
            }

            const { error } = await query;
            if (error) throw error;
        }

        if (userId !== appState.currentUser?.id) return false;

        const { count, error: countError } = await supabase.from('added_sources')
            .select('*', { count: 'exact', head: true })
            .eq('user_id', userId)
            .in('media_id', mediaIds);

        if (!countError && count === 0) {
            try {
                await Promise.all([
                    deleteCachedTorrents(mediaIds),
                    deleteSavedEpisodeUrls(userId, mediaIds)
                ]);
            } catch (error) {
                console.warn('Could not clear local library data:', error);
            }
        }

        await loadAppLibrary();
        showToast('Source removed from your library.', 'success');
        return true;
    } catch (error) {
        showToast(error.message || 'Could not remove this source.', 'error');
        return false;
    }
}
//#endregion

//#region Load Library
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

let appLibraryRequestId = 0;
let appLibraryDirty = false;

export function markAppLibraryDirty() {
    appLibraryDirty = true;
}

export async function refreshAppLibraryIfNeeded() {
    if (appLibraryDirty) await loadAppLibrary();
}

export async function loadAppLibrary() {
    const userId = appState.currentUser?.id;
    const list = document.getElementById('app-library-list');
    const info = document.getElementById('app-library-info-text');
    if (!list || !info) return;
    document.getElementById('app-library-login-btn')?.classList.toggle('hidden', Boolean(userId));

    list.replaceChildren();
    list.setAttribute('aria-busy', String(Boolean(userId)));
    info.textContent = userId ? 'Loading your library...' : 'Sign in to view your library.';
    info.classList.remove('hidden');
    if (!userId) return;

    try {
        const items = await fetchAppLibraryData();
        if (userId !== appState.currentUser?.id) return;
        renderAppLibrary(items);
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

        const mediaIds = media.mediaIds || [media.id];
        const mediaText = media.media_type === 'tv' ? 'Series' : 'Movie';

        const card = createLibraryCard(
            media.title || 'Untitled movie',
            media.poster_path,
            mediaText,
        );

        let busy = false;
        card.addEventListener('click', async event => {
            const action = event.target.closest('button')?.dataset.action;
            if (action) event.stopPropagation();
            if (busy || userId !== appState.currentUser?.id) return;

            if (action === 'delete') {
                await removeFromAppLibrary(mediaIds, { userId });
                return;
            }
            if (action === 'download' && url) return;
            if (!action && appState.clickCooldown) {
                showToast('Please wait a moment.');
                return;
            }
            if (!action) {
                appState.clickCooldown = true;
                setTimeout(() => appState.clickCooldown = false, 2000);
            }

            busy = true;
            card.style.opacity = '0.5';

            // Normal click
            try {
                let libraryData = {};

                const mainMediaId = media.id || mediaIds[0];
                libraryData.id = mainMediaId;

                libraryData.type = media.media_type;
                libraryData.baseUrl = media?.base_url;
                libraryData.poster = media?.poster_path;

                // Local url/episode saves
                const savedMedia = await getSavedEpisodeUrls(userId, mediaIds);
                if (Object.keys(savedMedia).length) {
                    libraryData.savedEpisodes = savedMedia;
                }

                // URL ONLY SUPABASE EPISODES
                libraryData.sourceEpisodes = media.sourceEpisode;

                if (hashes.length > 0) {
                    const cachedMap = await getCachedTorrents(mediaIds);
                    const cachedTorrents = [];
                    const missingHashes = [];

                    for (const source of hashes) {
                        const normalized = source.hash.trim().toLowerCase();
                        const hit = cachedMap.get(normalized);
                        if (hit) cachedTorrents.push(hit);
                        else missingHashes.push(source.hash);
                    }

                    let fetchedTorrents = [];
                    if (missingHashes.length > 0) {
                        const results = await Promise.allSettled(
                            missingHashes.map(hash => getTorrentObjectFromHash(hash))
                        );
                        fetchedTorrents = results
                            .filter(r => r.status === 'fulfilled')
                            .map(r => r.value);

                        // Persist newly fetched objects under the main media_id
                        await saveCachedTorrents(mainMediaId, fetchedTorrents);
                    }

                    libraryData.torrents = [...cachedTorrents, ...fetchedTorrents];
                }

                if (userId !== appState.currentUser?.id) return;
                const failedCount = hashes.length - (libraryData.torrents?.length || 0);
                if (failedCount) {
                    showToast(`${failedCount} torrent source${failedCount === 1 ? '' : 's'} could not be loaded.`, 'info');
                }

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
