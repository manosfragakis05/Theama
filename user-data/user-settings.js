import { showToast, appState } from '../services/config.js';
import { supabase } from "./db.js";
import { openPlayerSelection } from '../streaming/external-players.js';

const THEME_META_COLORS = {
    'dark-blue': '#10131b',
    'dark-gray': '#111113',
};

let userSettings = {
    addon_links: [],
    user_preferences: {
        saveKeyToCloud: false,
        torboxApiKey: "",
        saveAddonsToCloud: false,
        parseAddonLinks: false,
        playOnAdd: true,
        playFirstSource: false,
        playFirstSourceResolution: '1080p',
        playFirstSourceMaxSizeGB: null,
        // local preferences
        trustThisDevice: true,
        defaultPlayer: "Internal",
        mainTheme: "dark-blue"
    }
};

function applyMainTheme(theme) {
    const activeTheme = THEME_META_COLORS[theme] ? theme : 'dark-blue';
    document.documentElement.dataset.theme = activeTheme;

    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
        metaTheme.setAttribute('content', THEME_META_COLORS[activeTheme]);
    }

    document.querySelectorAll('[data-theme-value]').forEach((btn) => {
        const isSelected = btn.dataset.themeValue === activeTheme;
        btn.setAttribute('aria-pressed', String(isSelected));
        btn.classList.toggle('ring-2', isSelected);
        btn.classList.toggle('ring-white', isSelected);
        btn.classList.toggle('scale-110', isSelected);
    });
}

// GLOBAL GETTER AND SETTERS
export function getCurrentUserSettings() {
    return userSettings;
}

export function shouldPlayOnAdd() {
    return !appState.currentUser || userSettings.user_preferences.playOnAdd !== false;
}

export function getLibraryActionLabel() {
    return shouldPlayOnAdd() ? 'Add & Play' : 'Add to library';
}

function updatePlayOnAddUI() {
    const toggle = document.getElementById('play-on-add-toggle');
    if (toggle) {
        toggle.checked = shouldPlayOnAdd();
        toggle.disabled = !appState.currentUser;
    }
    document.getElementById('play-on-add-login-hint')?.classList.toggle('hidden', Boolean(appState.currentUser));
    const label = document.getElementById('add-library-label');
    if (label) label.textContent = getLibraryActionLabel();
}

function updatePlayFirstSourceUI() {
    const preferences = userSettings.user_preferences;
    const toggle = document.getElementById('play-first-source-toggle');
    if (toggle) toggle.checked = preferences.playFirstSource;
    const options = document.getElementById('play-first-source-options');
    if (options) options.disabled = !preferences.playFirstSource;
    const resolution = document.getElementById('play-first-source-resolution');
    if (resolution) resolution.value = preferences.playFirstSourceResolution;
    const maxSize = document.getElementById('play-first-source-max-size');
    if (maxSize) maxSize.value = preferences.playFirstSourceMaxSizeGB ?? '';
}

// 3. New Setter: Updates preferences and auto-saves
export async function updateUserPreference(key, value) {
    if (key === 'playOnAdd' && !appState.currentUser) value = true;
    userSettings.user_preferences[key] = value;
    if (key === 'playOnAdd') updatePlayOnAddUI();
    if (key.startsWith('playFirstSource')) updatePlayFirstSourceUI();
    if (key === 'mainTheme') applyMainTheme(value);
    await saveSettings({ syncCloud: key !== 'mainTheme' });
}

//#region Init Settings

// Cloud preferences will overwrite local changes when the user logs in,
// but addon saves will be upserted when the user logs in.


// Returns ONLY the cloud data if the user is logged in
export async function initializeSettings() {
    // Library metadata now lives in RAM; discard the old persistent cache.
    try {
        localStorage.removeItem('theama_meta_cache');
        sessionStorage.removeItem('theama_meta_cache');
    } catch (error) {
        console.warn('Could not remove legacy library metadata:', error);
    }
    console.log("INITIALIZING");
    if (appState.currentUser) {
        const { data: settings, error: settingsErr } = await supabase
            .from('user_data')
            .select('addon_links, user_preferences')
            .eq('id', appState.currentUser.id)
            .maybeSingle();

        if (settings && !settingsErr) {
            const storedSettings = sessionStorage.getItem('user_settings') || localStorage.getItem('user_settings');
            const localSettings = storedSettings ? JSON.parse(storedSettings) : null;

            const cloudAddons = settings.addon_links || [];

            // Update memory
            userSettings.addon_links = cloudAddons;

            const localPrefs = localSettings ? localSettings.user_preferences : userSettings.user_preferences;

            userSettings.user_preferences = {
                ...localPrefs, // Keep local defaults
                ...settings.user_preferences,      // Overwrite with cloud settings

                playOnAdd: settings.user_preferences?.playOnAdd ?? true,
                torboxApiKey: settings.user_preferences?.torboxApiKey || localPrefs.torboxApiKey,
                defaultPlayer: localPrefs.defaultPlayer ?? 'Internal',
                mainTheme: localPrefs.mainTheme ?? 'dark-blue'
            };
        } else {

            const storedSettings = sessionStorage.getItem('user_settings') || localStorage.getItem('user_settings');
            if (storedSettings) {
                userSettings = JSON.parse(storedSettings);
            }
        }
    } else {
        const storedSettings = sessionStorage.getItem('user_settings') || localStorage.getItem('user_settings');
        if (storedSettings) {
            userSettings = JSON.parse(storedSettings);
        }
    }

    // Existing saved settings may predate this preference. Guests always play on add.
    userSettings.user_preferences.playOnAdd = shouldPlayOnAdd();
    updatePlayOnAddUI();

    // Supply defaults for accounts and devices saved before automatic selection existed.
    const preferences = userSettings.user_preferences;
    preferences.playFirstSource = preferences.playFirstSource === true;
    if (!['4K', '1080p', 'other'].includes(preferences.playFirstSourceResolution)) {
        preferences.playFirstSourceResolution = '1080p';
    }
    const maxSize = Number(preferences.playFirstSourceMaxSizeGB);
    preferences.playFirstSourceMaxSizeGB = Number.isFinite(maxSize) && maxSize > 0 ? maxSize : null;
    updatePlayFirstSourceUI();

    // Update UI
    if (userSettings.user_preferences) {
        document.getElementById('cloud-key-toggle').checked = userSettings.user_preferences.saveKeyToCloud || false;
        document.getElementById('cloud-addons-toggle').checked = userSettings.user_preferences.saveAddonsToCloud || false;
        document.getElementById('trust-device-toggle').checked = userSettings.user_preferences.trustThisDevice || false;
        document.getElementById('parse-links-toggle').checked = userSettings.user_preferences.parseAddonLinks || false;
        
        const defaultPlayer = userSettings.user_preferences.defaultPlayer || 'Internal';
        const playerButton = Array.from(document.querySelectorAll('#external-player-modal .external-player-btn'))
            .find(button => button.dataset.player === defaultPlayer);
        document.getElementById('select-player-label').textContent =
            playerButton?.querySelector('.font-bold').textContent.trim() || 'Internal';

        const mainTheme = userSettings.user_preferences.mainTheme || 'dark-blue';
        userSettings.user_preferences.mainTheme = mainTheme;
        applyMainTheme(mainTheme);
    }

    attachSettingsListeners();
}

let settingsListenersAttached = false;
function attachSettingsListeners() {
    if (settingsListenersAttached) return;
    settingsListenersAttached = true;

    document.querySelectorAll('[data-theme-value]').forEach((btn) => {
        btn.addEventListener('click', () => {
            updateUserPreference('mainTheme', btn.dataset.themeValue);
        });
    });

    document.getElementById('select-player-btn').addEventListener('click', () => {
        openPlayerSelection(async (player, label) => {
            try {
                await updateUserPreference('defaultPlayer', player);
                document.getElementById('select-player-label').textContent = label;
            } catch (error) {
                console.error('Failed to save default player:', error);
                showToast('Failed to save default player.', 'error');
            }
        });
    });

    document.getElementById('cloud-key-toggle').addEventListener('click', (e) => {
        if (!appState.currentUser) {
            e.preventDefault();
            e.target.checked = false;
            showToast("Please log in to sync your API key.", "error");
            return;
        }
        userSettings.user_preferences.saveKeyToCloud = e.target.checked;
        saveSettings();
    });

    document.getElementById('cloud-addons-toggle').addEventListener('click', (e) => {
        if (!appState.currentUser) {
            e.preventDefault();
            e.target.checked = false;
            showToast("Please log in to sync add-ons to the cloud.", "error");
            return;
        }
        userSettings.user_preferences.saveAddonsToCloud = e.target.checked;
        saveSettings();
    });

    document.getElementById('trust-device-toggle').addEventListener('click', (e) => {
        // SWITCH BETWEEN SESSIONSTORAGE AND LOCALSTORAGE
        switchStorageMode(e.target.checked);
    });

    document.getElementById('parse-links-toggle').addEventListener('change', (e) => {
        userSettings.user_preferences.parseAddonLinks = e.target.checked;
        saveSettings();
    });

    document.getElementById('play-on-add-toggle').addEventListener('change', (e) => {
        updateUserPreference('playOnAdd', e.target.checked);
    });

    document.getElementById('play-first-source-toggle').addEventListener('change', (e) => {
        updateUserPreference('playFirstSource', e.target.checked);
    });

    document.getElementById('play-first-source-resolution').addEventListener('change', (e) => {
        updateUserPreference('playFirstSourceResolution', e.target.value);
    });

    document.getElementById('play-first-source-max-size').addEventListener('change', (e) => {
        const value = e.target.value.trim();
        const maxSize = value === '' ? null : Number(value);
        if (value !== '' && (!Number.isFinite(maxSize) || maxSize <= 0)) {
            showToast('Enter a maximum size greater than zero, or leave it blank for no limit.', 'error');
            updatePlayFirstSourceUI();
            return;
        }
        updateUserPreference('playFirstSourceMaxSizeGB', maxSize);
    });
}

//#region Save Settings
async function saveSettings({ syncCloud = true } = {}) {
    userSettings.user_preferences.playOnAdd = shouldPlayOnAdd();
    const storage = getStorage();

    // Store based on trustDevice
    storage.setItem('user_settings', JSON.stringify(userSettings));

    if (!syncCloud) return;

    if (appState.currentUser) {
        // Screenshot current setting so i can change the sync object without touching the RAM
        const prefsToSync = { ...userSettings.user_preferences };

        // Dont upload device trust to the cloud
        delete prefsToSync.trustThisDevice;
        // Keep players locally
        delete prefsToSync.defaultPlayer;
        // Keep theme locally
        delete prefsToSync.mainTheme;

        // Apply API Key privacy logic to the clone
        if (!prefsToSync.saveKeyToCloud) {
            prefsToSync.torboxApiKey = "";
        }

        // Build the final payload
        const payload = {
            id: appState.currentUser.id,
            user_preferences: prefsToSync
        };

        // 5. Apply Addon privacy logic
        if (userSettings.user_preferences.saveAddonsToCloud) {
            payload.addon_links = userSettings.addon_links;
        } else {
            payload.addon_links = [];
        }

        const { error } = await supabase
            .from('user_data')
            .upsert(payload);

        if (error) {
            console.error("Failed to sync settings to Supabase:", error.message);
            showToast("Failed to sync settings", "error");
        } else {
            console.log("Settings synced to Supabase successfully.");
        }
    } else {
        userSettings.user_preferences.saveKeyToCloud = false;
        userSettings.user_preferences.saveAddonsToCloud = false;
    }
}

export function getStorage() {
    const trustDevice = userSettings.user_preferences.trustThisDevice;
    return trustDevice ? localStorage : sessionStorage;
}

function switchStorageMode(trustDevice) {
    if (!trustDevice && !confirm("Any saved data will be forgotten. Data saved in your Theama account will remain, but you will have to sign back in.")) {
        document.getElementById('trust-device-toggle').checked = userSettings.user_preferences.trustThisDevice;
        return;
    }

    const sourceStorage = trustDevice ? sessionStorage : localStorage;
    const targetStorage = trustDevice ? localStorage : sessionStorage;
    const keysToMove = ['full_addon_data', 'active_queue', 'theama_anilist_session'];
    const sbTokenKey = Object.keys(sourceStorage).find(k => k.startsWith('sb-') && k.endsWith('-auth-token'))
        || Object.keys(targetStorage).find(k => k.startsWith('sb-') && k.endsWith('-auth-token'));
    if (sbTokenKey) keysToMove.push(sbTokenKey);

    userSettings.user_preferences.trustThisDevice = trustDevice;
    targetStorage.setItem('user_settings', JSON.stringify(getCurrentUserSettings()));
    sourceStorage.removeItem('user_settings');

    for (const key of keysToMove) {
        const value = sourceStorage.getItem(key) ?? targetStorage.getItem(key);
        if (value !== null) targetStorage.setItem(key, value);
        sourceStorage.removeItem(key);
    }

    if (trustDevice) {
        showToast("Data will remain in local storage", "info");
    }
}
//#endregion

//#region Conditional Data

// Save addons based on saveAddonsToCloud and trustThisDevice
export async function saveAddons(userAddons) {
    if (!userAddons) return;

    userSettings.addon_links = userAddons;

    // Save
    await saveSettings();
}

// Always save in RAM and active storage, but save in cloud if saveKeyToCloud is true
export async function saveTorboxKey(key) {
    if (!key) return;

    userSettings.user_preferences.torboxApiKey = key;
    updatePlayOnAddUI();

    await saveSettings();
}
export async function deleteTorboxKey() {
    // Wipe the key from local memory
    userSettings.user_preferences.torboxApiKey = "";
    updatePlayOnAddUI();

    await saveSettings();
}
//#endregion