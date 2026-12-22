import { MKVPlayer, probeStreamInfo } from '../engine/mkv_lib.js';
import { appState, smartFetch, showToast, showToastWithButton } from '../services/config.js';
import { getCurrentUserSettings } from '../user-data/user-settings.js';

import { upsertWatchProgress } from '../user-data/watch-history.js';
import { emitStremioPlayerEvent } from '../user-addons/stremio-events.js';

import { stopQueuePlayback } from './playlist.js';
import { openExternalPlayer, getSupportedExternalPlayers } from './external-players.js';

import {
    applySubtitleSizeToOverlay,
    getSubtitlePreset,
    getSubtitleSize,
    SUBTITLE_PRESETS,
} from '../utils/subs-presets.js';

import { selectFirstSource } from '../utils/auto-stream.js';
import { showStreamPicker, submitStreamSource } from '../user-addons/scraper-renderer.js';
import { loadAllAddonsParallel } from '../user-addons/scrapers.js';
import { loadAllSubtitleAddons, loadSubtitleCues } from '../user-addons/subtitle-addons.js';

const STORAGE_KEY = 'theama:subtitle-preset';

export let art = null;
let playbackGeneration = 0;
let queuePlayback = null;
let watchProgressInterval = null;
let saveActiveProgress = null;
let activeObjectUrl = null;
let progressSave = Promise.resolve();

const EXTERNAL_PLAYER_ICON = `
<svg style="width:22px;height:22px;margin-top:2px;" fill="none" stroke="currentColor" viewBox="0 0 24 24">
    <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
</svg>`;

// OPFS files can have an empty file.type, so read the container from the bytes
async function getLocalContainer(file) {
    const name = file.name.toLowerCase();
    try {
        const head = new Uint8Array(await file.slice(0, 12).arrayBuffer());
        // EBML magic: Matroska / WebM
        if (head[0] === 0x1A && head[1] === 0x45 && head[2] === 0xDF && head[3] === 0xA3) {
            return name.endsWith('.webm') ? 'webm' : 'mkv';
        }
        // 'ftyp' at offset 4: MP4 / MOV
        if (head[4] === 0x66 && head[5] === 0x74 && head[6] === 0x79 && head[7] === 0x70) return 'mp4';
    } catch { }
    return name.endsWith('.mkv') ? 'mkv' : null;
}

const langMap = {
    'und': 'Unknown',

    // Common ISO 639-1 (2-letter) fallbacks
    'en': 'English', 'es': 'Spanish', 'fr': 'French', 'de': 'German',
    'it': 'Italian', 'ja': 'Japanese', 'ko': 'Korean', 'zh': 'Chinese',
    'ru': 'Russian', 'pt': 'Portuguese', 'ar': 'Arabic', 'hi': 'Hindi',

    // Complete ISO 639-2 (3-letter) MKV Standard
    'aar': 'Afar', 'abk': 'Abkhazian', 'afr': 'Afrikaans', 'aka': 'Akan',
    'alb': 'Albanian', 'sqi': 'Albanian', 'amh': 'Amharic', 'ara': 'Arabic',
    'arg': 'Aragonese', 'arm': 'Armenian', 'hye': 'Armenian', 'asm': 'Assamese',
    'ava': 'Avaric', 'ave': 'Avestan', 'aym': 'Aymara', 'aze': 'Azerbaijani',
    'bak': 'Bashkir', 'bam': 'Bambara', 'baq': 'Basque', 'eus': 'Basque',
    'bel': 'Belarusian', 'ben': 'Bengali', 'bih': 'Bihari', 'bis': 'Bislama',
    'bos': 'Bosnian', 'bre': 'Breton', 'bul': 'Bulgarian', 'bur': 'Burmese',
    'mya': 'Burmese', 'cat': 'Catalan', 'cha': 'Chamorro', 'che': 'Chechen',
    'nya': 'Chichewa', 'chi': 'Chinese', 'zho': 'Chinese', 'chv': 'Chuvash',
    'cor': 'Cornish', 'cos': 'Corsican', 'cre': 'Cree', 'hrv': 'Croatian',
    'cze': 'Czech', 'ces': 'Czech', 'dan': 'Danish', 'div': 'Divehi',
    'dut': 'Dutch', 'nld': 'Dutch', 'dzo': 'Dzongkha', 'eng': 'English',
    'epo': 'Esperanto', 'est': 'Estonian', 'ewe': 'Ewe', 'fao': 'Faroese',
    'fij': 'Fijian', 'fin': 'Finnish', 'fre': 'French', 'fra': 'French',
    'ful': 'Fulah', 'gla': 'Gaelic', 'glg': 'Galician', 'lug': 'Ganda',
    'geo': 'Georgian', 'kat': 'Georgian', 'ger': 'German', 'deu': 'German',
    'gre': 'Greek', 'ell': 'Greek', 'grn': 'Guarani', 'guj': 'Gujarati',
    'hat': 'Haitian', 'hau': 'Hausa', 'heb': 'Hebrew', 'her': 'Herero',
    'hin': 'Hindi', 'hmo': 'Hiri Motu', 'hun': 'Hungarian', 'ice': 'Icelandic',
    'isl': 'Icelandic', 'ido': 'Ido', 'ibo': 'Igbo', 'ind': 'Indonesian',
    'ina': 'Interlingua', 'ile': 'Interlingue', 'iku': 'Inuktitut',
    'ipk': 'Inupiaq', 'gle': 'Irish', 'ita': 'Italian', 'jpn': 'Japanese',
    'jav': 'Javanese', 'kal': 'Kalaallisut', 'kan': 'Kannada', 'kau': 'Kanuri',
    'kas': 'Kashmiri', 'kaz': 'Kazakh', 'khm': 'Khmer', 'kik': 'Kikuyu',
    'kin': 'Kinyarwanda', 'kir': 'Kyrgyz', 'kom': 'Komi', 'kon': 'Kongo',
    'kor': 'Korean', 'kua': 'Kuanyama', 'kur': 'Kurdish', 'lao': 'Lao',
    'lat': 'Latin', 'lav': 'Latvian', 'lim': 'Limburgan', 'lin': 'Lingala',
    'lit': 'Lithuanian', 'lub': 'Luba-Katanga', 'ltz': 'Luxembourgish',
    'mac': 'Macedonian', 'mkd': 'Macedonian', 'mlg': 'Malagasy', 'may': 'Malay',
    'msa': 'Malay', 'mal': 'Malayalam', 'mlt': 'Maltese', 'glv': 'Manx',
    'mao': 'Maori', 'mri': 'Maori', 'mar': 'Marathi', 'mah': 'Marshallese',
    'mon': 'Mongolian', 'nau': 'Nauru', 'nav': 'Navajo', 'nde': 'North Ndebele',
    'nbl': 'South Ndebele', 'ndo': 'Ndonga', 'nep': 'Nepali', 'sme': 'Northern Sami',
    'nor': 'Norwegian', 'nob': 'Norwegian Bokmål', 'nno': 'Norwegian Nynorsk',
    'oci': 'Occitan', 'oji': 'Ojibwa', 'ori': 'Odia', 'orm': 'Oromo',
    'oss': 'Ossetian', 'pli': 'Pali', 'per': 'Persian', 'fas': 'Persian',
    'pol': 'Polish', 'por': 'Portuguese', 'pan': 'Punjabi', 'que': 'Quechua',
    'rum': 'Romanian', 'ron': 'Romanian', 'roh': 'Romansh', 'run': 'Rundi',
    'rus': 'Russian', 'sag': 'Sango', 'san': 'Sanskrit', 'srd': 'Sardinian',
    'srp': 'Serbian', 'sna': 'Shona', 'iii': 'Sichuan Yi', 'snd': 'Sindhi',
    'sin': 'Sinhala', 'slo': 'Slovak', 'slk': 'Slovak', 'slv': 'Slovenian',
    'som': 'Somali', 'sot': 'Southern Sotho', 'spa': 'Spanish', 'sun': 'Sundanese',
    'swa': 'Swahili', 'ssw': 'Swati', 'swe': 'Swedish', 'tgl': 'Tagalog',
    'tah': 'Tahitian', 'tgk': 'Tajik', 'tam': 'Tamil', 'tat': 'Tatar',
    'tel': 'Telugu', 'tha': 'Thai', 'tib': 'Tibetan', 'bod': 'Tibetan',
    'tir': 'Tigrinya', 'ton': 'Tonga', 'tsn': 'Tswana', 'tso': 'Tsonga',
    'tuk': 'Turkmen', 'tur': 'Turkish', 'twi': 'Twi', 'uig': 'Uighur',
    'ukr': 'Ukrainian', 'urd': 'Urdu', 'uzb': 'Uzbek', 'ven': 'Venda',
    'vie': 'Vietnamese', 'vol': 'Volapük', 'wln': 'Walloon', 'wel': 'Welsh',
    'cym': 'Welsh', 'fry': 'Western Frisian', 'wol': 'Wolof', 'xho': 'Xhosa',
    'yid': 'Yiddish', 'yor': 'Yoruba', 'zha': 'Zhuang', 'zul': 'Zulu'
};
const AUDIO_ICON = `
<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon>
    <path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path>
    <path d="M19.07 4.93a10 10 0 0 1 0 14.14"></path>
</svg>`;
const SUBTITLES_ICON = `
<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <path style="fill:#000" d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path>
    <line x1="7" y1="8.5" x2="17" y2="8.5"></line>
    <line x1="7" y1="12.5" x2="13" y2="12.5"></line>
</svg>`;

//#region Player
export async function startPlayer(url, name, localFileObject = null, media = null, playback = null) {
    stopPlayback({ notify: !playback });
    if (playback && !playback.isCurrent()) return;
    queuePlayback = playback;

    media = media ? { ...media, completionCounted: false } : null;
    const generation = playbackGeneration;
    const isCurrentPlayback = () => generation === playbackGeneration && (!playback || playback.isCurrent());

    if (url && url.startsWith('blob:')) {
        activeObjectUrl = url;
    }

    const defaultPlayer = getCurrentUserSettings().user_preferences.defaultPlayer || 'Internal';
    if (defaultPlayer !== 'Internal') {
        openExternalPlayer(url, name, localFileObject, defaultPlayer);
        playback?.onStatus('playing');
        return;
    }

    const wrapper = document.getElementById('player-wrapper');
    if (wrapper) wrapper.classList.remove('hidden');
    document.getElementById('full-detail-view')?.classList.add('hidden', 'translate-y-full');


    //======================
    // CONTAINER DETECTION
    //======================

    let container = localFileObject?.type || null;
    if (!container && localFileObject) container = await getLocalContainer(localFileObject);

    if (!isCurrentPlayback()) return;

    // Resolve TorBox requestdl links to the direct CDN URL via the proxy
    if (!localFileObject) {
        try {
            const response = await smartFetch(url, { proxyMode: 'resolve' });
            const result = await response.json();
            if (!isCurrentPlayback()) return;

            if (response.ok && result.success && typeof result.data === 'string') {
                url = result.data;
            }
        } catch (_) {
            console.warn('Could not resolve the TorBox link through the proxy.');
        }
    }

    if (media && !media.fileName && !media.filename && url && !url.startsWith('blob:')) {
        try {
            const lastSegment = decodeURIComponent(new URL(url).pathname.split('/').pop() || '');
            if (/\.(mkv|mp4|avi|webm|mov)$/i.test(lastSegment)) {
                media.fileName = lastSegment;
            }
        } catch { }
    }

    // Fetch container and size
    const videoInfo = await probeStreamInfo(url);

    // Detect the final URL for remote streams, including addon playback URLs.
    if (!container) {
        container = videoInfo.container;
    }

    const isMkv = ['mkv', 'video/matroska', 'matroska', 'video/x-matroska'].includes(container);
    const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

    const videoType = isMkv ? 'wasm_mkv' : 'auto';
    if (!isCurrentPlayback()) return;

    // External Players
    const isLocalBlob = Boolean(url?.startsWith('blob:'));
    const externalPlayers = isLocalBlob ? [] : getSupportedExternalPlayers();
    const canOpenExternal = isLocalBlob || externalPlayers.length > 0;

    const openCurrentInExternalPlayer = (selectedPlayer) => {
        if (!art || generation !== playbackGeneration) return;
        art.pause();
        const player = typeof selectedPlayer === 'string' ? selectedPlayer : undefined;
        openExternalPlayer(url, name, localFileObject, player);
    };

    // This app handles playback errors itself. Artplayer's retry would start
    // another MKV load after the current player has been torn down.
    Artplayer.RECONNECT_TIME_MAX = 0;

    art = new Artplayer({
        container: '.artplayer-app',
        url: url,
        title: name,
        type: videoType,
        autoSize: false,
        autoplay: true,
        playsInline: true,
        fullscreen: true,
        fullscreenWeb: false,
        setting: true,
        lock: true,
        fastForward: true,
        theme: '#3b82f6',
        pip: !isIOS,
        autoPlayback: false,
        miniProgressBar: false,
        screenshot: false,
        subtitles: false,
        subtitleOffset: false,
        playbackRate: false,

        controls: [
            ...(playback ? [
                {
                    position: 'left',
                    index: 5,
                    html: '<svg style="width:24px;height:24px;" fill="currentColor" viewBox="0 0 24 24"><path d="M6 6h2v12H6zm3.5 6l8.5 6V6z"/></svg>',
                    tooltip: 'Previous',
                    click: function () {
                        if (isCurrentPlayback()) playback.onPrevious();
                    },
                },
                {
                    position: 'left',
                    index: 15,
                    html: '<svg style="width:24px;height:24px;" fill="currentColor" viewBox="0 0 24 24"><path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z"/></svg>',
                    tooltip: 'Next in Queue',
                    click: function () {
                        if (isCurrentPlayback()) playback.onNext();
                    },
                },
            ] : [])
        ],

        customType: {
            wasm_mkv: async function (videoElement, artUrl, artInstance) {
                console.log("MKV Detected! Booting WebAssembly Engine...");
                artInstance.notice.show = "Booting Engine...";
                const player = new MKVPlayer(videoElement);
                artInstance.mkvEngine = player;
                artInstance.mkvLoading = true;
                const isCurrent = () => art === artInstance && generation === playbackGeneration;

                try {
                    if (!isCurrent()) return;

                    await player.load(artUrl);

                    // 🛑 RACE CONDITION CATCH: Check again after heavy memory load
                    if (!isCurrent()) return;

                    artInstance.notice.show = "Engine Ready!";

                    const playWhenReady = () => {
                        if (isCurrent()) artInstance.play();
                    };
                    if (videoElement.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) playWhenReady();
                    else videoElement.addEventListener('loadeddata', playWhenReady, { once: true });
                } catch (error) {
                    if (isCurrent()) {
                        console.error("Engine Crash:", error);
                        handlePlaybackFailure("Engine failed to decode this MKV.", media);
                    }
                } finally {
                    artInstance.mkvLoading = false;
                    if (!isCurrent()) {
                        try { await player.destroy(); }
                        catch (error) { console.warn("Engine cleanup failed:", error); }
                        artInstance.mkvEngine = null;
                    }
                }
            }
        },
    });


    const playerArt = art;
    const video = playerArt.video;

    const subsPreset = getSubtitlePreset();
    mountSubtitleOverlay(playerArt, subsPreset);

    // ======================
    // RESTORE POSITION 
    //=======================

    const resumeTime = media?.progressInSeconds ?? 0;
    let resumePending = Number.isFinite(resumeTime) && resumeTime > 0;

    const removeResumeListeners = () => {
        video.removeEventListener('loadedmetadata', restorePosition);
        video.removeEventListener('loadeddata', restorePosition);
    };

    // Skip to a timestamp
    const restorePosition = () => {
        if (!resumePending || art !== playerArt || generation !== playbackGeneration
            || video.readyState < 1 || !Number.isFinite(video.duration) || video.duration <= 0) return;
        try {
            // Native seeking also tells the MKV remuxer to load the matching clusters.
            video.currentTime = Math.min(resumeTime, video.duration);
            resumePending = false;
            removeResumeListeners();
        } catch (error) {
            console.warn('Could not restore playback position:', error);
        }
    };

    if (resumePending) {
        video.addEventListener('loadedmetadata', restorePosition);
        video.addEventListener('loadeddata', restorePosition);
        restorePosition();
    }

    // ======================
    // UPLOAD POSITION 
    //=======================

    const progressUserId = appState.currentUser?.id;
    let lastSavedSample = null;

    const saveProgress = () => {
        const userId = appState.currentUser?.id;
        if (!media || !userId || userId !== progressUserId || resumePending) return;
        if (!Number.isFinite(video.currentTime) || !Number.isFinite(video.duration)
            || video.currentTime < 0 || video.duration < 1) return;

        const duration = Math.floor(video.duration);
        const position = Math.min(Math.floor(video.currentTime), duration);
        // Each sample gets its own upsert; serialize writes so episode counts stay ordered.
        progressSave = progressSave.then(async () => {
            if (lastSavedSample?.userId === userId && lastSavedSample.position === position
                && lastSavedSample.duration === duration) return;

            const result = await upsertWatchProgress(position, duration, media);

            if (result) lastSavedSample = { userId, position, duration };
        }).catch(error => {
            console.warn('Could not save watch progress:', error);
        });
    };
    saveActiveProgress = saveProgress;

    const progressInterval = media ? setInterval(() => {
        if (art === playerArt && generation === playbackGeneration && !video.paused && !video.ended) saveProgress();
    }, 60_000) : null;
    watchProgressInterval = progressInterval;
    const saveCurrentProgress = () => {
        if (art === playerArt && generation === playbackGeneration) saveProgress();
    };
    const onVisibilityChange = () => {
        if (document.visibilityState === 'hidden') saveCurrentProgress();
    };
    if (media) document.addEventListener('visibilitychange', onVisibilityChange);

    const closePlayerButton = document.getElementById('close-player-btn');


    // ======================
    // PLAYER AND ADDON EVENTS
    // ======================
    let stopEventSent = false;

    const isActiveInstance = () =>
        art === playerArt && generation === playbackGeneration;

    const sendPlayerEvent = (action) => {
        if (!media || resumePending) return;
        if (!Number.isFinite(video.currentTime) || !Number.isFinite(video.duration) || video.duration < 1) return;
        emitStremioPlayerEvent(media, action, video.currentTime, video.duration);
    };

    const sendStopEventOnce = () => {
        if (stopEventSent) return;
        stopEventSent = true;
        sendPlayerEvent('stop');
    };

    const syncPlayerButtons = () => {
        if (art !== playerArt || generation !== playbackGeneration) return;
        closePlayerButton?.classList.toggle('hidden', !playerArt.controls.show);
    };
    playerArt.on('control', syncPlayerButtons);
    syncPlayerButtons();

    playerArt.on('video:playing', () => {
        if (art === playerArt && isCurrentPlayback()) playback?.onStatus('playing');
        initTracksAndSubtitles();
        sendPlayerEvent('start');
    });

    playerArt.on('video:pause', () => {
        if (!isActiveInstance()) return;

        saveProgress();
        if (!video.ended && !stopEventSent) {
            sendPlayerEvent('pause');
        }
    });

    const onVideoSeeked = () => {
        if (!isActiveInstance()) return;
        if (video.paused && !video.ended && !stopEventSent) {
            sendPlayerEvent('pause');
        }
    };
    video.addEventListener('seeked', onVideoSeeked);

    playerArt.on('video:ended', () => {
        if (!isActiveInstance()) return;

        saveProgress();
        sendStopEventOnce();
        if (isCurrentPlayback()) playback?.onEnded();
    });

    playerArt.on('destroy', () => {
        sendStopEventOnce();
        removeResumeListeners();
        clearInterval(progressInterval);
        video.removeEventListener('seeked', onVideoSeeked);
        document.removeEventListener('visibilitychange', onVisibilityChange);
        if (saveActiveProgress === saveProgress) saveActiveProgress = null;
    });

    playerArt.on('video:error', () => {
        if (art !== playerArt || generation !== playbackGeneration) return;
        console.log("❌ Player Error Detected!");
        handlePlaybackFailure("Addon returned dead link.", media);
    });

    // 1. HIDE THE NATIVE GEAR ICON IMMEDIATELY ON BOOT
    playerArt.on('ready', () => {
        syncPlayerButtons();

        const demoClick = async () => {
            const duration = Number.isFinite(media?.duration) && media.duration > 0
                ? media.duration : 140;
            await catchDemoVideo(media, duration);
        }

        // Detect demo videos and show a re-add option
        if (!isMkv && playerArt.duration < 150) {
            showToastWithButton("Demo video detected.", "Re-add source?", demoClick);
        }

        // Target the actual gear button on the bottom control bar
        const gearBtn = playerArt.template.$bottom.querySelector('.art-control-setting');
        if (gearBtn) gearBtn.style.display = canOpenExternal ? '' : 'none';

        if (canOpenExternal) {
            if (externalPlayers.length > 1) {
                playerArt.setting.add({
                    name: 'external-player',
                    html: 'Open Externally',
                    icon: EXTERNAL_PLAYER_ICON,
                    tooltip: '',
                    selector: externalPlayers.map((player) => ({
                        html: player.label,
                        playerValue: player.value,
                    })),
                    onSelect(item) {
                        playerArt.setting.show = false;
                        openCurrentInExternalPlayer(item.playerValue);
                        return ''; // Keep tooltip empty since this is a one-off action
                    },
                });
            } else {
                playerArt.setting.add({
                    name: 'external-player',
                    html: isLocalBlob ? 'Share Local Video' : `Open in ${externalPlayers[0].label}`,
                    icon: EXTERNAL_PLAYER_ICON,
                    onClick() {
                        playerArt.setting.show = false;
                        openCurrentInExternalPlayer(externalPlayers[0]?.value);
                    },
                });
            }
        }
    });

    // 2. THE SCOUT
    let tracksInitialized = false;

    const initTracksAndSubtitles = async () => {
        if (tracksInitialized || art !== playerArt || generation !== playbackGeneration) return;
        tracksInitialized = true;

        const gearBtn = playerArt.template.$bottom.querySelector('.art-control-setting');
        const player = isMkv ? playerArt.mkvEngine : null;
        const audioTracks = player ? player.getAudioTracks() : [];
        const embeddedSubTracks = player ? player.getSubtitleTracks() : [];

        if (art !== playerArt || generation !== playbackGeneration) return;

        // Fetch external addon subtitles in parallel
        const subtitleFormat = {
            id: media.id,
            imdbId: media.imdbId,
            mediaType: media.mediaType,
            episodeNumber: media.episodeNumber,
            watchEpisodeNumber: media.watchEpisodeNumber,
            seasonNumber: media.seasonNumber,
            videoHash: videoInfo?.videoHash,
            videoSize: videoInfo?.size,
            fileName: videoInfo?.fileName || media.fileName,
        };

        const addonSubTracks = media ? await loadAllSubtitleAddons(subtitleFormat) : [];
        const externalSubTracks = [...addonSubTracks];

        if (art !== playerArt || generation !== playbackGeneration) return;

        const hasAudioMenu = audioTracks && audioTracks.length > 1;
        const hasSubMenu = (embeddedSubTracks && embeddedSubTracks.length > 0) || externalSubTracks.length > 0;

        if (!hasAudioMenu && !hasSubMenu) {
            if (gearBtn && !canOpenExternal) gearBtn.style.display = 'none';
            return;
        }

        if (gearBtn) gearBtn.style.display = '';

        // --- AUDIO TRACKS ---
        if (hasAudioMenu) {
            const trackOptions = audioTracks.map((t, index) => {

                let langName = langMap[t.language] || (index === 0 ? 'Primary' : `Track ${t.track_number}`);
                const codecName = t.codec_id ? ` (${t.codec_id})` : '';
                return { html: `${langName}${codecName}`, trackNumber: t.track_number, default: index === 0 };
            });

            playerArt.setting.add({
                html: 'Audio Track',
                icon: AUDIO_ICON,
                tooltip: trackOptions[0].html,
                selector: trackOptions,
                onSelect: async function (item) {
                    if (art !== playerArt || generation !== playbackGeneration) return item.html;

                    playerArt.notice.show = `Swapping audio...`;
                    const savedTime = playerArt.currentTime;
                    const wasPlaying = playerArt.playing;

                    player.setAudioTrack(item.trackNumber);

                    const restoreVideo = () => {

                        if (art === playerArt && generation === playbackGeneration) {
                            playerArt.currentTime = savedTime;
                            if (wasPlaying) playerArt.play();
                        }
                        playerArt.video.removeEventListener('loadeddata', restoreVideo);
                    };
                    playerArt.video.addEventListener('loadeddata', restoreVideo);

                    return item.html;
                }
            });
        }

        // --- SUBTITLE TRACKS ---
        if (hasSubMenu) {
            const subSyncCache = new Map(); // url -> { offset: number, locked: boolean }
            let activeAddonUrl = null;
            let lastSyncCheckMs = 0;

            const formatOffset = (val) => {
                const clean = Math.abs(val) < 0.005 ? 0 : Number(val.toFixed(2));
                const formatted = clean.toFixed(clean % 1 === 0 ? 1 : 2).replace(/\.(\d)0$/, '.$1');
                return `${clean > 0 ? '+' : ''}${formatted}s`;
            };

            const renderOffsetControlsHtml = () => {
                const disabledClass = !activeAddonUrl || !playerArt.useExternalSubtitles ? ' is-disabled' : '';
                const label = formatOffset(playerArt.externalSubtitleOffset || 0);
                return `
                    <div class="theama-sub-offset-controls${disabledClass}">
                        <button type="button" class="theama-sub-offset-btn" data-step="-0.25" aria-label="Earlier 0.25s">−</button>
                        <span class="theama-sub-offset-val" title="Tap to reset to 0.0s">${label}</span>
                        <button type="button" class="theama-sub-offset-btn" data-step="0.25" aria-label="Later 0.25s">+</button>
                    </div>
                `;
            };

            const syncOffsetDisplay = () => {
                const controls = playerArt.template.$setting?.querySelector('.theama-sub-offset-controls');
                if (!controls?.parentElement) return;
                controls.parentElement.innerHTML = renderOffsetControlsHtml();
            };

            const applyManualOffset = (nextOffset, noticePrefix = 'Subtitle Delay') => {
                if (!activeAddonUrl || !playerArt.useExternalSubtitles) {
                    playerArt.notice.show = 'Select an external subtitle track first';
                    return;
                }
                const clamped = Math.max(-60, Math.min(60, Math.round(nextOffset * 100) / 100));
                playerArt.externalSubtitleOffset = clamped;
                subSyncCache.set(activeAddonUrl, { offset: clamped, locked: true });
                syncOffsetDisplay();
                playerArt.renderSubtitleOverlay?.();
                playerArt.notice.show = `${noticePrefix}: ${formatOffset(clamped)}`;
            };

            const syncActiveAddonTrack = () => {
                if (!activeAddonUrl || !playerArt.useExternalSubtitles || !player?.getReferenceSubtitleCues) {
                    return;
                }

                const cached = subSyncCache.get(activeAddonUrl);
                if (cached?.locked) return;

                const { cues: refCues } = player.getReferenceSubtitleCues();
                if (!refCues.length) return;

                const { offset, confident } = solveSubtitleOffset(refCues, playerArt.externalSubtitleCues);
                const shouldLock = confident && refCues.length >= 12;

                subSyncCache.set(activeAddonUrl, { offset, locked: shouldLock });
                if (playerArt.externalSubtitleOffset !== offset) {
                    playerArt.externalSubtitleOffset = offset;
                    syncOffsetDisplay();
                    playerArt.renderSubtitleOverlay?.();
                }
            };

            const onSyncTimeUpdate = () => {
                if (!activeAddonUrl || subSyncCache.get(activeAddonUrl)?.locked) return;
                const now = performance.now();
                if (now - lastSyncCheckMs < 2000) return;
                lastSyncCheckMs = now;
                syncActiveAddonTrack();
            };

            const onSettingClick = (e) => {
                const stepBtn = e.target.closest('.theama-sub-offset-btn');
                if (stepBtn) {
                    e.stopPropagation();
                    const step = Number(stepBtn.dataset.step) || 0;
                    applyManualOffset((playerArt.externalSubtitleOffset || 0) + step);
                    return;
                }

                const resetVal = e.target.closest('.theama-sub-offset-val');
                if (resetVal) {
                    e.stopPropagation();
                    applyManualOffset(0, 'Subtitle Delay Reset');
                }
            };

            video.addEventListener('timeupdate', onSyncTimeUpdate);
            playerArt.on('destroy', () => {
                video.removeEventListener('timeupdate', onSyncTimeUpdate);
            });

            const subOptions = [{ html: 'Off', source: 'off', default: embeddedSubTracks.length === 0 }];

            // 1. Embedded MKV tracks (if any)
            embeddedSubTracks.forEach((t, index) => {
                const langCode = String(t.language || '').toLowerCase().split('-')[0];
                const langName = langMap[langCode] || `Subtitle ${t.track_number}`;

                const cleanDesc = String(t.name || '')
                    .replace(/\s*[\[(]0x[0-9a-f]+[\])]/gi, '')
                    .trim();

                const isRedundant = !cleanDesc
                    || cleanDesc.toLowerCase() === langName.toLowerCase()
                    || cleanDesc.toLowerCase() === langCode;

                subOptions.push({
                    html: isRedundant ? langName : `${langName} - ${cleanDesc}`,
                    source: 'embedded',
                    trackNumber: t.track_number,
                    default: index === 0
                });
            });

            // 2. External Stremio addon tracks
            externalSubTracks.forEach((sub) => {
                subOptions.push({
                    html: sub.label,
                    source: 'addon',
                    url: sub.url,
                    default: false
                });
            });

            const defaultSub = subOptions.find(opt => opt.default) || subOptions[0];

            playerArt.setting.add({
                html: 'Subtitles',
                icon: SUBTITLES_ICON,
                tooltip: defaultSub.html,
                selector: subOptions,
                onSelect: async function (item) {
                    if (art !== playerArt || generation !== playbackGeneration) return item.html;
                    syncOffsetDisplay();

                    if (item.source === 'off') {
                        activeAddonUrl = null;
                        playerArt.useExternalSubtitles = false;
                        playerArt.externalSubtitleCues = [];
                        playerArt.externalSubtitleOffset = 0;
                        syncOffsetDisplay();
                        player?.setSubtitleTrack(-1);
                        playerArt.notice.show = 'Subtitles: Off';
                        return item.html;
                    }

                    if (item.source === 'embedded') {
                        activeAddonUrl = null;
                        playerArt.useExternalSubtitles = false;
                        playerArt.externalSubtitleCues = [];
                        playerArt.externalSubtitleOffset = 0;
                        syncOffsetDisplay();
                        player?.setSubtitleTrack(item.trackNumber);
                        playerArt.notice.show = `Subtitles: ${item.html}`;
                        return item.html;
                    }

                    if (item.source === 'addon') {
                        playerArt.notice.show = 'Loading subtitles...';
                        try {
                            const cues = await loadSubtitleCues(item.url);
                            if (art !== playerArt || generation !== playbackGeneration) return item.html;

                            activeAddonUrl = item.url;
                            player?.setSubtitleTrack(-1);
                            playerArt.externalSubtitleCues = cues;
                            playerArt.externalSubtitleOffset = subSyncCache.get(item.url)?.offset || 0;
                            playerArt.useExternalSubtitles = true;

                            lastSyncCheckMs = performance.now();
                            syncActiveAddonTrack();
                            syncOffsetDisplay();
                            playerArt.renderSubtitleOverlay?.();

                            const appliedOffset = playerArt.externalSubtitleOffset;
                            const offsetLabel = appliedOffset
                                ? ` (${appliedOffset > 0 ? '+' : ''}${appliedOffset}s)`
                                : '';
                            playerArt.notice.show = `Subtitles: ${item.html}${offsetLabel}`;
                        } catch (err) {
                            console.warn('Failed to load addon subtitle:', err);
                            playerArt.notice.show = 'Failed to load subtitles';
                        }
                        return item.html;
                    }

                    return item.html;
                }
            });

            playerArt.setting.add({
                name: 'subtitle-offset',
                html: 'Subtitle Delay',
                tooltip: renderOffsetControlsHtml(),
                onClick(item, $dom, event) {
                    const target = event?.target || window.event?.target;
                    const stepBtn = target?.closest?.('.theama-sub-offset-btn');
                    if (stepBtn) {
                        const step = Number(stepBtn.dataset.step) || 0;
                        applyManualOffset((playerArt.externalSubtitleOffset || 0) + step);
                    } else if (target?.closest?.('.theama-sub-offset-val')) {
                        applyManualOffset(0, 'Subtitle Delay Reset');
                    }
                    return renderOffsetControlsHtml();
                }
            });

            syncOffsetDisplay();

            playerArt.setting.add({
                html: 'Subtitle Style',
                tooltip: subsPreset?.name || 'Default',
                selector: SUBTITLE_PRESETS.map((preset) => ({
                    html: preset.name,
                    default: preset.name === subsPreset?.name,
                    preset
                })),
                onSelect(item) {
                    saveAndBroadcastPreset(item.preset);
                    return item.html;
                }
            });
        }
    }
    document.getElementById('app-main')?.scrollTo({ top: 0, behavior: 'smooth' });
}

export function stopPlayback({ notify = true } = {}) {
    if (notify) stopQueuePlayback({ stopPlayer: false });
    const saveProgress = saveActiveProgress;
    saveActiveProgress = null;
    saveProgress?.();
    clearInterval(watchProgressInterval);
    watchProgressInterval = null;
    const generation = ++playbackGeneration;
    const instance = art;
    queuePlayback = null;
    art = null;

    revokeActiveObjectUrl();

    if (instance) {
        // A load that is still in progress destroys itself when it settles.
        if (instance.mkvEngine && !instance.mkvLoading) {
            try {
                Promise.resolve(instance.mkvEngine.destroy()).catch(error => {
                    console.warn("Engine cleanup failed:", error);
                });
            } catch (error) {
                console.warn("Engine cleanup failed:", error);
            }
            instance.mkvEngine = null;
        }
        try { instance.destroy(true); }
        catch (error) { console.warn("Player cleanup failed:", error); }
    }

    const wrapper = document.getElementById('player-wrapper');
    if (wrapper) wrapper.classList.add('hidden');
    const list = document.getElementById('file-list');
    if (list) list.style.opacity = '1';
    return generation;
}

function handlePlaybackFailure(reason, media) {
    if (!art) return;
    const failedPlayback = queuePlayback;
    stopPlayback({ notify: false });

    if (failedPlayback) failedPlayback.onStatus('failed', reason);
    else showToast(`Playback Failed: ${reason}`, 'error');

    const demoClick = async () => {
        const duration = Number.isFinite(media?.duration) && media.duration > 0
            ? media.duration : 140;
        await catchDemoVideo(media, duration);
    }
    showToastWithButton("Demo video detected.", "Re-add source?", demoClick);
}

function revokeActiveObjectUrl() {
    if (activeObjectUrl) {
        URL.revokeObjectURL(activeObjectUrl);
        activeObjectUrl = null;
    }
}
//#endregion

//#region Subtitles
function mountSubtitleOverlay(playerArt, initialPreset) {
    const player = playerArt.template.$player;
    const overlay = document.createElement('div');
    overlay.className = 'theama-subtitle-overlay';
    overlay.setAttribute('aria-hidden', 'true');
    overlay.hidden = true;
    player.append(overlay);

    applySubtitleSizeToOverlay(overlay, getSubtitleSize());

    let previousText = '';

    const applyPreset = (preset) => {
        if (!preset || !overlay) return;

        overlay.style.setProperty('--theama-subtitle-color', preset.textColor || '#f5f5f5');
        overlay.style.setProperty(
            '--theama-subtitle-background',
            preset.backgroundColor || 'transparent'
        );

        if (preset.outlineColor && preset.outlineWidth) {
            overlay.style.setProperty(
                '--theama-subtitle-outline',
                `${preset.outlineWidth} ${preset.outlineColor}`
            );
            overlay.style.setProperty('--theama-subtitle-paint-order', 'stroke fill');
        } else {
            overlay.style.setProperty('--theama-subtitle-outline', '0px transparent');
            overlay.style.setProperty('--theama-subtitle-paint-order', 'normal');
        }

        overlay.style.setProperty('--theama-subtitle-shadow', preset.textShadow || 'none');
    };

    const getExternalCues = () => {
        const cues = playerArt.externalSubtitleCues;
        if (!Array.isArray(cues) || cues.length === 0) return [];
        const now = playerArt.video.currentTime - (playerArt.externalSubtitleOffset || 0);
        return cues
            .filter(c => now >= c.start && now <= c.end)
            .flatMap(c => c.lines);
    };

    const render = () => {
        const rawCues = playerArt.useExternalSubtitles
            ? getExternalCues()
            : (playerArt.mkvEngine?.getActiveSubtitleCues?.() || []);

        const text = rawCues
            .map((cue) => String(cue).replace(/<[^>]*>/g, '').trim())
            .filter(Boolean);
        const nextText = text.join('\n\u0000');

        if (nextText === previousText) return;
        previousText = nextText;
        overlay.hidden = text.length === 0;
        overlay.replaceChildren(...text.map((cue) => {
            const line = document.createElement('span');
            line.className = 'theama-subtitle-line';
            line.textContent = cue;
            return line;
        }));
    };

    playerArt.renderSubtitleOverlay = render;

    const onPresetChange = (event) => applyPreset(event.detail);
    const onSizeChange = (event) => applySubtitleSizeToOverlay(overlay, event.detail);
    const cleanup = () => {
        playerArt.video.removeEventListener('timeupdate', render);
        playerArt.video.removeEventListener('seeked', render);
        playerArt.video.removeEventListener('ended', render);
        playerArt.video.removeEventListener('emptied', render);
        window.removeEventListener('theama:subtitle-preset-change', onPresetChange);
        window.removeEventListener('theama:subtitle-size-change', onSizeChange);
        overlay.remove();
    };

    applyPreset(initialPreset);
    playerArt.video.addEventListener('timeupdate', render);
    playerArt.video.addEventListener('seeked', render);
    playerArt.video.addEventListener('ended', render);
    playerArt.video.addEventListener('emptied', render);
    window.addEventListener('theama:subtitle-preset-change', onPresetChange);
    window.addEventListener('theama:subtitle-size-change', onSizeChange);
    playerArt.on('destroy', cleanup);
}

// Align external subtitles
function solveSubtitleOffset(referenceCues, externalCues, {
    maxOffsetSec = 15,
    binSizeSec = 0.05
} = {}) {
    if (!referenceCues?.length || !externalCues?.length) {
        return { offset: 0, confident: false };
    }

    const toMergedBins = (cues) => {
        const sorted = [...cues]
            .filter(c => c.end > c.start && (c.end - c.start) >= 0.3)
            .sort((a, b) => a.start - b.start);

        const bins = new Set();
        let prevEnd = -1;
        for (const cue of sorted) {
            const start = prevEnd >= 0 && (cue.start - prevEnd) < 0.15 ? prevEnd : cue.start;
            const firstBin = Math.floor(start / binSizeSec);
            const lastBin = Math.ceil(cue.end / binSizeSec);
            for (let b = firstBin; b <= lastBin; b++) bins.add(b);
            prevEnd = Math.max(prevEnd, cue.end);
        }
        return bins;
    };

    const refBins = toMergedBins(referenceCues);
    if (!refBins.size) return { offset: 0, confident: false };

    // Only compare external cues inside the currently buffered MKV dialogue window
    let minRef = Infinity;
    let maxRef = -Infinity;
    for (const c of referenceCues) {
        if (c.start < minRef) minRef = c.start;
        if (c.end > maxRef) maxRef = c.end;
    }

    const windowExtCues = externalCues.filter(
        c => c.end >= (minRef - maxOffsetSec) && c.start <= (maxRef + maxOffsetSec)
    );
    const extBins = toMergedBins(windowExtCues);
    if (!extBins.size) return { offset: 0, confident: false };

    const maxShiftBins = Math.round(maxOffsetSec / binSizeSec);
    let bestShift = 0;
    let bestMatches = -1;

    for (let shift = -maxShiftBins; shift <= maxShiftBins; shift++) {
        let matches = 0;
        for (const bin of extBins) {
            if (refBins.has(bin + shift)) matches++;
        }
        if (matches > bestMatches) {
            bestMatches = matches;
            bestShift = shift;
        }
    }

    const overlapRatio = bestMatches / Math.min(refBins.size, extBins.size);
    const confident = overlapRatio >= 0.18;

    return {
        offset: confident ? Number((bestShift * binSizeSec).toFixed(2)) : 0,
        confident
    };
}

function saveAndBroadcastPreset(preset) {
    if (!preset) return;
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(preset));
    } catch (_) {
        // ignore storage quota / privacy mode errors
    }
    window.dispatchEvent(
        new CustomEvent('theama:subtitle-preset-change', { detail: preset })
    );
}
//#endregion

//#region Refetch Source
// Detect demo-videos for uncached content
async function catchDemoVideo(media, duration = 100) {
    const preferences = getCurrentUserSettings().user_preferences;
    const type = media.type || media.mediaType || media.media_type;
    const selectedMedia = {
        id: media.id || media.tmdbId || media.imdbId,
        tmdbId: media.tmdbId ?? null,
        title: type === 'movie' ? media.title : media.seriesTitle || media.title,
        type,
        year: media.year ?? null,
        poster: media.poster || media.thumbnail || null,
        baseUrl: media.baseUrl || null,
        activeEpisode: media.activeEpisode ?? media.watchEpisodeNumber ?? media.episodeNumber ?? null,
        activeSeason: media.activeSeason ?? media.seasonNumber ?? null,
        imdbId: media.imdbId ?? null,
    };

    const ids = [media.imdbId, media.id]
        .filter(value => value !== 'undefined' && value !== 'null');

    const id = ids.find(value => typeof value === 'string' && value.startsWith('kitsu:'))
        || ids.find(value => typeof value === 'string' && value.startsWith('tt'))
        || ids.find(value => value != null && value !== '') || media.tmdbId;

    const updatePicker = preferences.playFirstSource ? null : showStreamPicker(selectedMedia.title, [], selectedMedia);
    const addonResults = await loadAllAddonsParallel(type, id, media.seasonNumber, media.episodeNumber, updatePicker);

    // Play immedietly
    if (preferences.playFirstSource) {
        // Auto play first source with "100" minutes duration since we dont 
        const source = selectFirstSource(addonResults, preferences, duration);

        if (source) {
            await submitStreamSource(source, selectedMedia);
        } else {
            showToast('No source matches your automatic selection settings. Choose a source manually.', 'info');
            showStreamPicker(selectedMedia.title, addonResults, selectedMedia);
        }
    }
}
//#endregion