/**
 * ==========================================
 * page-manager.js
 * Tracks data readiness and dirty state per page/sub-page
 * ==========================================
 */

const pageStates = new Map();

function getEntry(key) {
    if (!pageStates.has(key)) {
        pageStates.set(key, { hasData: false, dirty: false });
    }
    return pageStates.get(key);
}

export function shouldFetch(key, { force = false } = {}) {
    if (force) return true;
    const entry = getEntry(key);
    return !entry.hasData || entry.dirty;
}

export function markClean(key) {
    const entry = getEntry(key);
    entry.hasData = true;
    entry.dirty = false;
}

export function markDirty(...keys) {
    for (const key of keys) {
        getEntry(key).dirty = true;
    }
}

export function resetPageState(...keys) {
    if (keys.length === 0) {
        pageStates.clear();
        return;
    }
    for (const key of keys) {
        pageStates.delete(key);
    }
}