/**
 * ==========================================
 * picker.js
 * Handles the Season/Episode UI Modal and Metadata Merging
 * ==========================================
 */

import { appState, showToast } from '../services/config.js';
import { parseMediaData, customParser } from '../utils/parseMedia.js';
import { startQueue, addToQueue } from '../streaming/playlist.js';
import { fetchAnimeMapping } from '../api.js';
import {
    fetchMediaMetadata,
    formatMediaMetadata,
    getTmdbId,
    getTmdbSeasonEpisodes
} from './metadata.js';
import { fetchWatchProgress } from '../user-data/watch-history.js';
import {
    triggerMediaDownload,
    cancelActiveDownload,
    ACTIVE_DOWNLOAD_END_EVENT,
    ACTIVE_DOWNLOAD_PROGRESS_EVENT,
    activeDownloads,
    getActiveDownloadKey
} from '../streaming/download.js';
import { addToWatchlist, getAllWatchlists, getWatchlistIdsForMedia } from '../user-data/profile.js';
import { addToAppLibrary, isMediaInAppLibrary, removeSourceFromAppLibrary } from '../pages/app-library.js';
import {
    buildSourceFingerprint,
    getCachedMediaFolder,
    saveCachedMediaFolder
} from '../utils/media-cache.js';

const MERGED_SOURCE = 'merged';
const VIDEO_EXT_REGEX = /\.(mkv|mp4|avi|mov)$/i;
const MOBILE_BACKDROP_QUERY = window.matchMedia('(max-width: 767px)');

let pickerGeneration = 0;
let pickerHeaderListeners = null;
let activePickerContext = null;

function serializeMetadataForCache(meta) {
    if (!meta) return null;
    const textlessPoster = (meta.raw?.images?.posters || []).find(p => !p.iso_639_1);
    const mobileBackdrop = meta.mobileBackdrop || textlessPoster?.file_path || meta.poster || null;

    return {
        ...meta,
        mobileBackdrop,
        raw: {
            runtime: meta.raw?.runtime ?? null,
            seasons: Array.isArray(meta.raw?.seasons)
                ? meta.raw.seasons.map(s => ({
                    season_number: s.season_number,
                    episode_count: s.episode_count
                }))
                : null
        }
    };
}

//#region Open & Close
export async function openPicker(libraryData, tmdbId, title, source = 'app-library') {
    const generation = ++pickerGeneration;
    activePickerContext = { libraryData, tmdbId, title, source, resolvedTmdbId: null, cleanName: title || '' };

    const userId = appState.currentUser?.id;

    closeEpisodeMenus();
    pickerHeaderListeners?.abort();

    const picker = document.getElementById('file-picker');
    const list = document.getElementById('picker-list');
    const sourceContainer = document.getElementById('library-torrent-select');

    picker.querySelector('#picker-poster')?.removeAttribute('src');
    picker.querySelector('#picker-backdrop')?.removeAttribute('src');
    picker.querySelector('#picker-series-title').textContent = title || '';
    picker.querySelector('#picker-description').textContent = '';
    updatePlayButtonLabel('Play');

    const ratingEl = picker.querySelector('#picker-rating');
    const ratingValueEl = picker.querySelector('#picker-rating-value');
    const ratingLogoEl = ratingEl?.querySelector('[data-rating-logo]');
    if (ratingValueEl) ratingValueEl.textContent = '';
    ratingLogoEl?.classList.add('hidden');
    ratingEl?.classList.remove('inline-flex');
    ratingEl?.classList.add('hidden');

    for (const selector of ['#picker-year', '#picker-runtime', '#picker-cast']) {
        const el = picker.querySelector(selector);
        el.textContent = '';
        el.classList.add('hidden');
    }

    sourceContainer.replaceChildren();
    sourceContainer.classList.add('hidden');
    renderPickerSourceBadges(null);

    const torrents = libraryData?.torrents || [];
    const lookupId = libraryData?.id || tmdbId;

    const wasHidden = picker.classList.contains('hidden');
    picker.classList.remove('hidden');
    if (wasHidden) {
        picker.scrollTop = 0;
        picker.classList.add('translate-y-full');
        requestAnimationFrame(() => {
            requestAnimationFrame(() => {
                if (generation === pickerGeneration) {
                    picker.classList.remove('translate-y-full');
                }
            });
        });
    } else {
        picker.classList.remove('translate-y-full');
    }

    list.innerHTML = `<div class="col-span-full flex justify-center p-10">...Loading Spinner...</div>`;

    if (!lookupId) {
        renderPickerUI(buildRawPickerData(torrents, title || torrents[0]?.name || 'Files'), list, null);
        return;
    }

    const cleanName = title || (torrents[0]?.name ? parseMediaData(torrents[0].name).title : null) || 'Episodes';
    const isAppLibrary = source === 'app-library';
    const cachedFolder = isAppLibrary ? libraryData?.cachedFolder : null;

    // Fast path: full cache hit from app-library folder
    if (isAppLibrary && libraryData?.isCacheHit && cachedFolder?.pickerData && cachedFolder?.formattedMetadata) {
        const formattedMetadata = cachedFolder.formattedMetadata;
        const resolvedTmdbId = Number(tmdbId || formattedMetadata?.tmdbId) || null;
        const watchProgress = resolvedTmdbId
            ? await fetchWatchProgress(resolvedTmdbId, libraryData.type, userId)
            : null;

        if (generation !== pickerGeneration || userId !== appState.currentUser?.id) return;
        activePickerContext.resolvedTmdbId = resolvedTmdbId;
        activePickerContext.cleanName = formattedMetadata.title || cleanName;

        const pickerData = applyWatchProgress(cachedFolder.pickerData, watchProgress);
        renderPickerUI(pickerData, list, formattedMetadata, cachedFolder.preferredSourceKey ?? null);
        await renderWatchlistDropdown({ ...formattedMetadata, ...libraryData, tmdbId: resolvedTmdbId }, source, generation);
        return;
    }

    // Cache miss or cloud-library: reuse cached metadata / animeMapping if available in folder
    const reusableMetadata = isAppLibrary ? cachedFolder?.formattedMetadata : null;
    const reusableSeasonMeta = isAppLibrary ? cachedFolder?.seasonMetadata : null;

    const [formattedMetadata, initialWatchProgress, torrentGroups] = await Promise.all([
        reusableMetadata
            ? Promise.resolve(reusableMetadata)
            : fetchMediaMetadata(lookupId, libraryData.baseUrl, libraryData.type).then(formatMediaMetadata),
        tmdbId ? fetchWatchProgress(tmdbId, libraryData.type, userId) : Promise.resolve(null),
        buildTorrentGroups(torrents, libraryData.type)
    ]);

    const resolvedTmdbId = Number(tmdbId || formattedMetadata?.tmdbId) || null;

    const [watchProgress, seasonData] = await Promise.all([
        tmdbId ? initialWatchProgress : (resolvedTmdbId ? fetchWatchProgress(resolvedTmdbId, libraryData.type, userId) : null),
        libraryData.baseUrl && resolvedTmdbId
            ? (reusableSeasonMeta
                ? Promise.resolve(reusableSeasonMeta)
                : fetchMediaMetadata(resolvedTmdbId, null, libraryData.type).then(formatMediaMetadata))
            : formattedMetadata
    ]);

    const urlEpisodes = { ...libraryData.savedEpisodes, ...libraryData.sourceEpisodes };
    const urlGroups = buildUrlGroups(urlEpisodes, libraryData.type, cleanName, formattedMetadata?.poster, resolvedTmdbId);

    const { groups, animeMapping } = await loadEpisodeGroups(
        mergePickerGroups(torrentGroups, urlGroups),
        seasonData,
        isAppLibrary ? cachedFolder?.animeMapping : undefined
    );

    if (generation !== pickerGeneration || userId !== appState.currentUser?.id) return;
    activePickerContext.resolvedTmdbId = resolvedTmdbId;
    activePickerContext.cleanName = cleanName;

    const fallbackImage = torrents.map(t => document.getElementById(`img-${t.id}`)?.src).find(Boolean) || '';
    const staticPickerData = buildStaticPickerData(groups, {
        title: cleanName,
        tmdbId: resolvedTmdbId,
        fallbackImage
    });

    const resolvedMetadata = formattedMetadata
        ? { ...formattedMetadata, ratingSource: detectRatingSource(formattedMetadata, libraryData.baseUrl) }
        : formattedMetadata;

    if (isAppLibrary && userId && libraryData?.lookupIds?.length) {
        const serializedMeta = serializeMetadataForCache(resolvedMetadata);
        const serializedSeasonMeta = seasonData === formattedMetadata
            ? serializedMeta
            : serializeMetadataForCache(
                seasonData
                    ? { ...seasonData, ratingSource: detectRatingSource(seasonData, null) }
                    : null
            );

        void saveCachedMediaFolder(userId, libraryData.lookupIds, {
            tmdbId: resolvedTmdbId,
            mediaType: libraryData.type ?? null,
            formattedMetadata: serializedMeta,
            seasonMetadata: serializedSeasonMeta,
            animeMapping,
            pickerData: staticPickerData,
            sourceFingerprint: libraryData.hasMissingSources ? '' : (libraryData.sourceFingerprint || '')
        });
    }

    const pickerData = applyWatchProgress(staticPickerData, watchProgress);
    renderPickerUI(pickerData, list, resolvedMetadata, cachedFolder?.preferredSourceKey ?? null);
    await renderWatchlistDropdown({ ...formattedMetadata, ...libraryData, tmdbId: resolvedTmdbId }, source, generation);
}

export function closePicker() {
    const closingGeneration = ++pickerGeneration;
    activePickerContext = null;
    closeEpisodeMenus();
    pickerHeaderListeners?.abort();

    const picker = document.getElementById('file-picker');
    if (!picker || picker.classList.contains('hidden')) return;

    picker.classList.add('translate-y-full');
    picker.addEventListener('transitionend', function hideAfterAnimate(e) {
        if (e.target !== picker) return;
        picker.removeEventListener('transitionend', hideAfterAnimate);
        if (closingGeneration === pickerGeneration) {
            picker.classList.add('hidden');
        }
    });
}
//#endregion

//#region File Classification
const SWITCH_WORDS_REGEX = /(?:^|[\s._\-\[\]()])(MOVIE|OVA|OAD|ODA|ONA|SPECIAL|RECAP|SP|OPENING|NCOP|OP|ENDING|NCED|ED|THEME|PROMO|TEASER|TRAILER|PV|CM)(?:S?\d*[a-z]?)?(?=$|[\s._\-\[\]()])/i;
const EXTENDED_WORDS_REGEX = /(?:^|[\s._\-\[\]()])(EXTEND(?:ED)?(?:[\s._\-]+(?:EDITION|CUT|VERSION|VER))?|DIRECTOR'?S[\s._\-]+(?:EDITION|CUT|VERSION|VER)|UNCUT|UNRATED)(?=$|[\s._\-\[\]()])/i;
const MENU_WORDS_REGEX = /(?:^|[\s._\-\[\]()\\/])(?:BD|DVD|BLU[\s._-]*RAY|DISC|DISK)[\s._-]*MENUS?\d*(?=$|[\s._\-\[\]()\\/])/i;

const FILE_TYPE_LABELS = {
    MOVIE: 'Movie',
    OVA: 'Original Video Animation',
    OAD: 'Original Animation DVD',
    ODA: 'Original DVD Animation',
    ONA: 'Original Net Animation',
    SPECIAL: 'Special',
    RECAP: 'Recap',
    SP: 'Special',
    OPENING: 'Opening',
    NCOP: 'Opening',
    OP: 'Opening',
    ENDING: 'Ending',
    NCED: 'Ending',
    ED: 'Ending',
    THEME: 'Theme',
    PROMO: 'Promotional Video',
    TEASER: 'Teaser',
    TRAILER: 'Trailer',
    PV: 'Promotional Video',
    CM: 'Commercial'
};

const FILE_TYPE_MAP = {
    MOVIE: 'Movie',
    OVA: 'OVA',
    OAD: 'OVA',
    ODA: 'OVA',
    ONA: 'OVA',
    SPECIAL: 'Special',
    RECAP: 'Special',
    SP: 'Special',
    OP: 'Theme',
    OPENING: 'Theme',
    NCOP: 'Theme',
    ED: 'Theme',
    ENDING: 'Theme',
    NCED: 'Theme',
    THEME: 'Theme',
    PV: 'Trailer',
    PROMO: 'Trailer',
    TEASER: 'Trailer',
    CM: 'Trailer',
    TRAILER: 'Trailer',
    TV: 'TV'
};

function classifyFileType(fileName, episode, season, mediaType) {
    const isExtended = EXTENDED_WORDS_REGEX.test(fileName);
    if (MENU_WORDS_REGEX.test(fileName)) {
        return { fileType: 'Trailer', fileTypeLabel: 'Menu', isExtended };
    }

    const match = fileName.match(SWITCH_WORDS_REGEX);
    const defaultWord = mediaType === 'movie' || (mediaType !== 'tv' && episode == null && season == null)
        ? 'MOVIE'
        : 'TV';
    const matchedWord = match ? match[1].toUpperCase() : defaultWord;

    const suffix = match
        ? match[0].replace(/^[\s._\-\[\]()]+|[\s._\-\[\]()]+$/g, '').toUpperCase()
            .slice(matchedWord.length).replace(/^S/, '')
        : '';

    const fileType = FILE_TYPE_MAP[matchedWord] || 'TV';
    const fileTypeLabel = match
        ? `${FILE_TYPE_LABELS[matchedWord] || matchedWord}${suffix ? ` ${suffix}` : ''}`
        : fileType;

    return { fileType, fileTypeLabel, isExtended };
}
//#endregion

//#region Build & Merge Groups
function buildRawPickerData(torrents, title) {
    const groups = torrents.map((torrent, index) => ({
        key: `files-${index}`,
        sourceKey: getTorrentKey(torrent),
        title: torrents.length > 1 ? torrent.name : 'Files',
        fileType: 'File',
        episodes: (torrent.files || [])
            .filter(file => VIDEO_EXT_REGEX.test(file.name))
            .map(file => ({
                id: null,
                tid: torrent.id,
                fid: file.id,
                hash: torrent.hash,
                torboxType: torrent.torboxType === 'usenet' ? 'usenet' : 'torrent',
                sourceType: 'torrent',
                sourceUrl: null,
                tmdbId: null,
                imdbId: null,
                mediaType: null,
                seasonNumber: null,
                episodeNumber: null,
                watchEpisodeNumber: null,
                seriesTitle: title,
                season: 'Files',
                fileType: 'File',
                title: file.short_name || file.name,
                fileName: file.name,
                torrentName: torrent.name,
                thumbnail: '',
                size: Number.isFinite(file.size) ? `${(file.size / 1073741824).toFixed(2)} GB` : '',
                badge: '',
                isExtended: false,
                isWatched: false,
                progressInSeconds: 0,
                progressPercent: null,
                canDownload: true
            }))
    })).filter(group => group.episodes.length > 0);

    const episodes = groups.flatMap(g => g.episodes);
    const sources = new Map(torrents.map(t => [getTorrentKey(t), t]));
    const variants = { [MERGED_SOURCE]: { groups, episodes } };

    for (const group of groups) {
        variants[group.sourceKey] ??= { groups: [], episodes: [] };
        variants[group.sourceKey].groups.push(group);
        variants[group.sourceKey].episodes.push(...group.episodes);
    }

    return {
        title,
        tmdbId: null,
        watchProgress: null,
        seasons: episodes.length ? [{
            key: 'files',
            label: 'Files',
            sourceSelector: createPickerSourceSelector(
                new Map([...sources].filter(([key]) => variants[key])),
                'Source for files'
            ),
            variants
        }] : []
    };
}

function buildUrlGroups(urlEpisodes = {}, mediaType = 'tv', title = '', poster = '', tmdbId = null) {
    const urlGroups = {};
    const isMovie = mediaType === 'movie';

    for (const [episodeKey, url] of Object.entries(urlEpisodes)) {
        if (typeof url !== 'string' || !url.trim()) continue;

        let fileTmdbId = tmdbId;
        let seasonNumber = null;
        let episodeNumber = null;

        if (isMovie) {
            if (!/^\d+$/.test(episodeKey)) continue;
            fileTmdbId = Number(episodeKey);
            if (!Number.isSafeInteger(fileTmdbId) || fileTmdbId < 1) continue;
        } else {
            if (!/^\d+:\d+$/.test(episodeKey)) continue;
            [seasonNumber, episodeNumber] = episodeKey.split(':').map(Number);
            if (!Number.isSafeInteger(seasonNumber) || !Number.isSafeInteger(episodeNumber) || episodeNumber < 1) continue;
        }

        const fileType = isMovie ? 'Movie' : 'TV';
        const seasonKey = isMovie ? 'MOVIES' : `S_${seasonNumber}`;
        const groupKey = `${seasonKey}_${fileType}`;
        const seasonLabel = isMovie ? 'Movies' : `Season ${seasonNumber}`;

        urlGroups[groupKey] ??= {
            title: seasonLabel,
            seasonLabel,
            seasonKey,
            seasonNumber,
            seasonOrder: 0,
            tmdbSeason: seasonNumber,
            fileType,
            files: []
        };

        urlGroups[groupKey].files.push({
            sourceType: 'url',
            sourceUrl: url,
            sourceTorrent: null,
            originalFile: null,
            id: null,
            tmdbId: fileTmdbId,
            imdbId: null,
            mediaType: isMovie ? 'movie' : 'tv',
            fileTitle: isMovie ? (title || `Movie ${fileTmdbId}`) : `Episode ${episodeNumber}`,
            year: null,
            season: seasonLabel,
            tmdbSeason: seasonNumber,
            episode: episodeNumber,
            relativeEpisode: null,
            watchSeason: null,
            watchEpisode: null,
            duration: null,
            displayTitle: null,
            displayThumbnail: isMovie ? (poster || null) : null,
            fileType,
            fileTypeLabel: fileType,
            isExtended: false,
            isExtra: false,
            sizeMB: null
        });
    }

    const sorted = Object.entries(urlGroups).sort(([, a], [, b]) => (a.seasonNumber ?? 0) - (b.seasonNumber ?? 0));
    sorted.forEach(([, group], idx) => {
        group.seasonOrder = idx + 1;
        group.files.sort((a, b) => a.episode - b.episode);
        group.episodeCount = group.files.length;
    });

    return Object.fromEntries(sorted);
}

async function preProcessEpisodeTorrentData(videoFiles, fallbackShowName, fallbackSeason, mediaType, movieLookups) {
    const torrentGroups = {};
    const baseSeasonsMap = new Map();

    const groupLabels = {
        TV: label => label,
        Movie: () => 'Movies',
        OVA: label => `${label} - OVAs`,
        Special: label => `${label} - Specials`,
        Theme: label => `${label} - Openings & Endings`,
        Trailer: label => `${label} - Trailers & Extras`
    };

    const parsedEntries = videoFiles.map(file => {
        const fileName = file.short_name || file.name;
        const parsedFile = parseMediaData(fileName);
        const fullParsed = file.name && file.name !== fileName ? parseMediaData(file.name) : null;

        const rawSeason = parsedFile.seasons?.[0] ?? fullParsed?.seasons?.[0] ?? fallbackSeason;
        const fileEpisode = parsedFile.episodes?.[0] ?? fullParsed?.episodes?.[0] ?? null;
        const { fileType, fileTypeLabel, isExtended } = classifyFileType(fileName, fileEpisode, rawSeason, mediaType);

        let candidateTitle = (parsedFile.title || fullParsed?.title || fallbackShowName).trim();
        if (!candidateTitle || /^\d+$/.test(candidateTitle)) {
            candidateTitle = fallbackShowName;
        }

        return {
            file,
            fileName,
            parsedFile,
            year: parsedFile.year ?? fullParsed?.year ?? null,
            rawSeason,
            fileEpisode,
            fileType,
            fileTypeLabel,
            isExtended,
            candidateTitle,
            sizeInMB: file.size / (1024 * 1024)
        };
    });

    await Promise.all(parsedEntries.filter(entry => entry.fileType === 'Movie').map(async entry => {
        const key = JSON.stringify([entry.candidateTitle.toLowerCase(), entry.year]);
        if (!movieLookups.has(key)) {
            movieLookups.set(key, getTmdbId(entry.candidateTitle, entry.year, 'movie').catch(() => null));
        }
        const match = await movieLookups.get(key);
        if (Number.isSafeInteger(match?.id) && match.id > 0) {
            entry.tmdbId = match.id;
            entry.displayTitle = match.officialName || null;
            entry.fullTMDB = match.full;
        }
    }));

    const torrentHasSeasons = parsedEntries.some(e => e.rawSeason != null);
    if (torrentHasSeasons) {
        parsedEntries.forEach(e => {
            if (e.rawSeason == null) e.rawSeason = 1;
        });
    }

    for (const entry of parsedEntries) {
        if (entry.fileType !== 'TV') continue;

        if (entry.rawSeason != null) {
            const seasonNum = Number(entry.rawSeason);
            const seasonKey = `S_${seasonNum}`;
            if (!baseSeasonsMap.has(seasonKey)) {
                baseSeasonsMap.set(seasonKey, {
                    key: seasonKey,
                    label: `Season ${seasonNum}`,
                    seasonNumber: seasonNum,
                    matchName: null
                });
            }
        } else {
            const normalizedName = entry.candidateTitle.toLowerCase();
            const seasonKey = `NAME_${normalizedName}`;
            if (!baseSeasonsMap.has(seasonKey)) {
                baseSeasonsMap.set(seasonKey, {
                    key: seasonKey,
                    label: entry.candidateTitle,
                    seasonNumber: null,
                    matchName: normalizedName
                });
            }
        }
    }

    if (baseSeasonsMap.size === 0) {
        const explicitSeasons = [...new Set(parsedEntries.map(e => e.rawSeason).filter(s => s != null))];
        if (explicitSeasons.length > 0) {
            for (const season of explicitSeasons) {
                const seasonNum = Number(season);
                const key = `S_${seasonNum}`;
                baseSeasonsMap.set(key, { key, label: `Season ${seasonNum}`, seasonNumber: seasonNum, matchName: null });
            }
        } else if (mediaType === 'movie') {
            baseSeasonsMap.set('MOVIES', { key: 'MOVIES', label: 'Movies', seasonNumber: null, matchName: null });
        } else {
            baseSeasonsMap.set('S_1', {
                key: 'S_1',
                label: 'Season 1',
                seasonNumber: 1,
                matchName: fallbackShowName.toLowerCase()
            });
        }
    }

    const baseSeasonsList = [...baseSeasonsMap.values()].sort((a, b) =>
        a.seasonNumber != null && b.seasonNumber != null
            ? a.seasonNumber - b.seasonNumber
            : a.label.localeCompare(b.label, undefined, { numeric: true })
    );

    baseSeasonsList.forEach((seasonObj, idx) => {
        seasonObj.order = idx + 1;
        seasonObj.tmdbSeasonNumber = seasonObj.seasonNumber ?? (idx + 1);
    });

    const seasonsByLengthDesc = [...baseSeasonsList].sort((a, b) => b.label.length - a.label.length);

    for (const entry of parsedEntries) {
        const isMovie = entry.fileType === 'Movie';
        let targetSeason = null;

        if (isMovie) {
            targetSeason = { key: 'MOVIES', label: 'Movies', seasonNumber: null, order: 1, tmdbSeasonNumber: null };
        } else if (entry.fileType === 'TV') {
            const lookupKey = entry.rawSeason != null
                ? `S_${Number(entry.rawSeason)}`
                : `NAME_${entry.candidateTitle.toLowerCase()}`;
            targetSeason = baseSeasonsMap.get(lookupKey);
        } else {
            if (entry.rawSeason != null) {
                targetSeason = baseSeasonsMap.get(`S_${Number(entry.rawSeason)}`);
            }
            if (!targetSeason) {
                const searchSource = `${entry.candidateTitle} ${entry.fileName} ${entry.file.name}`.toLowerCase();
                targetSeason = seasonsByLengthDesc.find(s => s.matchName && searchSource.includes(s.matchName));
            }
            targetSeason ??= baseSeasonsList[0];
        }

        const groupKey = `${targetSeason.key}_${entry.fileType}`;
        torrentGroups[groupKey] ??= {
            title: groupLabels[entry.fileType](targetSeason.label),
            seasonLabel: targetSeason.label,
            seasonKey: targetSeason.key,
            seasonNumber: targetSeason.seasonNumber,
            seasonOrder: targetSeason.order,
            tmdbSeason: targetSeason.tmdbSeasonNumber,
            fileType: entry.fileType,
            files: []
        };

        torrentGroups[groupKey].files.push({
            sourceType: 'torrent',
            sourceUrl: null,
            sourceTorrent: null,
            originalFile: entry.file,
            id: null,
            tmdbId: entry.tmdbId ?? null,
            imdbId: null,
            mediaType: isMovie ? 'movie' : 'tv',
            fileTitle: entry.parsedFile.title || '',
            year: entry.year,
            season: targetSeason.label,
            tmdbSeason: targetSeason.tmdbSeasonNumber,
            episode: entry.fileEpisode,
            relativeEpisode: null,
            watchSeason: null,
            watchEpisode: null,
            duration: null,
            displayTitle: entry.displayTitle ?? null,
            displayThumbnail: entry.fullTMDB?.poster_path
                ? `https://image.tmdb.org/t/p/w500${entry.fullTMDB.poster_path}`
                : null,
            fileType: entry.fileType,
            fileTypeLabel: entry.fileTypeLabel,
            isExtended: entry.isExtended,
            isExtra: entry.fileType === 'Trailer',
            sizeMB: entry.sizeInMB.toFixed(2)
        });
    }

    for (const group of Object.values(torrentGroups)) {
        group.episodeCount = group.files.length;
    }

    return torrentGroups;
}

function getTorrentKey(torrent) {
    return torrent.hash ? `hash:${String(torrent.hash).toLowerCase()}` : `id:${torrent.id}`;
}

async function buildTorrentGroups(torrents = [], mediaType = 'tv') {
    const parsedTorrentGroups = {};
    const seenTorrents = new Set();
    const movieLookups = new Map();

    for (const torrent of torrents) {
        const sourceKey = getTorrentKey(torrent);
        if (seenTorrents.has(sourceKey)) continue;
        seenTorrents.add(sourceKey);

        const videoFiles = (torrent.files || []).filter(file => VIDEO_EXT_REGEX.test(file.name));
        const baseInfo = parseMediaData(torrent.name);
        const fallbackSeason = baseInfo.seasons?.length === 1 ? baseInfo.seasons[0] : null;
        const sourceGroups = await preProcessEpisodeTorrentData(
            videoFiles,
            baseInfo.title || 'Season 1',
            fallbackSeason,
            mediaType,
            movieLookups
        );

        for (const [key, group] of Object.entries(sourceGroups)) {
            parsedTorrentGroups[key] ??= { ...group, files: [] };
            parsedTorrentGroups[key].files.push(
                ...group.files.map(file => ({ ...file, sourceTorrent: torrent }))
            );
            parsedTorrentGroups[key].episodeCount = parsedTorrentGroups[key].files.length;
        }
    }

    assignSeasonOrder(parsedTorrentGroups);
    return parsedTorrentGroups;
}

function mergePickerGroups(...groupSets) {
    const merged = {};
    for (const groups of groupSets) {
        for (const [key, group] of Object.entries(groups || {})) {
            merged[key] ??= { ...group, files: [] };
            merged[key].files.push(...group.files.map(file => ({ ...file })));
            merged[key].episodeCount = merged[key].files.length;
        }
    }
    assignSeasonOrder(merged);
    return merged;
}

function assignSeasonOrder(groups) {
    const seasons = [...new Map(Object.values(groups).map(g => [g.seasonKey, g])).values()]
        .sort((a, b) => a.seasonNumber != null && b.seasonNumber != null
            ? a.seasonNumber - b.seasonNumber
            : a.seasonLabel.localeCompare(b.seasonLabel, undefined, { numeric: true }));

    const orderMap = new Map(seasons.map((g, idx) => [g.seasonKey, idx + 1]));
    for (const group of Object.values(groups)) {
        group.seasonOrder = orderMap.get(group.seasonKey);
    }
}
//#endregion

//#region Metadata Hydration
async function loadEpisodeGroups(franchiseGroups, formattedMedia, cachedAnimeMapping = undefined) {
    const tmdbId = formattedMedia?.tmdbId;
    if (!tmdbId) return { groups: franchiseGroups, animeMapping: cachedAnimeMapping };

    const imdbId = formattedMedia.imdbId || null;

    const movieGroups = Object.values(franchiseGroups).filter(g => g.fileType === 'Movie');
    if (movieGroups.length > 0) {
        const movieIds = new Set(
            movieGroups.flatMap(g => g.files)
                .map(f => f.tmdbId ?? (formattedMedia.type === 'movie' ? tmdbId : null))
                .filter(Boolean)
                .map(String)
        );

        const movieDetails = new Map();
        await Promise.all([...movieIds].map(async id => {
            const meta = String(tmdbId) === id && formattedMedia.type === 'movie'
                ? formattedMedia
                : formatMediaMetadata(await fetchMediaMetadata(id, null, 'movie'));

            const rawRuntime = meta?.raw?.runtime;
            movieDetails.set(id, {
                runtime: typeof rawRuntime === 'number' && rawRuntime > 0 ? rawRuntime : null,
                imdbId: meta?.imdbId || (String(tmdbId) === id ? imdbId : null)
            });
        }));

        for (const group of movieGroups) {
            for (const file of group.files) {
                const resolvedId = file.tmdbId ?? (formattedMedia.type === 'movie' ? tmdbId : null);
                const details = movieDetails.get(String(resolvedId));
                file.tmdbId = resolvedId;
                file.duration = details?.runtime ?? null;
                file.imdbId = details?.imdbId ?? null;
                file.id = file.imdbId || (resolvedId ? `tmdb:${resolvedId}` : null);
            }
        }
    }

    const nonMovieGroups = Object.values(franchiseGroups).filter(g => g.files.length && g.fileType !== 'Movie');
    const tmdbSeasons = formattedMedia.raw?.seasons;
    if (!nonMovieGroups.length || !Array.isArray(tmdbSeasons)) {
        return { groups: franchiseGroups, animeMapping: cachedAnimeMapping };
    }

    const showBackdrop = formattedMedia.backdrop || null;
    const seasonCache = {};
    const aniZipCache = {};

    const animeData = cachedAnimeMapping !== undefined
        ? cachedAnimeMapping
        : ((await fetchAnimeMapping(tmdbId)) ?? null);
    const rawMatches = animeData?.data?.matches || animeData?.matches;
    const matches = Array.isArray(rawMatches) ? rawMatches : [];

    const getMediaId = (season, episode) => {
        const seasonMappings = matches
            .filter(m => m.kitsu_id && (m.season?.tmdb ?? 1) === season)
            .sort((a, b) => (b.episode_offset?.tmdb ?? 0) - (a.episode_offset?.tmdb ?? 0));

        const mapping = (episode != null
            ? seasonMappings.find(m => episode > (m.episode_offset?.tmdb ?? 0))
            : null) || seasonMappings[seasonMappings.length - 1];

        return mapping ? `kitsu:${mapping.kitsu_id}` : imdbId;
    };

    for (const group of nonMovieGroups) {
        if (group.fileType !== 'TV') {
            for (const file of group.files) {
                const epNum = Number.isFinite(Number(file.episode)) ? Number(file.episode) : null;
                file.tmdbId = tmdbId;
                file.imdbId = imdbId;
                file.id = getMediaId(file.tmdbSeason ?? group.tmdbSeason, epNum);
                file.displayThumbnail = showBackdrop;
            }
            continue;
        }

        const tmdbSeasonObj = tmdbSeasons.find(s => s.season_number === group.tmdbSeason && s.episode_count > 0);
        let aniZipData = null;

        if (matches.length > 0) {
            const matchedSeason = matches.find(
                m => m.season?.tvdb === group.tmdbSeason || m.season?.tmdb === group.tmdbSeason
            ) || matches[group.seasonOrder - 1];

            const anilistId = matchedSeason?.anilist_id;
            if (anilistId) {
                if (!aniZipCache[anilistId]) {
                    const res = await fetch(`https://api.ani.zip/mappings?anilist_id=${anilistId}`);
                    aniZipCache[anilistId] = await res.json();
                }
                aniZipData = aniZipCache[anilistId];
            }
        }

        for (const file of group.files) {
            let fetchSeason = file.tmdbSeason;
            let targetEp = Number.parseInt(file.episode, 10);
            let badgeEp = targetEp;
            let isSplitOverflow = false;

            if (!tmdbSeasonObj && file.sourceType === 'torrent') {
                const aniEp = aniZipData?.episodes?.[targetEp];
                if (aniEp?.absoluteEpisodeNumber) {
                    const tmdbMapped = mapAbsoluteToTmdbRelative(aniEp.absoluteEpisodeNumber, tmdbSeasons);
                    if (tmdbMapped) {
                        fetchSeason = tmdbMapped.targetSeason;
                        targetEp = tmdbMapped.relativeEp;
                        badgeEp = aniEp.episodeNumber ?? badgeEp;
                    }
                }
            } else if (file.sourceType === 'torrent' && tmdbSeasonObj && targetEp > tmdbSeasonObj.episode_count) {
                const startsRelative = group.files.some(
                    f => f.sourceTorrent === file.sourceTorrent && Number.parseInt(f.episode, 10) === 1
                );
                const priorOffset = startsRelative
                    ? tmdbSeasons
                        .filter(s => s.season_number > 0 && s.season_number < group.tmdbSeason)
                        .reduce((sum, s) => sum + s.episode_count, 0)
                    : 0;

                const tmdbMapped = mapAbsoluteToTmdbRelative(priorOffset + targetEp, tmdbSeasons);
                if (tmdbMapped) {
                    fetchSeason = tmdbMapped.targetSeason;
                    targetEp = tmdbMapped.relativeEp;
                    isSplitOverflow = true;
                }
            }

            file.tmdbId = tmdbId;
            file.imdbId = imdbId;
            file.id = getMediaId(fetchSeason, Number.isFinite(targetEp) ? targetEp : null);

            if (!seasonCache[fetchSeason]) {
                seasonCache[fetchSeason] = (await getTmdbSeasonEpisodes(tmdbId, fetchSeason)) || [];
            }

            const tmdbEpData = seasonCache[fetchSeason].find(ep =>
                isSplitOverflow
                    ? (ep.episode_number === targetEp || ep.episode_number === badgeEp)
                    : ep.episode_number === targetEp
            );

            if (tmdbEpData) {
                file.watchSeason = fetchSeason;
                file.watchEpisode = tmdbEpData.episode_number;
                file.duration = typeof tmdbEpData.runtime === 'number' && tmdbEpData.runtime > 0
                    ? tmdbEpData.runtime
                    : null;
                file.displayTitle = tmdbEpData.name;
                file.displayThumbnail = tmdbEpData.still_path
                    ? `https://image.tmdb.org/t/p/w500${tmdbEpData.still_path}`
                    : showBackdrop;
                file.relativeEpisode = badgeEp;
            } else if (showBackdrop) {
                file.displayThumbnail = showBackdrop;
            }
        }
    }

    return { groups: franchiseGroups, animeMapping: animeData };
}

function mapAbsoluteToTmdbRelative(absoluteEp, tmdbSeasons) {
    const normalSeasons = tmdbSeasons
        .filter(s => s.season_number > 0)
        .sort((a, b) => a.season_number - b.season_number);

    let epCounter = 0;
    for (const season of normalSeasons) {
        if (absoluteEp <= epCounter + season.episode_count) {
            return {
                targetSeason: season.season_number,
                relativeEp: absoluteEp - epCounter
            };
        }
        epCounter += season.episode_count;
    }
    return null;
}
//#endregion

//#region Prepare Picker View Data
function createPickerSourceSelector(sources, label) {
    if (!sources.size) return null;

    const labels = [...sources.values()].map(source => {
        const size = Number.isFinite(source.size) ? ` · ${(source.size / 1073741824).toFixed(1)} GB` : '';
        return `${source.name || 'Torrent'}${size}`;
    });

    return {
        id: 'library-torrent-select',
        label,
        value: sources.size === 1 ? sources.keys().next().value : MERGED_SOURCE,
        options: [
            ...(sources.size > 1 ? [{ value: MERGED_SOURCE, label: 'All sources (merged)', sourceData: null, rawSource: null }] : []),
            ...[...sources].map(([sourceKey, source], index) => ({
                value: sourceKey,
                label: labels.indexOf(labels[index]) !== labels.lastIndexOf(labels[index])
                    ? `${labels[index]} — Source ${index + 1}`
                    : labels[index],
                sourceData: source.sourceType === 'url' || !source.name ? null : customParser(source.name),
                rawSource: source
            }))
        ]
    };
}

function pickerEpisodeNumber(file) {
    const value = file.relativeEpisode ?? file.episode;
    if (value == null || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : null;
}

function comparePickerSources(a, b) {
    const libraryDateA = Date.parse(a?.libraryAddedAt);
    const libraryDateB = Date.parse(b?.libraryAddedAt);
    if (Number.isFinite(libraryDateA) && Number.isFinite(libraryDateB) && libraryDateA !== libraryDateB) {
        return libraryDateA - libraryDateB;
    }
    if (Number.isFinite(a?.librarySourceOrder) || Number.isFinite(b?.librarySourceOrder)) {
        return (a?.librarySourceOrder || 0) - (b?.librarySourceOrder || 0);
    }
    const dateA = Date.parse(a?.created_at);
    const dateB = Date.parse(b?.created_at);
    return (Number.isFinite(dateA) ? dateA : 0) - (Number.isFinite(dateB) ? dateB : 0);
}

function duplicateEpisodeNumber(file) {
    if (['Theme', 'Trailer', 'Movie'].includes(file.fileType)) return null;
    return pickerEpisodeNumber(file);
}

function uniquePickerFiles(files) {
    const unique = new Map();
    for (const file of files) {
        const episode = duplicateEpisodeNumber(file);
        const sourceKey = file.sourceType === 'url' ? 'url' : getTorrentKey(file.sourceTorrent);
        const key = episode == null
            ? `file:${sourceKey}:${file.originalFile?.id ?? file.originalFile?.name ?? file.sourceUrl}`
            : `episode:${episode}`;

        const previous = unique.get(key);
        const shouldReplace = !previous
            || (previous.sourceType !== 'url' && (
                file.sourceType === 'url'
                || comparePickerSources(file.sourceTorrent, previous.sourceTorrent) >= 0
            ));

        if (shouldReplace) unique.set(key, file);
    }

    return [...unique.values()].sort((a, b) => {
        const numA = pickerEpisodeNumber(a);
        const numB = pickerEpisodeNumber(b);
        if (numA == null && numB == null) {
            return (a.originalFile?.name || a.fileTitle || '').localeCompare(b.originalFile?.name || b.fileTitle || '');
        }
        if (numA == null) return 1;
        if (numB == null) return -1;
        return numA - numB;
    });
}

function buildStaticPickerData(franchiseGroups, { title: cleanName, tmdbId, fallbackImage }) {
    const typePriority = { TV: 1, Movie: 2, OVA: 3, Special: 4, Theme: 5, Trailer: 6 };

    const sortedGroupKeys = Object.keys(franchiseGroups).sort((keyA, keyB) => {
        const groupA = franchiseGroups[keyA];
        const groupB = franchiseGroups[keyB];
        const typeDiff = (typePriority[groupA.fileType] || 99) - (typePriority[groupB.fileType] || 99);
        return typeDiff !== 0 ? typeDiff : (groupA.seasonOrder || 0) - (groupB.seasonOrder || 0);
    });

    const seasonsByKey = new Map();
    const seasonSources = new Map();

    for (const key of sortedGroupKeys) {
        const groupData = franchiseGroups[key];

        if (!seasonsByKey.has(groupData.seasonKey)) {
            seasonsByKey.set(groupData.seasonKey, {
                key: groupData.seasonKey,
                label: groupData.seasonLabel,
                seasonNumber: groupData.seasonNumber,
                order: groupData.seasonOrder,
                variants: {}
            });
        }

        const season = seasonsByKey.get(groupData.seasonKey);
        if (!seasonSources.has(groupData.seasonKey)) seasonSources.set(groupData.seasonKey, new Map());
        const sources = seasonSources.get(groupData.seasonKey);
        const variants = new Map();

        for (const file of groupData.files) {
            const isUrl = file.sourceType === 'url';
            const source = isUrl ? { sourceType: 'url', name: 'Saved URLs' } : file.sourceTorrent;
            const sourceKey = isUrl ? 'url' : getTorrentKey(source);

            if (!variants.has(sourceKey)) variants.set(sourceKey, []);
            variants.get(sourceKey).push(file);
            sources.set(sourceKey, source);
        }
        variants.set(MERGED_SOURCE, groupData.files);

        for (const [sourceKey, files] of variants) {
            const sortedFiles = uniquePickerFiles(files);
            let nextEpisode = Math.max(0, ...sortedFiles.map(f => pickerEpisodeNumber(f) ?? 0)) + 1;

            const episodes = sortedFiles.map(fileObj => {
                const { originalFile, displayTitle, displayThumbnail, fileType, fileTypeLabel, isExtra, isExtended } = fileObj;
                const isUrl = fileObj.sourceType === 'url';
                const sourceTorrent = fileObj.sourceTorrent;
                const isMovieFile = fileType === 'Movie';
                const displayEpisode = pickerEpisodeNumber(fileObj) ?? nextEpisode++;

                const finalCardTitle = displayTitle
                    || originalFile?.short_name
                    || originalFile?.name.split(/[\\/]/).at(-1)
                    || fileObj.fileTitle
                    || `Episode ${displayEpisode}`;

                const badgeText = fileType === 'TV' ? `Episode ${displayEpisode}` : fileTypeLabel;
                const fileSize = isUrl || !Number.isFinite(originalFile?.size)
                    ? ''
                    : `${(originalFile.size / 1073741824).toFixed(2)} GB`;

                const episodeTmdbId = fileObj.tmdbId ?? tmdbId;
                const seasonNumber = isMovieFile ? null : (fileObj.watchSeason ?? fileObj.tmdbSeason);
                const watchEpisodeNumber = isMovieFile ? null : (fileObj.watchEpisode ?? displayEpisode);

                return {
                    id: fileObj.id ?? (isMovieFile && episodeTmdbId ? `tmdb:${episodeTmdbId}` : null),
                    tid: sourceTorrent?.id ?? null,
                    torboxType: sourceTorrent?.torboxType === 'usenet' ? 'usenet' : 'torrent',
                    fid: originalFile?.id ?? null,
                    hash: sourceTorrent?.hash ?? null,
                    tmdbId: episodeTmdbId,
                    imdbId: fileObj.imdbId ?? null,
                    mediaType: fileObj.mediaType,
                    seasonNumber,
                    watchEpisodeNumber,
                    seriesTitle: cleanName,
                    season: groupData.title,
                    fileType: groupData.fileType,
                    duration: fileObj.duration,
                    isExtended,
                    isExtra,
                    episodeNumber: isMovieFile ? null : displayEpisode,
                    badge: badgeText,
                    title: finalCardTitle,
                    fileName: originalFile?.name || finalCardTitle,
                    torrentName: sourceTorrent?.name || cleanName,
                    thumbnail: displayThumbnail || fallbackImage,
                    size: fileSize,
                    progressInSeconds: 0,
                    watchedCounts: 0,
                    isWatched: false,
                    progressPercent: null,
                    sourceType: isUrl ? 'url' : 'torrent',
                    sourceUrl: isUrl ? fileObj.sourceUrl : null
                };
            });

            season.variants[sourceKey] ??= { groups: [], episodes: [] };
            season.variants[sourceKey].groups.push({
                key,
                title: groupData.title,
                fileType: groupData.fileType,
                episodes
            });
            season.variants[sourceKey].episodes.push(...episodes);
        }
    }

    const seasons = [...seasonsByKey.values()].sort((a, b) => a.order - b.order);
    for (const season of seasons) {
        season.sourceSelector = createPickerSourceSelector(
            seasonSources.get(season.key),
            `Source for ${season.label}`
        );
        season.groups = season.variants[MERGED_SOURCE].groups;
        season.episodes = season.variants[MERGED_SOURCE].episodes;
    }

    return { title: cleanName, tmdbId, seasons };
}

function applyWatchProgress(staticPickerData, watchProgress) {
    const watchedCounts = watchProgress?.watched_counts || {};
    const position = Number(watchProgress?.position_seconds);
    const progressDuration = Number(watchProgress?.duration_seconds);
    const progressPercent = Number.isFinite(position) && Number.isFinite(progressDuration) && progressDuration > 0
        ? Math.max(0, Math.min((position / progressDuration) * 100, 100))
        : null;

    const hydrateEpisode = ep => {
        const episodeKey = `${ep.seasonNumber}:${ep.watchEpisodeNumber}`;
        const isCurrentEpisode = ep.tmdbId != null && watchProgress?.current_episode === episodeKey;
        const count = Number(watchedCounts[episodeKey]) || 0;

        return {
            ...ep,
            progressInSeconds: isCurrentEpisode ? position : 0,
            watchedCounts: count,
            isWatched: ep.tmdbId != null && count > 0,
            progressPercent: isCurrentEpisode ? progressPercent : null
        };
    };

    const seasons = (staticPickerData.seasons || []).map(season => {
        const nextVariants = {};
        for (const [sourceKey, variant] of Object.entries(season.variants || {})) {
            const nextGroups = (variant.groups || []).map(group => ({
                ...group,
                episodes: (group.episodes || []).map(hydrateEpisode)
            }));
            nextVariants[sourceKey] = {
                groups: nextGroups,
                episodes: nextGroups.flatMap(g => g.episodes)
            };
        }

        const mergedVariant = nextVariants[MERGED_SOURCE] || Object.values(nextVariants)[0] || { groups: [], episodes: [] };

        return {
            ...season,
            variants: nextVariants,
            groups: mergedVariant.groups,
            episodes: mergedVariant.episodes
        };
    });

    return {
        ...staticPickerData,
        watchProgress,
        seasons
    };
}
//#endregion

//#region Smart Resume Resolution
function parseSeasonEpisodeKey(key) {
    if (typeof key !== 'string' || !/^\d+:\d+$/.test(key)) return null;
    const [season, episode] = key.split(':').map(Number);
    return Number.isSafeInteger(season) && Number.isSafeInteger(episode)
        ? { season, episode }
        : null;
}

function getDefaultSeasonEpisodes(season) {
    const defaultSource = season.sourceSelector?.value ?? MERGED_SOURCE;
    return season.variants[defaultSource]?.episodes || season.episodes || [];
}

function isPrimaryPlayable(episode) {
    return episode.fileType === 'TV' || episode.fileType === 'Movie' || episode.fileType === 'File';
}

function isEpisodeInProgress(episode) {
    return episode.progressPercent !== null && episode.progressPercent > 0 && !episode.isWatched;
}

function getEpisodeCoords(episode) {
    return {
        season: Number.isFinite(episode.seasonNumber) ? episode.seasonNumber : 0,
        episode: Number.isFinite(episode.watchEpisodeNumber ?? episode.episodeNumber)
            ? (episode.watchEpisodeNumber ?? episode.episodeNumber)
            : 0
    };
}

function isAfter(coords, anchor) {
    return coords.season > anchor.season
        || (coords.season === anchor.season && coords.episode > anchor.episode);
}

function resolveInitialResumeState(seasons, watchProgress) {
    if (!seasons.length) return { seasonKey: null, episode: null };

    const seasonEntries = seasons.map(season => ({
        season,
        episodes: getDefaultSeasonEpisodes(season)
    }));

    // 1. Check for an actively in-progress episode across all seasons
    for (const { season, episodes } of seasonEntries) {
        const inProgress = episodes.find(isEpisodeInProgress);
        if (inProgress) {
            return { seasonKey: season.key, episode: inProgress };
        }
    }

    // 2. Check current_episode (e.g., if it was just finished, advance to the next unwatched episode)
    const currentCoords = parseSeasonEpisodeKey(watchProgress?.current_episode);
    if (currentCoords) {
        for (const { season, episodes } of seasonEntries) {
            const matched = episodes.find(ep =>
                isPrimaryPlayable(ep)
                && ep.seasonNumber === currentCoords.season
                && (ep.watchEpisodeNumber ?? ep.episodeNumber) === currentCoords.episode
            );
            if (matched && !matched.isWatched) {
                return { seasonKey: season.key, episode: matched };
            }
        }

        // Current episode is watched or unavailable -> find next unwatched primary episode after it
        for (const { season, episodes } of seasonEntries) {
            const nextUnwatched = episodes.find(ep =>
                isPrimaryPlayable(ep)
                && !ep.isWatched
                && isAfter(getEpisodeCoords(ep), currentCoords)
            );
            if (nextUnwatched) {
                return { seasonKey: season.key, episode: nextUnwatched };
            }
        }
    }

    // 3. Fall back to the highest watched episode in watched_counts -> advance to next unwatched
    let highestWatched = null;
    for (const [key, count] of Object.entries(watchProgress?.watched_counts || {})) {
        if (!(Number(count) > 0)) continue;
        const parsed = parseSeasonEpisodeKey(key);
        if (!parsed) continue;
        if (!highestWatched || isAfter(parsed, highestWatched)) {
            highestWatched = parsed;
        }
    }

    if (highestWatched) {
        for (const { season, episodes } of seasonEntries) {
            const nextUnwatched = episodes.find(ep =>
                isPrimaryPlayable(ep)
                && !ep.isWatched
                && isAfter(getEpisodeCoords(ep), highestWatched)
            );
            if (nextUnwatched) {
                return { seasonKey: season.key, episode: nextUnwatched };
            }
        }
    }

    // 4. Default to the first season and its first unwatched (or first) primary episode
    const firstSeason = seasonEntries[0];
    const firstEpisode = firstSeason.episodes.find(ep => isPrimaryPlayable(ep) && !ep.isWatched)
        || firstSeason.episodes.find(isPrimaryPlayable)
        || firstSeason.episodes[0]
        || null;

    return { seasonKey: firstSeason.season.key, episode: firstEpisode };
}

function resolveSeasonTargetEpisode(episodes, preferredEpisode = null) {
    if (!episodes.length) return null;
    if (preferredEpisode && episodes.includes(preferredEpisode)) return preferredEpisode;

    return episodes.find(isEpisodeInProgress)
        || episodes.find(ep => isPrimaryPlayable(ep) && !ep.isWatched)
        || episodes.find(isPrimaryPlayable)
        || episodes[0];
}

function formatPlayButtonLabel(episode, isInitialDefaultPosition) {
    if (!episode) return 'Play';

    const inProgress = isEpisodeInProgress(episode);
    if (episode.fileType === 'Movie') {
        return inProgress ? 'Resume' : 'Play';
    }

    const seasonNum = episode.seasonNumber;
    const epNum = episode.watchEpisodeNumber ?? episode.episodeNumber;
    const tag = seasonNum != null && epNum != null
        ? `S${seasonNum} E${epNum}`
        : epNum != null
            ? `E${epNum}`
            : '';

    if (inProgress) return tag ? `Resume ${tag}` : 'Resume';
    if (!isInitialDefaultPosition && tag) return `Play ${tag}`;
    return 'Play';
}

function updatePlayButtonLabel(label) {
    const btn = document.getElementById('picker-play-btn');
    if (!btn) return;

    const textTarget = btn.querySelector('[data-play-label], span:not(.sr-only)');
    if (textTarget) {
        textTarget.textContent = label;
        return;
    }

    const textNode = [...btn.childNodes].find(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim());
    if (textNode) {
        textNode.textContent = ` ${label}`;
    } else {
        btn.textContent = label;
    }
}
//#endregion

//#region UI Rendering
function closeEpisodeMenus() {
    document.querySelectorAll('#file-picker .picker-episode-menu:popover-open')
        .forEach(menu => menu.hidePopover());
}

function detectRatingSource(meta, baseUrl) {
    if (!meta || !Number.isFinite(meta.rating)) return null;

    // 1. Explicit source (set by metadata.js or persisted in cache)
    if (meta.ratingSource === 'tmdb' || meta.ratingSource === 'imdb' || meta.ratingSource === 'addon') {
        return meta.ratingSource;
    }

    // 2. Fresh raw payload inspection (before serializeMetadataForCache strips raw)
    if (meta.raw && typeof meta.raw === 'object') {
        const hasTmdbVote = Number.isFinite(meta.raw.vote_average);
        const hasAddonImdb = meta.raw.imdbRating != null && String(meta.raw.imdbRating).trim() !== '';
        if (hasTmdbVote && !hasAddonImdb) return 'tmdb';
        if (hasAddonImdb && !hasTmdbVote) return 'imdb';
    }

    // 3. Conservative fallback (e.g., older cached folders with stripped raw)
    return baseUrl ? 'imdb' : 'tmdb';
}

const RESOLUTION_BADGE_ICONS = [
    { pattern: /^(?:4k|2160p|uhd)$/i, src: '/public/full-hd-4k-icon.svg' },
    { pattern: /^(?:1080[pi]?|fhd)$/i, src: '/public/hd-1080-icon.svg' }
];

function getResolutionIcon(value) {
    return RESOLUTION_BADGE_ICONS.find(entry => entry.pattern.test(value))?.src || null;
}

function renderPickerSourceBadges(sourceData, episodeSize = null) {
    const container = document.getElementById('picker-source-details');
    const template = document.getElementById('picker-source-badge-template');
    container.replaceChildren();
    if (!sourceData) return;

    const fields = [
        ['resolution', '#93c5fd'],
        ['quality', '#67e8f9'],
        ['audio', '#6ee7b7'],
        ['codec', '#a5b4fc'],
        ['size', '#fcd34d'], // distinct from languages
        ['languages', '#f9a8d4']
    ];

    for (const [field, color] of fields) {
        let value;
        if (field === 'languages') {
            value = sourceData.languages?.length ? sourceData.languages : sourceData.languageTags;
        } else if (field === 'size') {
            const rawSize = episodeSize?.size?.trim();
            if (rawSize) {
                value = episodeSize.mediaType === 'tv' ? `~${rawSize} / episode` : `${rawSize}`;
            } else {
                value = null;
            }
        } else {
            value = sourceData[field];
        }

        const values = Array.isArray(value) ? value : [value];

        for (const rawText of values) {
            if (typeof rawText !== 'string') continue;
            const text = rawText.trim();
            if (!text) continue;

            const badge = template.content.firstElementChild.cloneNode(true);
            const iconEl = badge.querySelector('.picker-source-badge-icon');
            const labelEl = badge.querySelector('.picker-source-badge-label');
            const iconSrc = field === 'resolution' ? getResolutionIcon(text) : null;

            badge.dataset.field = field;
            badge.style.setProperty('--badge-color', color);
            badge.style.setProperty('--badge-bg', `${color}1a`);
            badge.style.setProperty('--badge-border', `${color}40`);

            if (iconSrc && iconEl) {
                iconEl.src = iconSrc;
                iconEl.alt = text;
                iconEl.classList.remove('hidden');
                badge.dataset.iconOnly = 'true';
                badge.title = text;
                labelEl?.remove();
            } else {
                iconEl?.remove();
                if (labelEl) labelEl.textContent = text;
            }

            container.appendChild(badge);
        }
    }
}

function renderPickerUI(pickerData, listElement, mediaMetadata, preferredSourceKey = null) {
    const { title, seasons, watchProgress } = pickerData;
    const picker = document.getElementById('file-picker');
    const poster = picker.querySelector('#picker-poster');
    const backdrop = picker.querySelector('#picker-backdrop');
    const description = picker.querySelector('#picker-description');

    if (poster) {
        if (mediaMetadata?.poster) poster.src = mediaMetadata.poster;
        else poster.removeAttribute('src');
        poster.alt = `${mediaMetadata?.title || title || 'Media'} poster`;
    }
    if (backdrop) {
        const textlessPoster = (mediaMetadata?.raw?.images?.posters || []).find(p => !p.iso_639_1);
        const desktopSrc = tmdbImageUrl(mediaMetadata?.backdrop, 'original');
        const mobileSrc = tmdbImageUrl(
            mediaMetadata?.mobileBackdrop || textlessPoster?.file_path || mediaMetadata?.poster,
            'w780'
        );

        if (desktopSrc) backdrop.dataset.desktopSrc = desktopSrc;
        else delete backdrop.dataset.desktopSrc;

        if (mobileSrc) backdrop.dataset.mobileSrc = mobileSrc;
        else delete backdrop.dataset.mobileSrc;

        syncPickerBackdrop();
    }
    if (description) {
        description.textContent = mediaMetadata?.description || 'No description available.';
    }

    const updateMetadataField = (selector, value) => {
        const element = picker.querySelector(selector);
        if (!element) return;
        element.textContent = value == null ? '' : String(value);
        element.classList.toggle('hidden', value == null || value === '');
    };

    const ratingEl = picker.querySelector('#picker-rating');
    const ratingValueEl = picker.querySelector('#picker-rating-value');
    const ratingLogoEl = ratingEl?.querySelector('[data-rating-logo]');
    const ratingText = Number.isFinite(mediaMetadata?.rating) ? mediaMetadata.rating.toFixed(1) : '';
    const isTmdbRating = Boolean(ratingText)
        && detectRatingSource(mediaMetadata, activePickerContext?.libraryData?.baseUrl) === 'tmdb';

    if (ratingEl && ratingValueEl) {
        ratingValueEl.textContent = ratingText;
        ratingLogoEl?.classList.toggle('hidden', !isTmdbRating);
        ratingEl.classList.toggle('hidden', !ratingText);
        ratingEl.classList.toggle('inline-flex', Boolean(ratingText));
    }

    updateMetadataField('#picker-year', mediaMetadata?.year);
    updateMetadataField('#picker-runtime', mediaMetadata?.runtime);
    updateMetadataField('#picker-cast', mediaMetadata?.cast?.length ? `Cast: ${mediaMetadata.cast.slice(0, 10).join(', ')}` : '');

    const hydratedSeasons = seasons.map(season => {
        const initialSource = preferredSourceKey && season.variants?.[preferredSourceKey]
            ? preferredSourceKey
            : (season.sourceSelector?.value ?? MERGED_SOURCE);

        return season.sourceSelector
            ? { ...season, sourceSelector: { ...season.sourceSelector, value: initialSource } }
            : season;
    });

    const selectedSources = new Map();
    let visibleEpisodes = [];
    let activePlayTarget = null;
    let playbackRequested = false;

    const playEpisodes = async (episodes, options = {}) => {
        if (playbackRequested) return;
        playbackRequested = true;
        closePicker();
        try {
            await startQueue(episodes, options);
        } catch (error) {
            showToast(error.message || 'Could not start this collection.', 'error');
        } finally {
            playbackRequested = false;
        }
    };

    const queueEpisodes = (episodes, options = {}) => {
        try {
            const count = addToQueue(episodes, options);
            showToast(count ? `Added ${count} item${count === 1 ? '' : 's'} to queue` : 'Already queued.', count ? 'success' : 'info');
        } catch (error) {
            showToast(error.message || 'Could not queue these files.', 'error');
        }
    };

    const getSeason = seasonKey => {
        const season = hydratedSeasons.find(s => s.key === seasonKey);
        const sourceKey = selectedSources.get(seasonKey) ?? season.sourceSelector?.value ?? MERGED_SOURCE;
        const selected = season.variants[sourceKey];
        visibleEpisodes = selected.episodes;

        const sourceSelector = season.sourceSelector ? {
            ...season.sourceSelector,
            value: sourceKey,
            onChange: key => {
                if (!season.variants[key]) return;
                selectedSources.set(seasonKey, key);
                const userId = appState.currentUser?.id;
                const lookupIds = activePickerContext?.libraryData?.lookupIds;
                if (activePickerContext?.source === 'app-library' && userId && lookupIds?.length) {
                    void saveCachedMediaFolder(userId, lookupIds, { preferredSourceKey: key });
                }
            }
        } : null;

        return { sourceSelector, groups: selected.groups, episodes: selected.episodes };
    };

    renderPickerView({
        title: mediaMetadata?.title || title,
        seasons: hydratedSeasons,
        watchProgress,
        getSeason,
        onActiveTargetChange: targetEpisode => {
            activePlayTarget = targetEpisode;
        },
        onPlay: () => playEpisodes(visibleEpisodes, activePlayTarget ? { startItem: activePlayTarget } : {}),
        onShuffle: () => playEpisodes(visibleEpisodes, { shuffled: true }),
        onQueue: () => queueEpisodes(visibleEpisodes, { includeThemes: false }),
        onEpisodePlay: (episode, group) => playEpisodes(group.episodes, { startItem: episode, includeThemes: true }),
        onEpisodeQueue: queueEpisodes,
        onGroupQueue: group => queueEpisodes(group.episodes),
        onEpisodeDownload: (episode, onProgress) => triggerMediaDownload(episode, onProgress)
    }, listElement);
}

function resetDownloadUi(card, outcome) {
    const progress = card.querySelector('.picker-episode-download-progress');
    const status = progress?.parentElement.querySelector('span');
    const cancelButton = progress?.parentElement.querySelector('[data-action="cancel-download"]');

    delete card.dataset.downloadKey;

    if (outcome === 'completed') {
        progress.textContent = 'Downloaded';
        progress.classList.remove('hidden');
    } else {
        progress.textContent = '';
        progress.classList.add('hidden');
    }

    status?.classList.add('hidden');
    cancelButton?.classList.remove('hidden');
}

function showActiveDownloadUi(card, downloadKey, percent) {
    const progress = card.querySelector('.picker-episode-download-progress');
    const status = progress?.parentElement.querySelector('span');
    const cancelButton = progress?.parentElement.querySelector('[data-action="cancel-download"]');

    card.dataset.downloadKey = downloadKey;
    progress.textContent = percent == null ? 'Downloading…' : `${percent}%`;
    progress.classList.remove('hidden');
    status?.classList.remove('hidden');
    if (status) status.textContent = 'Downloading';
    cancelButton?.classList.remove('hidden');
}

function renderPickerView(
    {
        title,
        seasons,
        watchProgress,
        getSeason,
        onActiveTargetChange,
        onPlay,
        onShuffle,
        onQueue,
        onGroupQueue,
        onEpisodePlay,
        onEpisodeQueue,
        onEpisodeDownload
    },
    listElement
) {
    closeEpisodeMenus();
    pickerHeaderListeners?.abort();
    pickerHeaderListeners = new AbortController();
    const { signal } = pickerHeaderListeners;

    document.addEventListener('scroll', closeEpisodeMenus, { capture: true, passive: true, signal });
    window.addEventListener('resize', closeEpisodeMenus, { signal });

    window.addEventListener(ACTIVE_DOWNLOAD_PROGRESS_EVENT, ({ detail: { downloadId, progress } }) => {
        for (const card of listElement.querySelectorAll('[data-download-key]')) {
            if (card.dataset.downloadKey === downloadId) showActiveDownloadUi(card, downloadId, progress);
        }
    }, { signal });

    window.addEventListener(ACTIVE_DOWNLOAD_END_EVENT, ({ detail: { downloadId, outcome } }) => {
        for (const card of listElement.querySelectorAll('[data-download-key]')) {
            if (card.dataset.downloadKey === downloadId) resetDownloadUi(card, outcome);
        }
    }, { signal });

    document.getElementById('picker-series-title').textContent = title;
    document.getElementById('picker-play-btn')?.addEventListener('click', onPlay, { signal });
    document.getElementById('picker-shuffle-btn')?.addEventListener('click', onShuffle, { signal });
    document.getElementById('picker-queue-btn')?.addEventListener('click', onQueue, { signal });

    const seasonContainer = document.getElementById('season-dropdown-container');
    const sourceContainer = document.getElementById('library-torrent-select');
    sourceContainer.replaceChildren();
    sourceContainer.classList.add('hidden');
    renderPickerSourceBadges(null);

    const renderGroup = (group, activeTarget) => {
        const groupElement = document.getElementById('picker-episode-group-template').content.firstElementChild.cloneNode(true);
        const row = groupElement.querySelector('.picker-episode-row');
        const cardTemplate = document.getElementById('episode-card-template').content.firstElementChild;

        groupElement.querySelector('.picker-group-title').textContent = group.title;
        groupElement.setAttribute('aria-label', group.title);

        const queueGroupButton = groupElement.querySelector('.picker-group-queue');
        queueGroupButton.setAttribute('aria-label', `Queue ${group.title}`);
        queueGroupButton.addEventListener('click', () => onGroupQueue(group));
        row.setAttribute('aria-label', group.title);

        for (const episode of group.episodes) {
            const card = cardTemplate.cloneNode(true);
            card.dataset.artwork = episode.fileType === 'Movie' ? 'poster' : 'thumbnail';

            if (episode === activeTarget) {
                card.dataset.activeEpisode = 'true';
                card.classList.add('is-active-episode');
            }

            const badge = card.querySelector('.picker-episode-badge');
            badge.classList.toggle('hidden', episode.fileType === 'Movie' || !episode.badge);
            badge.textContent = episode.badge;

            const duration = Number(episode.duration);
            const infoBadge = card.querySelector('.picker-episode-size');
            const hasDuration = Number.isFinite(duration) && duration > 0 && episode.fileType !== 'Movie';
            infoBadge.textContent = hasDuration ? `${duration}m` : episode.size;
            infoBadge.classList.toggle('hidden', !hasDuration && !episode.size);

            card.querySelector('.picker-episode-extended').classList.toggle('hidden', !episode.isExtended);
            card.querySelector('.picker-episode-title').textContent = episode.title;
            card.querySelector('.picker-episode-watched').classList.toggle('hidden', !episode.isWatched);

            const downloadKey = getActiveDownloadKey(episode);
            const activeDownload = activeDownloads.get(downloadKey);
            if (activeDownload) showActiveDownloadUi(card, downloadKey, activeDownload.progress);

            if (episode.progressPercent !== null) {
                const progressBar = card.querySelector('.picker-episode-progress');
                progressBar.classList.remove('hidden');
                progressBar.setAttribute('aria-valuenow', String(Math.round(episode.progressPercent)));
                card.querySelector('.picker-episode-progress-fill').style.width = `${episode.progressPercent}%`;
            }

            const thumbnail = card.querySelector('img');
            thumbnail.style.setProperty('-webkit-touch-callout', 'none');
            if (episode.thumbnail) thumbnail.src = episode.thumbnail;

            const optionsMenu = card.querySelector('.picker-episode-menu');
            optionsMenu.id = `picker-episode-actions-${crypto.randomUUID()}`;
            optionsMenu.popover = 'manual';

            let longPressTimer;
            let suppressClickTimer;
            let menuDismissController = null;
            let activePointerId;
            let pressX = 0;
            let pressY = 0;
            let longPressTriggered = false;
            let suppressClick = false;

            const armClickSuppression = (ms = 500) => {
                suppressClick = true;
                clearTimeout(suppressClickTimer);
                suppressClickTimer = setTimeout(() => { suppressClick = false; }, ms);
            };

            const clearLongPress = () => {
                clearTimeout(longPressTimer);
                activePointerId = undefined;
            };

            const positionMenuAroundCard = () => {
                const cardRect = card.getBoundingClientRect();
                const menuRect = optionsMenu.getBoundingClientRect();
                const viewportWidth = document.documentElement.clientWidth;
                const viewportHeight = window.innerHeight;

                const openAbove = (cardRect.top + cardRect.height / 2) >= viewportHeight / 2;
                const preferredTop = openAbove ? cardRect.top - menuRect.height - 8 : cardRect.bottom + 8;
                const top = Math.min(Math.max(8, preferredTop), Math.max(8, viewportHeight - menuRect.height - 8));
                const left = Math.min(Math.max(8, pressX - menuRect.width / 2), Math.max(8, viewportWidth - menuRect.width - 8));

                optionsMenu.style.margin = '0';
                optionsMenu.style.left = `${left}px`;
                optionsMenu.style.top = `${top}px`;
            };

            optionsMenu.addEventListener('toggle', event => {
                menuDismissController?.abort();
                menuDismissController = null;

                if (event.newState === 'open') {
                    menuDismissController = new AbortController();
                    const { signal: dismissSignal } = menuDismissController;

                    document.addEventListener('pointerdown', e => {
                        if (optionsMenu.contains(e.target)) return;
                        armClickSuppression(400);
                        optionsMenu.hidePopover();
                    }, { capture: true, signal: dismissSignal });

                    document.addEventListener('keydown', e => {
                        if (e.key === 'Escape') optionsMenu.hidePopover();
                    }, { signal: dismissSignal });
                } else {
                    longPressTriggered = false;
                }
            });

            card.addEventListener('pointerdown', event => {
                if (event.pointerType !== 'touch' || !event.isPrimary || event.target.closest('button')) return;
                clearLongPress();
                activePointerId = event.pointerId;
                pressX = event.clientX;
                pressY = event.clientY;
                longPressTriggered = false;

                longPressTimer = setTimeout(() => {
                    if (!card.isConnected) return;
                    longPressTriggered = true;
                    armClickSuppression(600);
                    if (!optionsMenu.matches(':popover-open')) optionsMenu.showPopover();
                    requestAnimationFrame(() => {
                        if (optionsMenu.matches(':popover-open')) positionMenuAroundCard();
                    });
                }, 500);
            });

            card.addEventListener('pointermove', event => {
                if (event.pointerId === activePointerId && Math.hypot(event.clientX - pressX, event.clientY - pressY) > 10) {
                    clearLongPress();
                }
            });

            for (const eventName of ['pointerup', 'pointercancel']) {
                card.addEventListener(eventName, event => {
                    if (event.pointerId !== activePointerId) return;
                    if (longPressTriggered) armClickSuppression(500);
                    if (eventName === 'pointercancel') longPressTriggered = false;
                    clearLongPress();
                });
            }

            card.addEventListener('touchend', event => {
                if (longPressTriggered) {
                    event.preventDefault();
                    longPressTriggered = false;
                }
            }, { passive: false });

            card.addEventListener('contextmenu', event => {
                if (longPressTriggered || event.pointerType === 'touch') event.preventDefault();
            });

            card.onclick = e => {
                const btn = e.target.closest('button');
                const isMenuAction = btn && optionsMenu.contains(btn);

                if (!isMenuAction && (optionsMenu.matches(':popover-open') || suppressClick)) {
                    suppressClick = false;
                    clearTimeout(suppressClickTimer);
                    e.preventDefault();
                    e.stopPropagation();
                    return;
                }

                const action = btn?.dataset.action;
                if (action === 'download' || action === 'queue' || action === 'cancel-download') {
                    e.stopPropagation();
                    if (optionsMenu.matches(':popover-open')) optionsMenu.hidePopover();

                    if (action === 'download') {
                        showActiveDownloadUi(card, getActiveDownloadKey(episode), null);
                        onEpisodeDownload(episode, percent => showActiveDownloadUi(card, getActiveDownloadKey(episode), percent));
                    } else if (action === 'cancel-download') {
                        cancelActiveDownload(episode);
                    } else {
                        onEpisodeQueue(episode);
                    }
                    return;
                }

                if (btn || e.target.closest('.picker-episode-menu')) return;
                onEpisodePlay(episode, group);
            };

            row.appendChild(card);
        }

        listElement.appendChild(groupElement);
    };

    const renderSeason = (seasonKey, { preferredEpisode = null, scrollToActive = true } = {}) => {
        closeEpisodeMenus();
        listElement.replaceChildren();

        const { sourceSelector, groups, episodes } = getSeason(seasonKey);
        const targetEpisode = resolveSeasonTargetEpisode(episodes, preferredEpisode);
        const isFirstSeasonAndEpisode = seasonKey === seasons[0]?.key && targetEpisode === episodes[0];

        onActiveTargetChange(targetEpisode);
        updatePlayButtonLabel(formatPlayButtonLabel(targetEpisode, isFirstSeasonAndEpisode));

        const selectedSource = sourceSelector?.options.find(s => s.value === sourceSelector.value);
        renderPickerSourceBadges(selectedSource?.sourceData, targetEpisode);

        sourceContainer.replaceChildren();
        sourceContainer.classList.toggle('hidden', !sourceSelector);

        if (sourceSelector) {
            sourceContainer.setAttribute('aria-label', sourceSelector.label);
            const optionTemplate = document.getElementById('picker-source-option-template').content.firstElementChild;
            const allowRemove = activePickerContext?.source === 'app-library';

            for (const source of sourceSelector.options) {
                const item = optionTemplate.cloneNode(true);
                const selectBtn = item.querySelector('[data-action="select-source"]');
                const removeBtn = item.querySelector('[data-action="remove-source"]');

                selectBtn.value = source.value;
                selectBtn.textContent = source.label;
                selectBtn.title = source.label;
                selectBtn.setAttribute('aria-pressed', String(source.value === sourceSelector.value));

                selectBtn.addEventListener('click', () => {
                    if (source.value === sourceSelector.value) return;
                    const picker = document.getElementById('file-picker');
                    const scrollTop = picker.scrollTop;
                    sourceSelector.onChange(source.value);
                    renderSeason(seasonKey, { scrollToActive: true });
                    [...sourceContainer.querySelectorAll('[data-action="select-source"]')]
                        .find(btn => btn.value === source.value)
                        ?.focus({ preventScroll: true });
                    picker.scrollTop = scrollTop;
                });

                if (!allowRemove || source.value === MERGED_SOURCE) {
                    item.querySelector('[data-source-divider]')?.remove();
                    removeBtn?.remove();
                } else if (removeBtn) {
                    removeBtn.ariaLabel = `Remove ${source.label}`;
                    removeBtn.addEventListener('click', () => handleRemovePickerSource(source, removeBtn));
                }

                sourceContainer.appendChild(item);
            }
        }

        for (const group of groups) {
            renderGroup(group, targetEpisode);
        }

        if (scrollToActive) {
            const activeCard = listElement.querySelector('[data-active-episode="true"]');
            const row = activeCard?.closest('.picker-episode-row');
            if (activeCard && row) {
                requestAnimationFrame(() => {
                    const rowRect = row.getBoundingClientRect();
                    const cardRect = activeCard.getBoundingClientRect();
                    const targetLeft = row.scrollLeft + (cardRect.left - rowRect.left) - (row.clientWidth - cardRect.width) / 2;
                    row.scrollTo({ left: Math.max(0, targetLeft), behavior: 'smooth' });
                });
            }
        }
    };

    if (seasons.length > 0) {
        const initialResume = resolveInitialResumeState(seasons, watchProgress);

        seasonContainer.innerHTML = `
            <select id="library-season-select" aria-label="Season" class="min-h-11 min-w-0 max-w-full rounded-xl bg-slate-800 px-3 py-2 text-sm font-semibold text-slate-200 shadow-lg shadow-black/10 hover:bg-slate-700 cursor-pointer outline-none">
                <button type="button" class="flex w-full items-center justify-between gap-3 text-left">
                    <selectedcontent class="min-w-0 truncate"></selectedcontent>
                    <svg class="season-dropdown-icon w-4 h-4 shrink-0 text-slate-400 transition-transform duration-200" aria-hidden="true" focusable="false" fill="none" stroke="currentColor">
                        <use href="#icon-arrow"></use>
                    </svg>
                </button>
            </select>
        `;

        const seasonSelect = document.getElementById('library-season-select');
        for (const season of seasons) {
            const option = document.createElement('option');
            option.value = season.key;
            option.textContent = season.label;
            seasonSelect.appendChild(option);
        }
        seasonSelect.value = initialResume.seasonKey;
        seasonSelect.addEventListener('change', e => renderSeason(e.target.value, { scrollToActive: true }));

        renderSeason(initialResume.seasonKey, {
            preferredEpisode: initialResume.episode,
            scrollToActive: true
        });
    } else {
        onActiveTargetChange(null);
        updatePlayButtonLabel('Play');
        seasonContainer.innerHTML = '';
        listElement.innerHTML = `<div class="col-span-full text-center text-slate-400 py-10">No video files found.</div>`;
    }
}

async function handleRemovePickerSource(sourceOption, button) {
    const ctx = activePickerContext;
    if (!ctx || !sourceOption?.rawSource) return;

    const mediaIds = [...new Set([
        ...(ctx.libraryData?.mediaIds || []),
        ...(ctx.libraryData?.lookupIds || []),
        ctx.libraryData?.id,
        ctx.resolvedTmdbId != null ? `tmdb:${ctx.resolvedTmdbId}` : null
    ].filter(v => v != null && v !== '').map(String))];
    if (!mediaIds.length) return;

    button.disabled = true;
    try {
        const removed = await removeSourceFromAppLibrary(mediaIds, sourceOption.rawSource);
        if (!removed) return;

        const isUrlRemoval = sourceOption.value === 'url';
        const nextTorrents = isUrlRemoval
            ? (ctx.libraryData?.torrents || [])
            : (ctx.libraryData?.torrents || []).filter(t => getTorrentKey(t) !== sourceOption.value);
        const nextSavedEpisodes = isUrlRemoval ? {} : (ctx.libraryData?.savedEpisodes || {});
        const nextSourceEpisodes = isUrlRemoval ? {} : (ctx.libraryData?.sourceEpisodes || {});

        const hasRemaining = nextTorrents.length > 0
            || Object.keys(nextSourceEpisodes).length > 0
            || Object.keys(nextSavedEpisodes).length > 0;

        if (!hasRemaining) {
            closePicker();
            return;
        }

        const userId = appState.currentUser?.id;
        const updatedFolder = userId ? await getCachedMediaFolder(userId, mediaIds) : null;
        const nextFingerprint = buildSourceFingerprint({
            hashes: nextTorrents.map(t => t.hash),
            sourceEpisodes: nextSourceEpisodes,
            savedUrls: nextSavedEpisodes,
            baseUrl: ctx.libraryData?.baseUrl
        });

        await openPicker(
            {
                ...ctx.libraryData,
                lookupIds: mediaIds,
                torrents: nextTorrents,
                savedEpisodes: nextSavedEpisodes,
                sourceEpisodes: nextSourceEpisodes,
                cachedFolder: updatedFolder,
                sourceFingerprint: nextFingerprint,
                isCacheHit: false
            },
            ctx.resolvedTmdbId,
            ctx.cleanName,
            ctx.source
        );
    } finally {
        button.disabled = false;
    }
}
//#endregion

//#region Lists and Images
async function renderWatchlistDropdown(mediaObject, sourcePage, generation) {
    const isCloudLibrary = sourcePage === 'cloud-library';
    const sourceKey = mediaObject.torrents?.[0]?.hash ?? null;
    const [lists, savedWatchlistIds, inLibrary] = await Promise.all([
        getAllWatchlists(),
        getWatchlistIdsForMedia(mediaObject),
        isCloudLibrary ? isMediaInAppLibrary(mediaObject, sourceKey) : Promise.resolve(false)
    ]);
    if (generation !== pickerGeneration) return;

    const dropdown = document.getElementById('add-to-library-dropdown');
    const toggleBtn = document.getElementById('add-to-library-btn');
    const toggleLabel = toggleBtn?.querySelector('span');
    const menu = document.getElementById('add-to-library-menu');
    const chevron = document.getElementById('add-to-library-chevron');
    if (!dropdown || !toggleBtn || !menu) return;

    if (toggleLabel) {
        toggleLabel.textContent = isCloudLibrary ? 'Add to library' : 'Add to watchlist';
    }

    const setOpen = open => {
        menu.classList.toggle('hidden', !open);
        toggleBtn.setAttribute('aria-expanded', String(open));
        chevron?.classList.toggle('rotate-180', open);
    };

    const createOptionButton = (label, { saved = false, onClick }) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.setAttribute('role', 'menuitemcheckbox');
        btn.setAttribute('aria-checked', String(saved));
        btn.className = 'flex w-full items-center justify-between gap-4 rounded-lg px-3.5 py-2.5 text-left text-sm font-medium text-slate-300 transition-colors hover:bg-white/[0.06] hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400';

        const textSpan = document.createElement('span');
        textSpan.className = 'min-w-0 truncate';
        textSpan.textContent = label;
        btn.appendChild(textSpan);

        const checkEl = document.createElement('span');
        checkEl.className = 'check-arrow shrink-0';
        checkEl.setAttribute('aria-hidden', 'true');
        checkEl.classList.toggle('hidden', !saved);
        btn.appendChild(checkEl);

        btn.addEventListener('click', async () => {
            setOpen(false);
            const wasSaved = btn.getAttribute('aria-checked') === 'true';
            btn.setAttribute('aria-checked', 'true');
            checkEl.classList.remove('hidden');
            try {
                const result = await onClick();
                if (result === false) {
                    btn.setAttribute('aria-checked', String(wasSaved));
                    checkEl.classList.toggle('hidden', !wasSaved);
                }
            } catch {
                btn.setAttribute('aria-checked', String(wasSaved));
                checkEl.classList.toggle('hidden', !wasSaved);
            }
        });
        return btn;
    };

    menu.replaceChildren();

    if (isCloudLibrary) {
        let isInLibrary = inLibrary;

        menu.appendChild(
            createOptionButton('Add to library', {
                saved: isInLibrary,
                onClick: async () => {
                    if (isInLibrary) {
                        showToast('Already in your library.', 'info');
                        return;
                    }
                    const added = await addToAppLibrary(mediaObject, sourceKey);
                    if (added) isInLibrary = true;
                }
            })
        );

        if (lists?.length) {
            const divider = document.createElement('div');
            divider.setAttribute('role', 'separator');
            divider.className = 'my-1 border-t border-slate-800';
            menu.appendChild(divider);
        }
    }

    if (!lists?.length && !isCloudLibrary) {
        const empty = document.createElement('p');
        empty.className = 'px-3 py-2 text-xs text-slate-400';
        empty.textContent = 'No watchlists found.';
        menu.appendChild(empty);
    } else {
        for (const list of lists || []) {
            let inWatchlist = savedWatchlistIds.has(String(list.id));
            menu.appendChild(
                createOptionButton(list.name, {
                    saved: inWatchlist,
                    onClick: async () => {
                        if (inWatchlist) {
                            showToast(`Already in ${list.name}.`, 'info');
                            return;
                        }
                        const added = await addToWatchlist(list, mediaObject);
                        if (added) inWatchlist = true;
                    }
                })
            );
        }
    }

    toggleBtn.onclick = e => {
        e.stopPropagation();
        setOpen(menu.classList.contains('hidden'));
    };
}

function tmdbImageUrl(path, size = 'original') {
    if (!path) return '';
    if (path.startsWith('/')) return `https://image.tmdb.org/t/p/${size}${path}`;
    return path.replace(/^https?:\/\/image\.tmdb\.org\/t\/p\/[^/]+\//i, `https://image.tmdb.org/t/p/${size}/`);
}

function syncPickerBackdrop() {
    const backdropEl = document.getElementById('picker-backdrop');
    if (!backdropEl) return;

    const src = MOBILE_BACKDROP_QUERY.matches
        ? (backdropEl.dataset.mobileSrc || backdropEl.dataset.desktopSrc || '')
        : (backdropEl.dataset.desktopSrc || '');

    if (src) {
        if (backdropEl.getAttribute('src') !== src) backdropEl.src = src;
    } else {
        backdropEl.removeAttribute('src');
    }
}

function clearPickerBackdrop() {
    const backdropEl = document.getElementById('picker-backdrop');
    if (!backdropEl) return;
    delete backdropEl.dataset.desktopSrc;
    delete backdropEl.dataset.mobileSrc;
    backdropEl.removeAttribute('src');
}

MOBILE_BACKDROP_QUERY.addEventListener('change', syncPickerBackdrop);

document.addEventListener('click', e => {
    const dropdown = document.getElementById('add-to-library-dropdown');
    const menu = document.getElementById('add-to-library-menu');
    if (dropdown && menu && !menu.classList.contains('hidden') && !dropdown.contains(e.target)) {
        menu.classList.add('hidden');
        document.getElementById('add-to-library-btn')?.setAttribute('aria-expanded', 'false');
        document.getElementById('add-to-library-chevron')?.classList.remove('rotate-180');
    }
});

document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
        const menu = document.getElementById('add-to-library-menu');
        if (menu && !menu.classList.contains('hidden')) {
            menu.classList.add('hidden');
            document.getElementById('add-to-library-btn')?.setAttribute('aria-expanded', 'false');
            document.getElementById('add-to-library-chevron')?.classList.remove('rotate-180');
        }
    }
});
//#endregion