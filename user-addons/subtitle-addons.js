import { getAllAddons } from './user-addons.js';
import { resolveStremioTarget, encodeStremioId } from './stremio-events.js';
import { smartFetch } from '../services/config.js';

const LANG_NAMES = {
    eng: 'English', en: 'English', spa: 'Spanish', es: 'Spanish',
    fre: 'French', fra: 'French', fr: 'French', ger: 'German', deu: 'German', de: 'German',
    ita: 'Italian', it: 'Italian', por: 'Portuguese', pt: 'Portuguese', pob: 'Portuguese (BR)',
    rus: 'Russian', ru: 'Russian', jpn: 'Japanese', ja: 'Japanese', kor: 'Korean', ko: 'Korean',
    chi: 'Chinese', zho: 'Chinese', zh: 'Chinese', ara: 'Arabic', ar: 'Arabic',
    hin: 'Hindi', hi: 'Hindi', gre: 'Greek', ell: 'Greek', el: 'Greek',
    tur: 'Turkish', tr: 'Turkish', dut: 'Dutch', nld: 'Dutch', nl: 'Dutch',
    pol: 'Polish', pl: 'Polish', swe: 'Swedish', sv: 'Swedish', nor: 'Norwegian', no: 'Norwegian',
    dan: 'Danish', da: 'Danish', fin: 'Finnish', fi: 'Finnish', heb: 'Hebrew', he: 'Hebrew',
    ind: 'Indonesian', id: 'Indonesian', vie: 'Vietnamese', vi: 'Vietnamese', tha: 'Thai', th: 'Thai',
    rum: 'Romanian', ron: 'Romanian', ro: 'Romanian', hun: 'Hungarian', hu: 'Hungarian',
    cze: 'Czech', ces: 'Czech', cs: 'Czech', ukr: 'Ukrainian', uk: 'Ukrainian',
    bul: 'Bulgarian', bg: 'Bulgarian', hrv: 'Croatian', hr: 'Croatian', srp: 'Serbian', sr: 'Serbian'
};

function formatLanguage(code) {
    if (!code) return 'Unknown';
    const normalized = String(code).toLowerCase().trim();
    return LANG_NAMES[normalized] || code.toUpperCase();
}

function getMatchingSubtitleAddons(type, id) {
    return getAllAddons().filter((addon) => {
        if (!addon?.url || !addon.capabilities?.subtitles) return false;

        const resources = Array.isArray(addon.resources) ? addon.resources : [];
        const subResource = resources.find(r =>
            typeof r === 'string' ? r === 'subtitles' : r?.name === 'subtitles'
        );

        const supportedTypes = (typeof subResource === 'object' && subResource.types) || addon.types;
        if (Array.isArray(supportedTypes) && supportedTypes.length > 0 && !supportedTypes.includes(type)) {
            return false;
        }

        const prefixes = (typeof subResource === 'object' && subResource.idPrefixes) || addon.idPrefixes;
        if (Array.isArray(prefixes) && prefixes.length > 0) {
            if (!prefixes.some(prefix => id.startsWith(prefix))) return false;
        }

        return true;
    });
}

const HASH_CHUNK_BYTES = 65536; // 64 KB

function sumUint64LE(buffer) {
    const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    let sum = 0n;
    for (let offset = 0; offset + 8 <= view.byteLength; offset += 8) {
        sum = BigInt.asUintN(64, sum + view.getBigUint64(offset, true));
    }
    return sum;
}

async function computeOpenSubtitlesParams(source) {
    try {
        if (source instanceof File) {
            if (source.size < HASH_CHUNK_BYTES) return null;
            const head = new Uint8Array(await source.slice(0, HASH_CHUNK_BYTES).arrayBuffer());
            const tail = new Uint8Array(await source.slice(source.size - HASH_CHUNK_BYTES).arrayBuffer());
            const hash = BigInt.asUintN(64, BigInt(source.size) + sumUint64LE(head) + sumUint64LE(tail))
                .toString(16)
                .padStart(16, '0');
            return { videoHash: hash, videoSize: source.size };
        }

        if (typeof source === 'string' && !source.startsWith('blob:')) {
            const headRes = await fetch(source, {
                headers: { Range: `bytes=0-${HASH_CHUNK_BYTES - 1}` },
                referrerPolicy: 'no-referrer',
                signal: AbortSignal.timeout(5000)
            });
            const contentRange = headRes.headers.get('content-range') || '';
            const totalSize = Number(contentRange.split('/')[1]);
            if (!Number.isFinite(totalSize) || totalSize < HASH_CHUNK_BYTES) return null;

            const head = new Uint8Array(await headRes.arrayBuffer());
            const tailRes = await fetch(source, {
                headers: { Range: `bytes=${totalSize - HASH_CHUNK_BYTES}-${totalSize - 1}` },
                referrerPolicy: 'no-referrer',
                signal: AbortSignal.timeout(5000)
            });
            if (!tailRes.ok) return null;

            const tail = new Uint8Array(await tailRes.arrayBuffer());
            const hash = BigInt.asUintN(64, BigInt(totalSize) + sumUint64LE(head) + sumUint64LE(tail))
                .toString(16)
                .padStart(16, '0');
            return { videoHash: hash, videoSize: totalSize };
        }
    } catch {
        return null;
    }
    return null;
}

function buildExtraParams(media, computed = null) {
    const hints = media?.behaviorHints || {};
    const params = [];

    // Accept only a 16-char hex OpenSubtitles hash (ignore 40-char torrent SHA-1 hashes)
    const rawHash = hints.videoHash || media?.videoHash || computed?.videoHash || '';
    const videoHash = /^[a-f0-9]{16}$/i.test(String(rawHash).trim())
        ? String(rawHash).trim().toLowerCase()
        : null;

    // Accept only integer byte counts (ignore formatted strings like "1.78 GB")
    const rawSize = hints.videoSize ?? media?.videoSize ?? computed?.videoSize ?? media?.size;
    const videoSize = Number.isInteger(Number(rawSize)) && Number(rawSize) > 0
        ? Number(rawSize)
        : null;

    const filename = hints.filename || media?.filename || media?.fileName || null;

    if (videoHash) params.push(`videoHash=${encodeURIComponent(videoHash)}`);
    if (videoSize) params.push(`videoSize=${videoSize}`);
    if (filename) params.push(`filename=${encodeURIComponent(filename)}`);

    return params.join('&');
}

export async function fetchAddonSubtitles(media, streamSource = null) {
    const primaryTarget = resolveStremioTarget(media);
    const imdbTarget = media?.imdbId && media.id !== media.imdbId
        ? resolveStremioTarget({ ...media, id: media.imdbId })
        : null;

    const targets = [primaryTarget, imdbTarget].filter(
        (t, idx, arr) => t && arr.findIndex(x => x?.type === t.type && x?.videoId === t.videoId) === idx
    );
    if (!targets.length) return [];

    // Pair each installed subtitle addon with the first target prefix it supports
    const addonTargets = [];
    const seenAddons = new Set();
    for (const target of targets) {
        for (const addon of getMatchingSubtitleAddons(target.type, target.videoId)) {
            if (seenAddons.has(addon.url)) continue;
            seenAddons.add(addon.url);
            addonTargets.push({ addon, target });
        }
    }
    if (!addonTargets.length) return [];

    const hasValidHintHash = /^[a-f0-9]{16}$/i.test(media?.behaviorHints?.videoHash || media?.videoHash || '');
    const computed = !hasValidHintHash && streamSource
        ? await computeOpenSubtitlesParams(streamSource)
        : null;

    const extra = buildExtraParams(media, computed);

    const requests = addonTargets.map(async ({ addon, target }) => {
        const baseUrl = addon.url.replace(/\/manifest\.json.*$/, '').replace(/\/+$/, '');
        const encodedId = encodeStremioId(target.videoId);
        const endpoint = extra
            ? `${baseUrl}/subtitles/${target.type}/${encodedId}/${extra}.json`
            : `${baseUrl}/subtitles/${target.type}/${encodedId}.json`;

        const res = await fetch(endpoint, { signal: AbortSignal.timeout(6000) });
        if (!res.ok) return [];

        const data = await res.json();
        const list = Array.isArray(data?.subtitles) ? data.subtitles : [];

        return list
            .filter(sub => sub?.url)
            .map((sub, idx) => ({
                id: `${addon.id}:${sub.id || idx}`,
                url: sub.url,
                lang: sub.lang || 'und',
                label: `${formatLanguage(sub.lang)} — ${addon.name}`,
                addonName: addon.name
            }));
    });

    const settled = await Promise.allSettled(requests);
    return settled.flatMap(r => (r.status === 'fulfilled' ? r.value : []));
}

function parseTimestampToSeconds(raw) {
    const clean = raw.trim().replace(',', '.');
    const parts = clean.split(':').map(Number);
    if (parts.some(Number.isNaN)) return null;

    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return null;
}

/**
 * Download an external .srt or .vtt file and parse it into timed cue objects.
 */
export async function loadSubtitleCues(subtitleUrl) {
    let rawText = '';

    try {
        const directRes = await fetch(subtitleUrl);
        if (!directRes.ok) throw new Error(`HTTP ${directRes.status}`);
        rawText = await directRes.text();
    } catch {
        const proxyRes = await smartFetch(subtitleUrl);
        if (!proxyRes.ok) throw new Error(`Proxy HTTP ${proxyRes.status}`);
        rawText = await proxyRes.text();
    }

    const normalized = rawText.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    const cues = [];

    // Handle ASS/SSA files (common for anime addons)
    if (/^\[Script Info\]/im.test(normalized) || /^Dialogue:/im.test(normalized)) {
        for (const line of normalized.split('\n')) {
            if (!line.startsWith('Dialogue:')) continue;
            const parts = line.slice(9).split(',');
            if (parts.length < 10) continue;

            const start = parseTimestampToSeconds(parts[1]);
            const end = parseTimestampToSeconds(parts[2]);
            if (start == null || end == null) continue;

            const textLines = parts
                .slice(9)
                .join(',')
                .replace(/\{[^}]*\}/g, '')
                .split(/\\N|\\n/g)
                .map(l => l.trim())
                .filter(Boolean);

            if (textLines.length > 0) {
                cues.push({ start, end, lines: textLines });
            }
        }
        return cues;
    }

    // Handle SRT / WebVTT files
    const blocks = normalized.split(/\n\s*\n/);

    for (const block of blocks) {
        const lines = block.split('\n').map(l => l.trim()).filter(Boolean);
        if (!lines.length || lines[0].startsWith('WEBVTT')) continue;

        const timeLineIdx = lines.findIndex(l => l.includes('-->'));
        if (timeLineIdx === -1) continue;

        const [startRaw, endRaw] = lines[timeLineIdx].split('-->');
        const start = parseTimestampToSeconds(startRaw);
        const end = parseTimestampToSeconds((endRaw || '').trim().split(/\s+/)[0]);
        if (start == null || end == null) continue;

        const textLines = lines
            .slice(timeLineIdx + 1)
            .map(l => l.replace(/<[^>]*>/g, '').replace(/\{\\[^}]*\}/g, '').trim())
            .filter(Boolean);

        if (textLines.length > 0) {
            cues.push({ start, end, lines: textLines });
        }
    }

    return cues;
}