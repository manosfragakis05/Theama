export const SUBTITLE_PRESETS = [
    {
        name: 'Default',
        textColor: '#FFFFFF',
        backgroundColor: 'rgba(0, 0, 0, 0.75)',
        outlineWidth: '',
        outlineColor: '',
        textShadow: 'none',
    },
    {
        name: 'Cinema',
        textColor: '#FDE68A',
        backgroundColor: 'rgba(17, 24, 39, 0.8)',
        outlineWidth: '',
        outlineColor: '',
        textShadow: '0 2px 4px rgba(0, 0, 0, 0.9)',
    },
    {
        name: 'Anime',
        textColor: '#fff0b6',
        backgroundColor: 'transparent',
        outlineWidth: '5px',
        outlineColor: '#000000',
        textShadow:
            '1px 1px 0 #000000, -1px -1px 0 #000000, 1px -1px 0 #000000, -1px 1px 0 #000000, 0 2px 3px rgba(0, 0, 0, 0.85)',
    },
    {
        name: 'Drop Shadow',
        textColor: '#FFFFFF',
        backgroundColor: 'transparent',
        outlineWidth: '',
        outlineColor: '',
        textShadow: '4px 4px 3px rgba(0, 0, 0, 1)',
    },
    {
        name: 'Outline',
        textColor: '#FFFFFF',
        backgroundColor: 'transparent',
        outlineWidth: '6px',
        outlineColor: '#000000',
        textShadow: '0 2px 3px rgba(0, 0, 0, 0.8)',
    },
    {
        name: 'High Contrast',
        textColor: '#FFFF00',
        backgroundColor: '#000000',
        outlineWidth: '1px',
        outlineColor: '#000000',
        textShadow: 'none',
    },
    {
        name: 'Soft Glow',
        textColor: '#F8FAFC',
        backgroundColor: 'rgba(15, 23, 42, 0.55)',
        outlineWidth: '',
        outlineColor: '',
        textShadow: '0 0 8px rgba(0, 0, 0, 0.95), 0 1px 3px rgba(0, 0, 0, 0.9)',
    },
];

const SUBTITLE_SIZES = {
    small: {
        previewFontSize: '0.875rem', // 14px in settings preview
        playerFontSize: 'clamp(0.85rem, 1.8vw, 1.35rem)',
    },
    medium: {
        previewFontSize: '1rem', // 16px (matches text-base)
        playerFontSize: 'clamp(1rem, 2.25vw, 1.75rem)',
    },
    large: {
        previewFontSize: '1.25rem', // 20px in settings preview
        playerFontSize: 'clamp(1.2rem, 2.8vw, 2.2rem)',
    },
};

export function getSubtitlePreset() {
    try {
        const savedPreset = JSON.parse(localStorage.getItem('subtitle-preset') || 'null');
        return SUBTITLE_PRESETS.find((preset) => preset.name === savedPreset?.name)
            || SUBTITLE_PRESETS[0];
    } catch {
        return SUBTITLE_PRESETS[0];
    }
}

export function initSubtitleOptions() {
    const select = document.getElementById('select-subtitles-preset-btn');
    if (!select) return;

    const sizeSelect = document.querySelector('#select-subtitles-size-btn');
    const initialSize = getSubtitleSize();
    if (sizeSelect) {
        sizeSelect.value = initialSize;
        applySubtitleSizeToPreview(initialSize);

        sizeSelect.addEventListener('change', (e) => {
            const nextSize = e.target.value;
            try {
                localStorage.setItem(SIZE_STORAGE_KEY, nextSize);
            } catch (_) { }

            applySubtitleSizeToPreview(nextSize);
            window.dispatchEvent(
                new CustomEvent('theama:subtitle-size-change', { detail: nextSize })
            );
        });
    }

    // Populate options
    select.replaceChildren(...SUBTITLE_PRESETS.map((preset) => {
        const option = document.createElement('option');
        option.value = preset.name;
        option.textContent = preset.name;
        return option;
    }));

    const savedPreset = getSubtitlePreset();

    select.value = SUBTITLE_PRESETS.some(
        (preset) => preset.name === savedPreset?.name
    )
        ? savedPreset.name
        : 'Default';

    updateSubtitlePreview(savedPreset);


    select.addEventListener('change', () => {
        const preset = SUBTITLE_PRESETS.find(
            (item) => item.name === select.value
        );

        if (!preset) return;

        localStorage.setItem('subtitle-preset', JSON.stringify(preset));
        updateSubtitlePreview(preset);
        window.dispatchEvent(new CustomEvent('theama:subtitle-preset-change', {
            detail: preset
        }));
    });
}

function updateSubtitlePreview(preset) {
    const previewText = document.querySelector('#subtitle-preset-preview span');
    if (!preset || !previewText) return;

    previewText.style.color = preset.textColor || '#ffffff';
    previewText.style.backgroundColor = preset.backgroundColor || 'transparent';

    if (preset.outlineColor && preset.outlineWidth) {
        previewText.style.webkitTextStrokeWidth = preset.outlineWidth;
        previewText.style.webkitTextStrokeColor = preset.outlineColor;
        previewText.style.paintOrder = 'stroke fill';
    } else {
        previewText.style.webkitTextStrokeWidth = '0px';
        previewText.style.webkitTextStrokeColor = 'transparent';
        previewText.style.paintOrder = 'normal';
    }

    previewText.style.textShadow = preset.textShadow || 'none';
}

const SIZE_STORAGE_KEY = 'theama:subtitle-size';

export function getSubtitleSize() {
    try {
        const saved = localStorage.getItem(SIZE_STORAGE_KEY);
        return SUBTITLE_SIZES[saved] ? saved : 'medium';
    } catch (_) {
        return 'medium';
    }
}

function applySubtitleSizeToPreview(sizeKey) {
    const previewText = document.querySelector('#subtitle-preset-preview span');
    const config = SUBTITLE_SIZES[sizeKey] || SUBTITLE_SIZES.medium;
    if (previewText) {
        previewText.style.fontSize = config.previewFontSize;
    }
}

function applySubtitleSizeToOverlay(overlayEl, sizeKey) {
    const config = SUBTITLE_SIZES[sizeKey] || SUBTITLE_SIZES.medium;
    if (overlayEl) {
        overlayEl.style.setProperty('--theama-subtitle-size', config.playerFontSize);
    }
}