import { showToast, smartFetch } from '../services/config.js';
import { getCurrentUserSettings, getStorage, saveAddons } from '../user-data/user-settings.js';
import { markDirty } from '../utils/page-manager.js';
import { initCustomCatalogsState } from './catalogs.js';
import { renderCatalogSettings } from '../user-data/catalog-settings.js';


// 1. In-Memory State: The single source of truth for the UI while the app is running
let cachedAddons = [];

export async function initAddonManager() {
    const settings = getCurrentUserSettings();

    // The official list of what the user should have installed
    const officialUrls = settings.addon_links || [];

    const storage = getStorage();
    let storedData = JSON.parse(storage.getItem('full_addon_data')) || [];

    // Clean up Ghost Add-ons & re-hydrate entries missing the updated capabilities schema
    storedData = storedData.filter(addon =>
        addon.id === "local.default.addon" ||
        (officialUrls.includes(addon.url) &&
            addon.capabilities?.player !== undefined &&
            Array.isArray(addon.resources))
    );

    // Identify Missing Add-ons
    const storedUrls = new Set(storedData.map(addon => addon.url));
    const missingUrls = officialUrls.filter(url => !storedUrls.has(url));

    // Fetch Missing Add-ons
    if (missingUrls.length > 0) {
        const fetchPromises = missingUrls.map(url => detectAndValidateAddon(url));
        const results = await Promise.all(fetchPromises);

        results.forEach(result => {
            if (result && result.success) {
                storedData.push(formatAddonRecord(result.manifest, result.url, result.capabilities));
            } else {
                console.warn(`Failed to hydrate addon: ${result?.error}`);
            }
        });
    }

    // STEP 4: Ensure the Local Default Add-on exists and has up-to-date capabilities
    const defaultIndex = storedData.findIndex(addon => addon.id === "local.default.addon");
    if (defaultIndex === -1) {
        storedData.push(await formatTMDBAddon());
    } else if (storedData[defaultIndex].capabilities?.player === undefined) {
        storedData[defaultIndex] = await formatTMDBAddon();
    }

    // STEP 5: Update Memory and Storage
    cachedAddons = storedData;
    storage.setItem("full_addon_data", JSON.stringify(cachedAddons));

    renderInstalledAddons(cachedAddons);
    return cachedAddons;
}

// GLOBAL ADDON GETTER
export function getAddonCategory() {
    const addonCategories = {};

    cachedAddons.forEach(addon => {
        if (!addon.capabilities) return;

        Object.entries(addon.capabilities).forEach(([capability, isEnabled]) => {
            if (isEnabled) {
                if (!addonCategories[capability]) {
                    addonCategories[capability] = [];
                }
                addonCategories[capability].push(addon);
            }
        });
    });

    return addonCategories;
}

function hasResource(resources, name) {
    return Array.isArray(resources) && resources.some(r => r === name || r?.name === name);
}

function formatAddonRecord(manifest, url, capabilities) {
    return {
        id: manifest.id,
        name: manifest.name,
        url,
        catalogs: manifest.catalogs || [],
        resources: manifest.resources || [],
        version: manifest.version,
        logo: manifest.logo || null,
        description: manifest.description || null,
        configurable: manifest.behaviorHints?.configurable || false,
        types: manifest.types || [],
        idPrefixes: getStreamIdPrefixes(manifest),
        capabilities
    };
}

async function formatTMDBAddon() {
    return {
        id: "local.default.addon",
        name: "TMDB",
        url: null,
        catalogs: [],
        resources: [],
        version: "1.0",
        logo: "https://www.themoviedb.org/assets/v4/logos/v2/blue_square_2-d537fb228cf3ded904ef09b136fe3fec72548ebc1fea3fbbd1ad9e36364db38b.svg",
        description: "Default TMDB metadata, with a custom Kitsu integration for better anime results",
        configurable: false,
        types: ["movie", "series"],
        idPrefixes: ["tmdb:", "tt", "kitsu"],
        capabilities: {
            streams: false,
            catalogs: true,
            meta: true,
            subtitles: false,
            player: false,
            library: false
        }
    };
}

//#endregion


//#region Install Addon
async function installAddon(rawUrl) {
    if (!rawUrl) return { success: false, error: "URL is required" };

    // 1. Fetch and Validate
    const result = await detectAndValidateAddon(rawUrl);
    if (!result || !result.success) {
        return { success: false, error: result?.error || "Invalid add-on URL" };
    }

    const manifest = result.manifest;
    const cleanUrl = result.url;
    const addonId = manifest.id;

    // 2. Format the full add-on object
    const addonData = formatAddonRecord(manifest, cleanUrl, result.capabilities);

    // 3. Update the Official URL List (Source of Truth)
    const settings = getCurrentUserSettings();
    let currentUrls = settings.addon_links || [];

    const existingCacheIndex = cachedAddons.findIndex(a => a.id === addonId);

    if (existingCacheIndex !== -1) {
        const oldUrl = cachedAddons[existingCacheIndex].url;
        currentUrls = currentUrls.filter(url => url !== oldUrl);
        if (!currentUrls.includes(cleanUrl)) currentUrls.push(cleanUrl);
        cachedAddons[existingCacheIndex] = addonData;
    } else {
        if (!currentUrls.includes(cleanUrl)) currentUrls.push(cleanUrl);
        cachedAddons.push(addonData);
    }

    await saveAddons(currentUrls);

    // Update local cache
    getStorage().setItem("full_addon_data", JSON.stringify(cachedAddons));

    notifyAddonsChanged();

    return {
        success: true,
        addon: addonData,
        isUpdate: existingCacheIndex !== -1
    };
}

export async function submitNewAddon() {
    const inputField = document.getElementById('addon-url-input');
    const submitBtn = document.getElementById('addon-submit-btn') || inputField.nextElementSibling;
    const rawUrl = inputField.value.trim();

    if (!rawUrl) return;

    const originalText = submitBtn.innerText;
    submitBtn.innerText = "Verifying...";
    submitBtn.disabled = true;

    const result = await installAddon(rawUrl);

    submitBtn.innerText = originalText;
    submitBtn.disabled = false;

    if (result.success) {
        if (result.isUpdate) {
            showToast(`${result.addon.name} configuration updated.`, "success");
        } else {
            showToast(`Success! ${result.addon.name} was added.`, "success");
        }
        renderInstalledAddons(cachedAddons);

        inputField.value = '';
    } else {
        showToast(`Error: ${result.error}`, "error");
    }
}

// Helper to see what ids the addon supports
function getStreamIdPrefixes(manifest) {
    if (manifest.idPrefixes && Array.isArray(manifest.idPrefixes)) {
        return manifest.idPrefixes;
    }

    if (manifest.resources && Array.isArray(manifest.resources)) {
        const streamResource = manifest.resources.find(
            (res) => typeof res === 'object' && res.name === 'stream'
        );

        if (streamResource && Array.isArray(streamResource.idPrefixes)) {
            return streamResource.idPrefixes;
        }
    }
    return [];
}

async function detectAndValidateAddon(rawUrl) {
    let url = rawUrl.trim();

    if (!url.endsWith('manifest.json')) return { success: false, error: "URL must end with manifest.json" };

    try {
        const response = await smartFetch(url);

        if (!response.ok) {
            throw new Error(`Server returned status: ${response.status}`);
        }

        const manifest = await response.json();

        // Schema Validation: Is it actually a Stremio Add-on?
        if (!manifest.id || !manifest.name || !manifest.resources || !Array.isArray(manifest.resources)) {
            throw new Error("Invalid format. This is not a recognized Stremio add-on.");
        }

        // Detect all Stremio capabilities
        const capabilities = {
            streams: hasResource(manifest.resources, 'stream'),
            catalogs: hasResource(manifest.resources, 'catalog'),
            meta: hasResource(manifest.resources, 'meta'),
            subtitles: hasResource(manifest.resources, 'subtitles'),
            player: hasResource(manifest.resources, 'player'),
            library: hasResource(manifest.resources, 'library')
        };

        if (!Object.values(capabilities).some(Boolean)) {
            throw new Error(`Rejected: '${manifest.name}' does not provide any supported Stremio resources.`);
        }

        return {
            success: true,
            manifest,
            url,
            capabilities
        };

    } catch (error) {
        console.error("Detector Failed:", error);
        return {
            success: false,
            error: error.message || "Failed to parse the add-on manifest."
        };
    }
}

function notifyAddonsChanged() {
    initCustomCatalogsState();
    markDirty('discover-page', 'home:catalogs', 'home-page');
    if (!document.getElementById('catalog-settings-page')?.classList.contains('hidden')) {
        renderCatalogSettings();
    }
}
//#endregion


//#region Render Addons
function renderInstalledAddons(userAddons) {
    const container = document.getElementById('installed-addons-list');
    const template = document.getElementById('installed-addon-template');

    if (!container || !template) return;

    container.innerHTML = '';

    if (userAddons.length === 0) {
        container.innerHTML = `
            <div class="text-center py-8 bg-slate-900/30 rounded-xl border border-dashed border-slate-700/50 mt-2">
                <p class="text-sm text-slate-500 font-medium">No add-ons installed yet.</p>
            </div>
        `;
        return;
    }

    userAddons.forEach(addon => {
        const clone = template.content.cloneNode(true);
        const firstLetter = (addon.name || 'A').charAt(0).toUpperCase();

        // DOM References
        const logoImg = clone.querySelector('.addon-logo');
        const logoFallback = clone.querySelector('.addon-fallback');
        const nameEl = clone.querySelector('.addon-name');
        const versionEl = clone.querySelector('.addon-version');
        const descEl = clone.querySelector('.addon-description');

        const capabilitiesContainer = clone.querySelector('.addon-capabilities');
        const typesContainer = clone.querySelector('.addon-types');

        const addonShareBtn = clone.querySelector('.addon-share-btn');
        const configBtn = clone.querySelector('.addon-config-btn');
        const uninstallBtn = clone.querySelector('.addon-uninstall-btn');

        // 1. Text Data
        nameEl.textContent = addon.name;
        versionEl.textContent = `v${addon.version || '1.0.0'}`;

        if (addon.description) {
            descEl.textContent = addon.description;
        } else {
            descEl.classList.add('hidden');
        }

        // 2. Logo Logic
        if (addon.logo) {
            logoImg.src = addon.logo;
            logoImg.alt = `${addon.name} logo`;
            logoImg.classList.remove('hidden');
            logoFallback.classList.add('hidden');

            logoImg.onerror = () => {
                logoImg.classList.add('hidden');
                logoFallback.classList.remove('hidden');
                logoFallback.textContent = firstLetter;
            };
        } else {
            logoFallback.textContent = firstLetter;
        }

        // 3. Render Capabilities
        if (capabilitiesContainer && addon.capabilities) {
            capabilitiesContainer.innerHTML = '';
            if (addon.capabilities.streams) {
                capabilitiesContainer.innerHTML += `<span class="bg-blue-500/10 text-blue-400 text-[10px] font-bold px-2 py-0.5 rounded uppercase tracking-wider border border-blue-500/20">Streams</span>`;
            }
            if (addon.capabilities.catalogs) {
                capabilitiesContainer.innerHTML += `<span class="bg-purple-500/10 text-purple-400 text-[10px] font-bold px-2 py-0.5 rounded uppercase tracking-wider border border-purple-500/20">Catalogs</span>`;
            }
            if (addon.capabilities.meta) {
                capabilitiesContainer.innerHTML += `<span class="bg-emerald-500/10 text-emerald-400 text-[10px] font-bold px-2 py-0.5 rounded uppercase tracking-wider border border-emerald-500/20">Meta</span>`;
            }
            if (addon.capabilities.subtitles) {
                capabilitiesContainer.innerHTML += `<span class="bg-amber-500/10 text-amber-400 text-[10px] font-bold px-2 py-0.5 rounded uppercase tracking-wider border border-amber-500/20">Subtitles</span>`;
            }
            if (addon.capabilities.player || addon.capabilities.library) {
                capabilitiesContainer.innerHTML += `<span class="bg-rose-500/10 text-rose-400 text-[10px] font-bold px-2 py-0.5 rounded uppercase tracking-wider border border-rose-500/20">Tracking</span>`;
            }
        }

        if (typesContainer && addon.types && addon.types.length > 0) {
            typesContainer.innerHTML = '';
            addon.types.slice(0, 4).forEach(type => {
                typesContainer.innerHTML += `<span class="bg-slate-800 text-slate-300 text-[10px] font-bold px-2 py-0.5 rounded uppercase tracking-wider border border-slate-700/50">${type}</span>`;
            });
        }

        // 4. Wire addon share to the url
        if (addon.url) {
            addonShareBtn.classList.remove('hidden');
            addonShareBtn.addEventListener('click', async () => {
                try {
                    await navigator.clipboard.writeText(addon.url);
                    showToast("Copied your addons configuration", "success");
                } catch (err) {
                    console.error("Failed to copy URL: ", err);
                }
            });
        }

        // 5. Wire up the Configure Button (if applicable)
        if (addon.configurable && configBtn) {
            configBtn.classList.remove('hidden');
            configBtn.addEventListener('click', () => {
                const configUrl = addon.url.replace(/\/manifest\.json.*$/, '/configure');
                window.open(configUrl, '_blank');
            });
        }

        // 6. Uninstall Button (Skip for TMDB)
        if (uninstallBtn) {
            if (addon.id === "local.default.addon") {
                uninstallBtn.classList.add('hidden');
            } else {
                uninstallBtn.classList.remove('hidden');
                uninstallBtn.addEventListener('click', async () => {
                    await removeAddon(addon.url);
                });
            }
        }
        container.appendChild(clone);
    });
}

// Uninstall Addon
async function removeAddon(addonUrl) {
    const result = await uninstallAddon(addonUrl);

    if (result.success) {
        renderInstalledAddons(cachedAddons);
        showToast("Add-on uninstalled.", "success");
    } else {
        showToast(result.error || "Failed to uninstall add-on.", "error");
    }
}

export async function uninstallAddon(urlToRemove) {
    if (!urlToRemove) return { success: false, error: "No URL provided" };

    const settings = getCurrentUserSettings();
    let currentUrls = settings.addon_links || [];

    currentUrls = currentUrls.filter(url => url !== urlToRemove);

    // saveAddons handles both local settings update and Supabase sync
    await saveAddons(currentUrls);

    cachedAddons = cachedAddons.filter(addon => addon.url !== urlToRemove);

    getStorage().setItem("full_addon_data", JSON.stringify(cachedAddons));

    notifyAddonsChanged();
    return { success: true };
}
//#endregion