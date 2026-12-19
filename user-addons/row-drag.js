export let isDragging = false;

let activeSlider = null;
let draggedRow = null;
let wheelSlider = null;
let startX = 0;
let startScrollLeft = 0;
let currentScroll = 0;
let targetScroll = 0;
let velocity = 0;
let lastPointerX = 0;
let lastPointerTime = 0;
let frameId = null;
let lastFrameTime = 0;
let clickResetTimer = null;
let isDragInitialized = false;

const DRAG_THRESHOLD = 5;
const DRAG_MULTIPLIER = 1.35;
const DAMPING_TAU_MS = 16;       // Smooths 125Hz mouse polling jitter
const WHEEL_TAU_MS = 55;         // Smooths discrete mouse-wheel notches
const COAST_TAU_MS = 140;        // Inertial glide decay after mouseup
const MIN_COAST_VELOCITY = 0.12; // px/ms required to trigger glide

function resetClickSuppression() {
    clearTimeout(clickResetTimer);
    clickResetTimer = null;
    isDragging = false;
    draggedRow = null;
}

function stopAnimation() {
    if (frameId !== null) {
        window.cancelAnimationFrame(frameId);
        frameId = null;
    }
    lastFrameTime = 0;
}

function finishRowClasses(slider) {
    if (!slider) return;
    slider.classList.remove('is-row-dragging', 'is-row-scrolling', 'cursor-grabbing');
}

function startCoast(slider) {
    stopAnimation();
    wheelSlider = null;

    const step = (now) => {
        if (!slider.isConnected || activeSlider || wheelSlider) {
            if (!activeSlider && !wheelSlider) finishRowClasses(slider);
            return;
        }
        const dt = lastFrameTime ? Math.min(now - lastFrameTime, 50) : 16.67;
        lastFrameTime = now;

        const maxScroll = Math.max(0, slider.scrollWidth - slider.clientWidth);
        currentScroll += velocity * dt;

        if (currentScroll <= 0) {
            currentScroll = 0;
            velocity = 0;
        } else if (currentScroll >= maxScroll) {
            currentScroll = maxScroll;
            velocity = 0;
        } else {
            velocity *= Math.exp(-dt / COAST_TAU_MS);
        }

        slider.scrollLeft = currentScroll;

        if (Math.abs(velocity) > 0.02) {
            frameId = window.requestAnimationFrame(step);
        } else {
            frameId = null;
            finishRowClasses(slider);
        }
    };
    frameId = window.requestAnimationFrame(step);
}

function startDampedLoop(slider, tauMs, mode) {
    if (frameId !== null) return;

    const step = (now) => {
        const isValid = mode === 'drag'
            ? activeSlider === slider && slider.isConnected
            : wheelSlider === slider && slider.isConnected && !activeSlider;

        if (!isValid) {
            frameId = null;
            if (mode === 'wheel' && wheelSlider === slider) {
                wheelSlider = null;
                finishRowClasses(slider);
            }
            return;
        }

        const dt = lastFrameTime ? Math.min(now - lastFrameTime, 50) : 16.67;
        lastFrameTime = now;

        const alpha = 1 - Math.exp(-dt / tauMs);
        currentScroll += (targetScroll - currentScroll) * alpha;

        if (Math.abs(targetScroll - currentScroll) < 0.15) {
            currentScroll = targetScroll;
            slider.scrollLeft = currentScroll;
            frameId = null;
            lastFrameTime = 0;
            if (mode === 'wheel') {
                wheelSlider = null;
                finishRowClasses(slider);
            }
            return;
        }

        slider.scrollLeft = currentScroll;
        frameId = window.requestAnimationFrame(step);
    };
    frameId = window.requestAnimationFrame(step);
}

function stopDrag() {
    if (!activeSlider) return;
    const finishedSlider = activeSlider;
    activeSlider = null;
    stopAnimation();

    if (isDragging) {
        clearTimeout(clickResetTimer);
        clickResetTimer = setTimeout(resetClickSuppression, 60);

        const idleMs = performance.now() - lastPointerTime;
        if (idleMs < 60 && Math.abs(velocity) >= MIN_COAST_VELOCITY && finishedSlider.isConnected) {
            startCoast(finishedSlider);
            return;
        }
    }

    finishRowClasses(finishedSlider);
}

function cancelDrag() {
    const slider = activeSlider || draggedRow || wheelSlider;
    activeSlider = null;
    wheelSlider = null;
    velocity = 0;
    stopAnimation();
    finishRowClasses(slider);
    resetClickSuppression();
}

function normalizeWheelDelta(e, pageSize) {
    const raw = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    if (e.deltaMode === 1) return raw * 32;
    if (e.deltaMode === 2) return raw * pageSize * 0.85;
    return raw;
}

export function initGlobalDrag() {
    if (isDragInitialized) return;
    isDragInitialized = true;

    document.addEventListener('mousedown', e => {
        if (e.button !== 0 || e.ctrlKey) return;
        const slider = e.target.closest?.('.draggable-row');
        if (!slider || slider.scrollWidth <= slider.clientWidth + 1) return;
        if (e.target.closest('input, textarea, select, [contenteditable="true"]')) return;

        cancelDrag();
        activeSlider = slider;
        startX = e.clientX;
        lastPointerX = e.clientX;
        lastPointerTime = performance.now();
        startScrollLeft = slider.scrollLeft;
        currentScroll = startScrollLeft;
        targetScroll = startScrollLeft;
        velocity = 0;
    });

    window.addEventListener('mousemove', e => {
        if (!activeSlider) return;
        if (!(e.buttons & 1) || !activeSlider.isConnected) {
            cancelDrag();
            return;
        }

        const now = performance.now();
        const walk = (e.clientX - startX) * DRAG_MULTIPLIER;

        if (!isDragging) {
            if (Math.abs(walk) <= DRAG_THRESHOLD) return;
            isDragging = true;
            draggedRow = activeSlider;
            activeSlider.classList.add('is-row-dragging', 'cursor-grabbing');
            lastPointerX = e.clientX;
            lastPointerTime = now;
        }

        e.preventDefault();

        const dt = Math.max(1, now - lastPointerTime);
        const dx = (e.clientX - lastPointerX) * DRAG_MULTIPLIER;
        const instantVelocity = -dx / dt;
        velocity = velocity * 0.65 + instantVelocity * 0.35;
        lastPointerX = e.clientX;
        lastPointerTime = now;

        const maxScroll = Math.max(0, activeSlider.scrollWidth - activeSlider.clientWidth);
        let nextTarget = startScrollLeft - walk;
        if (nextTarget < 0) {
            startX += nextTarget / DRAG_MULTIPLIER;
            nextTarget = 0;
            velocity = 0;
        } else if (nextTarget > maxScroll) {
            startX += (nextTarget - maxScroll) / DRAG_MULTIPLIER;
            nextTarget = maxScroll;
            velocity = 0;
        }

        targetScroll = nextTarget;
        startDampedLoop(activeSlider, DAMPING_TAU_MS, 'drag');
    });

    document.addEventListener('wheel', e => {
        if (activeSlider) return;
        const slider = e.target.closest?.('.draggable-row');
        if (!slider || slider.scrollWidth <= slider.clientWidth + 1) return;

        const isHorizontalDelta = Math.abs(e.deltaX) > Math.abs(e.deltaY) && e.deltaX !== 0;
        const isShiftWheel = e.shiftKey && e.deltaY !== 0;
        if (!isHorizontalDelta && !isShiftWheel) return;

        // Let precision trackpad swipes run natively at 1:1
        if (isHorizontalDelta && e.deltaMode === 0 && Math.abs(e.deltaX) < 40) {
            if (frameId !== null) cancelDrag();
            return;
        }

        e.preventDefault();

        const delta = normalizeWheelDelta(e, slider.clientWidth);
        const maxScroll = Math.max(0, slider.scrollWidth - slider.clientWidth);

        if (wheelSlider !== slider) {
            if (wheelSlider) finishRowClasses(wheelSlider);
            stopAnimation();
            wheelSlider = slider;
            currentScroll = slider.scrollLeft;
            targetScroll = currentScroll;
            velocity = 0;
        }

        slider.classList.add('is-row-scrolling');
        targetScroll = Math.max(0, Math.min(maxScroll, targetScroll + delta));
        startDampedLoop(slider, WHEEL_TAU_MS, 'wheel');
    }, { passive: false });

    document.addEventListener('touchstart', () => {
        if (frameId !== null) cancelDrag();
    }, { passive: true });

    document.addEventListener('click', e => {
        if (!isDragging || !draggedRow?.contains(e.target) || e.detail === 0) return;
        e.preventDefault();
        e.stopPropagation();
    }, true);

    document.addEventListener('dragstart', e => {
        if (activeSlider?.contains(e.target)) e.preventDefault();
    }, true);

    window.addEventListener('mouseup', stopDrag);
    document.addEventListener('mouseleave', cancelDrag);
    window.addEventListener('blur', cancelDrag);
    window.addEventListener('pagehide', cancelDrag);
    window.addEventListener('pointercancel', cancelDrag);
    window.addEventListener('dragend', cancelDrag);
    window.addEventListener('contextmenu', cancelDrag);
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) cancelDrag();
    });
}