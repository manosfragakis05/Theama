import { resolveStremioTarget, encodeStremioId } from './stremio-events.js';
import { smartFetch } from '../services/config.js';
import { getAddonCategory } from './user-addons.js';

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

export function getSubtitleProviders() {
    return getAddonCategory().subtitles;
}

function formatLanguage(code) {
    if (!code) return 'Unknown';
    const normalized = String(code).toLowerCase().trim();
    return LANG_NAMES[normalized] || code.toUpperCase();
}

function buildExtraParams(media) {
    const params = [];

    if (/^[a-f0-9]{16}$/i.test(String(media?.videoHash || '').trim())) {
        params.push(`videoHash=${encodeURIComponent(media.videoHash.trim().toLowerCase())}`);
    }
    if (Number.isInteger(Number(media?.videoSize)) && Number(media.videoSize) > 0) {
        params.push(`videoSize=${Number(media.videoSize)}`);
    }
    if (media?.fileName) {
        params.push(`filename=${encodeURIComponent(media.fileName)}`);
    }

    return params.join('&');
}

function addonSupportsTarget(addon, target) {
    if (!addon?.url) return false;

    const resources = Array.isArray(addon.resources) ? addon.resources : [];
    const subResource = resources.find(r =>
        typeof r === 'string' ? r === 'subtitles' : r?.name === 'subtitles'
    );

    const types = (typeof subResource === 'object' && subResource.types) || addon.types;
    if (Array.isArray(types) && types.length > 0 && !types.includes(target.type)) {
        return false;
    }

    const prefixes = (typeof subResource === 'object' && subResource.idPrefixes) || addon.idPrefixes;
    if (Array.isArray(prefixes) && prefixes.length > 0 && !prefixes.some(p => target.videoId.startsWith(p))) {
        return false;
    }

    return true;
}

export async function loadAllSubtitleAddons(media) {
    const primaryTarget = resolveStremioTarget(media);
    const imdbTarget = media?.imdbId && media.id !== media.imdbId
        ? resolveStremioTarget({ ...media, id: media.imdbId })
        : null;

    const targets = [primaryTarget, imdbTarget].filter(
        (t, idx, arr) => t && arr.findIndex(x => x?.type === t.type && x?.videoId === t.videoId) === idx
    );
    if (!targets.length) return [];

    const extra = buildExtraParams(media);
    const subAddons = getSubtitleProviders();

    const results = await Promise.all(subAddons.map(async (addon) => {
        const target = targets.find(t => addonSupportsTarget(addon, t));
        if (!target) return [];

        try {
            return await fetchAddonSubtitles(addon, target, extra);
        } catch {
            return [];
        }
    }));

    return results.flat();
}

async function fetchAddonSubtitles(addon, target, extra) {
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
}

function parseTimestampToSeconds(raw) {
    const clean = raw.trim().replace(',', '.');
    const parts = clean.split(':').map(Number);
    if (parts.some(Number.isNaN)) return null;

    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return null;
}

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