import { getAllAddons } from './user-addons.js';

/**
 * Normalize your app's `media` object into Stremio { type, metaId, videoId }.
 */
function encodeStremioId(id) {
    return encodeURIComponent(id).replace(/%3A/gi, ':');
}

export function resolveStremioTarget(media) {
    if (!media) return null;

    const rawType = media.type || media.mediaType || media.media_type;
    const type = rawType === 'tv' || rawType === 'series' ? 'series'
        : rawType === 'movie' ? 'movie'
        : null;
    if (!type) return null;

    const candidates = [
        media.streamId,
        media.imdbId,
        media.id,
        media.savedId,
        media.sourceMediaId
    ].filter(v => v != null && v !== '' && v !== 'undefined' && v !== 'null');

    let metaId =
        candidates.find(v => typeof v === 'string' && v.startsWith('kitsu:')) ||
        candidates.find(v => typeof v === 'string' && v.startsWith('tt')) ||
        candidates.find(v => typeof v === 'string' && v.includes(':')) ||
        (media.tmdbId ? `tmdb:${media.tmdbId}` : null);

    if (!metaId) return null;
    metaId = String(metaId);

    const isKitsu = metaId.startsWith('kitsu:');
    const baseMetaId = isKitsu
        ? metaId.split(':').slice(0, 2).join(':')
        : metaId.split(':')[0];

    let videoId = baseMetaId;
    if (type === 'series') {
        const season = media.seasonNumber ?? media.activeSeason;
        const episode = media.watchEpisodeNumber ?? media.episodeNumber ?? media.activeEpisode;

        if (isKitsu) {
            // Kitsu format is always kitsu:{id}:{episode} (no season segment)
            const fallbackEp = Number(metaId.split(':')[2]);
            const ep = Number.isInteger(episode) && episode > 0 ? episode : fallbackEp;
            if (Number.isInteger(ep) && ep > 0) {
                videoId = `${baseMetaId}:${ep}`;
            }
        } else if (Number.isInteger(season) && season >= 0 && Number.isInteger(episode) && episode > 0) {
            videoId = `${baseMetaId}:${season}:${episode}`;
        }
    }

    return { type, metaId: baseMetaId, videoId };
}

function getMatchingTrackingAddons(resourceName, type, id) {
    return getAllAddons().filter((addon) => {
        if (!addon?.url || !addon.capabilities?.[resourceName]) return false;

        const resources = Array.isArray(addon.resources) ? addon.resources : [];
        const resourceEntry = resources.find(r =>
            typeof r === 'string' ? r === resourceName : r?.name === resourceName
        );

        const supportedTypes = (typeof resourceEntry === 'object' && resourceEntry.types) || addon.types;
        if (Array.isArray(supportedTypes) && supportedTypes.length > 0 && !supportedTypes.includes(type)) {
            return false;
        }

        const prefixes = (typeof resourceEntry === 'object' && resourceEntry.idPrefixes) || addon.idPrefixes;
        if (Array.isArray(prefixes) && prefixes.length > 0) {
            if (!prefixes.some(prefix => id.startsWith(prefix))) return false;
        }

        return true;
    });
}

function getAddonBaseUrl(manifestUrl) {
    return manifestUrl.replace(/\/manifest\.json.*$/, '').replace(/\/+$/, '');
}

/**
 * Emit `/player/{type}/{videoId}/action={start|pause|stop}&currentTime={ms}&duration={ms}.json`
 */
export function emitStremioPlayerEvent(media, action, currentTimeSec, durationSec) {
    const target = resolveStremioTarget(media);
    if (!target) return;
    if (!Number.isFinite(currentTimeSec) || !Number.isFinite(durationSec) || durationSec < 1) return;

    const currentTime = Math.max(0, Math.floor(currentTimeSec * 1000));
    const duration = Math.max(0, Math.floor(durationSec * 1000));
    const extra = `action=${encodeURIComponent(action)}&currentTime=${currentTime}&duration=${duration}`;

    const addons = getMatchingTrackingAddons('player', target.type, target.videoId);
    for (const addon of addons) {
        const baseUrl = getAddonBaseUrl(addon.url);
        const url = `${baseUrl}/player/${target.type}/${encodeStremioId(target.videoId)}/${extra}.json`;
        fetch(url, { method: 'GET', keepalive: true }).catch(() => {});
    }
}

/**
 * Emit `/library/{type}/{metaId}/action={libraryAdd|libraryRemove|watched|unwatched}[&videoId=...].json`
 */
export function emitStremioLibraryEvent(media, action, episodeVideoIds = null) {
    console.log(media);
    const target = resolveStremioTarget(media);
    console.log(target);
    return;
    if (!target) return;

    const addons = getMatchingTrackingAddons('library', target.type, target.metaId);
    if (!addons.length) return;

    const batches = Array.isArray(episodeVideoIds) && episodeVideoIds.length > 0
        ? Array.from({ length: Math.ceil(episodeVideoIds.length / 100) }, (_, i) =>
            episodeVideoIds.slice(i * 100, (i + 1) * 100)
          )
        : [null];

    for (const batch of batches) {
        const extra = batch
            ? `action=${encodeURIComponent(action)}&videoId=${batch.map(encodeURIComponent).join(',')}`
            : `action=${encodeURIComponent(action)}`;

        for (const addon of addons) {
            const baseUrl = getAddonBaseUrl(addon.url);
            const url = `${baseUrl}/library/${target.type}/${encodeStremioId(target.metaId)}/${extra}.json`;
            fetch(url, { method: 'GET', keepalive: true }).catch(() => {});
        }
    }
}