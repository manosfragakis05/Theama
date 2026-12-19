/**
 * ==========================================
 * ui.js
 * Handles Navigation and Search 
 * ==========================================
 */

import { searchLibrary, loadActiveLibrarySubTab } from '../pages/library.js';
import { searchAppLibrary } from '../pages/app-library.js';
import { stopPlayback } from '../streaming/player.js';
import { loadDiscover, searchTMDB } from '../user-addons/catalogs.js';
import { returnToMyProfile } from '../user-data/profile.js';
import { loadHome } from '../pages/home.js';
import { loadCalendar } from '../pages/calendar.js';
import { loadAniListWatchlists } from '../user-data/anilist-renderer.js';
import { shouldFetch, markClean, markDirty } from './page-manager.js';

// --- NAVIGATION & TABS ---

export function goHome() {
    stopPlayback();
    returnToMyProfile();

    document.getElementById('player-wrapper').classList.add('hidden');
    switchTab('home-page');
}

const scrollCache = new Map();
let activeTabId = null;

export function invalidateTab(...tabIds) {
    markDirty(...tabIds);
    for (const id of tabIds) {
        scrollCache.delete(id);
    }
}

export function switchTab(targetId, { force = false } = {}) {
    const targetPage = document.getElementById(targetId);
    if (!targetPage) return;

    const mainContainer = document.getElementById('app-main');

    // Close overlays cleanly if open
    const detailView = document.getElementById('full-detail-view');
    if (detailView && !detailView.classList.contains('hidden')) {
        closeMovieDetail();
    }
    const gridView = document.getElementById('catalog-grid-view');
    if (gridView && !gridView.classList.contains('hidden') && targetId !== 'catalog-grid-view') {
        closeGridView();
    }

    // Clicking the already-active tab scrolls to top and manually reloads
    if (activeTabId === targetId) {
        if (mainContainer) mainContainer.scrollTo({ top: 0, behavior: 'smooth' });
        handlePageSpecificLogic(targetId, { force: true });
        return;
    }

    // Save scroll position of the tab we are leaving
    if (activeTabId && mainContainer) {
        scrollCache.set(activeTabId, mainContainer.scrollTop);
    }

    // 1. Hide all pages
    document.querySelectorAll('.page-view').forEach(page => {
        page.classList.add('hidden');
    });

    // 2. Show target page and restore its previous scroll position
    targetPage.classList.remove('hidden');
    if (mainContainer) {
        mainContainer.scrollTop = scrollCache.get(targetId) || 0;
    }

    // 3. Sync nav button active states
    document.querySelectorAll('.nav-link').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.target === targetId);
    });

    activeTabId = targetId;

    // 4. Load page data if empty, dirty, or forced
    handlePageSpecificLogic(targetId, { force });
}

function handlePageSpecificLogic(pageId, { force = false } = {}) {
    switch (pageId) {
        case 'home-page':
            if (shouldFetch('home-page', { force })) {
                Promise.resolve(loadHome({ force }))
                    .then(() => markClean('home-page'))
                    .catch(() => {});
            }
            break;
        case 'library-page':
            loadActiveLibrarySubTab({ force });
            break;
        case 'discover-page':
            if (shouldFetch('discover-page', { force })) {
                Promise.resolve(loadDiscover({ force }))
                    .then(() => markClean('discover-page'))
                    .catch(() => {});
            }
            break;
        case 'calendar-page':
            if (shouldFetch('calendar-page', { force })) {
                Promise.resolve(loadCalendar({ force }))
                    .then(() => markClean('calendar-page'))
                    .catch(() => {});
            }
            break;
        case 'profile-page':
            if (shouldFetch('profile-page', { force })) {
                Promise.resolve(loadAniListWatchlists({ force }))
                    .then(() => markClean('profile-page'))
                    .catch(() => {});
            }
            break;
        case 'help-page':
            document.getElementById('app-main').scrollTop = 0;
            document.getElementById('help-title')?.focus({ preventScroll: true });
            break;
        case 'settings-page':
            break;
    }
}

// --- SEARCH LOGIC ---

let searchTimeout = null;

export function handleSearch(event) {
    const query = event.target.value.toLowerCase().trim();
    if (event.target.id === 'library-search-input') {
        searchLibrary(query);
        searchAppLibrary();
        return;
    }

    clearTimeout(searchTimeout);

    // 800ms debounce
    if (query.length >= 3) {
        searchTimeout = setTimeout(() => {
            searchTMDB(query);
        }, 800);
    } else {
        const globalResults = document.getElementById('global-search-results');
        if (globalResults) globalResults.classList.add('hidden');
    }
}

export function toggleSidebar() {
    const sidebar = document.getElementById('desktop-sidebar');
    sidebar.classList.toggle('collapsed');
}