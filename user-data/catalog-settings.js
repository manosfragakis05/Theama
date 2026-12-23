import { showToast } from '../services/config.js';
import { getCurrentUserSettings, updateUserPreference } from './user-settings.js';
import { getAllWatchlists } from './profile.js';
import { rowState, addonState, initCustomCatalogsState, getCatalogProviders } from '../user-addons/catalogs.js';
import { markDirty } from '../utils/page-manager.js';

export const DEFAULT_HOME_CATALOG_IDS = [
    'tmdb:movie:trending-movies-row',
    'tmdb:series:trending-shows-row',
];

let cachedWatchlists = [];
let draftCatalogIds = [];

function hasPendingChanges() {
    const saved = getConfiguredHomeCatalogIds();
    if (draftCatalogIds.length !== saved.length) return true;
    return draftCatalogIds.some((id, index) => id !== saved[index]);
}

function updateSaveButtonState() {
    const saveBtn = document.getElementById('save-home-catalogs-btn');
    if (saveBtn) {
        saveBtn.disabled = !hasPendingChanges();
    }
}

// Fetch only list metadata (id, name, is_private) from the `lists` table
export async function loadWatchlistsForCatalogSettings() {
    try {
        cachedWatchlists = (await getAllWatchlists()) || [];
    } catch (err) {
        console.error('Failed to load watchlists for catalog settings:', err);
        cachedWatchlists = [];
    }
    return cachedWatchlists;
}

// Unified Catalog Registry (TMDB + Watchlists + Installed Add-ons)
export function getAllAvailableCatalogs() {
    const registry = new Map();

    // A. Built-in TMDB rows from rowState
    for (const [type, catalogs] of Object.entries(rowState)) {
        if (type === 'other') continue;
        for (const [key, cat] of Object.entries(catalogs)) {
            const id = `tmdb:${type}:${key}`;
            registry.set(id, {
                id,
                title: cat.title,
                source: 'TMDB',
                type,
                kind: 'tmdb',
                ref: cat,
            });
        }
    }

    // B. User Watchlists (Favourites + Custom Lists from `lists` table)
    for (const list of cachedWatchlists) {
        if (!list) continue;
        const isFavourites = list.name?.toLowerCase() === 'favourites';
        const id = isFavourites ? 'watchlist:favourites' : `watchlist:${list.id}`;

        const is_private = list.is_private ? 'Private' : 'Public';

        registry.set(id, {
            id,
            title: list.name,
            source: 'Watchlists',
            type: is_private,
            kind: 'watchlist',
            ref: list,
        });
    }

    // C. Installed Stremio add-on catalogs
    if (Object.keys(addonState).length === 0) {
        initCustomCatalogsState();
    }

    const providers = getCatalogProviders() || [];
    const addonIdByUrl = new Map(
        providers
            .filter((a) => a.url && a.id !== 'local.default.addon')
            .map((a) => [a.url.replace(/\/manifest\.json$/, ''), a.id])
    );

    for (const [type, catalogs] of Object.entries(addonState)) {
        for (const cat of Object.values(catalogs)) {
            const manifestId = addonIdByUrl.get(cat.baseUrl) || cat.addonName;
            const id = `addon:${manifestId}:${type}:${cat.urlId}`;
            registry.set(id, {
                id,
                title: cat.title,
                source: cat.addonName,
                type,
                kind: 'addon',
                ref: cat,
            });
        }
    }

    return registry;
}

export function getConfiguredHomeCatalogIds() {
    const prefs = getCurrentUserSettings().user_preferences || {};
    if (Array.isArray(prefs.homeCatalogs)) {
        return [...prefs.homeCatalogs];
    }
    return [...DEFAULT_HOME_CATALOG_IDS];
}

// Page Navigation Helpers
let activePage;
async function openCatalogSettingsPage() {
    activePage = document.querySelector(".page-view:not(.hidden)");
    activePage.classList.add('hidden');
    const page = document.getElementById('catalog-settings-page');
    if (!page) return;

    page.classList.remove('hidden');
    document.getElementById('app-main')?.scrollTo({ top: 0 });
    document.getElementById('catalog-settings-title')?.focus();

    await loadWatchlistsForCatalogSettings();
    draftCatalogIds = getConfiguredHomeCatalogIds();
    renderCatalogSettings();
}

export function closeCatalogSettingsPage() {
    document.getElementById('catalog-settings-page')?.classList.add('hidden');
    activePage?.classList.remove('hidden');
    document.getElementById('app-main')?.scrollTo({ top: 0 });
    document.getElementById('customize-addon-btn')?.focus();
}

// Label & Dropdown Helpers
function formatTypeLabel(type) {
    if (!type) return '';
    return type.charAt(0).toUpperCase() + type.slice(1);
}

function formatCatalogLabel(item) {
    return `${item.title} - ${formatTypeLabel(item.type)} - ${item.source}`;
}

function populateAddonFilterDropdown(selectEl, registry) {
    if (!selectEl) return;

    const previousValue = selectEl.value;
    const sources = Array.from(new Set(Array.from(registry.values()).map((item) => item.source)));

    selectEl.innerHTML = '';

    const allOption = document.createElement('option');
    allOption.value = '';
    allOption.textContent = 'All Add-ons';
    selectEl.appendChild(allOption);

    sources.forEach((source) => {
        const option = document.createElement('option');
        option.value = source;
        option.textContent = source;
        selectEl.appendChild(option);
    });

    selectEl.value = sources.includes(previousValue) ? previousValue : '';
}

// Settings UI Renderer
export function renderCatalogSettings() {
    const activeContainer = document.getElementById('active-home-catalogs');
    const availableContainer = document.getElementById('available-home-catalogs');
    const countEl = document.getElementById('active-catalogs-count');
    const addonSelect = document.getElementById('catalog-settings-addon-select');

    if (!activeContainer || !availableContainer) return;

    const registry = getAllAvailableCatalogs();
    populateAddonFilterDropdown(addonSelect, registry);

    const selectedSource = addonSelect?.value || '';
    const activeIds = draftCatalogIds;
    const activeSet = new Set(activeIds);

    // Render Active (Ordered) List
    activeContainer.innerHTML = '';
    const validActiveItems = activeIds
        .map((id) => registry.get(id))
        .filter(Boolean);

    if (countEl) countEl.textContent = String(validActiveItems.length);

    if (validActiveItems.length === 0) {
        activeContainer.innerHTML = `
            <div class="text-center py-8 border border-dashed border-slate-700/60 rounded-xl">
                <p class="text-sm text-slate-400 font-medium">No catalogs selected for Home.</p>
                <p class="text-xs text-slate-500 mt-1">Add rows from the available list below.</p>
            </div>
        `;
    } else {
        validActiveItems.forEach((item, index) => {
            activeContainer.appendChild(
                createActiveRowElement(item, index, validActiveItems.length)
            );
        });
    }

    // Render Available (Unselected) List
    availableContainer.innerHTML = '';
    const availableItems = Array.from(registry.values()).filter((item) => {
        if (activeSet.has(item.id)) return false;
        if (selectedSource && item.source !== selectedSource) return false;
        return true;
    });

    if (availableItems.length === 0) {
        availableContainer.innerHTML = `
            <p class="text-center text-sm text-slate-500 py-6">
                ${selectedSource ? `No remaining items in ${escapeHtml(selectedSource)}.` : 'All available catalogs are already on your Home screen.'}
            </p>
        `;
    } else {
        availableItems.forEach((item) => {
            availableContainer.appendChild(createAvailableRowElement(item));
        });
    }

    updateSaveButtonState();
}

function createActiveRowElement(item, index, total) {
    const row = document.createElement('div');
    const label = formatCatalogLabel(item);

    row.dataset.catalogId = item.id;
    row.className =
        'catalog-sort-row flex items-center gap-3 p-3 rounded-xl bg-slate-900/80 border border-slate-700/60 select-none transition-colors';

    row.innerHTML = `
        <button type="button" data-drag-handle aria-label="Drag to reorder ${escapeHtml(label)}"
            class="cursor-grab active:cursor-grabbing touch-none p-1.5 text-slate-500 hover:text-slate-200 rounded-lg shrink-0">
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <circle cx="9" cy="6" r="1.5"/><circle cx="15" cy="6" r="1.5"/>
                <circle cx="9" cy="12" r="1.5"/><circle cx="15" cy="12" r="1.5"/>
                <circle cx="9" cy="18" r="1.5"/><circle cx="15" cy="18" r="1.5"/>
            </svg>
        </button>

        <span title="${escapeHtml(label)}"
            class="min-w-0 flex-1 text-sm font-semibold text-white line-clamp-2 leading-snug">
            ${escapeHtml(label)}
        </span>

        <div class="flex items-center gap-1 shrink-0">
            <button type="button" data-action="move-up" ${index === 0 ? 'disabled' : ''}
                aria-label="Move up" title="Move up"
                class="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 disabled:opacity-30 disabled:pointer-events-none">
                <svg class="w-4 h-4 rotate-180" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <use href="#icon-arrow"></use>
                </svg>
            </button>
            <button type="button" data-action="move-down" ${index === total - 1 ? 'disabled' : ''}
                aria-label="Move down" title="Move down"
                class="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 disabled:opacity-30 disabled:pointer-events-none">
                <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <use href="#icon-arrow"></use>
                </svg>
            </button>
            <button type="button" data-action="remove"
                aria-label="Remove ${escapeHtml(label)}" title="Remove from Home"
                class="p-1.5 rounded-lg text-slate-400 hover:text-red-400 hover:bg-red-500/10 ml-1">
                <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <use href="#icon-close"></use>
                </svg>
            </button>
        </div>
    `;

    row.querySelector('[data-action="move-up"]')?.addEventListener('click', () => moveCatalog(item.id, -1));
    row.querySelector('[data-action="move-down"]')?.addEventListener('click', () => moveCatalog(item.id, 1));
    row.querySelector('[data-action="remove"]')?.addEventListener('click', () => removeCatalogFromHome(item.id));

    return row;
}

function createAvailableRowElement(item) {
    const row = document.createElement('div');
    const label = formatCatalogLabel(item);

    row.className =
        'flex items-center justify-between gap-3 p-3 rounded-xl bg-slate-900/50 hover:bg-slate-900/80 border border-slate-800 transition-colors';

    row.innerHTML = `
        <span title="${escapeHtml(label)}"
            class="min-w-0 flex-1 text-sm font-medium text-slate-200 line-clamp-2 leading-snug">
            ${escapeHtml(label)}
        </span>

        <button type="button"
            class="shrink-0 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-blue-600 text-xs font-bold text-slate-200 hover:text-white border border-slate-700 hover:border-blue-500 transition-colors">
            + Add
        </button>
    `;

    row.querySelector('button')?.addEventListener('click', () => addCatalogToHome(item.id));
    return row;
}

// State Mutations + Auto-Sync to Supabase

// State Mutations (updates local draft only)
async function saveCatalogOrder(ids = draftCatalogIds) {
    const saveBtn = document.getElementById('save-home-catalogs-btn');
    if (saveBtn) saveBtn.disabled = true;

    try {
        await updateUserPreference('homeCatalogs', [...ids]);
        draftCatalogIds = [...ids];
        markDirty('home:catalogs', 'home-page');
        showToast('Home catalogs saved.', 'success');
    } catch (err) {
        console.error('Failed to save home catalogs:', err);
        showToast('Failed to save home catalogs.', 'error');
    } finally {
        renderCatalogSettings(); // Re-syncs Save button disabled state
    }
}

function addCatalogToHome(catalogId) {
    if (draftCatalogIds.includes(catalogId)) return;
    draftCatalogIds.push(catalogId);
    renderCatalogSettings();
}

function removeCatalogFromHome(catalogId) {
    draftCatalogIds = draftCatalogIds.filter((id) => id !== catalogId);
    renderCatalogSettings();
}

function moveCatalog(catalogId, delta) {
    const index = draftCatalogIds.indexOf(catalogId);
    const targetIndex = index + delta;
    if (index === -1 || targetIndex < 0 || targetIndex >= draftCatalogIds.length) return;

    [draftCatalogIds[index], draftCatalogIds[targetIndex]] = [
        draftCatalogIds[targetIndex],
        draftCatalogIds[index],
    ];
    renderCatalogSettings();
}

// Pointer-Based Drag-and-Place
function initPointerReorder(container) {
    let draggedRow = null;

    container.addEventListener('pointerdown', (e) => {
        const handle = e.target.closest('[data-drag-handle]');
        if (!handle) return;

        const row = handle.closest('.catalog-sort-row');
        if (!row) return;

        e.preventDefault();
        draggedRow = row;
        handle.setPointerCapture(e.pointerId);

        row.classList.add('ring-2', 'ring-blue-500', 'bg-slate-800', 'z-10');
    });

    container.addEventListener('pointermove', (e) => {
        if (!draggedRow) return;

        const siblings = Array.from(container.querySelectorAll('.catalog-sort-row')).filter(
            (el) => el !== draggedRow
        );

        const nextSibling = siblings.find((sibling) => {
            const rect = sibling.getBoundingClientRect();
            return e.clientY < rect.top + rect.height / 2;
        });

        container.insertBefore(draggedRow, nextSibling || null);
    });

    const finishDrag = () => {
        if (!draggedRow) return;
        draggedRow.classList.remove('ring-2', 'ring-blue-500', 'bg-slate-800', 'z-10');
        draggedRow = null;

        draftCatalogIds = Array.from(container.querySelectorAll('.catalog-sort-row'))
            .map((el) => el.dataset.catalogId)
            .filter(Boolean);

        updateSaveButtonState();
    };

    container.addEventListener('pointerup', finishDrag);
    container.addEventListener('pointercancel', finishDrag);
}

// One-Time Listener Setup
let initialized = false;
export function initCatalogSettings() {
    if (initialized) return;
    initialized = true;

    // Also attach to the home page button
    document.getElementById('customize-home-btn')?.addEventListener('click', openCatalogSettingsPage);
    document.getElementById('customize-addon-btn')?.addEventListener('click', openCatalogSettingsPage);

    document.getElementById('close-catalog-settings-btn')?.addEventListener('click', closeCatalogSettingsPage);

    document.getElementById('catalog-settings-addon-select')?.addEventListener('change', () => {
        renderCatalogSettings();
    });

    document.getElementById('save-home-catalogs-btn')?.addEventListener('click', () => {
        if (hasPendingChanges()) saveCatalogOrder();
    });

    document.getElementById('reset-home-catalogs-btn')?.addEventListener('click', async () => {
        await saveCatalogOrder([...DEFAULT_HOME_CATALOG_IDS]);
        showToast('Home catalogs reset to defaults.', 'info');
    });

    const activeContainer = document.getElementById('active-home-catalogs');
    if (activeContainer) initPointerReorder(activeContainer);
}

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}