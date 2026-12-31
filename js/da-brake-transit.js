/**
 * Расчёт точек проверки тормозов в пути (ПТ) на безостановочных участках
 * и управление настройкой в разделе «Я» → «Приложение».
 */
(function initDaBrakeTransit(global) {
    'use strict';

    const STORAGE_KEY = 'da_brake_transit_settings_v1';
    const RESET_STORAGE_KEY = 'da_brake_transit_manual_reset_v1';
    const DEFAULT_INTERVAL_MIN = 20;
    const MIN_INTERVAL_MIN = 5;
    const MAX_INTERVAL_MIN = 60;
    const STEP_INTERVAL_MIN = 5;
    const DAY_SECONDS = 24 * 3600;
    const RESET_GRACE_MS = 2 * 60 * 1000;

    let settings = loadSettings();
    let lastScheduleCtx = null;
    let cachedResult = null;
    let manualResetState = loadManualResetState();

    function loadManualResetState() {
        try {
            const raw = global.localStorage?.getItem(RESET_STORAGE_KEY);
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            if (!parsed || !Number.isFinite(parsed.startedAtMs) || !Number.isFinite(parsed.intervalMs)) {
                return null;
            }
            if (Date.now() > parsed.startedAtMs + parsed.intervalMs + RESET_GRACE_MS) {
                global.localStorage?.removeItem(RESET_STORAGE_KEY);
                return null;
            }
            return parsed;
        } catch {
            return null;
        }
    }

    function saveManualResetState(state) {
        try {
            if (!state) {
                global.localStorage?.removeItem(RESET_STORAGE_KEY);
                return;
            }
            global.localStorage?.setItem(RESET_STORAGE_KEY, JSON.stringify(state));
        } catch {
            /* ignore */
        }
    }
    const cacheStats = {
        hits: 0,
        misses: 0,
        lastCacheKey: '',
    };

    function clampCustomMinutes(value) {
        const num = Number(value);
        if (!Number.isFinite(num)) return DEFAULT_INTERVAL_MIN;
        return Math.min(MAX_INTERVAL_MIN, Math.max(MIN_INTERVAL_MIN, Math.round(num)));
    }

    function normalizeSettings(raw) {
        const src = raw && typeof raw === 'object' ? raw : {};
        const enabled = Boolean(src.enabled);
        const intervalMode = src.intervalMode === 'custom' ? 'custom' : 'preset20';
        const customMinutes = clampCustomMinutes(src.customMinutes);
        return { enabled, intervalMode, customMinutes };
    }

    function effectiveIntervalMinutes(s) {
        return s.intervalMode === 'custom' ? clampCustomMinutes(s.customMinutes) : DEFAULT_INTERVAL_MIN;
    }

    function loadSettings() {
        try {
            const raw = global.localStorage?.getItem(STORAGE_KEY);
            if (!raw) return normalizeSettings(null);
            return normalizeSettings(JSON.parse(raw));
        } catch {
            return normalizeSettings(null);
        }
    }

    function persistSettings(next) {
        try {
            global.localStorage?.setItem(STORAGE_KEY, JSON.stringify(next));
        } catch {
            /* private mode / quota */
        }
    }

    function buildSettingsKey(s) {
        return `${s.enabled ? 1 : 0}:${s.intervalMode}:${effectiveIntervalMinutes(s)}`;
    }

    function getSettings() {
        return {
            enabled: settings.enabled,
            intervalMode: settings.intervalMode,
            customMinutes: settings.customMinutes,
            intervalMinutes: effectiveIntervalMinutes(settings),
        };
    }

    function parseClockToSeconds(value) {
        if (!value || value === '...' || value === '-') return null;
        const match = String(value).trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?/);
        if (!match) return null;
        const h = Number(match[1]);
        const m = Number(match[2]);
        const s = Number(match[3] || 0);
        if (![h, m, s].every(Number.isFinite)) return null;
        if (h < 0 || h > 29 || m < 0 || m > 59 || s < 0 || s > 59) return null;
        return h * 3600 + m * 60 + s;
    }

    function formatSecondsToClock(sec) {
        const norm = ((Math.round(sec) % DAY_SECONDS) + DAY_SECONDS) % DAY_SECONDS;
        const h = Math.floor(norm / 3600);
        const m = Math.floor((norm % 3600) / 60);
        return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    }

    function pickStopArrival(stop) {
        if (!stop) return '';
        const values = [stop.arrival, stop.arr, stop.arrTime, stop.arrival_time];
        for (const v of values) {
            if (parseClockToSeconds(v) != null) return String(v).trim();
        }
        return '';
    }

    function pickStopDeparture(stop) {
        if (!stop) return '';
        const values = [stop.departure, stop.dep, stop.depTime, stop.departure_time, stop.time];
        for (const v of values) {
            if (parseClockToSeconds(v) != null) return String(v).trim();
        }
        return '';
    }

    function isActualStopItem(item) {
        if (!item || item.passThrough === true) return false;
        const stop = item.threadStop;
        if (!stop) return false;
        if (stop.skip || stop.isPass || stop.pass || stop.is_stop === false) return false;
        return Boolean(pickStopArrival(stop) || pickStopDeparture(stop));
    }

    function stopTitle(item) {
        const stop = item?.threadStop;
        return (
            String(
                item?.referenceTitle
                || stop?.station?.title
                || stop?.station?.name
                || stop?.name
                || stop?.title
                || ''
            ).trim() || 'Станция'
        );
    }

    function stopCode(item) {
        return item?.threadStop?.station?.code || '';
    }

    function buildScheduleSignature(ctx) {
        if (!ctx) return 'empty';
        const trainNo = String(ctx.trainNumber ?? '').trim();
        const dateIso = String(ctx.selectedDate ?? '').trim().slice(0, 10);
        if (!Array.isArray(ctx.displayStops) || !ctx.displayStops.length) {
            const dep = String(ctx.departure ?? '').trim();
            const arr = String(ctx.arrival ?? '').trim();
            if (dep && arr) {
                return `board:${trainNo}@${dateIso}:${dep}:${arr}`;
            }
            return 'empty';
        }
        const parts = [`${trainNo}@${dateIso}:${ctx.displayStops.length}`];
        for (let i = 0; i < ctx.displayStops.length; i += 1) {
            const item = ctx.displayStops[i];
            const actual = isActualStopItem(item) ? 1 : 0;
            const stop = item?.threadStop;
            const arr = actual ? pickStopArrival(stop) : '';
            const dep = actual ? pickStopDeparture(stop) : '';
            parts.push(`${actual}:${stopTitle(item)}:${arr}:${dep}`);
        }
        return parts.join('|');
    }

    function createEmptyPlan(currentSettings, ctx) {
        return {
            enabled: Boolean(currentSettings.enabled),
            intervalMinutes: effectiveIntervalMinutes(currentSettings),
            trainNumber: String(ctx?.trainNumber ?? '').trim(),
            selectedDate: String(ctx?.selectedDate ?? '').trim().slice(0, 10),
            segments: [],
            points: [],
            pointsByStopIndex: new Map(),
        };
    }

    function safeChainage(getChainage, item) {
        if (typeof getChainage !== 'function' || !item) return null;
        try {
            const km = getChainage(stopTitle(item), stopCode(item));
            return km != null && Number.isFinite(Number(km)) ? Number(km) : null;
        } catch {
            return null;
        }
    }

    function estimatePassStopTimes(displayStops, startIdx, endIdx, depSec, arrSec, getChainage) {
        const durationSec = arrSec - depSec;
        const kmStart = safeChainage(getChainage, displayStops[startIdx]);
        const kmEnd = safeChainage(getChainage, displayStops[endIdx]);
        const hasKmSpan = kmStart != null && kmEnd != null && Math.abs(kmEnd - kmStart) > 0.05;
        const out = [];

        for (let j = startIdx + 1; j < endIdx; j += 1) {
            const item = displayStops[j];
            const stop = item?.threadStop;
            let estSec = null;

            const isPass = Boolean(item?.passThrough);
            const explicitClock = (!isPass && stop)
                ? (pickStopArrival(stop) || pickStopDeparture(stop))
                : '';
            if (explicitClock) {
                let rawSec = parseClockToSeconds(explicitClock);
                if (rawSec != null) {
                    if (rawSec < depSec) rawSec += DAY_SECONDS;
                    if (rawSec >= depSec && rawSec <= arrSec) {
                        estSec = rawSec;
                    }
                }
            }

            if (estSec == null && hasKmSpan) {
                const kmJ = safeChainage(getChainage, item);
                if (kmJ != null) {
                    const shareKm = (kmJ - kmStart) / (kmEnd - kmStart);
                    if (shareKm >= -0.02 && shareKm <= 1.02) {
                        const clamped = Math.max(0, Math.min(1, shareKm));
                        estSec = depSec + clamped * durationSec;
                    }
                }
            }

            if (estSec == null) {
                const shareIdx = (j - startIdx) / (endIdx - startIdx);
                estSec = depSec + shareIdx * durationSec;
            }

            out.push({
                index: j,
                estSec,
            });
        }

        return out;
    }

    function computePlanInternal(ctx, currentSettings) {
        const plan = createEmptyPlan(currentSettings, ctx);
        if (!currentSettings.enabled) return plan;

        const intervalMinutes = effectiveIntervalMinutes(currentSettings);
        const intervalSec = intervalMinutes * 60;

        const displayStops = Array.isArray(ctx?.displayStops) ? ctx.displayStops : [];
        const actualIndices = [];
        for (let i = 0; i < displayStops.length; i += 1) {
            if (isActualStopItem(displayStops[i])) {
                actualIndices.push(i);
            }
        }

        let startIdx = 0;
        let endIdx = 0;
        let depClock = '';
        let arrClock = '';
        let passTimes = [];
        let timeOnlyMode = false;

        if (actualIndices.length >= 2 && actualIndices[actualIndices.length - 1] - actualIndices[0] > 1) {
            startIdx = actualIndices[0];
            endIdx = actualIndices[actualIndices.length - 1];
            const startStop = displayStops[startIdx].threadStop;
            const endStop = displayStops[endIdx].threadStop;
            depClock = pickStopDeparture(startStop) || pickStopArrival(startStop);
            arrClock = pickStopArrival(endStop) || pickStopDeparture(endStop);
        } else if (ctx?.departure && ctx?.arrival) {
            depClock = String(ctx.departure).trim();
            arrClock = String(ctx.arrival).trim();
            timeOnlyMode = true;
        } else {
            return plan;
        }

        const depSec = parseClockToSeconds(depClock);
        let arrSec = parseClockToSeconds(arrClock);
        if (depSec == null || arrSec == null) return plan;
        if (arrSec < depSec) arrSec += DAY_SECONDS;

        const durationSec = arrSec - depSec;
        if (durationSec < intervalSec) return plan;

        if (!timeOnlyMode) {
            passTimes = estimatePassStopTimes(
                displayStops,
                startIdx,
                endIdx,
                depSec,
                arrSec,
                ctx.getChainage
            );
            if (!passTimes.length) {
                timeOnlyMode = true;
            }
        }

        let anchorSec = depSec;
        const activeReset = getManualResetState(ctx?.selectedDate);
        if (activeReset && Number.isFinite(activeReset.startedSec)) {
            let resetSec = Number(activeReset.startedSec);
            if (resetSec < depSec - 3600 && arrSec >= DAY_SECONDS) {
                resetSec += DAY_SECONDS;
            }
            if (resetSec < arrSec) {
                anchorSec = Math.max(depSec, resetSec);
            }
        }

        const MIN_BEFORE_END_SEC = 300;
        const segmentPoints = [];
        for (let step = 1; ; step += 1) {
            const targetOffsetSec = step * intervalSec;
            const isExactFirstEqual = step === 1 && durationSec === intervalSec && anchorSec === depSec;
            const targetSec = anchorSec + targetOffsetSec;
            if (!isExactFirstEqual && targetSec >= arrSec) break;

            if (timeOnlyMode) {
                const stationSec = Math.round(targetSec);
                if (!isExactFirstEqual && arrSec - stationSec < MIN_BEFORE_END_SEC) {
                    continue;
                }
                const stationClock = formatSecondsToClock(stationSec);
                const offsetFromDepSec = Math.max(0, stationSec - depSec);
                const point = {
                    displayStopIndex: -1,
                    stationTitle: ctx?.arrivalTitle ? `В пути (${ctx.arrivalTitle})` : 'В пути (по табло)',
                    targetSec: stationSec,
                    timeSec: stationSec,
                    targetTimeSec: stationSec,
                    targetTimeClock: stationClock,
                    estimatedPassTimeSec: stationSec,
                    estimatedPassClock: stationClock,
                    offsetFromDepartureSec: offsetFromDepSec,
                    offsetFromDepartureMin: Math.round(offsetFromDepSec / 60),
                    segmentFromIndex: 0,
                    segmentToIndex: 0,
                    segmentFromTitle: String(ctx?.departureTitle || ''),
                    segmentToTitle: String(ctx?.arrivalTitle || ''),
                    segmentDurationMin: Math.round(durationSec / 60),
                    isTimeOnly: true,
                };
                plan.points.push(point);
                segmentPoints.push(point);
                continue;
            }

            let best = passTimes[0];
            let bestDiff = Math.abs(best.estSec - targetSec);
            for (let k = 1; k < passTimes.length; k += 1) {
                const diff = Math.abs(passTimes[k].estSec - targetSec);
                if (diff < bestDiff) {
                    best = passTimes[k];
                    bestDiff = diff;
                }
            }

            const stationSec = Math.round(best.estSec);
            if (arrSec - stationSec < MIN_BEFORE_END_SEC) {
                continue;
            }

            if (plan.pointsByStopIndex.has(best.index)) {
                continue;
            }

            const stationClock = formatSecondsToClock(stationSec);
            const offsetFromDepSec = Math.max(0, stationSec - depSec);
            const point = {
                displayStopIndex: best.index,
                stationTitle: stopTitle(displayStops[best.index]),
                targetSec: stationSec,
                timeSec: stationSec,
                targetTimeSec: stationSec,
                targetTimeClock: stationClock,
                estimatedPassTimeSec: stationSec,
                estimatedPassClock: stationClock,
                offsetFromDepartureSec: offsetFromDepSec,
                offsetFromDepartureMin: Math.round(offsetFromDepSec / 60),
                segmentFromIndex: startIdx,
                segmentToIndex: endIdx,
                segmentFromTitle: stopTitle(displayStops[startIdx]),
                segmentToTitle: stopTitle(displayStops[endIdx]),
                segmentDurationMin: Math.round(durationSec / 60),
            };

            plan.points.push(point);
            plan.pointsByStopIndex.set(best.index, point);
            segmentPoints.push(point);
        }

        if (segmentPoints.length) {
            plan.segments.push({
                fromIndex: startIdx,
                toIndex: endIdx,
                fromTitle: timeOnlyMode ? String(ctx?.departureTitle || '') : stopTitle(displayStops[startIdx]),
                toTitle: timeOnlyMode ? String(ctx?.arrivalTitle || '') : stopTitle(displayStops[endIdx]),
                depClock: formatSecondsToClock(depSec),
                arrClock: formatSecondsToClock(arrSec),
                durationMin: Math.round(durationSec / 60),
                points: segmentPoints,
            });
        }

        return plan;
    }

    function resolvePlanWithCache(ctx) {
        const settingsKey = buildSettingsKey(settings);
        const scheduleSig = buildScheduleSignature(ctx);
        const resetKey = manualResetState?.startedAtMs || 0;
        const cacheKey = `${scheduleSig}::${settingsKey}::r${resetKey}`;

        if (cachedResult && cachedResult.cacheKey === cacheKey) {
            cacheStats.hits += 1;
            return cachedResult.plan;
        }

        cacheStats.misses += 1;
        cacheStats.lastCacheKey = cacheKey;
        const plan = computePlanInternal(ctx, settings);
        cachedResult = { cacheKey, scheduleSig, settingsKey, plan };
        return plan;
    }

    function notifyUpdated(plan) {
        try {
            global.dispatchEvent(
                new CustomEvent('da:brake-transit-updated', {
                    detail: {
                        settings: getSettings(),
                        plan,
                    },
                })
            );
        } catch {
            /* ignore */
        }
    }

    function syncSchedule(ctx) {
        lastScheduleCtx = ctx && typeof ctx === 'object' ? ctx : null;
        const prevKey = cacheStats.lastCacheKey;
        const plan = resolvePlanWithCache(lastScheduleCtx);
        if (cacheStats.lastCacheKey !== prevKey) {
            notifyUpdated(plan);
        }
        return plan;
    }

    function computePlan(ctx) {
        return resolvePlanWithCache(ctx);
    }

    function getCurrentPlan() {
        if (!lastScheduleCtx) {
            return createEmptyPlan(settings, null);
        }
        return resolvePlanWithCache(lastScheduleCtx);
    }

    function clearCache() {
        cachedResult = null;
    }

    function resetTimer(nowDate) {
        if (!settings.enabled) return null;
        const dt = nowDate instanceof Date ? nowDate : new Date();
        const baseMs = dt.getTime();
        if (!Number.isFinite(baseMs)) return null;
        const intervalMin = effectiveIntervalMinutes(settings);
        manualResetState = {
            startedAtMs: baseMs,
            startedSec: dt.getHours() * 3600 + dt.getMinutes() * 60 + dt.getSeconds(),
            intervalMs: intervalMin * 60 * 1000,
            dateKey: lastScheduleCtx?.selectedDate || '',
        };
        saveManualResetState(manualResetState);
        clearCache();
        if (lastScheduleCtx) {
            const plan = resolvePlanWithCache(lastScheduleCtx);
            notifyUpdated(plan);
        }
        return { ...manualResetState };
    }

    function getManualResetState(selectedDate) {
        if (!manualResetState) return null;
        if (Date.now() > manualResetState.startedAtMs + manualResetState.intervalMs + RESET_GRACE_MS) {
            clearManualReset();
            return null;
        }
        if (selectedDate && manualResetState.dateKey && selectedDate !== manualResetState.dateKey) {
            return null;
        }
        return { ...manualResetState };
    }

    function clearManualReset() {
        const had = Boolean(manualResetState);
        manualResetState = null;
        saveManualResetState(null);
        if (had) {
            clearCache();
            if (lastScheduleCtx) {
                const plan = resolvePlanWithCache(lastScheduleCtx);
                notifyUpdated(plan);
            }
        }
    }

    function getCacheStats() {
        return {
            hits: cacheStats.hits,
            misses: cacheStats.misses,
            lastCacheKey: cacheStats.lastCacheKey,
        };
    }

    function updateSettings(patch) {
        const next = normalizeSettings({
            ...settings,
            ...(patch && typeof patch === 'object' ? patch : {}),
        });
        const changed = buildSettingsKey(next) !== buildSettingsKey(settings);
        settings = next;
        persistSettings(settings);
        if (changed) {
            cachedResult = null;
            const plan = getCurrentPlan();
            syncSettingsUi();
            notifyUpdated(plan);
        } else {
            syncSettingsUi();
        }
        return getSettings();
    }

    function setIntervalMinutes(minutes) {
        const clamped = clampCustomMinutes(minutes);
        return updateSettings({
            intervalMode: clamped === DEFAULT_INTERVAL_MIN ? 'preset20' : 'custom',
            customMinutes: clamped,
        });
    }

    /* === UI в разделе «Я» → «Приложение» === */

    const FEATURE_SEEN_KEY = 'da_brake_transit_feature_seen_v1';
    const PROMPT_DISMISSED_DATE_KEY = 'da_brake_transit_prompt_dismissed_date_v1';

    function hasSeenFeature() {
        try {
            return localStorage.getItem(FEATURE_SEEN_KEY) === '1';
        } catch {
            return false;
        }
    }

    function markFeatureSeen() {
        try {
            localStorage.setItem(FEATURE_SEEN_KEY, '1');
        } catch {
            /* ignore */
        }
        syncDiscoveryDots();
    }

    function syncDiscoveryDots() {
        const showDots = !hasSeenFeature();
        const tabDot = document.getElementById('profileTabFeatureDot');
        const rowDot = document.getElementById('profileBrakeTransitDot');
        if (tabDot) tabDot.hidden = !showDots;
        if (rowDot) rowDot.hidden = !showDots;
    }

    function getLocalCalendarDateKey(date = new Date()) {
        const d = date instanceof Date ? date : new Date(date);
        if (Number.isNaN(d.getTime())) return '';
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        return `${y}-${m}-${day}`;
    }

    function isPromptDismissedToday(date = new Date()) {
        const today = getLocalCalendarDateKey(date);
        if (!today) return false;
        try {
            return localStorage.getItem(PROMPT_DISMISSED_DATE_KEY) === today;
        } catch {
            return false;
        }
    }

    function dismissPromptForToday(date = new Date()) {
        const today = getLocalCalendarDateKey(date);
        if (!today) return;
        try {
            localStorage.setItem(PROMPT_DISMISSED_DATE_KEY, today);
        } catch {
            /* ignore */
        }
    }

    function setEditorOpen(open) {
        const editor = document.getElementById('profileBrakeTransitEditor');
        const toggle = document.getElementById('profileBrakeTransitToggle');
        if (!editor || !toggle) return;
        const isOpen = Boolean(open);
        editor.classList.toggle('is-open', isOpen);
        editor.setAttribute('aria-hidden', isOpen ? 'false' : 'true');
        toggle.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
        if (isOpen) {
            markFeatureSeen();
        }
    }

    function syncSettingsUi() {
        const valueEl = document.getElementById('profileBrakeTransitValue');
        const enabledSwitch = document.getElementById('profileBrakeTransitEnabledSwitch');
        const intervalGroup = document.getElementById('profileBrakeTransitIntervalGroup');
        const intervalInput = document.getElementById('profileBrakeTransitInput');
        const minusBtn = document.getElementById('profileBrakeTransitMinusBtn');
        const plusBtn = document.getElementById('profileBrakeTransitPlusBtn');
        const editor = document.getElementById('profileBrakeTransitEditor');

        const intervalMin = effectiveIntervalMinutes(settings);
        if (valueEl) {
            valueEl.textContent = `${intervalMin} мин`;
            valueEl.classList.toggle('is-active', settings.enabled);
        }

        if (enabledSwitch) {
            enabledSwitch.checked = settings.enabled;
        }

        if (intervalGroup) {
            intervalGroup.hidden = false;
        }

        if (editor) {
            const container = editor.querySelector('.profile-brake-transit');
            if (container) {
                container.classList.toggle('is-disabled', !settings.enabled);
            }
        }

        if (minusBtn) {
            minusBtn.disabled = intervalMin <= MIN_INTERVAL_MIN;
        }
        if (plusBtn) {
            plusBtn.disabled = intervalMin >= MAX_INTERVAL_MIN;
        }
        if (intervalInput && document.activeElement !== intervalInput) {
            intervalInput.value = String(intervalMin);
        }

        syncDiscoveryDots();
    }

    function bindSettingsUi() {
        const toggle = document.getElementById('profileBrakeTransitToggle');
        const editor = document.getElementById('profileBrakeTransitEditor');
        const enabledSwitch = document.getElementById('profileBrakeTransitEnabledSwitch');
        const intervalInput = document.getElementById('profileBrakeTransitInput');
        const minusBtn = document.getElementById('profileBrakeTransitMinusBtn');
        const plusBtn = document.getElementById('profileBrakeTransitPlusBtn');
        if (!toggle || !editor) return;
        if (toggle.dataset.btBound === '1') return;
        toggle.dataset.btBound = '1';

        const switchLabel = toggle.querySelector('.profile-brake-transit__switch');
        if (switchLabel) {
            switchLabel.addEventListener('click', (e) => {
                e.stopPropagation();
            });
        }

        const toggleAccordion = () => {
            const nextOpen = !editor.classList.contains('is-open');
            setEditorOpen(nextOpen);
            markFeatureSeen();
        };

        toggle.addEventListener('click', (e) => {
            if (e.target && e.target.closest && e.target.closest('.profile-brake-transit__switch')) {
                return;
            }
            toggleAccordion();
        });

        toggle.addEventListener('keydown', (e) => {
            if (e.target !== toggle) return;
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                toggleAccordion();
            }
        });

        if (enabledSwitch) {
            enabledSwitch.addEventListener('change', () => {
                updateSettings({ enabled: enabledSwitch.checked });
                markFeatureSeen();
            });
        }

        if (minusBtn) {
            minusBtn.addEventListener('click', () => {
                setIntervalMinutes(effectiveIntervalMinutes(settings) - STEP_INTERVAL_MIN);
            });
        }

        if (plusBtn) {
            plusBtn.addEventListener('click', () => {
                setIntervalMinutes(effectiveIntervalMinutes(settings) + STEP_INTERVAL_MIN);
            });
        }

        if (intervalInput) {
            const commitIntervalInput = () => {
                const digits = String(intervalInput.value || '').replace(/\D+/g, '').trim();
                if (!digits) {
                    intervalInput.value = String(effectiveIntervalMinutes(settings));
                    return;
                }
                const clamped = clampCustomMinutes(Number(digits));
                intervalInput.value = String(clamped);
                setIntervalMinutes(clamped);
            };

            intervalInput.addEventListener('focus', () => {
                intervalInput.select();
            });
            intervalInput.addEventListener('input', () => {
                const digits = String(intervalInput.value || '').replace(/\D+/g, '');
                if (digits !== intervalInput.value) {
                    intervalInput.value = digits;
                }
                if (!digits) return;
                const num = Number(digits);
                if (Number.isFinite(num) && num >= MIN_INTERVAL_MIN && num <= MAX_INTERVAL_MIN) {
                    setIntervalMinutes(Math.round(num));
                }
            });
            intervalInput.addEventListener('change', commitIntervalInput);
            intervalInput.addEventListener('blur', commitIntervalInput);
            intervalInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    commitIntervalInput();
                    intervalInput.blur();
                }
            });
        }

        syncSettingsUi();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bindSettingsUi);
    } else {
        bindSettingsUi();
    }

    global.DaBrakeTransit = {
        STORAGE_KEY,
        MIN_INTERVAL_MIN,
        MAX_INTERVAL_MIN,
        DEFAULT_INTERVAL_MIN,
        getSettings,
        updateSettings,
        syncSchedule,
        computePlan,
        getCurrentPlan,
        clearCache,
        resetTimer,
        getManualResetState,
        clearManualReset,
        getCacheStats,
        syncSettingsUi,
        setEditorOpen,
        hasSeenFeature,
        markFeatureSeen,
        syncDiscoveryDots,
        isPromptDismissedToday,
        dismissPromptForToday,
    };
})(window);
