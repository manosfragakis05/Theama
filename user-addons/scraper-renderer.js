import { addStreamtoTorbox } from "../services/torbox.js";
import { getCurrentUserSettings } from "../user-data/user-settings.js";
import { parseFormated } from "../utils/parseMedia.js";
import { getScrapingProviders } from "./scrapers.js";
import { getStreamHash } from '../utils/streams.js';
import { getResolutionBucket } from '../utils/auto-stream.js';


//#region Parse Streams

export function filterAndSortStreams(streams, addonName) {
    const parsedStreams = streams.map(stream => {
        const parsedFormatted = parseFormated(stream);

        const audioCodecs = Array.isArray(parsedFormatted.audio)
            ? parsedFormatted.audio
            : Array.isArray(parsedFormatted.audioType?.codecs) ? parsedFormatted.audioType.codecs : [];
        const languages = Array.isArray(parsedFormatted.languages)
            ? parsedFormatted.languages
            : Object.values(parsedFormatted.languages || {}).flat().filter(value => typeof value === 'string');
        const quality = parsedFormatted.source?.source || parsedFormatted.quality || '';
        const parsedData = {
            ...parsedFormatted,
            audioType: { ...parsedFormatted.audioType, codecs: audioCodecs },
            languages,
            source: { ...parsedFormatted.source, source: quality }
        };

        return {
            rawStream: stream,
            parsedData,
            isCached: parsedFormatted.isCached,
            resolution: parsedFormatted.resolution,
            audioTier: parsedFormatted.audioTier || { tier: 'Standard' },
            videoTier: parsedFormatted.codec
        };
    });

    const bucket4K = [];
    const bucket1080p = [];
    const bucketOther = [];

    parsedStreams.forEach(stream => {
        const buckets = { bucket4K, bucket1080p, bucketOther };
        buckets[getResolutionBucket(stream.resolution)].push(stream);
    });

    return { addonName: addonName, bucket4K, bucket1080p, bucketOther };
}
//#endregion

//#region Render All Streams

export const streamState = {
    addons: {},
    selectedMedia: null
};

// Panel with streams from each addon
export function showStreamPicker(mainTitle, addonResults = [], selectedMedia = null) {
    const modal = document.getElementById('stream-picker-modal');
    const tabsContainer = document.getElementById('addon-tabs-container');
    const list = document.getElementById('stream-picker-list');

    streamState.selectedMedia = selectedMedia;
    document.getElementById('stream-picker-title').innerText = `${mainTitle}`;

    const userAddons = getScrapingProviders();

    const pickerAddons = streamState.addons = {};
    let hasSelectedAddon = false;

    // 2. --- PREPARE CONTAINERS ---
    tabsContainer.innerHTML = '';
    list.innerHTML = '';
    const template = document.getElementById('addon-panel-template');

    // Helper to build a tab button
    const createTabButton = (name, isActive) => {
        const btn = document.createElement('button');
        btn.id = `tab-${name}`;

        if (isActive) {
            btn.className = "addon-tab flex-shrink-0 rounded-full px-4 py-1.5 text-xs font-bold whitespace-nowrap transition-all bg-blue-600 text-white shadow-md shadow-blue-900/20 active:scale-95";
        } else {
            btn.className = "addon-tab flex-shrink-0 rounded-full px-4 py-1.5 text-xs font-bold whitespace-nowrap transition-all bg-slate-700/50 text-slate-400 hover:bg-slate-700 hover:text-slate-200 border border-slate-600/50 active:scale-95";
        }

        btn.innerText = name;
        btn.addEventListener('click', () => {
            hasSelectedAddon = true;
            switchAddonTab(name);
        });
        tabsContainer.appendChild(btn);
    };

    // Helper to mount the panel
    const mountPanel = (addonName, isActive) => {
        const clone = template.content.cloneNode(true);
        const panel = clone.querySelector('.addon-panel');

        panel.id = `panel-${addonName}`;

        const loadingText = panel.querySelector('.loading-text');
        if (loadingText) {
            loadingText.innerText = `Searching ${addonName}...`;
        }

        if (isActive) {
            panel.classList.remove('hidden');
            panel.classList.add('flex');
        }

        list.appendChild(clone);
    };

    if (userAddons && userAddons.length > 0) {
        tabsContainer.classList.remove('hidden');

        userAddons.forEach((addon, index) => {
            const shortName = addon.name.split(' ')[0];
            const isFirst = index === 0;

            // Init state
            streamState.addons[shortName] = { status: 'loading', streams: [] };

            // Build DOM
            createTabButton(shortName, isFirst);
            mountPanel(shortName, isFirst);
        });
    } else {
        tabsContainer.classList.add('hidden');
        list.innerHTML = `
            <div class="text-center py-10">
                <p class="text-slate-400 font-bold">No Stream Providers Installed</p>
                <p class="text-sm text-slate-500 mt-2">Add stream addons in the settings.</p>
            </div>
        `;
    }

    modal.classList.replace('hidden', 'flex');

    const updateAddon = (result) => {
        // Ignore requests that belong to a picker replaced by a newer one.
        if (streamState.addons !== pickerAddons) return;
        pickerAddons[result.addonName] = result;
        renderAddonData(result);

        if (!hasSelectedAddon && (result.bucket4K.length || result.bucket1080p.length || result.bucketOther.length)) {
            hasSelectedAddon = true;
            switchAddonTab(result.addonName);
        }
    };

    addonResults.forEach(updateAddon);
    return updateAddon;
}

// TAB SWITCHER
function switchAddonTab(addonName) {
    const allTabs = document.querySelectorAll('.addon-tab');

    allTabs.forEach(tab => {
        // Reset all tabs to the gray, inactive style
        tab.className = "addon-tab flex-shrink-0 rounded-full px-4 py-1.5 text-xs font-bold whitespace-nowrap transition-all bg-slate-700/50 text-slate-400 hover:bg-slate-700 hover:text-slate-200 border border-slate-600/50 active:scale-95";
    });

    const activeTab = document.getElementById(`tab-${addonName}`);
    if (activeTab) {
        // Highlight the clicked tab in blue
        activeTab.className = "addon-tab flex-shrink-0 rounded-full px-4 py-1.5 text-xs font-bold whitespace-nowrap transition-all bg-blue-600 text-white shadow-md shadow-blue-900/20 active:scale-95";
    }

    // SWAP THE PANELS
    const allPanels = document.querySelectorAll('.addon-panel');

    allPanels.forEach(panel => {
        // Hide every panel
        panel.classList.add('hidden');
        panel.classList.remove('flex');
    });

    const targetPanel = document.getElementById(`panel-${addonName}`);
    if (targetPanel) {
        // Reveal only the panel that matches the clicked tab
        targetPanel.classList.remove('hidden');
        targetPanel.classList.add('flex');
    }
};

// Helper to create category headers dynamically
const createHeader = (title, colorClass, borderClass, bgClass) => {
    const header = document.createElement('div');
    header.className = `flex items-center gap-1.5 mb-1.5 mt-2`;
    header.innerHTML = `
        <div class="px-2 py-[3px] rounded-md ${bgClass} border ${borderClass}">
            <span class="${colorClass} font-bold text-[12px] uppercase tracking-wider">${title}</span>
        </div>
        <span class="h-[1px] flex-1 ${bgClass}"></span>
    `;
    return header;
};

// THE RENDERER
function renderAddonData(packedData) {
    // 1. Unpack the data
    const { addonName, bucket4K, bucket1080p, bucketOther } = packedData;

    // 2. Find the specific universe for this add-on
    const panel = document.getElementById(`panel-${addonName}`);
    if (!panel) return; // Failsafe

    const loadingSpinner = panel.querySelector('.panel-loading');
    const contentContainer = panel.querySelector('.panel-content');

    // 3. Hide the spinner, show and clean the content area
    if (loadingSpinner) loadingSpinner.classList.add('hidden');
    contentContainer.classList.remove('hidden');
    contentContainer.innerHTML = '';

    if (packedData.error) {
        const message = document.createElement('p');
        message.className = 'p-6 text-center text-red-400 text-sm font-bold bg-red-900/10 border border-red-500/20 rounded-xl mt-4';
        message.textContent = packedData.error;
        contentContainer.appendChild(message);
        return;
    }

    // 4. Check for Empty State
    const totalStreams = bucket4K.length + bucket1080p.length + bucketOther.length;

    if (totalStreams === 0) {
        contentContainer.innerHTML = `
            <div class="p-6 text-center flex flex-col items-center justify-center bg-red-900/10 border border-red-500/20 rounded-xl mt-4">
                <span class="text-red-400 font-bold text-sm">No streams found for ${addonName}.</span>
            </div>`;
        return;
    }

    const sliceTopAndMore = (bucket) => ({ top: bucket.slice(0, 3), more: bucket.slice(3) });

    if (bucket4K.length > 0) {
        contentContainer.appendChild(createHeader('4K UHD', 'text-amber-400', 'border-amber-400/20', 'bg-amber-400/10'));

        const container4K = document.createElement('div');
        container4K.className = 'flex flex-col gap-2.5 mb-4';
        container4K.id = `container-4k-${addonName}`;
        contentContainer.appendChild(container4K);

        const sliced = sliceTopAndMore(bucket4K);
        renderStreamCategory(container4K.id, sliced.top, sliced.more);
    }

    if (bucket1080p.length > 0) {
        contentContainer.appendChild(createHeader('1080p HD', 'text-blue-400', 'border-blue-400/20', 'bg-blue-400/10'));

        const container1080p = document.createElement('div');
        container1080p.className = 'flex flex-col gap-2.5 mb-4';
        container1080p.id = `container-1080p-${addonName}`;
        contentContainer.appendChild(container1080p);

        const sliced = sliceTopAndMore(bucket1080p);
        renderStreamCategory(container1080p.id, sliced.top, sliced.more);
    }

    if (bucketOther.length > 0) {
        contentContainer.appendChild(createHeader('720p / Others', 'text-slate-400', 'border-slate-500/20', 'bg-slate-500/10'));

        const containerOther = document.createElement('div');
        containerOther.className = 'flex flex-col gap-2.5 mb-4';
        containerOther.id = `container-other-${addonName}`;
        contentContainer.appendChild(containerOther);

        const sliced = sliceTopAndMore(bucketOther);
        renderStreamCategory(containerOther.id, sliced.top, sliced.more);
    }
}

function renderStreamCategory(containerId, topStreams, moreStreams) {
    const container = document.getElementById(containerId);
    if (!container) return;
    container.innerHTML = '';

    topStreams.forEach((stream, index) => {
        const isRecommended = index === 0;
        container.appendChild(createStreamCard(stream, isRecommended));
    });

    if (moreStreams.length > 0) {
        const moreContainer = document.createElement('div');
        moreContainer.className = "hidden flex-col gap-2.5 w-full mt-1";

        moreStreams.forEach(stream => {
            moreContainer.appendChild(createStreamCard(stream, false));
        });

        const loadBtn = document.createElement('button');
        loadBtn.className = "w-full py-2.5 mt-1 bg-slate-800/40 text-slate-400 border border-slate-700/50 rounded-xl text-[11px] font-bold tracking-widest uppercase hover:bg-slate-700/60 hover:text-white transition-all hover:border-slate-600 flex justify-center items-center gap-2";
        loadBtn.innerHTML = `Load ${moreStreams.length} More`;

        loadBtn.onclick = () => {
            moreContainer.classList.remove('hidden');
            moreContainer.classList.add('flex');
            loadBtn.remove();
        };

        container.appendChild(loadBtn);
        container.appendChild(moreContainer);
    }
}

function buildStreamBlueprint(stream) {
    const parsed = stream.parsedData || {};

    // 1. Determine Audio Color cleanly using Optional Chaining
    let audioColor = "slate";
    const audioTierString = stream.audioTier?.tier || "Standard";

    if (audioTierString === "Lossless") audioColor = "purple";
    else if (audioTierString === "Premium") audioColor = "blue";

    let displayTitle = null;
    if (parsed.title) {
        displayTitle = parsed.title
            .replace(/[^\p{L}\p{N}]+$/u, '')
            .replace(/\b\w/g, char => char.toUpperCase())
            .trim();
    }

    // 2. Safely extract Codecs
    let displayAudio = null;
    const codecs = parsed.audioType?.codecs || []; // Now safely defaults to an array

    if (codecs.length > 0) {
        displayAudio = codecs.join('/').toUpperCase();
    }

    let displayLangs = null;
    if (parsed.languages && parsed.languages.length > 0) {
        if (parsed.languages.length > 5) {
            const firstFive = parsed.languages.slice(0, 5).join(', ');
            const extras = parsed.languages.length - 5;
            displayLangs = `🌐 ${firstFive} +${extras}`;
        } else {
            displayLangs = `🌐 ${parsed.languages.join(', ')}`;
        }
    }

    // 3. Safely extract Video Source
    const videoSourceText = parsed.source?.source; // Will grab "WEB-DL", "BluRay", etc.

    const uiData = {
        line1: [
            { type: 'text', text: displayTitle || 'Unknown title', size: 'medium' },
            stream.isCached ? { type: 'badge', text: '⚡ Cached', color: 'emerald' } : { type: 'badge', text: '⚠️ Uncached', color: 'orange' }
        ].filter(Boolean),

        line2: [
            videoSourceText && videoSourceText !== "Unknown" ? { type: 'text', text: `📹 ${videoSourceText}`, size: 'small', color: 'blue', bold: true } : null,
            displayAudio ? { type: 'text', text: `🔊 ${displayAudio}`, size: 'small', color: audioColor, bold: true } : null,
            parsed.seasonDetails ? { type: 'badge', text: parsed.seasonDetails, size: 'small', color: 'blue', bold: true } : null,
            parsed.fileTypeLabel ? { type: 'badge', text: parsed.fileTypeLabel, size: 'small', color: 'blue', bold: true } : null
        ].filter(Boolean),

        line3: [
            displayLangs ? { type: 'text', text: displayLangs, color: 'blue' } : null,
            parsed.seeders !== undefined ? { type: 'text', text: `👤 ${parsed.seeders}` } : null,
            parsed.size && String(parsed.size).toLowerCase() !== 'unknown' ? { type: 'text', text: `💾 ${parsed.size}` } : null
        ].filter(Boolean)
    };

    return uiData;
}

// HELPER FUNCTIONS TO BUILD UI CARDS
const BADGE_THEMES = {
    emerald: "bg-emerald-500/10 text-emerald-400 border-emerald-500/30",
    slate: "bg-slate-700/50 text-slate-200 border-slate-600",
    blue: "bg-blue-500/10 text-blue-300 border-blue-500/20",
    orange: "bg-red-500/10 text-orange-300 border-red-500/20"
};

const TEXT_COLOR_MAP = {
    emerald: "text-emerald-400",
    purple: "text-purple-400",
    blue: "text-blue-400",
    slate: "text-slate-300"
};

const TEXT_SIZE_MAP = {
    small: "text-sm",
    medium: "text-base",
    large: "text-lg",
};

const renderBadge = (item) => {
    const theme = BADGE_THEMES[item.color] || BADGE_THEMES.slate;
    return `<span class="${theme} border text-[10px] px-1.5 py-0.5 rounded uppercase font-bold tracking-wider shadow-sm flex items-center gap-1">${item.text}</span>`;
};

const renderText = (item) => {
    const fontWeight = item.bold ? "font-bold" : "font-medium";
    const textColor = TEXT_COLOR_MAP[item.color] || "text-slate-300";
    const textSize = TEXT_SIZE_MAP[item.size] || "text-base";
    return `<span class="${fontWeight} ${textSize} ${textColor}">${item.text}</span>`;
};

const renderLine = (lineData) => lineData.map(item => {
    if (item.type === 'badge') return renderBadge(item);
    if (item.type === 'text') return renderText(item);
    return '';
}).join('');

//#endregion


//#region Main Card
export async function submitStreamSource(raw, media = streamState.selectedMedia) {
    const hash = getStreamHash(raw);
    await addStreamtoTorbox(hash, raw, media);
}

function createStreamCard(stream, isRecommended) {
    const raw = stream.rawStream;
    const rawTitle = (raw.description || raw.title || '').replace(/(?:\r\n|\r|\n|\\n)/g, '<br>');
    const rawInfo = `${raw.name}<br>${rawTitle}`;

    // Setup base classes
    const baseClasses = "w-full text-left border p-3.5 rounded-xl transition-all duration-200 flex flex-col group relative overflow-hidden";
    let colorClasses = "bg-slate-800/60 hover:bg-slate-700/80 border-slate-700 hover:border-slate-500 shadow-sm hover:shadow-md";
    let buttonHover = "bg-slate-800 text-slate-300 group-hover:bg-blue-600 group-hover:text-white";

    if (isRecommended) {
        colorClasses = "bg-emerald-900/10 hover:bg-emerald-900/20 border-emerald-500/30 hover:border-emerald-500/60 shadow-[0_0_15px_rgba(16,185,129,0.05)] hover:shadow-[0_0_20px_rgba(16,185,129,0.1)]";
        buttonHover = "bg-emerald-900/50 text-emerald-400 border border-emerald-500/30 group-hover:bg-emerald-600 group-hover:text-white group-hover:border-transparent";
    }

    // Create the button and assign classes ONCE
    const btn = document.createElement('button');
    btn.className = `${baseClasses} ${colorClasses}`;

    // Reusable submit function to prevent repeating logic
    const handleSubmit = async () => {
        if (btn.disabled) return;
        btn.disabled = true;
        try {
            await submitStreamSource(raw);
        } finally {
            btn.disabled = false;
        }
    };

    // Show Raw Data
    if (!getCurrentUserSettings().user_preferences.parseAddonLinks) {
        btn.innerHTML = `
        <div class="w-full flex justify-between items-start text-left cursor-default">            
            <span class="text-[14px] font-semibold text-slate-300 break-words block">${rawInfo}</span>
        </div>`;

        btn.onclick = handleSubmit;
        return btn;
    }

    const blueprint = buildStreamBlueprint(stream);

    // Handle Standard Stream
    btn.innerHTML = `
        <div class="flex justify-between items-start w-full gap-3">
            <div class="flex flex-col gap-1.5 flex-1 overflow-hidden">
                <div class="flex items-center flex-wrap gap-2">
                    ${renderLine(blueprint.line1)}
                </div>
                <div class="flex items-center flex-wrap gap-1.5">
                    ${renderLine(blueprint.line2)}
                </div>
            </div>
        </div>
        
        <div class="flex justify-between items-end w-full mt-2">
            <div class="text-[12px] text-slate-300 flex items-center flex-wrap gap-2">
                ${blueprint.line3.length > 0 ? blueprint.line3.map(renderText).join('<span>•</span>') : ''}
            </div>
            
            <span class="expand-btn flex items-center justify-center text-slate-400 hover:text-blue-400 hover:bg-slate-700/60 p-2 rounded-full transition-all z-10 cursor-pointer -mr-2 -mb-2">
                <svg class="chevron w-5 h-5 transition-transform duration-200" fill="none" stroke="currentColor" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
                    <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M19 9l-7 7-7-7"></path>
                </svg>
            </span>
        </div>

        <div class="details-container hidden w-full flex-col text-left mt-4 pt-4 border-t cursor-default">            
            <span class="text-[13px] font-bold text-slate-500 break-words block">${rawInfo}</span>
        </div>
    `;

    btn.onclick = (e) => {
        const expandBtn = e.target.closest('.expand-btn');
        const detailsContainer = e.target.closest('.details-container');

        if (expandBtn || detailsContainer) {
            e.preventDefault();
            e.stopPropagation();

            if (expandBtn) {
                const container = btn.querySelector('.details-container');
                const chevron = btn.querySelector('.chevron');

                container.classList.toggle('hidden');
                container.classList.toggle('flex');
                chevron.classList.toggle('rotate-180');
            }
            return;
        }

        handleSubmit();
    };

    return btn;
}
//#endregion
