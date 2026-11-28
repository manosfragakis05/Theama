export const SUBTITLE_PRESETS = [
    { name: 'Default', textColor: '#F5F5F5', backgroundColor: '#111827' },
    { name: 'Cinema', textColor: '#FFE8A3', backgroundColor: '#312E81' }
];

export function getSubtitlePreset () {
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
    });
}

function updateSubtitlePreview(preset) {
    const previewText = document.querySelector('#subtitle-preset-preview span');
    if (!preset || !previewText) return;

    console.log("Chnaged preset");
    previewText.style.color = preset.textColor;
    previewText.style.backgroundColor = preset.backgroundColor;
}
