import { showToast } from '../services/config.js';

let currentVideoUrl = "";
let currentVideoName = "";

const EXTERNAL_PLAYERS = [
    { value: 'vlc', label: 'VLC Player', platforms: ['ios', 'android'] },
    { value: 'potplayer', label: 'Potplayer', platforms: ['windows'] },
    { value: 'infuse', label: 'Infuse', platforms: ['ios', 'macos'] },
    { value: 'outplayer', label: 'Outplayer', platforms: ['ios'] },
    { value: 'mxplayer', label: 'MX Player', platforms: ['android'] },
    { value: 'iina', label: 'IINA', platforms: ['macos'] },
];

function getOperatingSystem() {
    const userAgent = navigator.userAgent || '';
    const platform = navigator.userAgentData?.platform || navigator.platform || '';

    // iPadOS can identify itself as a Mac when using a desktop user agent.
    if (/iPad|iPhone|iPod/i.test(userAgent) ||
        (/Mac/i.test(platform) && navigator.maxTouchPoints > 1)) return 'ios';
    if (/Android/i.test(userAgent)) return 'android';
    if (/Win/i.test(platform) || /Windows/i.test(userAgent)) return 'windows';
    if (/Mac/i.test(platform) || /Macintosh/i.test(userAgent)) return 'macos';
    if (/Linux/i.test(platform) || /Linux/i.test(userAgent)) return 'linux';
    return 'unknown';
}

export function getSupportedExternalPlayers({ includeInternal = false } = {}) {
    const operatingSystem = getOperatingSystem();
    const supported = EXTERNAL_PLAYERS.filter(player =>
        player.platforms.includes(operatingSystem)
    );

    if (includeInternal) {
        return [{ value: 'Internal', label: 'Internal' }, ...supported];
    }

    return supported;
}

export function openExternalPlayer(videoUrl, videoName, localFileObject = null, selectedPlayer = null) {
    if (!videoUrl) return;

    currentVideoUrl = videoUrl;
    currentVideoName = videoName;

    if (currentVideoUrl.startsWith("blob")) {
        showToast("Local file selected. Opening share menu...");

        if (localFileObject && navigator.canShare && navigator.canShare({ files: [localFileObject] })) {
            navigator.share({
                files: [localFileObject],
                title: currentVideoName || 'Local Video',
            }).catch(err => console.error('Share failed:', err));
        } else {
            showToast("Your browser does not support sharing local files to apps.", "error");
        }
        return;
    }

    if (currentVideoUrl.startsWith("http")) {
        if (selectedPlayer && selectedPlayer !== 'Internal') {
            urlExternalPlayer(selectedPlayer);
            return;
        }

        // Fallback if called without a specific player
        const firstSupported = getSupportedExternalPlayers()[0];
        if (!firstSupported) {
            showToast("No supported external players found for this device.", "error");
            return;
        }
        urlExternalPlayer(firstSupported.value);
    }
}

export function urlExternalPlayer(player) {
    if (!currentVideoUrl) {
        showToast("No video stream selected yet.", "error");
        return;
    }

    const encodedUrl = encodeURIComponent(currentVideoUrl);
    let deepLink = '';

    switch (player) {
        case 'vlc':
            deepLink = currentVideoUrl.replace(/^https?:\/\//i, 'vlc://');
            break;

        case 'potplayer':
            deepLink = `potplayer://${currentVideoUrl}`;
            break;

        case 'infuse':
            deepLink = `infuse://x-callback-url/play?url=${encodedUrl}`;
            break;

        case 'outplayer':
            deepLink = `outplayer://${currentVideoUrl}`;
            break;

        case 'mxplayer':
            deepLink = `intent:${currentVideoUrl}#Intent;package=com.mxtech.videoplayer.ad;S.title=${encodeURIComponent(currentVideoName || "TorBox Stream")};end`;
            break;

        case 'iina':
            deepLink = `iina://weblink?url=${encodedUrl}`;
            break;

        default:
            showToast("Unknown external player. Please select a default player in settings.", "error");
            return;
    }

    window.location.href = deepLink;
}