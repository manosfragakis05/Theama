import { showToast, MY_PROXY, TMDB_KEY, smartFetch } from './services/config.js';

import { loadAllAddonsParallel } from './user-addons/scrapers.js';
import { showStreamPicker, submitStreamSource } from './user-addons/scraper-renderer.js';

import { getLibraryActionLabel, getCurrentUserSettings } from './user-data/user-settings.js';
import { getMediaDurationMinutes, selectFirstSource } from './utils/auto-stream.js';
import { loadAniListDetailRows } from './user-data/anilist-recommendations.js';
import { addToWatchlist, getAllWatchlists, getWatchlistIdsForMedia } from './user-data/profile.js';
import { fetchFirstValidMeta } from './user-addons/catalogs.js';

//#region State and Data

const MOBILE_BACKDROP_QUERY = window.matchMedia('(max-width: 767px)');

function tmdbImageUrl(path, size = 'original') {
    if (!path) return '';
    if (path.startsWith('/')) return `https://image.tmdb.org/t/p/${size}${path}`;
    return path.replace(/^https?:\/\/image\.tmdb\.org\/t\/p\/[^/]+\//i, `https://image.tmdb.org/t/p/${size}/`);
}

function syncDetailBackdrop() {
    const backdropEl = document.getElementById('detail-backdrop');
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

MOBILE_BACKDROP_QUERY.addEventListener('change', syncDetailBackdrop);

// Export a lightwight object for saving in lists and quick rendering
export const mediaStore = (() => {
    let state = { id: null, tmdbId: null, title: null, type: null, year: null, poster: null, baseUrl: null, activeEpisode: null, activeSeason: null };
    return {
        get: () => ({ ...state }),
        set: (newData) => { state = { ...state, ...newData }; },
        clear: () => { state = { id: null, tmdbId: null, title: null, year: null, type: null, poster: null, baseUrl: null, activeEpisode: null, activeSeason: null }; }
    };
})();

let detailGeneration = 0;

export async function openMasterDetail(mediaObject) {
    const current = ++detailGeneration;
    mediaStore.clear();

    if (!mediaObject?.id || !mediaObject?.type) return;

    mediaStore.set({
        id: mediaObject.id,
        tmdbId: mediaObject.tmdbId ?? (mediaObject.baseUrl ? null : Number(mediaObject.id) || null),
        title: mediaObject.title ?? null,
        type: mediaObject.type,
        year: mediaObject.year ?? null,
        poster: mediaObject.poster ?? null,
        baseUrl: mediaObject.baseUrl ?? null,
        activeSeason: mediaObject.activeSeason ?? null,
        activeEpisode: mediaObject.activeEpisode ?? null
    });

    // Render UI
    renderMasterDetailView(mediaObject);
    loadAniListDetailRows(mediaObject, openMasterDetail);

    // In openMasterDetail(mediaObject)
    const seasonsContainer = document.getElementById('media-seasons');
    const listContainer = document.getElementById('episode-list-container');
    if (mediaObject.type === 'series' || mediaObject.type === 'tv') {
        seasonsContainer.classList.remove('hidden');

        // --- INJECT LOADING STATE ---
        setTmdbSeasonOptions([{ value: '', label: 'Loading episodes...' }], '', { disabled: true });

        if (listContainer) {
            listContainer.innerHTML = `
                <div class="flex flex-col items-center justify-center py-16 px-4 col-span-full">
                    <svg class="animate-spin h-10 w-10 text-blue-500 mb-4" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                        <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle>
                        <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                    </svg>
                    <p class="text-slate-400 font-medium animate-pulse">Fetching episodes...</p>
                </div>
            `;
        }
    } else {
        seasonsContainer.classList.add('hidden');
        setTmdbSeasonOptions([], '');
        listContainer?.replaceChildren();
    }

    // Fetch missing data
    await checkFullData(mediaObject, current);
    initDetailWatchlistDropdown(current, mediaObject);
}

async function checkFullData(mediaObject, current = detailGeneration) {
    if (!mediaObject || !mediaObject.id || !mediaObject.type) return;

    if (mediaObject.addonName == "customTMDB" || !mediaObject.baseUrl) {
        try {
            // Mediastore saves tv as series
            if (mediaObject.type === "series") mediaObject.type = "tv";

            const url = `https://api.themoviedb.org/3/${mediaObject.type}/${mediaObject.id}?api_key=${TMDB_KEY}&language=en-US&append_to_response=credits,external_ids,images&include_image_language=null,en`; const res = await fetch(url);
            if (!res.ok) throw new Error("TMDB item fetch failed");

            const detailedData = await res.json();
            if (current !== detailGeneration) return;

            // Format Data Safely
            const tmdbGenre = detailedData.genres?.[0]?.name || '';
            const tmdbRuntime = detailedData.runtime ? `${detailedData.runtime}m` : '';
            const tmdbCast = (detailedData.credits?.cast || []).slice(0, 5).map(a => a.name).join(', ');
            const tmdbTagline = detailedData.tagline;
            const tmdbRating = detailedData.vote_average ? detailedData.vote_average.toFixed(1) : '';

            const tmdbBackdrop = detailedData.backdrop_path || detailedData.backdrop;
            const textlessPoster = (detailedData.images?.posters || []).find(p => !p.iso_639_1);
            const mobilePosterPath = textlessPoster?.file_path || detailedData.poster_path;

            if (detailedData.external_ids?.imdb_id) {
                mediaObject.imdb_id = detailedData.external_ids.imdb_id;
            }

            mediaObject.overview ||= detailedData.overview || '';
            mediaObject.year ||= detailedData.year || (detailedData.release_date ? parseInt(detailedData.release_date) : '');
            mediaObject.genre ||= tmdbGenre;
            mediaObject.cast ||= tmdbCast;
            mediaObject.runtime ||= tmdbRuntime;
            mediaObject.tagline ||= tmdbTagline;
            if (!mediaObject.rating && tmdbRating) {
                mediaObject.rating = tmdbRating;
                mediaObject.ratingSource = 'tmdb';
            } else if (mediaObject.rating && !mediaObject.ratingSource) {
                mediaObject.ratingSource = 'tmdb';
            }

            if (tmdbBackdrop) mediaObject.backdrop = tmdbBackdrop;
            if (mobilePosterPath) mediaObject.mobileBackdrop = mobilePosterPath;

            if ((mediaObject.type === "tv" || mediaObject.type === "series") && detailedData.seasons) {
                const validSeasons = detailedData.seasons.filter(s => s.season_number > 0
                    || (mediaObject.activeSeason === 0 && s.season_number === 0));

                const seasonPromises = validSeasons.map(s =>
                    fetch(`https://api.themoviedb.org/3/tv/${mediaObject.id}/season/${s.season_number}?api_key=${TMDB_KEY}`)
                        .then(r => r.ok ? r.json() : null)
                        .catch(() => null)
                );

                const tmdbSeasonsData = (await Promise.all(seasonPromises)).filter(Boolean);
                if (current !== detailGeneration) return;

                // Format into universal Stremio structure
                mediaObject.seasons = tmdbSeasonsData.map(tmdbSeason => ({
                    seasonNumber: tmdbSeason.season_number,
                    name: tmdbSeason.name || `Season ${tmdbSeason.season_number}`,
                    episodes: tmdbSeason.episodes.map(ep => ({
                        id: mediaObject.imdb_id || mediaObject.id,
                        episodeNumber: ep.episode_number,
                        title: ep.name,
                        thumbnail: ep.still_path ? `https://image.tmdb.org/t/p/w300${ep.still_path}` : null,
                        rating: ep.vote_average,
                        duration: ep.runtime
                    }))
                }));

                // Set defaults as integers
                const defaultSeason = mediaObject.seasons.find(s => s.seasonNumber === mediaObject.activeSeason)
                    || mediaObject.seasons.find(s => s.seasonNumber > 0) || mediaObject.seasons[0];

                mediaObject.activeSeason = defaultSeason?.seasonNumber ?? 1;
                mediaObject.activeEpisode = defaultSeason?.episodes.find(ep => ep.episodeNumber === mediaObject.activeEpisode)?.episodeNumber
                    ?? defaultSeason?.episodes[0]?.episodeNumber ?? 1;

                // Set for scrapper after fetching
                mediaObject.type = "series";

                renderSeason(mediaObject);
            }

            const animeId = await fetchAnimeMapping(mediaObject.id);
            if (current !== detailGeneration) return;
            if (animeId) {
                const rawMatches = animeId.data ? animeId.data.matches : animeId.matches;
                const formatted = formatAnimeMappings(rawMatches);

                mediaObject.animeMappings = formatted;
                if (mediaObject.activeSeason) {
                    updateActiveKitsuMapping(mediaObject);
                }
            }

            mediaStore.set({
                id: mediaObject.id,
                tmdbId: Number(mediaObject.id),
                title: mediaObject.title,
                type: mediaObject.type,
                year: mediaObject.year,
                poster: mediaObject.poster,
                baseUrl: null
            });

            // Render all data
            renderMasterDetailView(mediaObject);
            return;

        } catch (e) {
            if (current !== detailGeneration) return;
            console.error("Detail Fetch Error:", e);

            // If it fails, replace the spinner with an error message
            const listContainer = document.getElementById('episode-list-container');
            if ((mediaObject.type === 'series' || mediaObject.type === 'tv') && listContainer) {
                setTmdbSeasonOptions([{ value: '', label: 'Error' }], '', { disabled: true });
                listContainer.innerHTML = `
                <div class="w-full py-10 text-center">
                    <p class="text-red-400 font-semibold mb-1">Failed to load episodes.</p>
                    <p class="text-slate-400 text-sm text-balance">The metadata provider might be down or missing this show.</p>
                </div>
            `;
            }
        }

        //===========================
        // STREMIO ADDON ROUTE
        //============================
    } else if (mediaObject.baseUrl) {
        try {
            const meta = await fetchFirstValidMeta(mediaObject);
            if (current !== detailGeneration) return;
            if (!meta) return;

            const rawCast = meta.app_extras?.cast || meta.cast;
            const formattedCast = Array.isArray(rawCast)
                ? rawCast.slice(0, 5).map(c => c.name || c).join(', ')
                : '';

            const prevSnapshot = JSON.stringify([
                mediaObject.overview, mediaObject.year, mediaObject.runtime,
                mediaObject.rating, mediaObject.ratingSource, mediaObject.backdrop,
                mediaObject.cast, mediaObject.genre
            ]);

            mediaObject.overview ||= meta.description || '';
            mediaObject.year ||= meta.year || '';
            mediaObject.runtime ||= meta.runtime || '';
            if (!mediaObject.rating && meta.imdbRating) {
                mediaObject.rating = meta.imdbRating;
                mediaObject.ratingSource = 'imdb';
            } else if (mediaObject.rating && !mediaObject.ratingSource) {
                mediaObject.ratingSource = 'addon';
            }
            mediaObject.backdrop = meta.background || mediaObject.backdrop || '';
            mediaObject.cast ||= formattedCast || '';
            mediaObject.genre ||= Array.isArray(meta.genres) ? meta.genres[0] : meta.genres || '';

            const heroChanged = prevSnapshot !== JSON.stringify([
                mediaObject.overview, mediaObject.year, mediaObject.runtime,
                mediaObject.rating, mediaObject.ratingSource, mediaObject.backdrop,
                mediaObject.cast, mediaObject.genre
            ]);

            if (mediaObject.type === 'series' && meta.videos?.length > 0) {
                const seasonsMap = {};
                meta.videos.forEach(vid => {
                    const sNum = vid.season ?? 1;
                    if (!seasonsMap[sNum]) {
                        seasonsMap[sNum] = { seasonNumber: sNum, name: `Season ${sNum}`, episodes: [] };
                    }
                    seasonsMap[sNum].episodes.push({
                        id: vid.id,
                        episodeNumber: vid.episode ?? 1,
                        title: vid.title || vid.name || `Episode ${vid.episode}`,
                        thumbnail: vid.thumbnail,
                        overview: vid.overview || vid.description,
                        rating: vid.vote_average,
                        duration: vid.runtime
                    });
                });

                const sortedSeasons = Object.values(seasonsMap).sort((a, b) => a.seasonNumber - b.seasonNumber);
                sortedSeasons.forEach(s => s.episodes.sort((a, b) => a.episodeNumber - b.episodeNumber));

                mediaObject.seasons = sortedSeasons;
                const defaultSeason = sortedSeasons.find(s => s.seasonNumber > 0) || sortedSeasons[0];
                mediaObject.activeSeason = defaultSeason?.seasonNumber ?? 1;
                mediaObject.activeEpisode = defaultSeason?.episodes[0]?.episodeNumber ?? 1;
                mediaObject.activeEpisodeId = defaultSeason?.episodes[0]?.id;

                renderSeason(mediaObject);
            } else if (mediaObject.type === 'series') {
                const listContainer = document.getElementById('episode-list-container');
                if (listContainer) {
                    setTmdbSeasonOptions([{ value: '', label: 'No Episodes' }], '', { disabled: true });
                    listContainer.innerHTML = `<p class="text-slate-500 py-10 text-center col-span-full">No episodes found for this show.</p>`;
                }
            }

            const directTmdbId = meta._tmdbId || meta.tmdb_id || meta.tmdbId || mediaObject.tmdbId || null;

            mediaStore.set({
                id: mediaObject.id,
                tmdbId: directTmdbId,
                title: mediaObject.title,
                type: mediaObject.type,
                year: mediaObject.year,
                poster: mediaObject.poster,
                baseUrl: mediaObject.baseUrl
            });

            // Only re-render hero UI if new metadata actually filled in blanks
            if (heroChanged) {
                renderMasterDetailView(mediaObject);
            }
        } catch (e) {
            if (current !== detailGeneration) return;
            console.error("Detail Fetch Error:", e);

            // If it fails, replace the spinner with an error message
            const listContainer = document.getElementById('episode-list-container');
            const dropdownText = document.getElementById('season-dropdown-text');
            if (mediaObject.type === 'series' && listContainer) {
                dropdownText.textContent = "Error";
                listContainer.innerHTML = `
                    <div class="py-10 text-center col-span-full">
                        <p class="text-red-400 font-semibold mb-1">Failed to load episodes.</p>
                        <p class="text-slate-400 text-sm text-balance">The metadata provider might be down or missing this show.</p>
                    </div>
                `;
            }
        }
    }
}

export async function openCollectionGrid(collectionItem) {
    if (!collectionItem) return;
    ++detailGeneration;
    loadAniListDetailRows(null, openMasterDetail);

    mediaStore.clear();

    const seasonsContainer = document.getElementById('media-seasons');
    seasonsContainer.classList.remove("hidden");

    const listContainer = document.getElementById('episode-list-container');
    if (listContainer) {
        listContainer.innerHTML = `
            <div class="flex flex-col items-center justify-center py-16 px-4 col-span-full">
                <svg class="animate-spin h-10 w-10 text-blue-500 mb-4" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                    <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle>
                    <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                </svg>
                <p class="text-slate-400 font-medium animate-pulse">Loading collection...</p>
            </div>
        `;
    }

    try {
        // 2. Fetch the metadata from the addon
        const url = `${collectionItem.baseUrl}/meta/${collectionItem.type}/${collectionItem.id}.json`;
        const res = await smartFetch(url);

        if (!res.ok) throw new Error("Failed to fetch collection");
        const data = await res.json();
        const meta = data.meta;

        if (!meta || !meta.videos) throw new Error("Collection is empty");

        // 3. Build the Master Object with the 'isCollection' flag
        const collectionData = {
            isCollection: true,
            type: "movie",
            backdrop: meta.background,
            baseUrl: collectionItem.baseUrl,

            // Set the first movie as the default top-banner data
            id: meta.videos[0].id,
            title: meta.videos[0].title || meta.videos[0].name,
            poster: meta.videos[0].thumbnail,
            overview: meta.overview || meta.videos[0].description || meta.description,

            activeSeason: 1,
            activeEpisode: meta.videos[0].id, // Use the movie ID as the active tracker

            // Map all movies into a single "Season"
            seasons: [{
                seasonNumber: 1,
                name: meta.name || "Collection Items",
                episodes: meta.videos.map((vid, index) => ({
                    id: vid.id,
                    episodeNumber: vid.id, // Store the IMDb ID here so we can track clicks
                    title: vid.title || vid.name,
                    thumbnail: vid.thumbnail,
                    overview: vid.overview || vid.description,
                    duration: vid.released ? new Date(vid.released).getFullYear() : null // Show year instead of duration
                }))
            }]
        };

        mediaStore.set({
            id: collectionItem.id,
            title: collectionItem.title,
            type: "movie",
            poster: collectionItem.poster,
            baseUrl: collectionItem.baseUrl
        });

        // Render the top banner and the movie list
        renderMasterDetailView(collectionData);
        renderSeason(collectionData);

    } catch (e) {
        console.error("Collection Fetch Error:", e);
        if (listContainer) listContainer.innerHTML = `<p class="text-red-400 py-10 text-center col-span-full">Failed to load collection.</p>`;
    }
}

export async function handlePlayAction(mediaObject) {
    if (!mediaObject || !mediaObject.id || !mediaObject.type) return;

    let id = "";
    let type = "";
    let season = "";
    let episode = "";

    if (mediaObject.addonName == "customTMDB" || !mediaObject.baseUrl) {
        id = mediaObject.currentKitsuId || mediaObject.imdb_id || mediaObject.id;
        type = mediaObject.type;

        season = mediaObject.activeSeason || null;
        episode = mediaObject.kitsuEpisode || mediaObject.activeEpisode || null;
    } else if (mediaObject.baseUrl) {
        id = mediaObject.activeEpisodeId || mediaObject.id;
        type = mediaObject.type;

        season = mediaObject.activeSeason || null;
        episode = mediaObject.activeEpisode || null;
    }

    mediaStore.set({
        activeEpisode: episode,
        activeSeason: season
    });

    const playBtn = document.getElementById('add-library-btn');
    const originalContent = playBtn.innerHTML;

    playBtn.disabled = true;
    playBtn.innerHTML = `
    <svg class="animate-spin -ml-1 mr-2 h-4 w-4 text-white inline-block" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
        <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle>
        <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
    </svg> Loading...`;

    try {
        const preferences = { ...getCurrentUserSettings().user_preferences };
        const updatePicker = preferences.playFirstSource ? null : showStreamPicker(mediaObject.title);
        const addonResults = await loadAllAddonsParallel(type, id, season, episode, updatePicker);

        // Play immedietly
        if (preferences.playFirstSource) {
            const durationMinutes = getMediaDurationMinutes(mediaObject);
            const source = selectFirstSource(addonResults, preferences, durationMinutes);

            if (source) {
                await submitStreamSource(source);
            } else {
                showToast('No source matches your automatic selection settings. Choose a source manually.', 'info');
                showStreamPicker(mediaObject.title, addonResults);
            }
        }
    } catch (e) {
        console.error("Failed to load streams:", e);
        showToast("Error fetching streams.", "error");
    } finally {
        playBtn.innerHTML = originalContent;
        playBtn.disabled = false;
    }
}

// Add to Watchlists
export async function initDetailWatchlistDropdown(generation = detailGeneration, mediaObject = null) {
    const dropdown = document.getElementById('detail-watchlist-dropdown');
    const toggleBtn = document.getElementById('btn-add-watchlist');
    const menu = document.getElementById('detail-watchlist-menu');
    const chevron = document.getElementById('detail-watchlist-chevron');
    if (!dropdown || !toggleBtn || !menu) return;

    const stored = mediaStore.get();
    const lookupMedia = {
        ...stored,
        ...mediaObject,
        imdbId: mediaObject?.imdbId || mediaObject?.imdb_id || stored.imdbId || null
    };

    const [lists, savedWatchlistIds] = await Promise.all([
        getAllWatchlists(),
        getWatchlistIdsForMedia(lookupMedia)
    ]);
    if (generation !== detailGeneration) return;

    const setOpen = (open) => {
        menu.classList.toggle('hidden', !open);
        toggleBtn.setAttribute('aria-expanded', String(open));
        chevron?.classList.toggle('rotate-180', open);
    };

    menu.replaceChildren();

    if (!lists?.length) {
        const empty = document.createElement('p');
        empty.className = 'px-3 py-2 text-xs text-slate-400';
        empty.textContent = 'No watchlists found.';
        menu.appendChild(empty);
    } else {
        // Inside initDetailWatchlistDropdown() in api.js
        for (const list of lists) {
            let inWatchlist = savedWatchlistIds.has(String(list.id));
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.setAttribute('role', 'menuitemcheckbox');
            btn.setAttribute('aria-checked', String(inWatchlist));
            btn.className = 'flex w-full items-center justify-between gap-4 rounded-lg px-3.5 py-2.5 text-left text-sm font-medium text-slate-300 transition-colors hover:bg-white/[0.06] hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400';

            const nameSpan = document.createElement('span');
            nameSpan.className = 'min-w-0 truncate';
            nameSpan.textContent = list.name;
            btn.appendChild(nameSpan);

            const checkEl = document.createElement('span');
            checkEl.className = 'check-arrow shrink-0';
            checkEl.setAttribute('aria-hidden', 'true');
            checkEl.classList.toggle('hidden', !inWatchlist);
            btn.appendChild(checkEl);

            btn.addEventListener('click', async () => {
                setOpen(false);
                if (inWatchlist) {
                    showToast(`Already in ${list.name}.`, 'info');
                    return;
                }
                const wasSaved = btn.getAttribute('aria-checked') === 'true';
                btn.setAttribute('aria-checked', 'true');
                checkEl.classList.remove('hidden');
                try {
                    const result = await addToWatchlist(list);
                    if (result === false) {
                        btn.setAttribute('aria-checked', String(wasSaved));
                        checkEl.classList.toggle('hidden', !wasSaved);
                    } else {
                        inWatchlist = true;
                    }
                } catch {
                    btn.setAttribute('aria-checked', String(wasSaved));
                    checkEl.classList.toggle('hidden', !wasSaved);
                }
            });

            menu.appendChild(btn);
        }
    }

    toggleBtn.onclick = (e) => {
        e.stopPropagation();
        setOpen(menu.classList.contains('hidden'));
    };
}



//#region Anime Mapping
// Anime detector and mappings for TMBD ONLY
export async function fetchAnimeMapping(tmdbId) {
    const workerBaseUrl = MY_PROXY.replace('/?url=', '');
    try {
        const mapUrl = `${workerBaseUrl}/map?tmdb_id=${tmdbId}`;
        const res = await fetch(mapUrl);
        if (res.ok) {
            const data = await res.json();
            if (data) {
                return { data };
            }
        }
    } catch (e) {
        console.warn("Fribb Network failed.", e);
    }
    return null;
}

function formatAnimeMappings(rawMatches) {
    if (!Array.isArray(rawMatches)) return [];

    return rawMatches.map(match => ({
        kitsuId: match.kitsu_id || null,
        type: match.type || "UNKNOWN",
        season: match.season?.tmdb ?? 1,
        episodeOffset: match.episode_offset?.tmdb ?? 0
    }));
}

export function updateActiveKitsuMapping(mediaObject) {
    if (!mediaObject.animeMappings) return;

    const seasonMappings = mediaObject.animeMappings.filter(m => m.season === mediaObject.activeSeason);
    if (seasonMappings.length === 0) return;

    seasonMappings.sort((a, b) => b.episodeOffset - a.episodeOffset);

    const matchedMapping = seasonMappings.find(m => mediaObject.activeEpisode > m.episodeOffset)
        || seasonMappings[seasonMappings.length - 1]; // Fallback

    // 4. Set the exact Kitsu ID and calculate the corrected Kitsu Episode
    mediaObject.currentKitsuId = `kitsu:${matchedMapping.kitsuId}`;
    mediaObject.kitsuEpisode = mediaObject.activeEpisode - matchedMapping.episodeOffset;
}
//#endregion

//#region Render Details
function renderMasterDetailView(mediaObject) {
    const viewContainer = document.getElementById('full-detail-view');
    if (!viewContainer) return;

    viewContainer.classList.remove('hidden');
    requestAnimationFrame(() => viewContainer.classList.remove('translate-y-full'));

    const playBtn = document.getElementById('add-library-btn');
    if (playBtn) {
        const label = getLibraryActionLabel();

        document.getElementById('add-library-label').textContent = label;

        playBtn.onclick = () => {
            if (!playBtn.disabled) handlePlayAction(mediaObject);
        };
    }

    const ui = {
        title: document.getElementById('media-title'),
        backdrop: document.getElementById('detail-backdrop'),
        poster: document.getElementById('detail-poster'),
        genre: document.getElementById('detail-genre'),
        runtime: document.getElementById('detail-runtime'),
        rating: document.getElementById('detail-rating'),
        ratingValue: document.getElementById('detail-rating-value'),
        ratingLogo: document.querySelector('#detail-rating [data-rating-logo]'),
        year: document.getElementById('detail-year'),
        tagline: document.getElementById('detail-tagline'),
        overview: document.getElementById('detail-overview'),
        cast: document.getElementById('detail-cast'),
    };

    const updateField = (element, value, prefix = '') => {
        if (!element) return;
        if (value) {
            element.textContent = prefix + value;
            element.classList.remove('hidden');
        } else {
            element.classList.add('hidden');
        }
    };

    // Fill Data Using the Helper
    updateField(ui.title, mediaObject.title);
    updateField(ui.runtime, mediaObject.runtime);
    updateField(ui.year, mediaObject.year);
    updateField(ui.genre, mediaObject.genre);
    updateField(ui.tagline, mediaObject.tagline);
    updateField(ui.overview, mediaObject.overview);
    updateField(ui.cast, mediaObject.cast, 'Cast: ');

    // Source based rating render
    const ratingText = mediaObject.rating == null ? '' : String(mediaObject.rating).trim();
    const isTmdbRating = Boolean(ratingText) && (
        mediaObject.ratingSource === 'tmdb'
        || (!mediaObject.ratingSource && (mediaObject.addonName === 'customTMDB' || !mediaObject.baseUrl))
    );

    if (ui.rating && ui.ratingValue) {
        ui.ratingValue.textContent = ratingText;
        ui.ratingLogo?.classList.toggle('hidden', !isTmdbRating);
        ui.rating.classList.toggle('hidden', !ratingText);
        ui.rating.classList.toggle('inline-flex', Boolean(ratingText));
    }

    // Handle Images normally
    if (ui.poster && mediaObject.poster) {
        ui.poster.src = mediaObject.poster;
    }

    if (ui.backdrop) {
        const desktopSrc = tmdbImageUrl(mediaObject.backdrop, 'original');
        const mobileSrc = tmdbImageUrl(mediaObject.mobileBackdrop || mediaObject.poster, 'w780');

        if (desktopSrc) ui.backdrop.dataset.desktopSrc = desktopSrc;
        else delete ui.backdrop.dataset.desktopSrc;

        if (mobileSrc) ui.backdrop.dataset.mobileSrc = mobileSrc;
        else delete ui.backdrop.dataset.mobileSrc;

        syncDetailBackdrop();
    }
}

export function renderSeason(mediaObject) {
    if (!mediaObject || !mediaObject.seasons || mediaObject.seasons.length === 0) return;

    const activeSeasonData = mediaObject.seasons.find(s => s.seasonNumber === mediaObject.activeSeason) || mediaObject.seasons[0];
    const listContainer = document.getElementById('episode-list-container');

    const cardTemplate = document.getElementById('episode-card-template').content.firstElementChild.cloneNode(true);
    cardTemplate.querySelector('[data-action="download"]')?.parentElement.remove();
    cardTemplate.querySelector('.picker-episode-menu')?.remove();

    const isCollection = Boolean(mediaObject.isCollection);
    const seasonSelect = setTmdbSeasonOptions(
        mediaObject.seasons.map(season => ({
            value: season.seasonNumber,
            label: season.name || `Season ${season.seasonNumber}`
        })),
        activeSeasonData.seasonNumber,
        { disabled: isCollection, hideChevron: isCollection }
    );

    if (seasonSelect) {
        seasonSelect.onchange = (e) => {
            const clickedSeasonNum = parseInt(e.target.value, 10);
            if (Number.isNaN(clickedSeasonNum) || clickedSeasonNum === mediaObject.activeSeason) return;

            mediaObject.activeSeason = clickedSeasonNum;
            const newSeason = mediaObject.seasons.find(s => s.seasonNumber === clickedSeasonNum);
            mediaObject.activeEpisode = newSeason?.episodes[0]?.episodeNumber || 1;
            mediaObject.activeEpisodeId = newSeason?.episodes[0]?.id;

            if (mediaObject.animeMappings) updateActiveKitsuMapping(mediaObject);

            renderSeason(mediaObject);
        };
    }

    const ACTIVE_EPISODE_CLASS = 'is-active-episode';

    listContainer.replaceChildren();

    activeSeasonData.episodes.forEach(ep => {
        const card = cardTemplate.cloneNode(true);
        const titleEl = card.querySelector('.picker-episode-title');
        const thumbEl = card.querySelector('.picker-episode-artwork img');
        const durationEl = card.querySelector('.picker-episode-size');
        const ratingEl = card.querySelector('.picker-episode-badge');

        titleEl.textContent = `${ep.episodeNumber}. ${ep.title || `Episode ${ep.episodeNumber}`}`;

        // Adjust for Collections using the template's built-in poster mode
        if (mediaObject.isCollection) {
            titleEl.textContent = `${ep.title}`;
            card.dataset.artwork = 'poster';
        }

        if (ep.thumbnail) {
            thumbEl.src = ep.thumbnail;
        } else {
            thumbEl.style.display = 'none';
        }

        ratingEl.textContent = ep?.rating ? `${ep.rating.toFixed(1)}/10` : ratingEl.classList.add('hidden');

        if (ep.duration) {
            const durationStr = String(ep.duration).toLowerCase();
            if (durationStr.includes('m') || durationStr.includes('h')) {
                durationEl.textContent = ep.duration;
            } else {
                durationEl.textContent = `${ep.duration}m`;
            }
            durationEl.classList.remove('hidden');
        }

        if (ep.episodeNumber === mediaObject.activeEpisode) {
            card.classList.add(ACTIVE_EPISODE_CLASS);
        }

        card.onclick = () => {
            mediaObject.activeEpisode = ep.episodeNumber;

            listContainer.querySelectorAll('.picker-episode-card').forEach(c => {
                c.classList.remove(ACTIVE_EPISODE_CLASS);
            });
            card.classList.add(ACTIVE_EPISODE_CLASS);

            // TMDB ONLY
            if (mediaObject.animeMappings) updateActiveKitsuMapping(mediaObject);

            // Custom only
            if (ep.id) mediaObject.activeEpisodeId = ep.id;

            // --- COLLECTION ---
            if (mediaObject.isCollection) {
                mediaObject.id = ep.id;
                mediaObject.title = ep.title;
                mediaObject.overview = ep.overview;
                mediaObject.poster = ep.thumbnail;

                mediaObject.cast = '';
                mediaObject.runtime = '';
                mediaObject.rating = '';
                mediaObject.ratingSource = '';
                mediaObject.year = '';
                mediaObject.genre = '';
                mediaObject.backdrop = '';
                mediaObject.mobileBackdrop = '';

                checkFullData(mediaObject);
            }
        };

        listContainer.appendChild(card);
    });
}

export function closeMovieDetail() {
    ++detailGeneration;
    loadAniListDetailRows(null, openMasterDetail);
    const viewContainer = document.getElementById('full-detail-view');
    viewContainer.classList.add('translate-y-full');
    document.body.style.overflow = '';

    viewContainer.addEventListener('transitionend', function hideAfterAnimate() {
        viewContainer.classList.add('hidden');
        viewContainer.removeEventListener('transitionend', hideAfterAnimate);

        // clear memory
        mediaStore.clear();
        closeDetailWatchlistMenu();

        document.getElementById('detail-poster').src = '';
        const backdropEl = document.getElementById('detail-backdrop');
        if (backdropEl) {
            delete backdropEl.dataset.desktopSrc;
            delete backdropEl.dataset.mobileSrc;
            backdropEl.removeAttribute('src');
        }

        document.getElementById('media-seasons')?.classList.add('hidden');
        setTmdbSeasonOptions([], '');
        document.getElementById('episode-list-container')?.replaceChildren();

    }, { once: true });
}

document.addEventListener('click', () => {
    const dropdownMenu = document.getElementById('season-dropdown-menu');
    const chevron = document.getElementById('season-dropdown-chevron');
    if (dropdownMenu && !dropdownMenu.classList.contains('hidden')) {
        dropdownMenu.classList.add('hidden');
        if (chevron) chevron.classList.remove('rotate-180');
    }
});
//#endregion

// In setTmdbSeasonOptions()
function setTmdbSeasonOptions(options, selectedValue = '', { disabled = false, hideChevron = false } = {}) {
    const seasonSelect = document.getElementById('tmdb-season-select');
    if (!seasonSelect) return null;

    seasonSelect.onchange = null;
    seasonSelect.querySelectorAll('option').forEach((opt) => opt.remove());

    for (const { value, label } of options) {
        const opt = document.createElement('option');
        opt.value = String(value);
        opt.textContent = label;
        opt.selected = String(value) === String(selectedValue);
        seasonSelect.appendChild(opt);
    }

    seasonSelect.value = String(selectedValue);
    seasonSelect.disabled = disabled;

    const chevron = seasonSelect.querySelector('.season-dropdown-icon');
    if (chevron) chevron.classList.toggle('hidden', hideChevron);

    return seasonSelect;
}

function closeDetailWatchlistMenu() {
    const menu = document.getElementById('detail-watchlist-menu');
    if (menu && !menu.classList.contains('hidden')) {
        menu.classList.add('hidden');
        document.getElementById('btn-add-watchlist')?.setAttribute('aria-expanded', 'false');
        document.getElementById('detail-watchlist-chevron')?.classList.remove('rotate-180');
    }
}

document.addEventListener('click', (e) => {
    const dropdown = document.getElementById('detail-watchlist-dropdown');
    if (dropdown && !dropdown.contains(e.target)) {
        closeDetailWatchlistMenu();
    }
});

document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
        closeDetailWatchlistMenu();
    }
});