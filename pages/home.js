import { fetchTMDBEndpoint, fetchAddonCatalog, formatCatalogItem } from '../user-addons/catalogs.js';

import {
    getConfiguredHomeCatalogIds,
    getAllAvailableCatalogs,
    loadWatchlistsForCatalogSettings
} from '../user-data/catalog-settings.js';

import { appState, showToast } from '../services/config.js';
import { supabase } from '../user-data/db.js';
import { getListMedia } from '../user-data/profile.js';
import { playNow } from '../streaming/playlist.js';
import { fetchMediaMetadata } from '../metadata/metadata.js';
import { shouldFetch, markClean } from '../utils/page-manager.js';

import {
    renderHomeCarousel,
    renderHomeMessage,
    renderWatchProgress,
    renderWatchProgressMessage,
    renderHomeCatalogs
} from './home-renderer.js';

let loadPromise = null;
let loadedAt = 0;
const CACHE_MS = 60 * 60 * 1000;
const PROGRESS_CACHE_MS = 60 * 1000;
const metadataCache = new Map();
let progressUserId = null;
let progressLoadedAt = 0;
let progressRequest = null;
let progressVersion = 0;
let resumeVersion = 0;
let progressItems = [];
const HIDDEN_PROGRESS_PREFIX = 'theama_hidden_watch_progress:';
let hiddenProgressUserId = null;
let hiddenProgressIds = new Set();

function getHiddenProgress(userId) {
    if (hiddenProgressUserId === userId) return hiddenProgressIds;
    hiddenProgressUserId = userId;
    hiddenProgressIds = new Set();
    if (!userId) return hiddenProgressIds;
    try {
        const saved = JSON.parse(localStorage.getItem(HIDDEN_PROGRESS_PREFIX + userId));
        if (Array.isArray(saved)) {
            hiddenProgressIds = new Set(saved.filter(key => typeof key === 'string'
                && /^(movie|tv):[1-9]\d*$/.test(key)));
        }
    } catch (error) {
        console.warn('Could not restore hidden watch history:', error);
    }
    return hiddenProgressIds;
}

function saveHiddenProgress(userId) {
    try {
        localStorage.setItem(HIDDEN_PROGRESS_PREFIX + userId, JSON.stringify([...hiddenProgressIds]));
    } catch (error) {
        console.warn('Could not save hidden watch history:', error);
        showToast('This change will last for this visit. Browser storage is unavailable.', 'info');
    }
}

function renderVisibleWatchProgress() {
    const root = document.getElementById('home-watch-progress');
    if (!root) return;
    const userId = appState.currentUser?.id ?? null;
    const hidden = getHiddenProgress(userId);

    const items = progressItems.filter(item => item.userId === userId && !hidden.has(`${item.type}:${item.id}`));
    renderWatchProgress(root, items, playWatchProgress, {
        onHide: hideWatchProgress,
        onRestore: restoreWatchProgress,
        hiddenCount: userId ? hidden.size : 0
    });
}

function hideWatchProgress(item) {
    const userId = appState.currentUser?.id;
    if (!userId || item.userId !== userId) return;
    getHiddenProgress(userId).add(`${item.type}:${item.id}`);
    saveHiddenProgress(userId);
    renderVisibleWatchProgress();
}

function restoreWatchProgress() {
    const userId = appState.currentUser?.id;
    if (!userId) return;
    getHiddenProgress(userId).clear();
    saveHiddenProgress(userId);
    renderVisibleWatchProgress();
}

function fetchHomeMetadata(endpoint) {
    const cached = metadataCache.get(endpoint);
    if (cached && Date.now() - cached.loadedAt < CACHE_MS) return cached.promise;
    const entry = { loadedAt: Date.now(), promise: null };
    entry.promise = fetchTMDBEndpoint(endpoint).catch(error => {
        if (metadataCache.get(endpoint) === entry) metadataCache.delete(endpoint);
        throw error;
    });
    metadataCache.set(endpoint, entry);
    if (metadataCache.size > 100) metadataCache.delete(metadataCache.keys().next().value);
    return entry.promise;
}

export async function formatWatchProgress(row, userId = appState.currentUser?.id) {
    const id = Number(row.tmdb_id);
    const type = row.media_type;

    if (!Number.isSafeInteger(id) || id <= 0 || !['movie', 'tv'].includes(type)) return null;
    const match = type === 'tv' ? /^(\d+):([1-9]\d*)$/.exec(row.current_episode || '') : null;
    const season = match ? Number(match[1]) : null;
    const episode = match ? Number(match[2]) : null;
    const [titleResult, episodeResult] = await Promise.allSettled([
        fetchHomeMetadata(`${type}/${id}`),
        match ? fetchHomeMetadata(`tv/${id}/season/${season}/episode/${episode}`) : Promise.resolve(null)
    ]);
    const title = titleResult.status === 'fulfilled' ? titleResult.value : null;
    const episodeData = episodeResult.status === 'fulfilled' ? episodeResult.value : null;
    const duration = Math.max(0, Number(row.duration_seconds) || 0);
    const position = Math.max(0, Math.min(Number(row.position_seconds) || 0, duration));
    const progress = duration > 0 ? position / duration * 100 : 0;

    return {
        id, type, season, episode,
        userId,
        currentHash: typeof row.current_hash === 'string' ? row.current_hash.trim() : null,
        currentUrl: typeof row.current_url === 'string' ? row.current_url.trim() : null,
        fileId: row.t_id != null && Number.isInteger(Number(row.t_id)) && Number(row.t_id) >= 0
            ? Number(row.t_id) : null,
        title: title?.title || title?.name || (type === 'movie' ? 'Movie' : 'Series'),
        year: (title?.release_date || title?.first_air_date || '').slice(0, 4),
        episodeTitle: episodeData?.name || '',
        image: imageUrl(type === 'movie' ? title?.backdrop_path : episodeData?.still_path, 'w500'),
        positionSeconds: position,
        durationSeconds: duration,
        progress,
        completed: progress >= 90,
        remainingMinutes: Math.ceil((duration - position) / 60)
    };
}

export async function playWatchProgress(item) {
    const version = ++resumeVersion;
    const userId = appState.currentUser?.id;
    try {
        if (!userId || item.userId !== userId) throw new Error('Sign in to resume your watch history.');
        if (!item.currentHash && !item.currentUrl) throw new Error('Choose this title from your library to save its playback source.');

        if (item.type === 'tv' && (!Number.isInteger(item.season) || !Number.isInteger(item.episode))) {
            throw new Error('Choose this episode from your library to save its playback details.');
        }

        const tmdbMediaData = await fetchMediaMetadata(item.id, null, item.type);
        const imdbId = tmdbMediaData?.imdbId || tmdbMediaData?.external_ids?.imdb_id || null;

        await playNow({
            sourceType: item.currentHash ? 'torrent' : 'url',
            hash: item.currentHash,
            fid: item.fileId,
            sourceUrl: item.currentUrl,
            id: item.id,
            imdbId: imdbId || null,
            mediaType: item.type,
            seasonNumber: item.season,
            episodeNumber: item.episode,
            watchEpisodeNumber: item.episode,
            seriesTitle: item.type === 'tv' ? item.title : '',
            season: item.season != null ? `Season ${item.season}` : '',
            title: item.episodeTitle || item.title,
            thumbnail: item.image,
            progressInSeconds: item.completed ? 0 : item.positionSeconds
        });
    } catch (error) {
        if (version === resumeVersion && userId === appState.currentUser?.id) {
            showToast(error.message || 'Could not resume this title.', 'error');
        }
    }
}

function loadWatchProgress({ force = false } = {}) {
    const root = document.getElementById('home-watch-progress');
    if (!root) return Promise.resolve();
    const userId = appState.currentUser?.id ?? null;
    if (progressUserId !== userId) {
        progressUserId = userId;
        progressLoadedAt = 0;
        progressRequest = null;
        progressVersion++;
        progressItems = [];
        renderVisibleWatchProgress();
    }
    if (!userId) {
        renderVisibleWatchProgress();
        return Promise.resolve();
    }
    if (!force && Date.now() - progressLoadedAt < PROGRESS_CACHE_MS) return Promise.resolve();
    if (progressRequest) return progressRequest;
    const version = ++progressVersion;
    const isCurrent = () => version === progressVersion && appState.currentUser?.id === userId;
    root.setAttribute('aria-busy', 'true');
    if (!progressLoadedAt) renderWatchProgressMessage(root, 'Loading your watch history...');
    const request = (async () => {
        try {
            const { data, error } = await supabase.from('watch_progress')
                .select('tmdb_id,media_type,current_episode,position_seconds,duration_seconds,last_watched_at,current_hash,current_url,t_id')
                .eq('user_id', userId)
                .order('last_watched_at', { ascending: false })
                .limit(20);
            if (error) throw error;

            const items = (await Promise.all((data || []).map(row => formatWatchProgress(row, userId)))).filter(Boolean);

            if (!isCurrent()) return;
            progressItems = items;
            renderVisibleWatchProgress();
            progressLoadedAt = Date.now();
        } catch (error) {
            if (!isCurrent()) return;
            console.error('Home watch history failed:', error);
            renderWatchProgressMessage(root, "Couldn't load your watch history. Try visiting Home again.");
        } finally {
            if (isCurrent()) root.setAttribute('aria-busy', 'false');
            if (progressRequest === request) progressRequest = null;
        }
    })();
    progressRequest = request;
    return request;
}

async function fetchCatalogEntryData(entry) {
    if (entry.kind === 'tmdb') {
        const data = await fetchTMDBEndpoint(entry.ref.endpoint, 1);
        return (data.results || [])
            .map(item => formatCatalogItem(item, entry.ref.type))
            .filter(item => item.id != null && item.type !== 'person');
    }

    if (entry.kind === 'addon') {
        const metas = await fetchAddonCatalog({ ...entry.ref, skip: 0 });
        return (metas || [])
            .map(item => formatCatalogItem(item, entry.ref.type))
            .filter(item => item.id != null && item.type !== 'person');
    }

    if (entry.kind === 'watchlist') {
        const media = await getListMedia(entry.ref);
        return (media || []).map(item => ({
            ...formatCatalogItem({
                id: item.media_id,
                type: item.media_type,
                title: item.title,
                poster: item.poster_path
            }, item.media_type),
            tmdbId: item.tmdb_id,
            baseUrl: item.base_url || null
        }));
    }

    return [];
}

let catalogsVersion = 0;

export async function loadHomeCatalogs({ force = false } = {}) {
    const root = document.getElementById('home-recommendations');
    if (!root) return [];
    if (!shouldFetch('home:catalogs', { force })) return [];

    const version = ++catalogsVersion;
    const isCurrent = () => version === catalogsVersion;

    const configuredIds = getConfiguredHomeCatalogIds();
    if (!configuredIds.length) {
        renderHomeCatalogs(root, []);
        markClean('home:catalogs');
        return [];
    }

    if (configuredIds.some(id => id.startsWith('watchlist:'))) {
        await loadWatchlistsForCatalogSettings();
        if (!isCurrent()) return [];
    }

    const registry = getAllAvailableCatalogs();
    const entries = configuredIds
        .map(id => registry.get(id))
        .filter(Boolean);

    const results = await Promise.allSettled(
        entries.map(async entry => ({
            ...entry,
            items: await fetchCatalogEntryData(entry)
        }))
    );

    if (!isCurrent()) return [];

    const catalogs = results
        .filter(result => result.status === 'fulfilled')
        .map(result => result.value);

    renderHomeCatalogs(root, catalogs);
    markClean('home:catalogs');
    return catalogs;
}

window.addEventListener('auth-state-changed', () => {
    if (progressUserId === (appState.currentUser?.id ?? null)) return;
    resumeVersion++;
    // Clear the previous account's cards even when Home is off screen.
    progressUserId = null;
    progressLoadedAt = 0;
    progressRequest = null;
    progressVersion++;
    progressItems = [];
    const root = document.getElementById('home-watch-progress');
    if (root) {
        renderVisibleWatchProgress();
        root.setAttribute('aria-busy', 'false');
    }
    if (!document.getElementById('home-page')?.classList.contains('hidden')) loadWatchProgress();
});

window.addEventListener('storage', event => {
    if (event.key !== null && event.key !== HIDDEN_PROGRESS_PREFIX + appState.currentUser?.id) return;
    hiddenProgressUserId = null;
    renderVisibleWatchProgress();
});

window.addEventListener('watch-progress:saved', ({ detail }) => {
    if (detail.userId !== appState.currentUser?.id) return;
    if (detail.positionSeconds > 0
        && getHiddenProgress(detail.userId).delete(`${detail.mediaType}:${detail.tmdbId}`)) {
        saveHiddenProgress(detail.userId);
        renderVisibleWatchProgress();
    }
    progressLoadedAt = 0;
    progressVersion++;
    progressRequest = null;
    // Refresh after the player closes, without fetching home artwork during playback.
    const root = document.getElementById('home-watch-progress');
    if (root) root.setAttribute('aria-busy', 'false');
    if (!document.getElementById('home-page')?.classList.contains('hidden')
        && document.getElementById('player-wrapper')?.classList.contains('hidden')) loadWatchProgress();
});

function imageUrl(path, size) {
    return path ? `https://image.tmdb.org/t/p/${size}${path}` : null;
}

async function loadTrendingHome({ force = false } = {}) {
    const root = document.getElementById('home-hero');
    if (!root || (!force && Date.now() - loadedAt < CACHE_MS)) return;
    if (loadPromise) return loadPromise;

    root.setAttribute('aria-busy', 'true');
    renderHomeMessage(root, "Loading this week's picks...");
    loadPromise = (async () => {
        try {
            const data = await fetchTMDBEndpoint('trending/all/week');
            // Keep the first eight results in API order; people cannot open in the media detail view.
            const items = (data.results || []).slice(0, 8).filter(item =>
                item.id != null && (item.media_type === 'movie' || item.media_type === 'tv')
            );
            if (!items.length) {
                renderHomeMessage(root, 'No trending titles are available right now.', loadHome);
                return;
            }
            renderHomeCarousel(root, items);
            loadedAt = Date.now();
        } catch (error) {
            console.error('Home trending feed failed:', error);
            renderHomeMessage(root, "Couldn't load this week's picks. Please try again.", loadHome);
        } finally {
            root.setAttribute('aria-busy', 'false');
            loadPromise = null;
        }
    })();
    return loadPromise;
}

export async function loadHome({ force = false } = {}) {
    await Promise.all([
        loadTrendingHome({ force }),
        loadWatchProgress({ force }),
        loadHomeCatalogs({ force })
    ]);
}