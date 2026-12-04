/**
 * ==========================================
 * offline.js
 * Handles OPFS downloads, saving metadata, and the Local Ghost Library
 * ==========================================
 */

import { showToast } from './config.js';
import { startPlayer } from '../streaming/player.js';
import { storageSupport, writeTextWithWorker } from '../streaming/download.js';

let expectedLocalFile = null;

//#region Fetch Saved Files

async function getDirectoryEntries(directory) {
    const entries = [];
    for await (const [name, handle] of directory.entries()) {
        if (name === 'metadata.json' || name.includes('.thumb.')) continue;
        entries.push({ name, handle });
    }
    return entries.sort((a, b) => a.name.localeCompare(b.name));
}

function createSeasonSelect(groups) {
    const select = document.createElement('select');
    select.id = 'download-season-select';
    select.setAttribute('aria-label', 'Season');
    select.className = 'min-h-11 min-w-0 max-w-full rounded-xl bg-slate-800 px-3 py-2 text-sm font-semibold text-slate-200 shadow-lg shadow-black/10 hover:bg-slate-700 cursor-pointer outline-none';

    select.innerHTML = `
      <button type="button" class="flex w-full items-center justify-between gap-3 text-left">
        <selectedcontent class="min-w-0 truncate"></selectedcontent>
        <svg class="season-dropdown-icon w-4 h-4 shrink-0 text-slate-400 transition-transform duration-200" aria-hidden="true" focusable="false" fill="none" stroke="currentColor">
          <use href="#icon-arrow"></use>
        </svg>
      </button>
    `;

    document.getElementById('season-dropdown-container')?.replaceChildren(select);
    groups.forEach(group => {
        const option = document.createElement('option');
        option.value = group.key;
        option.textContent = group.label;
        select.append(option);
    });
    return select;
}

function getSafeThumbnailUrl(thumbnailUrl) {
    try {
        const url = new URL(thumbnailUrl);
        return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
    } catch {
        return null;
    }
}

function formatFileSize(size) {
    if (size < 1024) return `${size} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let value = size / 1024;
    let unitIndex = 0;
    while (value >= 1024 && unitIndex < units.length - 1) {
        value /= 1024;
        unitIndex += 1;
    }
    return `${value.toFixed(1)} ${units[unitIndex]}`;
}

async function getShowGroups(showFolder) {
    const entries = await getDirectoryEntries(showFolder);
    const seasons = entries.filter(entry => entry.handle.kind === 'directory');
    const rootFiles = entries.filter(entry => entry.handle.kind === 'file');
    let fileThumbnails = {};

    try {
        const metadataHandle = await showFolder.getFileHandle('metadata.json');
        const metadataFile = await metadataHandle.getFile();
        const parsed = JSON.parse(await metadataFile.text());
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            fileThumbnails = parsed;
        }
    } catch (error) {
        if (error.name !== 'NotFoundError') {
            console.warn('Could not read downloaded media metadata:', error);
        }
    }

    const groups = [];
    for (const season of seasons) {
        const files = (await getDirectoryEntries(season.handle))
            .filter(entry => entry.handle.kind === 'file');
        groups.push({ key: season.name, label: season.name, files, folder: season.handle });
    }
    if (rootFiles.length) {
        groups.push({ key: 'files', label: 'Files', files: rootFiles });
    }

    return { groups, fileThumbnails };
}

function createDownloadedCard(template, fileEntry, file, thumbnailUrl, { onRemove }) {
    const card = template.cloneNode(true);
    card.dataset.artwork = 'thumbnail';
    card.setAttribute('role', 'button');
    card.setAttribute('tabindex', '0');
    card.setAttribute('aria-label', `Play ${fileEntry.name}`);
    card.title = `Play ${fileEntry.name}`;

    const removeButton = document.createElement('button');
    removeButton.type = 'button';
    removeButton.textContent = '✕';
    removeButton.title = `Delete ${fileEntry.name}`;
    removeButton.setAttribute('aria-label', `Delete ${fileEntry.name}`);
    removeButton.className =
        'absolute right-2 top-2 z-20 flex h-8 w-8 items-center justify-center rounded-full ' +
        'bg-black/70 text-sm font-bold text-white shadow-lg hover:bg-red-600 ' +
        'focus-visible:outline focus-visible:outline-2 focus-visible:outline-white cursor-pointer';

    // Don't let clicks or key presses reach the card's play handlers
    removeButton.addEventListener('click', async event => {
        event.stopPropagation();
        removeButton.disabled = true;
        try {
            await onRemove();
        } catch (error) {
            console.error(`Could not delete "${fileEntry.name}":`, error);
            showToast('Could not delete this download.', 'error');
            removeButton.disabled = false;
        }
    });
    removeButton.addEventListener('keydown', event => event.stopPropagation());

    card.classList.add('relative');
    card.append(removeButton);

    card.querySelector('.absolute.inset-0.z-10')?.remove();
    card.querySelector('.picker-episode-options')?.closest('.flex.shrink-0')?.remove();
    card.querySelector('.picker-episode-watched')?.remove();
    card.querySelector('.picker-episode-progress')?.remove();
    card.querySelector('.picker-episode-download-progress')?.parentElement?.remove();

    const badge = card.querySelector('.picker-episode-badge');
    badge.textContent = 'Downloaded';
    badge.classList.add('bg-emerald-700');
    card.querySelector('.picker-episode-extended')?.remove();
    card.querySelector('.picker-episode-size').textContent = formatFileSize(file.size);
    card.querySelector('.picker-episode-title').textContent = fileEntry.name;

    const thumbnail = getSafeThumbnailUrl(thumbnailUrl);
    const image = card.querySelector('img');
    if (thumbnail) {
        image.src = thumbnail;
        image.alt = `Thumbnail for ${fileEntry.name}`;
    } else {
        image.remove();
    }

    const playFile = () => {
        startPlayer(URL.createObjectURL(file), file.name, file, fileEntry);
    };
    card.addEventListener('click', playFile);
    card.addEventListener('keydown', event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        playFile();
    });
    return card;
}

async function renderShowContents(showFolder, showName, contents) {
    const { groups, fileThumbnails } = await getShowGroups(showFolder);
    if (!groups.length) {
        contents.textContent = 'No downloaded files.';
        contents.className = 'mt-3 text-sm text-slate-400';
        return;
    }

    const template = document.getElementById('picker-episode-card-template');
    if (!template?.content.firstElementChild) {
        throw new Error('Episode card template is unavailable.');
    }

    const header = document.createElement('div');
    header.className = 'mb-2 flex min-w-0 flex-wrap items-center justify-between gap-3';
    const heading = document.createElement('h3');
    heading.className = 'min-w-0 text-lg font-bold text-white';
    heading.textContent = showName;
    header.append(heading);
    contents.append(header);

    const selector = groups.some(group => group.folder)
        ? createSeasonSelect(groups)
        : null;
    if (selector) header.append(selector);

    const groupElement = template.content.firstElementChild.cloneNode(true);
    groupElement.querySelector('.mb-2')?.remove();
    const row = groupElement.querySelector('.picker-episode-row');
    const cardTemplate = row.querySelector('.picker-episode-card');
    row.setAttribute('aria-label', `${showName} downloaded files`);
    row.replaceChildren();
    contents.append(groupElement);

    let renderGeneration = 0;
    const renderGroup = async group => {
        const generation = ++renderGeneration;
        row.replaceChildren();
        if (!group.files.length) {
            const emptyMessage = document.createElement('p');
            emptyMessage.className = 'py-3 text-sm text-slate-400';
            emptyMessage.textContent = `No files downloaded for ${group.label}.`;
            row.append(emptyMessage);
            return;
        }

        for (const fileEntry of group.files) {
            try {
                const file = await fileEntry.handle.getFile();
                if (generation !== renderGeneration) return;
                const relativeName = group.folder
                    ? `${showFolder.name}/${group.label}/${fileEntry.name}`
                    : `${showFolder.name}/${fileEntry.name}`;
                row.append(createDownloadedCard(
                    cardTemplate,
                    fileEntry,
                    file,
                    fileThumbnails[relativeName],
                    {
                        onRemove: async () => {
                            await removeDownload({
                                parentFolder: group.folder ?? showFolder,
                                showFolder,
                                fileName: fileEntry.name,
                                relativeName,
                            });
                            group.files = group.files.filter(f => f !== fileEntry);
                            await pruneEmptyFolders(showFolder, group);
                            await loadOfflineDownloads(); // simplest way to refresh selects and empty states
                        },
                    },
                ));
            } catch (error) {
                console.error(`Could not read downloaded file "${fileEntry.name}":`, error);
            }
        }
    };

    selector?.addEventListener('change', () => {
        const selectedGroup = groups.find(group => group.key === selector.value);
        if (selectedGroup) renderGroup(selectedGroup);
    });
    if (selector) selector.value = groups[0].key;
    await renderGroup(groups[0]);
}

async function pruneEmptyFolders(showFolder, group) {
    const root = await navigator.storage.getDirectory();

    if (group.folder && !group.files.length) {
        await showFolder.removeEntry(group.label).catch(() => { });
    }

    // Anything left besides metadata.json?
    const remaining = await getDirectoryEntries(showFolder); // already skips metadata.json and .thumb.
    if (!remaining.length) {
        await root.removeEntry(showFolder.name, { recursive: true }).catch(() => { });
    }
}

async function loadOfflineDownloads() {
    const list = document.getElementById('downloads-list');
    if (!list) return;

    list.replaceChildren();
    list.setAttribute('aria-busy', 'true');

    try {
        if (!navigator.storage?.getDirectory) {
            throw new Error('This browser does not support OPFS.');
        }

        const root = await navigator.storage.getDirectory();
        const folders = (await getDirectoryEntries(root))
            .filter(entry => entry.handle.kind === 'directory');

        if (!folders.length) {
            const emptyMessage = document.createElement('p');
            emptyMessage.className = 'text-center text-slate-400';
            emptyMessage.textContent = 'No downloaded media yet.';
            list.append(emptyMessage);
            return;
        }

        for (const folder of folders) {
            const row = document.createElement('section');
            row.className = 'min-w-0 rounded-xl border border-slate-700 bg-slate-800/40 p-4';
            row.setAttribute('aria-label', `Downloaded ${folder.name}`);
            list.append(row);
            try {
                await renderShowContents(folder.handle, folder.name, row);
            } catch (error) {
                console.error(`Could not read downloaded folder "${folder.name}":`, error);
                const errorMessage = document.createElement('p');
                errorMessage.className = 'text-sm text-red-400';
                errorMessage.textContent = 'Could not read this folder.';
                row.append(errorMessage);
            }
        }
    } catch (error) {
        console.error('Could not load downloaded media:', error);
        const errorMessage = document.createElement('p');
        errorMessage.className = 'text-center text-red-400';
        errorMessage.textContent = error.message || 'Could not load downloaded media.';
        list.append(errorMessage);
    } finally {
        list.setAttribute('aria-busy', 'false');
    }
}

function initializeOfflineDownloads() {
    document.getElementById('downloads-tab')?.addEventListener('click', loadOfflineDownloads);
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initializeOfflineDownloads, { once: true });
} else {
    initializeOfflineDownloads();
}

async function removeDownload({ parentFolder, showFolder, fileName, relativeName }) {
    await parentFolder.removeEntry(fileName);

    // Remove its metadata entry (same lock name as cacheThumbnail)
    await navigator.locks.request(`opfs-meta:${showFolder.name}`, async () => {
        let handle;
        try {
            handle = await showFolder.getFileHandle('metadata.json');
        } catch {
            return;
        }
        let metadata;
        try {
            metadata = JSON.parse(await (await handle.getFile()).text());
        } catch {
            return;
        }
        if (!(relativeName in metadata)) return;
        delete metadata[relativeName];

        if (storageSupport.canCreateWritable) {
            const writer = await handle.createWritable();
            await writer.write(JSON.stringify(metadata, null, 2));
            await writer.close();
        } else if (storageSupport.createSyncAccessHandle) {
            const text = JSON.stringify(metadata, null, 2);
            if (typeof handle.createWritable === 'function') {
                const writer = await handle.createWritable();
                await writer.write(text);
                await writer.close();
            } else {
                await writeTextWithWorker(showFolder.name, 'metadata.json', text);
            }
        } else {
            throw new Error('This browser does not support OPFS writing in this context.');
        }
    });
}
//#endregion

export function triggerLocalFilePicker(expectedName = null, expectedSize = null) {
    if (expectedName) {
        expectedLocalFile = { name: expectedName, size: expectedSize };
        showToast(`Please re-select: ${expectedName}`, 'info');
    } else {
        expectedLocalFile = null;
    }
    document.getElementById('local-file-input').click();
}

export async function processLocalFile(event) {
    const file = event.target.files[0];
    if (!file) return;

    event.target.value = '';

    if (expectedLocalFile) {
        if (file.name !== expectedLocalFile.name || file.size !== expectedLocalFile.size) {
            showToast(`Incorrect file! Expected: ${expectedLocalFile.name}`, 'error');
            return;
        }
    }

    const fileBlobUrl = URL.createObjectURL(file);
    startPlayer(fileBlobUrl, file.name, file);
}