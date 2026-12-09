/**
 * Полноэкранная настройка верхней капсулы таймера (живая витрина «Маршрут» / «Расписание»
 * с предпросмотром состояний: До отпр., В пути, Оборот/Стоянка) и спотлайт сброса ПТ.
 */
(function initDaTimerSettings(global) {
    'use strict';

    const STORAGE_KEY = 'da_header_timer_settings_v3';
    const LEGACY_V2_KEY = 'da_header_timer_settings_v2';
    const SPOTLIGHT_KEY = 'da_brake_reset_spotlight_seen_v1';
    const FEATURE_SEEN_KEY = 'da_timer_settings_feature_seen_v1';

    const DEFAULTS = {
        route: {
            motionBefore: true,
            motionTransit: true,
            motionDwell: true,
            brakeTransit: true,
            brakeResetBtn: true,
        },
        schedule: {
            motionBefore: true,
            motionTransit: true,
            motionDwell: true,
            brakeTransit: true,
            brakeResetBtn: true,
        },
    };

    const PREVIEW_STATES = {
        route: {
            before: { chip: 'До отпр.', text: 'Отпр 12:30', hasPt: false, accent: 'muted' },
            transit: { chip: 'В пути', text: 'В пути 14:25', hasPt: true, accent: 'muted' },
            dwell: { chip: 'Оборот', text: 'Оборот 25:00', hasPt: false, accent: 'ok' },
        },
        schedule: {
            before: { chip: 'До отпр.', text: 'Отпр 05:10', hasPt: false, accent: 'muted' },
            transit: { chip: 'В пути', text: 'Станция 03:15', hasPt: true, accent: 'muted' },
            dwell: { chip: 'Стоянка', text: 'Стоянка 00:30', hasPt: false, accent: 'dwell' },
        },
    };

    const STATE_SETTING_MAP = {
        before: 'motionBefore',
        transit: 'motionTransit',
        dwell: 'motionDwell',
    };

    let settings = loadSettings();
    let activePreviewTab = 'route';
    let activePreviewState = 'transit';
    let modalBound = false;
    let tabObserverBound = false;
    let toastTimerId = null;
    let spotlightOpen = false;
    let spotlightBound = false;

    function normalizeGroup(raw, fallbackMotion) {
        const g = raw && typeof raw === 'object' ? raw : {};
        const legacyMotion = g.motionStatus !== undefined ? g.motionStatus !== false : fallbackMotion;
        return {
            motionBefore: g.motionBefore !== undefined ? g.motionBefore !== false : legacyMotion,
            motionTransit: g.motionTransit !== undefined ? g.motionTransit !== false : legacyMotion,
            motionDwell: g.motionDwell !== undefined ? g.motionDwell !== false : legacyMotion,
            brakeTransit: g.brakeTransit !== false,
            brakeResetBtn: g.brakeResetBtn !== false,
        };
    }

    function loadSettings() {
        try {
            const raw = global.localStorage?.getItem(STORAGE_KEY) || global.localStorage?.getItem(LEGACY_V2_KEY);
            const parsed = raw ? JSON.parse(raw) : null;
            return {
                route: normalizeGroup(parsed?.route, true),
                schedule: normalizeGroup(parsed?.schedule, true),
            };
        } catch {
            return {
                route: { ...DEFAULTS.route },
                schedule: { ...DEFAULTS.schedule },
            };
        }
    }

    function saveSettings(next) {
        settings = next;
        try {
            global.localStorage?.setItem(STORAGE_KEY, JSON.stringify(next));
        } catch {
            /* ignore */
        }
    }

    function isPtFeatureEnabled() {
        return global.DaBrakeTransit?.getSettings?.()?.enabled !== false;
    }

    function getActiveScheduleGroupKey() {
        const tab = typeof global.getActiveScheduleTab === 'function'
            ? global.getActiveScheduleTab()
            : (document.getElementById('tab-schedule')?.classList.contains('active') ? 'tab-schedule' : 'tab-route');
        return tab === 'tab-schedule' ? 'schedule' : 'route';
    }

    function isMotionStateAllowed(tabKey, stateKey) {
        const group = settings[tabKey === 'schedule' ? 'schedule' : 'route'] || settings.route;
        const prop = STATE_SETTING_MAP[stateKey] || 'motionTransit';
        return group[prop] !== false;
    }

    function countAllEnabled() {
        const countGroup = (grp) =>
            [grp.motionBefore, grp.motionTransit, grp.motionDwell, grp.brakeTransit, grp.brakeResetBtn].filter(Boolean).length;
        return countGroup(settings.route) + countGroup(settings.schedule);
    }

    function applySettings() {
        const groupKey = getActiveScheduleGroupKey();
        const g = settings[groupKey] || settings.route;
        const header = document.getElementById('globalAppHeader');
        const ptAllowed = Boolean(g.brakeTransit && isPtFeatureEnabled());
        const resetVisible = Boolean(g.brakeResetBtn && ptAllowed);
        const anyMotionAllowed = Boolean(g.motionBefore || g.motionTransit || g.motionDwell);

        if (header) {
            header.dataset.timerHideMotion = anyMotionAllowed ? '0' : '1';
            header.dataset.timerHidePt = g.brakeTransit ? '0' : '1';
            header.dataset.timerHidePtReset = resetVisible ? '0' : '1';
            delete header.dataset.timerHideSync;
        }

        const totalEnabled = countAllEnabled();
        const valEl = document.getElementById('profileTimerSettingsValue');
        if (valEl) {
            valEl.textContent = totalEnabled === 10 ? 'Все вкл' : `${totalEnabled}/10`;
        }

        syncModalVisualState();
        global.TrainMotionTimer?.refresh?.();

        if (typeof global.syncGlobalHeaderHeightVar === 'function') {
            global.syncGlobalHeaderHeightVar();
        }
    }

    function syncModalVisualState() {
        const modal = document.getElementById('profileTimerSettingsModal');
        if (!modal) return;

        const g = settings[activePreviewTab] || settings.route;
        const statesMeta = PREVIEW_STATES[activePreviewTab] || PREVIEW_STATES.route;
        const stateMeta = statesMeta[activePreviewState] || statesMeta.transit;
        const ptAllowed = Boolean(g.brakeTransit && isPtFeatureEnabled());

        modal.querySelectorAll('[data-timer-tab]').forEach((tabBtn) => {
            const isTab = tabBtn.getAttribute('data-timer-tab') === activePreviewTab;
            tabBtn.classList.toggle('is-active', isTab);
            tabBtn.setAttribute('aria-selected', isTab ? 'true' : 'false');
        });

        modal.querySelectorAll('[data-timer-state]').forEach((stateBtn) => {
            const stKey = stateBtn.getAttribute('data-timer-state');
            const isSt = stKey === activePreviewState;
            const meta = statesMeta[stKey];
            if (meta) {
                stateBtn.textContent = meta.chip;
            }
            stateBtn.classList.toggle('is-active', isSt);
            stateBtn.setAttribute('aria-pressed', isSt ? 'true' : 'false');
        });

        const motionBtn = modal.querySelector('[data-timer-opt="motion"]');
        if (motionBtn) {
            const motionProp = STATE_SETTING_MAP[activePreviewState] || 'motionTransit';
            const motionActive = Boolean(g[motionProp]);
            const labelSpan = motionBtn.querySelector('.da-timer-preview-el__text');
            if (labelSpan && labelSpan.textContent !== stateMeta.text) {
                motionBtn.classList.add('is-switching');
                labelSpan.textContent = stateMeta.text;
                global.setTimeout(() => motionBtn.classList.remove('is-switching'), 160);
            }
            motionBtn.classList.toggle('is-active', motionActive);
            motionBtn.classList.toggle('is-off', !motionActive);
            motionBtn.classList.toggle('is-accent-dwell', stateMeta.accent === 'dwell');
            motionBtn.classList.toggle('is-accent-ok', stateMeta.accent === 'ok');
            motionBtn.setAttribute('aria-pressed', motionActive ? 'true' : 'false');
        }

        const ptBtn = modal.querySelector('[data-timer-opt="brakeTransit"]');
        if (ptBtn) {
            const ptOn = Boolean(g.brakeTransit);
            const ptUnavailable = !stateMeta.hasPt;
            ptBtn.classList.toggle('is-active', ptOn && !ptUnavailable);
            ptBtn.classList.toggle('is-off', !ptOn);
            ptBtn.classList.toggle('is-unavailable', ptUnavailable);
            ptBtn.setAttribute('aria-pressed', ptOn ? 'true' : 'false');
            ptBtn.title = ptUnavailable ? 'ПТ считается только при движении в пути' : 'Показ таймера пробы тормозов';
        }

        const resetBtn = modal.querySelector('[data-timer-opt="brakeResetBtn"]');
        if (resetBtn) {
            const resetOn = Boolean(g.brakeResetBtn);
            const resetBlocked = !ptAllowed || !stateMeta.hasPt;
            resetBtn.classList.toggle('is-active', resetOn && !resetBlocked);
            resetBtn.classList.toggle('is-off', !resetOn || !ptAllowed);
            resetBtn.classList.toggle('is-unavailable', !stateMeta.hasPt);
            resetBtn.setAttribute('aria-pressed', resetOn ? 'true' : 'false');
        }

        const enableAllSwitch = modal.querySelector('#daTimerEnableAllSwitch');
        if (enableAllSwitch) {
            enableAllSwitch.checked = countAllEnabled() === 10;
        }
    }

    function toggleOption(optKey) {
        const group = settings[activePreviewTab];
        if (!group) return;

        let prop = optKey;
        if (optKey === 'motion') {
            prop = STATE_SETTING_MAP[activePreviewState] || 'motionTransit';
        }
        if (!prop || !(prop in group)) return;

        const next = {
            ...settings,
            [activePreviewTab]: {
                ...group,
                [prop]: !group[prop],
            },
        };
        saveSettings(next);
        applySettings();
    }

    function setAllEnabled(enabled) {
        const flag = Boolean(enabled);
        const buildGroup = () => ({
            motionBefore: flag,
            motionTransit: flag,
            motionDwell: flag,
            brakeTransit: flag,
            brakeResetBtn: flag,
        });
        saveSettings({
            route: buildGroup(),
            schedule: buildGroup(),
        });
        applySettings();
    }

    function showSoonToast() {
        const msg = 'Настройки таймера для Календаря и Инструкций появятся скоро';
        if (typeof global.showDaActionToast === 'function') {
            global.showDaActionToast(msg);
        }
        const toastEl = document.getElementById('daTimerModalToast');
        if (!toastEl) return;
        toastEl.textContent = msg;
        toastEl.hidden = false;
        requestAnimationFrame(() => toastEl.classList.add('is-visible'));
        if (toastTimerId) global.clearTimeout(toastTimerId);
        toastTimerId = global.setTimeout(() => {
            toastEl.classList.remove('is-visible');
            global.setTimeout(() => {
                if (!toastEl.classList.contains('is-visible')) {
                    toastEl.hidden = true;
                }
            }, 200);
        }, 2400);
    }

    function setPreviewTab(tabKey) {
        if (tabKey !== 'route' && tabKey !== 'schedule') return;
        if (activePreviewTab === tabKey) return;
        activePreviewTab = tabKey;
        syncModalVisualState();
    }

    function setPreviewState(stateKey) {
        if (!(stateKey in STATE_SETTING_MAP)) return;
        if (activePreviewState === stateKey) return;
        activePreviewState = stateKey;
        syncModalVisualState();
    }

    function ensureModalDom() {
        let modal = document.getElementById('profileTimerSettingsModal');
        if (modal) return modal;

        modal = document.createElement('div');
        modal.id = 'profileTimerSettingsModal';
        modal.className = 'da-timer-modal-overlay';
        modal.hidden = true;
        modal.setAttribute('aria-hidden', 'true');
        modal.setAttribute('role', 'dialog');
        modal.setAttribute('aria-modal', 'true');
        modal.setAttribute('aria-labelledby', 'daTimerModalTitle');
        modal.innerHTML = `
            <div class="da-timer-modal">
                <div class="da-timer-modal__header">
                    <h2 id="daTimerModalTitle" class="da-timer-modal__title">Настройка таймера</h2>
                    <button type="button" id="profileTimerModalClose" class="da-timer-modal__close" aria-label="Закрыть">✕</button>
                </div>

                <div class="da-timer-tabs" role="tablist" aria-label="Выбор экрана для настройки таймера">
                    <button type="button" class="da-timer-tab is-active" role="tab" aria-selected="true" data-timer-tab="route">Маршрут</button>
                    <button type="button" class="da-timer-tab" role="tab" aria-selected="false" data-timer-tab="schedule">Расписание</button>
                    <button type="button" class="da-timer-tab da-timer-tab--soon" role="tab" aria-selected="false" data-timer-tab-soon>Другие · скоро</button>
                </div>

                <div id="daTimerModalToast" class="da-timer-modal__toast" role="status" aria-live="polite" hidden></div>

                <div class="da-timer-preview-frame">
                    <div class="da-timer-states" role="group" aria-label="Состояние рейса для предпросмотра">
                        <button type="button" class="da-timer-state-btn" data-timer-state="before" aria-pressed="false">До отпр.</button>
                        <button type="button" class="da-timer-state-btn is-active" data-timer-state="transit" aria-pressed="true">В пути</button>
                        <button type="button" class="da-timer-state-btn" data-timer-state="dwell" aria-pressed="false">Оборот</button>
                    </div>

                    <div class="da-timer-preview-capsule" role="group" aria-label="Интерактивный макет капсулы таймера">
                        <div class="da-timer-preview-capsule__main">
                            <div class="da-timer-preview-clock" title="Основные часы отображаются всегда">01:25:00</div>
                            <button type="button" class="da-timer-preview-el da-timer-preview-el--motion" data-timer-opt="motion" aria-pressed="true">
                                <span class="da-timer-preview-el__text">В пути 14:25</span>
                            </button>
                            <button type="button" class="da-timer-preview-el da-timer-preview-el--pt" data-timer-opt="brakeTransit" aria-pressed="true">
                                <span class="da-timer-preview-el__text">ПТ 08:40</span>
                            </button>
                        </div>
                        <button type="button" class="da-timer-preview-reset" data-timer-opt="brakeResetBtn" aria-pressed="true" aria-label="Кнопка сброса ПТ" title="Кнопка сброса ПТ">
                            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"></path>
                                <path d="M3 3v5h5"></path>
                                <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"></path>
                                <path d="M16 16h5v5"></path>
                            </svg>
                        </button>
                    </div>
                </div>

                <p class="da-timer-modal__hint">Нажмите на элемент в таймере, чтобы скрыть или вернуть его</p>

                <label class="da-timer-toggle-all" for="daTimerEnableAllSwitch">
                    <span class="da-timer-toggle-all__label">Включить всё</span>
                    <span class="da-timer-switch">
                        <input type="checkbox" class="da-timer-switch__input" id="daTimerEnableAllSwitch" aria-label="Включить всё">
                        <span class="da-timer-switch__track" aria-hidden="true">
                            <span class="da-timer-switch__thumb"></span>
                        </span>
                    </span>
                </label>
            </div>
        `;
        document.body.appendChild(modal);
        return modal;
    }

    function openModal() {
        markFeatureSeen();
        const modal = ensureModalDom();
        bindModalEvents(modal);
        activePreviewTab = getActiveScheduleGroupKey();
        applySettings();
        modal.hidden = false;
        modal.setAttribute('aria-hidden', 'false');
        requestAnimationFrame(() => modal.classList.add('is-open'));
    }

    function closeModal() {
        const modal = document.getElementById('profileTimerSettingsModal');
        if (!modal || modal.hidden) return;
        modal.classList.remove('is-open');
        modal.setAttribute('aria-hidden', 'true');
        global.setTimeout(() => {
            if (!modal.classList.contains('is-open')) {
                modal.hidden = true;
            }
        }, 200);
    }

    function bindModalEvents(modal) {
        if (modal.dataset.bound === '1') return;
        modal.dataset.bound = '1';

        modal.querySelector('#profileTimerModalClose')?.addEventListener('click', closeModal);
        modal.addEventListener('click', (e) => {
            if (e.target === modal) closeModal();
        });
        modal.querySelectorAll('[data-timer-tab]').forEach((tabBtn) => {
            tabBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                setPreviewTab(tabBtn.getAttribute('data-timer-tab'));
            });
        });
        modal.querySelector('[data-timer-tab-soon]')?.addEventListener('click', (e) => {
            e.stopPropagation();
            showSoonToast();
        });
        modal.querySelectorAll('[data-timer-state]').forEach((stateBtn) => {
            stateBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                setPreviewState(stateBtn.getAttribute('data-timer-state'));
            });
        });
        modal.querySelectorAll('[data-timer-opt]').forEach((btn) => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                toggleOption(btn.getAttribute('data-timer-opt'));
            });
        });
        modal.querySelector('#daTimerEnableAllSwitch')?.addEventListener('change', (e) => {
            setAllEnabled(Boolean(e.currentTarget?.checked));
        });
    }

    function observeScheduleTabs() {
        if (tabObserverBound || typeof MutationObserver !== 'function') return;
        const tabRoute = document.getElementById('tab-route');
        const tabSchedule = document.getElementById('tab-schedule');
        if (!tabRoute && !tabSchedule) return;
        tabObserverBound = true;
        const observer = new MutationObserver(() => {
            applySettings();
        });
        if (tabRoute) observer.observe(tabRoute, { attributes: true, attributeFilter: ['class'] });
        if (tabSchedule) observer.observe(tabSchedule, { attributes: true, attributeFilter: ['class'] });
    }

    /* Одноразовый спотлайт для кнопки сброса ПТ */
    function hasSeenSpotlight() {
        try {
            return global.localStorage?.getItem(SPOTLIGHT_KEY) === '1';
        } catch {
            return true;
        }
    }

    function markSpotlightSeen() {
        try {
            global.localStorage?.setItem(SPOTLIGHT_KEY, '1');
        } catch {
            /* ignore */
        }
    }

    function ensureSpotlightDom() {
        let root = document.getElementById('ptResetSpotlight');
        if (root) return root;
        root = document.createElement('div');
        root.id = 'ptResetSpotlight';
        root.className = 'pt-reset-spotlight';
        root.hidden = true;
        root.setAttribute('aria-hidden', 'true');
        root.setAttribute('role', 'dialog');
        root.setAttribute('aria-modal', 'true');
        root.setAttribute('aria-labelledby', 'ptResetSpotlightTitle');
        root.innerHTML = `
            <div class="pt-reset-spotlight__backdrop" id="ptResetSpotlightBackdrop"></div>
            <div class="pt-reset-spotlight__card" id="ptResetSpotlightCard">
                <span class="pt-reset-spotlight__arrow" id="ptResetSpotlightArrow" aria-hidden="true"></span>
                <div class="pt-reset-spotlight__title" id="ptResetSpotlightTitle">Сброс таймера ПТ</div>
                <p class="pt-reset-spotlight__desc">Обнуляет отсчёт пробы тормозов и переносит метки ПТ на нужные остановки.</p>
                <div class="pt-reset-spotlight__actions">
                    <button type="button" class="pt-reset-spotlight__btn" id="ptResetSpotlightCloseBtn">Понятно</button>
                </div>
            </div>
        `;
        document.body.appendChild(root);
        return root;
    }

    function positionSpotlight() {
        const root = document.getElementById('ptResetSpotlight');
        const card = document.getElementById('ptResetSpotlightCard');
        const arrow = document.getElementById('ptResetSpotlightArrow');
        const clockBox = document.querySelector('#globalAppHeader .clock-wrap.time-box');
        const refreshBtn = document.getElementById('routeShiftRefreshBtn');
        if (!root || root.hidden || !card || !clockBox) return;

        const clockRect = clockBox.getBoundingClientRect();
        const btnRect = refreshBtn ? refreshBtn.getBoundingClientRect() : clockRect;
        const margin = 12;
        const cardWidth = Math.min(300, Math.max(220, global.innerWidth - margin * 2));
        card.style.width = `${cardWidth}px`;

        const desiredLeft = clockRect.left + clockRect.width / 2 - cardWidth / 2;
        const clampedLeft = Math.max(margin, Math.min(desiredLeft, global.innerWidth - cardWidth - margin));
        card.style.left = `${Math.round(clampedLeft)}px`;
        card.style.top = `${Math.round(clockRect.bottom + 12)}px`;

        if (arrow) {
            const btnCenterX = btnRect.left + btnRect.width / 2;
            const arrowLeft = Math.max(18, Math.min(cardWidth - 18, btnCenterX - clampedLeft));
            arrow.style.left = `${Math.round(arrowLeft)}px`;
        }
    }

    function dismissSpotlight() {
        markSpotlightSeen();
        const root = document.getElementById('ptResetSpotlight');
        const header = document.getElementById('globalAppHeader');
        if (!spotlightOpen) return;
        spotlightOpen = false;
        header?.classList.remove('is-pt-spotlight-active');
        if (!root) return;
        root.classList.remove('is-open');
        root.setAttribute('aria-hidden', 'true');
        global.setTimeout(() => {
            if (!spotlightOpen) root.hidden = true;
        }, 200);
    }

    function maybeShowSpotlight() {
        if (spotlightOpen || hasSeenSpotlight()) return;
        if (document.body.classList.contains('auth-locked')) return;
        if (!isPtFeatureEnabled()) return;

        const header = document.getElementById('globalAppHeader');
        if (!header || header.hidden || header.dataset.activeScreen !== 'schedule') return;
        if (typeof global.getActiveScheduleTab === 'function' && global.getActiveScheduleTab() !== 'tab-route') return;

        const btBadge = document.getElementById('scheduleBrakeTransitBadge');
        if (!btBadge || btBadge.hidden || !String(btBadge.textContent || '').trim()) return;

        const refreshBtn = document.getElementById('routeShiftRefreshBtn');
        if (!refreshBtn || refreshBtn.offsetParent === null) return;

        const root = ensureSpotlightDom();
        if (!spotlightBound) {
            spotlightBound = true;
            root.querySelector('#ptResetSpotlightCloseBtn')?.addEventListener('click', (e) => {
                e.stopPropagation();
                dismissSpotlight();
            });
            root.querySelector('#ptResetSpotlightBackdrop')?.addEventListener('click', (e) => {
                e.stopPropagation();
                dismissSpotlight();
            });
            global.addEventListener('resize', () => {
                if (spotlightOpen) positionSpotlight();
            });
        }

        spotlightOpen = true;
        root.hidden = false;
        root.setAttribute('aria-hidden', 'false');
        header.classList.add('is-pt-spotlight-active');
        positionSpotlight();
        requestAnimationFrame(() => {
            if (spotlightOpen) {
                root.classList.add('is-open');
                positionSpotlight();
            }
        });
    }

    function hasSeenFeature() {
        try {
            return global.localStorage?.getItem(FEATURE_SEEN_KEY) === '1';
        } catch {
            return true;
        }
    }

    function markFeatureSeen() {
        try {
            global.localStorage?.setItem(FEATURE_SEEN_KEY, '1');
        } catch {
            /* ignore */
        }
        syncDiscoveryDots();
    }

    function syncDiscoveryDots() {
        const show = !hasSeenFeature();

        const tabIcon = document.querySelector('.bottom-tab-btn--profile .tab-icon');
        if (tabIcon) {
            let tabDot = document.getElementById('timerTabFeatureDot');
            if (!tabDot && show) {
                tabDot = document.createElement('span');
                tabDot.id = 'timerTabFeatureDot';
                tabDot.className = 'da-feature-dot da-feature-dot--yellow bottom-tab-dot da-timer-tab-dot';
                tabDot.setAttribute('aria-hidden', 'true');
                tabIcon.appendChild(tabDot);
            }
            if (tabDot) {
                tabDot.hidden = !show;
            }
        }

        const rowBtn = document.getElementById('profileTimerSettingsBtn');
        if (rowBtn) {
            let rowDot = document.getElementById('profileTimerFeatureDot');
            if (!rowDot && show) {
                rowDot = document.createElement('span');
                rowDot.id = 'profileTimerFeatureDot';
                rowDot.className = 'da-feature-dot da-feature-dot--green da-timer-row-dot';
                rowDot.setAttribute('aria-hidden', 'true');
                const labelEl = rowBtn.querySelector('.menu-list__label');
                if (labelEl) {
                    labelEl.insertAdjacentElement('afterend', rowDot);
                } else {
                    rowBtn.prepend(rowDot);
                }
            }
            if (rowDot) {
                rowDot.hidden = !show;
            }
        }
    }

    function init() {
        settings = loadSettings();
        observeScheduleTabs();
        applySettings();
        syncDiscoveryDots();
        if (modalBound) return;
        modalBound = true;

        document.getElementById('profileTimerSettingsBtn')?.addEventListener('click', openModal);
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                closeModal();
            }
        });
        global.addEventListener('da:brake-transit-updated', applySettings);
    }

    global.DaTimerSettings = {
        init,
        apply: applySettings,
        isMotionStateAllowed,
        openModal,
        closeModal,
        maybeShowSpotlight,
        dismissSpotlight,
    };
})(window);
