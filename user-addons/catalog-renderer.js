import { openMasterDetail, openCollectionGrid } from "../api";
import { addonState, rowState, fetchNextBatch, getActiveState } from "./catalogs";
import { isDragging } from './row-drag.js';
export { isDragging, initGlobalDrag } from './row-drag.js';

let activeGridCatalogId = null;
let previousScrollTop = 0; // Add this line

const ROW_DOM_CAP = 100;
const GRID_DOM_CAP = 500;

const FETCH_COOLDOWN_MS = 350;
const lastFetchTime = {};

//#region Row Controllers

// Row observers
const rowObservers = {};
const rowSentinels = {}; // containerId -> current sentinel element
const rowMessages = {};  // containerId -> current message element, if one is shown

function removeRowSentinel(containerId) {
    const sentinel = rowSentinels[containerId];
    if (!sentinel) return;
    rowObservers[containerId]?.unobserve(sentinel);
    sentinel.remove();
    delete rowSentinels[containerId];
}

function getObserverFor(containerId) {
    // Return cached observer if it already exists
    if (rowObservers[containerId]) return rowObservers[containerId];

    const rowElement = document.getElementById(containerId);
    if (!rowElement) return null;

    // Create the observer with the row as the absolute root
    const observer = new IntersectionObserver((entries) => {
        entries.forEach(entry => {
            if (entry.isIntersecting && entry.target === rowSentinels[containerId] && entry.target.isConnected) {
                observer.unobserve(entry.target);
                triggerFetch(containerId);
            }
        });
    }, {
        root: rowElement, // This is the critical line that fixes the lazy loading
        rootMargin: "0px 1000px 0px 0px",
        threshold: 0
    });

    rowObservers[containerId] = observer;
    return observer;
}
const rowScrollPositions = {}; // Tracks horizontal scroll states

const viewportObserver = new IntersectionObserver((entries) => {
    const toHydrate = [];
    const toUnload = [];

    for (const entry of entries) {
        const row = entry.target;
        const containerId = row.dataset.catalogId || row.id;
        if (!row.isConnected || document.getElementById(containerId) !== row) continue;
        const catalogObject = getActiveState(containerId);
        if (!catalogObject) continue;

        if (entry.isIntersecting) {
            toHydrate.push({ row, containerId, catalogObject });
        } else if (row.childElementCount > 0) {
            // Read pass: measure heights before mutating DOM
            toUnload.push({ row, containerId, height: row.offsetHeight, scrollLeft: row.scrollLeft });
        }
    }

    // Write pass: unload off-screen rows without layout thrashing
    for (const { row, containerId, height, scrollLeft } of toUnload) {
        row.style.minHeight = `${height}px`;
        rowScrollPositions[containerId] = scrollLeft;
        removeRowSentinel(containerId);
        delete rowMessages[containerId];
        row.replaceChildren();
    }

    for (const { row, containerId, catalogObject } of toHydrate) {
        if (!catalogObject.items || catalogObject.items.length === 0) {
            triggerFetch(containerId);
        } else if (row.childElementCount === 0) {
            renderCardsToRow(itemsForRehydration(catalogObject, ROW_DOM_CAP), containerId, catalogObject.hasMore);
            row.scrollLeft = rowScrollPositions[containerId] || 0;
        }
    }
}, { root: null, rootMargin: "800px 0px 800px 0px", threshold: 0 });

const gridTriggerObserver = new IntersectionObserver((entries, observer) => {
    entries.forEach(entry => {
        if (entry.isIntersecting) {
            const containerId = entry.target.dataset.containerId;
            observer.unobserve(entry.target);
            triggerFetch(containerId);
        }
    });
}, {
    root: null,
    rootMargin: "0px 0px 800px 0px",
    threshold: 0
});

// Disconnect the observers
export function destroyObserver(containerId) {
    if (rowObservers[containerId]) {
        rowObservers[containerId].disconnect();
        delete rowObservers[containerId];
    }
}
//#endregion

//#region Renderers
const fetchTimeouts = {};

function triggerFetch(containerId) {
    const now = Date.now();
    const last = lastFetchTime[containerId] || 0;
    const elapsed = now - last;

    if (elapsed >= FETCH_COOLDOWN_MS) {
        lastFetchTime[containerId] = now;
        if (fetchTimeouts[containerId]) {
            clearTimeout(fetchTimeouts[containerId]);
            delete fetchTimeouts[containerId];
        }
        fetchNextBatch(containerId);
    } else if (!fetchTimeouts[containerId]) {
        fetchTimeouts[containerId] = setTimeout(() => {
            delete fetchTimeouts[containerId];
            triggerFetch(containerId);
        }, FETCH_COOLDOWN_MS - elapsed);
    }
}

const ROW_CARD_CLASSES = ["w-32", "md:w-48", "flex-none"];

function setCardLayout(card, isGrid) {
    if (isGrid) {
        card.classList.remove(...ROW_CARD_CLASSES);
    } else {
        card.classList.add(...ROW_CARD_CLASSES);
    }
}

// catalog-renderer.js — bounded card cache, real cap, and batched reads/writes
function getOrCreateCard(item, catalogObject) {
    if (!catalogObject.cardEls) catalogObject.cardEls = new Map();
    const key = String(item.id);
    let card = catalogObject.cardEls.get(key);
    if (card) return card;

    card = createCardElement(item, catalogObject);
    if (card) {
        if (catalogObject.cardEls.size >= ROW_DOM_CAP) {
            const oldestKey = catalogObject.cardEls.keys().next().value;
            catalogObject.cardEls.delete(oldestKey);
        }
        catalogObject.cardEls.set(key, card);
    }
    return card;
}

function itemsForRehydration(catalogObject, cap) {
    const items = catalogObject.items || [];
    return items.length > cap ? items.slice(0, cap) : items;
}

export function renderSelectedCatalog() {
    const typeSelect = document.getElementById('discover-type-select');
    const catalogSelect = document.getElementById('discover-catalog-select');
    const container = document.getElementById('dynamic-catalogs-container');

    if (!catalogSelect || !container || !typeSelect) return;

    // Tear down observers for every row currently on screen before removing
    container.querySelectorAll('.catalog-row, .search-row').forEach(rowEl => {
        teardownRow(rowEl.id);
    });

    // Clear the screen (Detached DOM nodes remain safe in our state objects)
    container.replaceChildren();

    const selectedId = catalogSelect.value;
    const selectedType = typeSelect.value;

    // Create a fragment for batch DOM insertions
    const fragment = document.createDocumentFragment();

    // Route A: Render everything
    if (selectedId === 'all') {
        if (rowState[selectedType]) {
            Object.values(rowState[selectedType]).forEach(catalogObject => {
                injectCatalogShell(catalogObject, fragment);
            });
        }
        if (addonState[selectedType]) {
            Object.values(addonState[selectedType]).forEach(catalogObject => {
                injectCatalogShell(catalogObject, fragment);
            });
        }
    }
    // Route B: Single catalog
    else {
        const catalogObject = getActiveState(selectedId);
        if (catalogObject) {
            injectCatalogShell(catalogObject, fragment);
        }
    }

    // Paint everything to the screen in a single operation
    container.appendChild(fragment);
}

// Cache the template
let cachedTemplate = null;
// Create poster cards
function createCardElement(item, catalogObject) {
    if (!cachedTemplate) cachedTemplate = document.getElementById("poster-card-template");
    if (!cachedTemplate || !item) return null;

    const clone = cachedTemplate.content.cloneNode(true);
    const card = clone.querySelector(".poster-card");
    const img = clone.querySelector(".poster-img");
    const titleEl = clone.querySelector(".poster-title");
    const yearEl = clone.querySelector(".poster-year");

    // 1. Core Media Data (from the item)
    card.dataset.id = item.id;
    card.dataset.type = item.type;
    card.dataset.title = item.title;
    card.dataset.year = item.year;

    // 2. Routing Data (from the catalogObject!)
    if (catalogObject && catalogObject.containerId) {
        card.dataset.containerId = catalogObject.containerId;
    }

    // Populate text
    titleEl.textContent = item.title;
    if (item.year && item.year !== "N/A") {
        yearEl.textContent = item.year;
        yearEl.classList.remove("hidden");
    }

    img.alt = item.title;
    img.loading = "lazy";
    img.decoding = "async";
    img.src = item.poster;

    return card;
}

export function renderRow(newItems, catalogObject) {
    const containerId = catalogObject.containerId;
    const row = document.getElementById(containerId);
    const paintingGrid = activeGridCatalogId === containerId;

    if (!row && !paintingGrid) return;

    if (row && rowMessages[containerId]) {
        rowMessages[containerId].remove();
        delete rowMessages[containerId];
    }

    if (!newItems || newItems.length === 0) {
        console.error("Received empty catalog");
        if (row) showRowMessage(containerId, "No items found");
        return;
    }

    if (paintingGrid) {
        renderCardsToGrid(newItems, catalogObject.hasMore, containerId);
    } else if (row) {
        renderCardsToRow(newItems, containerId, catalogObject.hasMore);
    }
}

export function renderCardsToRow(items, containerId, hasMore) {
    const row = document.getElementById(containerId);
    if (!row || !Array.isArray(items)) return;

    const catalogObject = getActiveState(containerId);
    if (!catalogObject) return;

    removeRowSentinel(containerId);

    const fragment = document.createDocumentFragment();
    items.forEach(item => {
        const card = getOrCreateCard(item, catalogObject);
        if (card) {
            setCardLayout(card, false);
            fragment.appendChild(card); // re-parents it if it was in the grid
        }
    });
    row.appendChild(fragment);

    if (hasMore) {
        const sentinel = document.createElement("div");
        sentinel.className = "scroll-sentinel w-1 flex-none";
        sentinel.dataset.containerId = containerId; // Add this line
        row.appendChild(sentinel);

        const observer = getObserverFor(containerId);
        if (observer) observer.observe(sentinel);
        rowSentinels[containerId] = sentinel;
    }
}

export function teardownRow(containerId) {
    if (activeGridCatalogId === containerId) closeGridView();
    const rowEl = document.getElementById(containerId);
    if (rowEl) viewportObserver.unobserve(rowEl);
    destroyObserver(containerId);
    removeRowSentinel(containerId);
    delete rowMessages[containerId];
    delete rowScrollPositions[containerId];
    delete lastFetchTime[containerId];

    // 1. Clear pending timeouts to stop ghost fetches
    if (fetchTimeouts[containerId]) {
        clearTimeout(fetchTimeouts[containerId]);
        delete fetchTimeouts[containerId];
    }

    const catalogObject = getActiveState(containerId);
    if (catalogObject) {
        if (catalogObject.loading) catalogObject.abortController?.abort();
        // 2. Free detached DOM nodes from memory
        catalogObject.cardEls?.clear();
    }
}

let gridTriggerEl = null; // the one card currently armed to fetch the next page
function renderCardsToGrid(items, hasMore, containerId) {
    const gridContent = document.getElementById("catalog-grid-content");
    if (!gridContent || !Array.isArray(items)) return;

    const catalogObject = getActiveState(containerId);
    if (!catalogObject) return;

    if (gridTriggerEl) {
        gridTriggerObserver.unobserve(gridTriggerEl);
        gridTriggerEl.classList.remove("load-trigger");
        gridTriggerEl = null;
    }

    const fragment = document.createDocumentFragment();
    items.forEach(item => {
        const card = getOrCreateCard(item, catalogObject);
        if (card) {
            setCardLayout(card, true);
            fragment.appendChild(card); // re-parents it if it was in the row
        }
    });
    gridContent.appendChild(fragment);

    const triggerCard = gridContent.lastElementChild;
    if (hasMore && triggerCard) {
        triggerCard.classList.add("load-trigger");
        triggerCard.dataset.containerId = containerId;
        gridTriggerObserver.observe(triggerCard);
        gridTriggerEl = triggerCard;
    }
}

let isClickListenerAttached = false;

export function initGlobalClickListener() {
    if (isClickListenerAttached) return;

    const container = document.getElementById("app-main");
    if (!container) return;

    container.addEventListener("click", (e) => {
        // Prevent accidental clicks while dragging
        if (isDragging) {
            e.preventDefault();
            return;
        }

        // Poster Clicks
        const card = e.target.closest(".poster-card");
        if (card) {
            const { id, containerId } = card.dataset; // type is preserved per-item
            const catalog = getActiveState(containerId);
            const fullItem = catalog?.items?.find(item => String(item.id) === String(id)) || {};

            const isCollection = String(id).includes('tvdbc:');
            const mediaPayload = {
                ...card.dataset,
                ...fullItem,
                baseUrl: catalog?.baseUrl,
                addonName: catalog?.addonName,
            };

            if (isCollection) {
                openCollectionGrid(mediaPayload);
            } else {
                // Normal behavior
                openMasterDetail(mediaPayload);
            }
            return;
        }

        // Grid catalog view
        const optionsBtn = e.target.closest(".catalog-show-options");
        if (optionsBtn) {
            const section = optionsBtn.closest(".catalog-section");
            if (!section) return;

            const rowEl = section.querySelector(".catalog-row");
            if (!rowEl) return;

            const catalogObject = getActiveState(rowEl.id);

            if (catalogObject) {
                catalogGridView(catalogObject);
            }
            return;
        }
    });

    isClickListenerAttached = true;
}
//#endregion

// Inject the empty rows for the observer (catalogObject is addonState)
let cachedRowTemplate = null;
export function injectCatalogShell(catalogObject, targetContainer) {
    const container = targetContainer || document.getElementById("dynamic-catalogs-container");
    if (!container) return;

    if (!cachedRowTemplate) {
        cachedRowTemplate = document.getElementById("catalog-row-template");
    }

    const clone = cachedRowTemplate.content.cloneNode(true);
    const shellNode = clone.firstElementChild;

    const titleEl = shellNode.querySelector(".catalog-title");
    if (titleEl) titleEl.textContent = catalogObject.title;

    const optionsBtn = shellNode.querySelector(".catalog-show-options");
    if (optionsBtn) {
        const text = optionsBtn.querySelector(".btn-text");

        if (catalogObject.hasOptions) {
            text.textContent = "Explore Options";
        } else {
            text.textContent = "Browse";
        }
    }

    const rowEl = shellNode.querySelector(".catalog-row");
    if (rowEl) rowEl.id = catalogObject.containerId;

    container.appendChild(shellNode);

    // IntersectionObserver already delivers asynchronously, including for fragments.
    // A timer here could observe a detached row after teardown had already run.
    if (rowEl) viewportObserver.observe(rowEl);
}

export function populateTypeDropdown(typesList) {
    const select = document.getElementById('discover-type-select');
    if (!select) return;

    select.replaceChildren();

    typesList.forEach(type => {
        const option = document.createElement('option');
        option.value = type;
        option.textContent = type.charAt(0).toUpperCase() + type.slice(1);
        select.appendChild(option);
    });
}

export function populateCatalogDropdown(catalogsList) {
    const select = document.getElementById('discover-catalog-select');
    if (!select) return;

    select.replaceChildren();

    // 1. Inject the 'All' option first
    const allOption = document.createElement('option');
    allOption.value = 'all';
    allOption.textContent = 'All Catalogs';
    allOption.className = 'font-bold';
    select.appendChild(allOption);

    // 2. Iterate the flattened list directly
    catalogsList.forEach(catalog => {
        const option = document.createElement('option');
        option.value = catalog.containerId;
        option.textContent = `${catalog.addonName} - ${catalog.title}`;
        select.appendChild(option);
    });
}

export function rearmObservers(containerId, hasMore) {
    renderCardsToRow([], containerId, hasMore);

    if (activeGridCatalogId === containerId) {
        renderCardsToGrid([], hasMore, containerId);
    }
}

// Full grid view
let activePage = null;
export function catalogGridView(catalogObject) {
    const gridView = document.getElementById("catalog-grid-view");
    const gridContent = document.getElementById("catalog-grid-content");
    const scrollContainer = document.getElementById("app-main");

    if (!gridView || !gridContent || !catalogObject || !scrollContainer) return;

    // Save position before scrolling to top
    previousScrollTop = scrollContainer.scrollTop;
    scrollContainer.scrollTo(0, 0);

    document.getElementById("app-main").scrollTo(0, 0);

    activePage = document.querySelector(".page-view:not(.hidden)");
    if (activePage) activePage.classList.add("hidden");

    document.getElementById("catalog-grid-title").textContent = catalogObject.title;

    const subtitle = document.getElementById("catalog-grid-subtitle");
    if (catalogObject.addonName) {
        subtitle.textContent = catalogObject.addonName;
        subtitle.classList.remove("hidden");
    } else {
        subtitle.classList.add("hidden");
    }

    gridView.classList.remove("hidden");

    if (gridTriggerEl) {
        gridTriggerObserver.unobserve(gridTriggerEl);
        gridTriggerEl.classList.remove("load-trigger"); // Added cleanup
        gridTriggerEl = null;
    }
    activeGridCatalogId = catalogObject.containerId;

    // Load options
    const dropDown = document.getElementById("grip-options-dropdown");
    const optionDef = catalogObject.extra?.find(param => Array.isArray(param.options) && param.options.length > 0);
    const hasMultipleOptions = Boolean(catalogObject.hasOptions && optionDef?.options.length > 1);

    if (!hasMultipleOptions) {
        document.getElementById("grid-options-select")?.replaceChildren();
    }
    dropDown?.classList.toggle("hidden", !hasMultipleOptions);
    if (hasMultipleOptions) populateOptionsDropdown(catalogObject);

    if (catalogObject.items && catalogObject.items.length > 0) {
        renderCardsToGrid(itemsForRehydration(catalogObject, GRID_DOM_CAP), catalogObject.hasMore, catalogObject.containerId);
    } else if (catalogObject.hasMore) {
        fetchNextBatch(catalogObject.containerId);
    }
}

function populateOptionsDropdown(catalogObject) {
    const dropDown = document.getElementById("grid-options-select");
    if (!dropDown) return;

    dropDown.replaceChildren();

    const optionDef = catalogObject.extra.find(param => Array.isArray(param.options) && param.options.length > 0);

    if (optionDef) {
        optionDef.options.forEach(opt => {
            const optionEl = document.createElement("option");
            optionEl.value = opt;
            optionEl.textContent = opt;
            dropDown.appendChild(optionEl);
        });

        // Ensure the dropdown shows the currently active option if it exists
        if (catalogObject.selectedOption) {
            dropDown.value = catalogObject.selectedOption;
        }

        // Attach listener safely
        dropDown.removeEventListener("change", handleOptionChange);
        dropDown.addEventListener("change", handleOptionChange);
    }
}

function handleOptionChange(e) {
    if (!activeGridCatalogId) return;

    const catalogObject = getActiveState(activeGridCatalogId);
    if (!catalogObject) return;

    // 1. Save the newly selected option
    catalogObject.selectedOption = e.target.value;

    // 2. Wipe existing data and reset pagination
    catalogObject.items = [];
    catalogObject.idSet = new Set();
    catalogObject.skip = 0;
    catalogObject.page = 1;
    catalogObject.hasMore = true;
    catalogObject.cardEls?.clear();

    // 3. Clear the grid UI
    const gridContent = document.getElementById("catalog-grid-content");
    if (gridContent) gridContent.replaceChildren();

    // 4. Fetch the fresh batch
    fetchNextBatch(catalogObject.containerId);
}

export function closeGridView() {
    const gridView = document.getElementById("catalog-grid-view");
    if (gridView) gridView.classList.add("hidden");

    if (gridTriggerEl) {
        gridTriggerObserver.unobserve(gridTriggerEl);
        gridTriggerEl.classList.remove("load-trigger"); // Removes the lingering margin
        gridTriggerEl = null;
    }

    const containerId = activeGridCatalogId;
    const catalogObject = containerId ? getActiveState(containerId) : null;
    activeGridCatalogId = null;

    if (activePage) {
        activePage.classList.remove("hidden");
        activePage = null;
    }

    if (catalogObject) {
        renderCardsToRow(itemsForRehydration(catalogObject, ROW_DOM_CAP), containerId, catalogObject.hasMore);

        const gridContent = document.getElementById("catalog-grid-content");
        if (gridContent) {
            gridContent.querySelectorAll('.poster-card').forEach(card => {
                catalogObject.cardEls?.delete(card.dataset.id);
            });
            gridContent.replaceChildren();
        }
    }

    // Restore previous scroll position upon closing
    const scrollContainer = document.getElementById("app-main");
    if (scrollContainer) {
        scrollContainer.scrollTo(0, previousScrollTop);
    }
}

// Row message
export function showRowMessage(containerId, message = "No results found.") {
    const row = document.getElementById(containerId);
    if (!row) return;

    removeRowSentinel(containerId);
    getActiveState(containerId)?.cardEls?.clear();
    row.innerHTML = `<p class="text-slate-500 pl-2 text-sm mt-4">${message}</p>`;
    rowMessages[containerId] = row.firstElementChild;
}
