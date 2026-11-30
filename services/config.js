/**
 * ==========================================
 * config.js
 * Global Constants, State, Utilities
 * ==========================================
 */

//#region Constants
if (!import.meta.env.VITE_TMDB_KEY) {
    console.warn("Missing TMDB Key in .env file!");
}

export const TMDB_KEY = import.meta.env.VITE_TMDB_KEY;

export const MY_PROXY = import.meta.env.VITE_MY_PROXY;

export const SUPABASEURL = import.meta.env.VITE_SUPABASE_URL;
export const SUPABASEKEY = import.meta.env.VITE_SUPABASE_ANON_KEY;
//#endregion

//#region Global State
export const appState = {
    clickCooldown: false,
    allTorrents: [],
    currentTorrentId: null,
    currentUser: null
};
//#endregion

//#region Core Utilities
// Cloudflare Proxy Fetcher
export async function smartFetch(targetUrl, options = {}) {
    const { proxyMode, ...fetchOptions } = options;
    const mode = proxyMode ? `&mode=${encodeURIComponent(proxyMode)}` : '';
    return fetch(MY_PROXY + encodeURIComponent(targetUrl) + mode, fetchOptions);
}

// GLOBAL NOTIFICATION UI
export function showToast(message, type = 'info') {
    const container = document.getElementById('toast-container');
    if (!container) return;

    const toast = document.createElement('div');

    let bgColors = "bg-blue-600/60 border-blue-400/30 shadow-blue-900/50";
    let icon = 'ℹ️';

    if (type === 'success') {
        bgColors = "bg-emerald-600/60 border-emerald-400/30 shadow-emerald-900/50";
        icon = '✅';
    } else if (type === 'error') {
        bgColors = "bg-red-600/60 border-red-400/30 shadow-red-900/50";
        icon = '❌';
    }

    toast.className = `${bgColors} text-white border p-4 rounded-xl shadow-lg transition-all duration-300 transform translate-y-[-20px] opacity-0 flex items-center gap-3 backdrop-blur-md pointer-events-auto w-max max-w-[calc(100vw-2.5rem)]`;
    
    toast.innerHTML = `
        <span class="text-xl drop-shadow-md shrink-0">${icon}</span> 
        <span class="text-sm font-bold tracking-wide leading-tight break-words">${message}</span>
    `;

    container.appendChild(toast);

    setTimeout(() => {
        toast.classList.remove('translate-y-[-20px]', 'opacity-0');
        toast.classList.add('translate-y-0', 'opacity-100');
    }, 10);

    setTimeout(() => {
        toast.classList.remove('translate-y-0', 'opacity-100');
        toast.classList.add('opacity-0', 'scale-95');
        setTimeout(() => toast.remove(), 300);
    }, 3000);
}

export function showToastWithButton(message, buttonLabel, onClick, type = 'info') {
    if (typeof onClick !== 'function') {
        throw new TypeError('showToastWithButton requires an onClick function.');
    }

    const container = document.getElementById('toast-container');
    if (!container) return;

    let bgColors = "bg-blue-600/60 border-blue-400/30 shadow-blue-900/50";
    let icon = 'ℹ️';

    if (type === 'success') {
        bgColors = "bg-emerald-600/60 border-emerald-400/30 shadow-emerald-900/50";
        icon = '✅';
    } else if (type === 'error') {
        bgColors = "bg-red-600/60 border-red-400/30 shadow-red-900/50";
        icon = '❌';
    }

    const toast = document.createElement('div');
    toast.className = `${bgColors} text-white border p-4 rounded-xl shadow-lg transition-all duration-300 transform translate-y-[-20px] opacity-0 flex items-center gap-3 backdrop-blur-md pointer-events-auto w-max max-w-[calc(100vw-2.5rem)]`;

    const iconElement = document.createElement('span');
    iconElement.className = 'text-xl drop-shadow-md shrink-0';
    iconElement.textContent = icon;

    const messageElement = document.createElement('span');
    messageElement.className = 'text-sm font-bold tracking-wide leading-tight break-words';
    messageElement.textContent = message;

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'shrink-0 rounded-lg bg-white/15 px-3 py-1.5 text-sm font-bold transition-colors hover:bg-white/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white';
    button.textContent = buttonLabel;

    toast.append(iconElement, messageElement, button);
    container.appendChild(toast);

    setTimeout(() => {
        toast.classList.remove('translate-y-[-20px]', 'opacity-0');
        toast.classList.add('translate-y-0', 'opacity-100');
    }, 10);

    const dismiss = () => {
        toast.classList.remove('translate-y-0', 'opacity-100');
        toast.classList.add('opacity-0', 'scale-95');
        setTimeout(() => toast.remove(), 300);
    };

    const timeout = setTimeout(dismiss, 5000);
    button.addEventListener('click', event => {
        clearTimeout(timeout);
        dismiss();
        onClick(event);
    });
}
//#endregion
