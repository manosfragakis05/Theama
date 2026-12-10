import { smartFetch } from "../services/config";
import { addStreamtoTorbox, sendMagnetToTorbox } from "../services/torbox.js";
import { getAddonStreams } from "../user-addons/scrapers";
import { getCurrentUserSettings } from "../user-data/user-settings";

//#region Sources
export async function getPlayableSource(episode) {
    if (!episode) return null;

    console.log(episode);

    const key = getCurrentUserSettings().user_preferences.torboxApiKey;

    const hash = episode.hash;
    const url = episode.sourceUrl;
    if (episode.sourceType === 'url') return url || null;

    const type = episode.mediaType || episode.media_type;

    const ids = [episode.imdbId, episode.id,]
        .filter(value => value !== 'undefined' && value !== 'null');

    const id = ids.find(value => typeof value === 'string' && value.startsWith('kitsu:'))
        || ids.find(value => typeof value === 'string' && value.startsWith('tt'))
        || ids.find(value => value != null && value !== '') || episode.tmdbId;

    // An add-on item without a file ID must resolve its exact episode, not the first file in a pack.

    if (key && hash) {
        const torrent = await getTorboxTorrentFromHash(hash, episode.fid == null);

        if (!torrent?.download_finished) {
            throw new Error('This source is not ready in TorBox yet.');
        }

        const fileId = episode.fid ?? getFirstVideoFile(torrent);

        if (fileId == null) throw new Error('No playable file was found in this source.');

        const isUsenet = torrent.torboxType === 'usenet';

        const params = new URLSearchParams({
            token: key,
            [isUsenet ? 'usenet_id' : 'torrent_id']: String(torrent.id),
            file_id: String(fileId)
        });

        return `https://api.torbox.app/v1/api/${isUsenet ? 'usenet' : 'torrents'}/requestdl?${params}`;
    }

    // No torbox but hash
    if (id && type && hash) {
        let targetStream;
        const hashes = hash ? [hash] : episode.sourceHashes || [];
        try {
            await getAddonStreams(type, id, episode.seasonNumber, episode.episodeNumber, streams => {
                targetStream = streams.find(stream => typeof stream.url === 'string'
                    && hashes.some(hash => getStreamHash(stream)?.toLowerCase() === hash.toLowerCase()));

                return Boolean(targetStream);
            });
        } catch (error) {
            if (!url) throw error;
        }
        if (targetStream?.url) return targetStream.url;
    }

    // Url source
    if (url) return url;

    throw new Error('This episode source is no longer available.');
}

function getFirstVideoFile(torrent) {
    const hasTorbox = getCurrentUserSettings().user_preferences.torboxApiKey != "";
    if (hasTorbox && torrent) {
        const videoFiles = (torrent.files || []).filter(f => /\.(mkv|mp4|avi|mov)$/i.test(f.name));
        const file_id = videoFiles[0]?.id;

        return file_id;
    }
    return null;
}


export function getStreamHash(stream = {}) {
    if (!stream || typeof stream !== 'object') return '';

    const strings = [];
    const seen = new WeakSet();
    const collect = value => {
        if (typeof value === 'string') {
            strings.push(value);
            return '';
        }
        if (!value || typeof value !== 'object' || seen.has(value)) return '';
        seen.add(value);

        const entries = Object.entries(value);
        // Prefer validated infoHash fields over hashes embedded in other strings.
        for (const [key, candidate] of entries) {
            if (/^info_?hash$/i.test(key) && typeof candidate === 'string'
                && /^[a-f0-9]{40}$/i.test(candidate.trim())) {
                return candidate.trim().toLowerCase();
            }
        }
        for (const [key, candidate] of entries) {
            if (key === 'videoHash') continue; // OpenSubtitles hash, not a torrent hash.
            const hash = collect(candidate);
            if (hash) return hash;
        }
        return '';
    };

    const explicitHash = collect(stream);
    if (explicitHash) return explicitHash;

    for (let value of strings) {
        try { value = decodeURIComponent(value); } catch { /* Keep malformed URLs searchable. */ }
        const match = value.match(/(?:^|[^a-z0-9])([a-f0-9]{40})(?=$|[^a-z0-9])/i);
        if (match) return match[1].toLowerCase();
    }
    return '';
}

// Return the public API's torrent object without modifying it.
export async function getTorrentObjectFromHash(hash) {
    if (typeof hash !== 'string' || !hash.trim()) throw new Error('A torrent hash is required.');

    const params = new URLSearchParams({ hash: hash.trim(), timeout: '10', use_cache_lookup: 'true' });
    const response = await smartFetch(`https://api.torbox.app/v1/api/torrents/torrentinfo?${params}`);
    const result = await response.json();
    if (!response.ok || !result.success || !result.data
        || typeof result.data !== 'object' || Array.isArray(result.data)) {
        throw new Error(result.detail || 'Could not load torrent metadata.');
    }
    return result.data;
}

// Return the matching account torrent unchanged, without its file listing.
export async function getTorboxTorrentFromHash(hash, withFiles = false) {
    if (typeof hash !== 'string' || !hash.trim()) throw new Error('A torrent hash is required.');
    const key = getCurrentUserSettings().user_preferences.torboxApiKey;
    if (!key) throw new Error('Link TorBox in settings to look up this torrent.');

    const normalizedHash = hash.trim().toLowerCase();
    const { getCloudDownloads } = await import('../pages/library.js');
    const cached = getCloudDownloads().find(item => item.hash?.toLowerCase() === normalizedHash);
    if (cached) return cached;

    const pageSize = 1000;
    let torrent = null;
    for (let offset = 0; !torrent; offset += pageSize) {
        const params = new URLSearchParams({
            files: withFiles,
            bypass_cache: 'true',
            offset: String(offset),
            limit: String(pageSize)
        });
        const response = await smartFetch(`https://api.torbox.app/v1/api/torrents/mylist?${params}`, {
            headers: { Authorization: `Bearer ${key}` }
        });

        const result = await response.json();
        if (!response.ok || !result.success || !Array.isArray(result.data)) {
            throw new Error(result.detail || 'Could not load your TorBox torrents downloads.');
        }

        const match = result.data.find(item => item.hash?.toLowerCase() === normalizedHash);
        if (match) {
            torrent = { ...match, torboxType: 'torrent' };
            break;
        }
        if (result.data.length < pageSize) break;
    }

    if (!torrent) {
        const added = await sendMagnetToTorbox(`magnet:?xt=urn:btih:${normalizedHash}`);
        if (!added?.torrent_id) return null;

        const isCached = /cached/i.test(added.detail || '');

        // 0 extra API calls if it isn't ready yet, or if we already have episode.fid
        if (!isCached || !withFiles) {
            return {
                id: added.torrent_id,
                hash: normalizedHash,
                download_finished: isCached,
                torboxType: 'torrent'
            };
        }

        // 1 single-item lookup only when cached AND episode.fid is missing
        const params = new URLSearchParams({
            id: String(added.torrent_id),
            bypass_cache: 'true'
        });
        const res = await smartFetch(`https://api.torbox.app/v1/api/torrents/mylist?${params}`, {
            headers: { Authorization: `Bearer ${key}` }
        });
        const single = await res.json();
        const item = Array.isArray(single.data) ? single.data[0] : single.data;
        if (!res.ok || !single.success || !item) return null;

        torrent = { ...item, torboxType: 'torrent' };
    }

    return torrent;
}
//#endregion