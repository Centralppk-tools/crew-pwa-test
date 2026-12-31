/**
 * Сетевой слой VPS crew-api: sync, смены, профиль, стена. Офлайн-очередь смен в IndexedDB.
 */
(function (global) {
    'use strict';

    const DB_NAME = 'da_crew_api_v1';
    const DB_VERSION = 1;
    const STORE_QUEUE = 'shift_queue';
    const STORE_META = 'meta';

    const hooks = {
        getSyncUserId: () => '',
        getTabNumber: () => '',
        getDepotId: () => '',
        hasPendingShiftPersist: () => false,
        hasCachedShifts: () => false,
        getPersonalRestKeys: () => [],
        getUserRole: () => '',
        buildShiftPayload: null,
        buildProfilePayload: null,
        applySyncPayload: null,
        applyServerSavedShifts: null
    };

    const CREW_SERVER_PUSH_DEBOUNCE_MS = 800;
    let pushTimer = null;
    const lastPushedHash = {};
    const monthRequests = new Map();
    let shiftWriteRevision = 0;
    let shiftWritesInFlight = 0;

    function shiftPushHashKey(syncUserId, payload) {
        const date = String(payload?.shift_date || '').slice(0, 10);
        let slot = Number(payload?.shift_slot);
        if (!Number.isFinite(slot) || slot < 0) slot = 0;
        return `${syncUserId}:${date}:${slot}`;
    }
    let profileTimer = null;
    let sessionRefreshTimer = null;
    let sessionAnchorAt = 0;
    const SESSION_TTL_MS = 30 * 60 * 1000;
    const SESSION_PREFETCH_LEAD_MS = 10 * 1000;
    const CREW_FETCH_TIMEOUT_MS = 10000;
    let sessionRefreshIdleStreak = 0;
    const SESSION_REFRESH_IDLE_MAX = 5;

    function bgSyncAllowed() {
        if (typeof global.document !== 'undefined' && global.document.visibilityState !== 'visible') {
            return false;
        }
        if (typeof global.navigator !== 'undefined' && global.navigator.onLine === false) {
            return false;
        }
        return true;
    }

    function bindCrewBackgroundVisibilityGuard() {
        if (global.__daCrewBgVisibilityBound) return;
        global.__daCrewBgVisibilityBound = true;
        const onWake = () => {
            if (!bgSyncAllowed()) return;
            scheduleCrewSessionRefresh();
        };
        if (typeof global.document !== 'undefined') {
            global.document.addEventListener('visibilitychange', onWake);
        }
        global.addEventListener('online', onWake);
    }

    function resolveCrewApiBaseUrl(c) {
        const configured = String(c.baseUrl || '').replace(/\/$/, '');
        if (c.devSameOriginProxy === false || !configured) return configured;
        if (typeof global.location === 'undefined') return configured;
        const loc = global.location;
        const host = String(loc.hostname || '').toLowerCase();
        if (loc.protocol === 'http:' && (host === '127.0.0.1' || host === 'localhost')) {
            return String(loc.origin || '').replace(/\/$/, '');
        }
        const payTunnel = String(loc.pathname || '').match(/^(\/dev-local-pay)(?:\/|$)/i);
        if (payTunnel) {
            return `${loc.origin}${payTunnel[1]}`.replace(/\/$/, '');
        }
        return configured;
    }

    function cfg() {
        const c = global.APP_CONFIG?.crewApi || {};
        const baseUrl = resolveCrewApiBaseUrl(c);
        return {
            baseUrl,
            enabled: Boolean(c.enabled && baseUrl)
        };
    }

    function openDb() {
        return new Promise((resolve, reject) => {
            if (!global.indexedDB) {
                reject(new Error('indexedDB_unavailable'));
                return;
            }
            const req = global.indexedDB.open(DB_NAME, DB_VERSION);
            req.onerror = () => reject(req.error || new Error('idb_open_failed'));
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains(STORE_QUEUE)) {
                    db.createObjectStore(STORE_QUEUE, { keyPath: 'id', autoIncrement: true });
                }
                if (!db.objectStoreNames.contains(STORE_META)) {
                    db.createObjectStore(STORE_META, { keyPath: 'key' });
                }
            };
            req.onsuccess = () => resolve(req.result);
        });
    }

    async function idbPutMeta(key, value) {
        const db = await openDb();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_META, 'readwrite');
            tx.objectStore(STORE_META).put({ key, value });
            tx.oncomplete = () => { db.close(); resolve(); };
            tx.onerror = () => { db.close(); reject(tx.error); };
        });
    }

    function scopedMetaKey(key) {
        const syncUserId = hooks.getSyncUserId?.() || '';
        const base = String(key || '');
        return syncUserId ? `${base}::${syncUserId}` : base;
    }

    async function idbPutMetaScoped(key, value) {
        return idbPutMeta(scopedMetaKey(key), value);
    }

    async function idbGetMetaScoped(key) {
        return idbGetMeta(scopedMetaKey(key));
    }

    async function idbGetMeta(key) {
        const db = await openDb();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_META, 'readonly');
            const req = tx.objectStore(STORE_META).get(key);
            req.onsuccess = () => {
                db.close();
                resolve(req.result ? req.result.value : null);
            };
            req.onerror = () => { db.close(); reject(req.error); };
        });
    }

    async function clearIndexedDbCaches() {
        if (!global.indexedDB) return;
        const db = await openDb();
        return new Promise((resolve, reject) => {
            const names = [STORE_QUEUE, STORE_META];
            const tx = db.transaction(names, 'readwrite');
            names.forEach((n) => {
                try { tx.objectStore(n).clear(); } catch (_) { /* */ }
            });
            tx.oncomplete = () => { db.close(); resolve(); };
            tx.onerror = () => { db.close(); reject(tx.error); };
        });
    }

    async function enqueueShiftPayload(payload) {
        if (!payload || !payload.shift_date) return;
        const db = await openDb();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_QUEUE, 'readwrite');
            tx.objectStore(STORE_QUEUE).add({
                payload,
                syncUserId: hooks.getSyncUserId?.() || '',
                tab: hooks.getTabNumber?.() || '',
                createdAt: Date.now()
            });
            tx.oncomplete = () => {
                db.close();
                if (global.navigator?.onLine === false) global.setNetworkStatus?.('offline');
                resolve();
            };
            tx.onerror = () => { db.close(); reject(tx.error); };
        });
    }

    async function readIdbStoreDump() {
        const out = { shift_queue: [], meta: [] };
        try {
            const db = await openDb();
            const names = [STORE_QUEUE, STORE_META];
            await new Promise((resolve, reject) => {
                const tx = db.transaction(names, 'readonly');
                tx.objectStore(STORE_QUEUE).getAll().onsuccess = (ev) => {
                    out.shift_queue = ev.target.result || [];
                };
                tx.objectStore(STORE_META).getAll().onsuccess = (ev) => {
                    out.meta = ev.target.result || [];
                };
                tx.oncomplete = () => { db.close(); resolve(); };
                tx.onerror = () => { db.close(); reject(tx.error); };
            });
        } catch (err) {
            out.error = String(err && err.message ? err.message : err);
        }
        return out;
    }

    async function readShiftQueue() {
        const db = await openDb();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_QUEUE, 'readonly');
            const req = tx.objectStore(STORE_QUEUE).getAll();
            req.onsuccess = () => { db.close(); resolve(req.result || []); };
            req.onerror = () => { db.close(); reject(req.error); };
        });
    }

    async function deleteQueueIds(ids) {
        if (!ids.length) return;
        const db = await openDb();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_QUEUE, 'readwrite');
            const store = tx.objectStore(STORE_QUEUE);
            ids.forEach((id) => store.delete(id));
            tx.oncomplete = () => { db.close(); resolve(); };
            tx.onerror = () => { db.close(); reject(tx.error); };
        });
    }

    function resolveSyncUserIdFromSession() {
        const fromUser = global.DaAuthSession?.getStoredUser?.();
        const fromJwt = fromUser && fromUser.sync_user_id
            ? String(fromUser.sync_user_id).trim()
            : '';
        if (fromJwt) return fromJwt;
        return String(hooks.getSyncUserId?.() || '').trim();
    }

    function hasValidJwt() {
        const jwt = String(global.DaAuthSession?.getJwt?.() || '').trim();
        if (!jwt) return false;
        const parts = jwt.split('.');
        return parts.length === 3 && parts.every((p) => p.length > 0);
    }

    function forceAuthLock() {
        try {
            global.DaAuthSession?.clearSession?.();
        } catch (_) { /* */ }
        if (typeof global.lockAppAuth === 'function') {
            global.lockAppAuth();
        }
    }

    function requireJwtOrLockApp() {
        if (hasValidJwt()) {
            return global.DaAuthSession.getJwt();
        }
        forceAuthLock();
        const err = new Error('missing_token');
        err.status = 401;
        err.payload = { error: 'missing_token', message: 'Требуется вход.' };
        throw err;
    }

    function isTransientServerOrNetworkError(err) {
        if (!err) return false;
        if (err.code === 'TIMEOUT' || err.message === 'request_timeout' || err.message === 'crew_bg_sync_timeout') {
            return true;
        }
        if (err.name === 'AbortError' || err instanceof TypeError) return true;
        const status = Number(err.status);
        return status === 500 || status === 502 || status === 503 || status === 504;
    }

    function shouldForceAuthLockFromResponse(err) {
        if (!err || isTransientServerOrNetworkError(err)) return false;
        const status = err.status;
        const code = String((err.payload && err.payload.error) || err.message || '').trim();
        if (status === 401) return true;
        if (status === 400 && code === 'missing_or_invalid_x_sync_user_id') return true;
        return (
            code === 'missing_token'
            || code === 'invalid_token'
            || code === 'user_not_found'
            || code === 'sync_user_id_spoof'
        );
    }

    function handleCrewUnauthorized(err) {
        if (!shouldForceAuthLockFromResponse(err)) return;
        forceAuthLock();
    }

    function headers() {
        requireJwtOrLockApp();
        const tab = hooks.getTabNumber?.() || '';
        const h = { 'Content-Type': 'application/json' };
        if (tab) h['x-tab-number'] = tab;
        const authH = global.DaAuthSession?.authHeaders?.() || {};
        Object.assign(h, authH);
        return h;
    }

    function dataAuthHeaders() {
        const tab = hooks.getTabNumber?.() || '';
        const h = {};
        if (tab) h['x-tab-number'] = tab;
        const authH = global.DaAuthSession?.authHeaders?.() || {};
        Object.assign(h, authH);
        return h;
    }

    function useCrewDataMirror() {
        const sm = global.APP_CONFIG?.sheduleMax || {};
        if (sm.useCrewDataMirror === false) return false;
        return cfg().enabled;
    }

    function normalizeDataMirrorRel(pathPart) {
        let rel = String(pathPart || '').trim().replace(/^\.\//, '').replace(/^\//, '');
        if (rel === 'spr.json') rel = 'data/spr.json';
        if (rel === 'trains-local.json') rel = 'data/trains-local.json';
        if (!rel.startsWith('data/')) rel = `data/${rel}`;
        return rel;
    }

    function splitPathQuery(raw) {
        const s = String(raw || '').trim();
        const i = s.indexOf('?');
        if (i < 0) return { path: s, query: '' };
        return { path: s.slice(0, i), query: s.slice(i) };
    }

    function dataMirrorUrlForKey(key, querySuffix) {
        const { baseUrl, enabled } = cfg();
        if (!enabled) return '';
        const rel = normalizeDataMirrorRel(key);
        const q = String(querySuffix || '');
        return `${baseUrl}/api/v1/data/${rel}${q}`;
    }

    function dataMirrorUrlForRel(relPath, querySuffix) {
        const { path: pathPart, query: embedded } = splitPathQuery(relPath);
        const q = String(querySuffix || embedded || '');
        return dataMirrorUrlForKey(pathPart, q);
    }

    function isCrewDataUrl(url) {
        return /\/api\/v1\/data\//i.test(String(url || ''));
    }

    async function markCrewSessionFresh() {
        sessionAnchorAt = Date.now();
        try {
            await idbPutMetaScoped('crew_session_anchor_at', sessionAnchorAt);
        } catch (_) { /* */ }
        scheduleCrewSessionRefresh();
    }

    function scheduleCrewSessionRefresh() {
        if (sessionRefreshTimer) clearTimeout(sessionRefreshTimer);
        sessionRefreshTimer = null;
        if (!bgSyncAllowed()) return;
        if (!hasValidJwt()) return;
        if (typeof global.document !== 'undefined' && global.document.body?.classList?.contains('auth-locked')) {
            return;
        }
        const syncUserId = hooks.getSyncUserId?.() || '';
        let delay;
        if (!syncUserId) {
            sessionRefreshIdleStreak += 1;
            if (sessionRefreshIdleStreak > SESSION_REFRESH_IDLE_MAX) {
                return;
            }
            delay = Math.min(60000, 3000 * sessionRefreshIdleStreak);
        } else {
            sessionRefreshIdleStreak = 0;
            delay = Math.max(
                1000,
                sessionAnchorAt + SESSION_TTL_MS - SESSION_PREFETCH_LEAD_MS - Date.now()
            );
        }
        sessionRefreshTimer = setTimeout(() => {
            sessionRefreshTimer = null;
            void refreshCrewSessionBackground();
        }, delay);
    }

    async function refreshCrewSessionBackground() {
        if (!bgSyncAllowed()) {
            if (sessionRefreshTimer) {
                clearTimeout(sessionRefreshTimer);
                sessionRefreshTimer = null;
            }
            return;
        }
        const { enabled } = cfg();
        if (!enabled || !resolveSyncUserIdFromSession()) {
            scheduleCrewSessionRefresh();
            return;
        }
        if (!hasValidJwt()) {
            return;
        }
        sessionRefreshIdleStreak = 0;
        try {
            const now = new Date();
            const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
            await sync(month);
        } catch (e) {
            if (shouldForceAuthLockFromResponse(e)) {
                handleCrewUnauthorized(e);
            } else {
                console.warn('[crew-api] background sync', e);
            }
        } finally {
            if (!bgSyncAllowed()) return;
            try {
                await markCrewSessionFresh();
            } catch (err) {
                console.warn('[crew-api] session anchor after bg sync', err);
            }
        }
    }

    async function bootstrapCrewSessionAnchor() {
        try {
            const stored = await idbGetMetaScoped('crew_session_anchor_at');
            sessionAnchorAt = Number(stored) || Date.now();
        } catch (_) {
            sessionAnchorAt = Date.now();
        }
        scheduleCrewSessionRefresh();
    }

    async function crewFetch(url, init, timeoutMs, consume) {
        const ms = Number(timeoutMs) > 0 ? Number(timeoutMs) : CREW_FETCH_TIMEOUT_MS;
        let response;
        try {
            return await global.DaRequestDeadline.withDeadline(async (signal, check) => {
                const received = await fetch(url, { ...init, signal });
                check();
                response = received;
                return consume ? consume(response, check) : response;
            }, ms, init?.signal);
        } catch (error) {
            if (error?.code === 'TIMEOUT') {
                global.DaClientDiag?.reportCritical?.('network', 'timeout', url, response?.status, {
                    phase: response ? 'body' : 'headers', requestId: response?.headers.get('X-Request-ID') || new URL(url).searchParams.get('da_trace'),
                });
            }
            throw error;
        }
    }

    async function apiFetch(path, options = {}) {
        const { baseUrl, enabled } = cfg();
        if (!enabled) {
            throw new Error('crew_api_disabled');
        }
        requireJwtOrLockApp();
        const requestJwt = global.DaAuthSession?.getJwt?.();
        const syncUserId = resolveSyncUserIdFromSession();
        if (!syncUserId) {
            const err = new Error('missing_sync_user_id');
            err.code = 'missing_sync_user_id';
            err.payload = {
                error: 'missing_sync_user_id',
                message: 'Нет привязки аккаунта.',
            };
            throw err;
        }
        const writesShifts = options.method === 'POST' && path.startsWith('/api/v1/shifts/');
        if (writesShifts) {
            shiftWriteRevision += 1;
            shiftWritesInFlight += 1;
        }
        try {
            const url = `${baseUrl}${path}`;
            const init = {
                method: options.method || 'GET',
                headers: { ...headers(), ...(options.headers || {}) },
                cache: 'no-store',
                signal: options.signal,
            };
            if (options.body != null) {
                init.body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
            }
            const { res, data } = await crewFetch(url, init, options.timeoutMs, async (res, check) => {
                options.onResponse?.(res);
                try {
                    if (!options.onResponsePhase) return { res, data: await res.json() };
                    options.onResponsePhase('body');
                    const body = await res.text();
                    check();
                    options.onResponsePhase('json');
                    return { res, data: JSON.parse(body) };
                } catch (err) {
                    if (res.ok || err?.name === 'AbortError') throw err;
                    return { res, data: null };
                }
            });
            if (!res.ok) {
                const err = new Error((data && data.error) || `http_${res.status}`);
                err.status = res.status;
                err.payload = data;
                if (res.status === 413) {
                    err.message = 'payload_too_large';
                }
                if (requestJwt === global.DaAuthSession?.getJwt?.()) handleCrewUnauthorized(err);
                throw err;
            }
            return data;
        } finally {
            if (writesShifts) shiftWritesInFlight -= 1;
        }
    }

    async function fetchWallFeed() {
        return apiFetch('/api/v1/wall/feed');
    }

    function sync(month, options = {}) {
        const m = String(month || '').trim();
        if (!/^\d{4}-\d{2}$/.test(m)) return Promise.reject(new Error('invalid_month'));
        const syncUserId = resolveSyncUserIdFromSession();
        const getContext = () => [
            global.DaAuthSession?.getJwt?.(),
            resolveSyncUserIdFromSession(),
            hooks.getDepotId?.(),
        ].join(':');
        const context = getContext();
        const includeWall = options.includeWall === true;
        const key = `${context}:${m}:${includeWall}`;
        const signal = options.signal;
        if (signal?.aborted) return Promise.reject(signal.reason);
        let request = monthRequests.get(key);
        if (!request) {
            request = startMonthRequest(m, includeWall, key, getContext, context, syncUserId);
            monthRequests.set(key, request);
        }
        const subscriber = { ...options };
        request.subscribers.add(subscriber);
        return new Promise((resolve, reject) => {
            const detach = () => {
                signal?.removeEventListener('abort', abort);
                request.subscribers.delete(subscriber);
            };
            const abort = () => {
                detach();
                if (!request.subscribers.size && monthRequests.get(key) === request) {
                    monthRequests.delete(key);
                    request.controller.abort();
                }
                reject(signal.reason);
            };
            signal?.addEventListener('abort', abort, { once: true });
            request.promise.then(
                (value) => { detach(); resolve(value); },
                (error) => { detach(); reject(error); },
            );
        });
    }

    function startMonthRequest(m, includeWall, key, getContext, context, syncUserId) {
        const controller = new AbortController();
        const request = { controller, subscribers: new Set() };
        let queuedDates = null;
        const queuedDatesReady = readShiftQueue().then((rows) => {
            queuedDates = new Set(rows.filter((row) => String(row.syncUserId || row.tab) === syncUserId)
                .map((row) => String(row.payload?.shift_date || '').slice(0, 10)));
        }).catch(() => {});
        const writeRevision = shiftWriteRevision;
        request.promise = (async () => {
            const qs = new URLSearchParams({ month: m, include_wall: includeWall ? '1' : '0' });
            const trace = global.crypto?.randomUUID?.().replace(/-/g, '');
            if (trace) qs.set('da_trace', trace);
            const path = `/api/v1/sync?${qs}`;
            let response;
            let responsePhase = 'headers';
            const report = (kind, phase) => global.DaClientDiag?.reportCritical?.(
                'network', kind, path, response?.status,
                { phase, requestId: response?.headers.get('X-Request-ID') || trace },
            );
            let data;
            try {
                data = await apiFetch(path, {
                    signal: controller.signal,
                    onResponse: (value) => { response = value; },
                    onResponsePhase: (phase) => { responsePhase = phase; },
                });
            } catch (error) {
                if (!controller.signal.aborted && error?.code !== 'TIMEOUT') {
                    if (response && !response.ok) report('http', 'headers');
                    else if (responsePhase === 'json') report('invalid_response', 'json');
                    else if (!error?.status) report('network', responsePhase);
                }
                throw error;
            }
            if (queuedDates === null && hooks.hasCachedShifts()) {
                let queueTimer;
                try {
                    await Promise.race([queuedDatesReady, new Promise((resolve) => {
                        queueTimer = global.setTimeout(resolve, 100);
                    })]);
                } finally {
                    global.clearTimeout(queueTimer);
                }
            }
            if (controller.signal.aborted || getContext() !== context) return null;
            if (data?.ok !== true || data.month !== m || !Array.isArray(data.shifts)
                || data.shifts.some((row) => typeof row?.shift_date !== 'string'
                    || !/^\d{4}-\d{2}-\d{2}(?:$|T)/.test(row.shift_date)
                    || row.shift_date.slice(0, 7) !== m)) {
                report('invalid_response', 'structure');
                throw new Error('invalid_month_response');
            }
            const preserveCached = queuedDates === null || pushTimer || hooks.hasPendingShiftPersist()
                || shiftWritesInFlight || writeRevision !== shiftWriteRevision;
            const subscribers = [...request.subscribers];
            if (!subscribers.length) return null;
            const applyOptions = {
                ...subscribers[0], syncMonth: m, queuedDates, preserveCached,
                replaceShifts: subscribers.some((options) => options.replaceShifts === true),
            };
            try {
                hooks.applySyncPayload?.(data, applyOptions);
            } catch (error) {
                report('invalid_response', 'apply');
                throw error;
            }
            void Promise.allSettled([
                idbPutMetaScoped('last_sync_month', m),
                idbPutMetaScoped('last_sync_at', Date.now()),
                markCrewSessionFresh(),
            ]);
            global.confirmNetworkOnline?.();
            return data;
        })().finally(() => {
            if (monthRequests.get(key) === request) monthRequests.delete(key);
        });
        return request;
    }

    function cancelMonthRequests() {
        for (const { controller } of monthRequests.values()) controller.abort();
        monthRequests.clear();
    }

    async function deleteShift(shiftDateIso) {
        const date = String(shiftDateIso || '').slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
            return { ok: false, skipped: true, reason: 'invalid_date' };
        }
        const syncUserId = hooks.getSyncUserId?.() || '';
        if (!syncUserId) {
            return { ok: true, skipped: true, reason: 'no_sync_user_id' };
        }
        const tabNum = String(hooks.getTabNumber?.() || '').trim();
        const jwtUser = global.DaAuthSession?.getStoredUser?.();
        const verified = jwtUser && jwtUser.email_verified_at != null && String(jwtUser.email_verified_at).trim() !== '';
        const hasMail = jwtUser && String(jwtUser.email || '').trim();
        if (verified && hasMail && !tabNum) {
            return { ok: false, skipped: true, reason: 'tab_number_required' };
        }
        const hashKey = shiftPushHashKey(syncUserId, { shift_date: date, shift_slot: 0 });
        delete lastPushedHash[hashKey];

        if (!global.navigator.onLine) {
            await enqueueShiftPayload({ shift_date: date, _delete: true });
            return { ok: true, queued: true };
        }

        try {
            const data = await apiFetch('/api/v1/shifts/delete', {
                method: 'POST',
                body: { shift_date: date },
            });
            return data;
        } catch (err) {
            await enqueueShiftPayload({ shift_date: date, _delete: true });
            throw err;
        }
    }

    function buildShiftSaveEnvelope(clean) {
        const list = Array.isArray(clean) ? clean.filter(Boolean) : [];
        const extra = {};
        const restKeys = typeof hooks.getPersonalRestKeys === 'function' ? hooks.getPersonalRestKeys() : [];
        if (Array.isArray(restKeys) && restKeys.length) {
            extra.personal_rest_keys = restKeys;
        }
        const role = typeof hooks.getUserRole === 'function' ? String(hooks.getUserRole() || '').trim() : '';
        if (role) extra.role = role;
        if (list.length === 1) {
            return { ...list[0], ...extra };
        }
        return { shifts: list, ...extra };
    }

    function handleShiftSaveSuccess(data, clean) {
        const syncUserId = hooks.getSyncUserId?.() || '';
        clean.forEach((p) => {
            lastPushedHash[shiftPushHashKey(syncUserId, p)] = JSON.stringify(p);
        });
        const saved = Array.isArray(data?.saved)
            ? data.saved
            : (Array.isArray(data?.shifts) ? data.shifts : []);
        if (saved.length && typeof hooks.applyServerSavedShifts === 'function') {
            try {
                hooks.applyServerSavedShifts(saved, clean);
            } catch (err) {
                console.warn('[crew-api] applyServerSavedShifts', err);
            }
        }
    }

    async function profileAnalytics(month, options) {
        const m = String(month || '').trim();
        if (!/^\d{4}-\d{2}$/.test(m)) {
            throw new Error('invalid_month');
        }
        const qs = new URLSearchParams({ month: m });
        const restKeys = options?.restKeys
            || (typeof hooks.getPersonalRestKeys === 'function' ? hooks.getPersonalRestKeys() : []);
        if (Array.isArray(restKeys) && restKeys.length) {
            qs.set('rest_keys', restKeys.join(','));
        }
        const role = options?.role
            || (typeof hooks.getUserRole === 'function' ? hooks.getUserRole() : '');
        if (role) qs.set('role', role);
        return apiFetch(`/api/v1/profile/analytics?${qs.toString()}`);
    }

    async function previewShift(body) {
        const { enabled } = cfg();
        if (!enabled) {
            return { ok: false, skipped: true, reason: 'crew_api_disabled' };
        }
        if (!hasValidJwt()) {
            return { ok: false, skipped: true, reason: 'missing_token' };
        }
        return apiFetch('/api/v1/shifts/preview', {
            method: 'POST',
            body: body || {},
            timeoutMs: 45000
        });
    }

    async function saveShift(shiftOrList) {
        const syncUserId = hooks.getSyncUserId?.() || '';
        if (!syncUserId) {
            return { ok: true, skipped: true, reason: 'no_sync_user_id' };
        }
        const tabNum = String(hooks.getTabNumber?.() || '').trim();
        const jwtUser = global.DaAuthSession?.getStoredUser?.();
        const verified = jwtUser && jwtUser.email_verified_at != null && String(jwtUser.email_verified_at).trim() !== '';
        const hasMail = jwtUser && String(jwtUser.email || '').trim();
        if (verified && hasMail && !tabNum) {
            return { ok: false, skipped: true, reason: 'tab_number_required' };
        }
        const list = Array.isArray(shiftOrList) ? shiftOrList : [shiftOrList];
        const clean = list.filter((s) => s && s.shift_date && s.route_code && !s._delete);
        if (!clean.length) return { ok: true, skipped: true };

        if (!global.navigator.onLine) {
            if (verified && hasMail && !tabNum) {
                return { ok: false, skipped: true, reason: 'tab_number_required' };
            }
            for (const p of clean) await enqueueShiftPayload(p);
            return { ok: true, queued: clean.length };
        }

        try {
            const data = await apiFetch('/api/v1/shifts/save', {
                method: 'POST',
                body: buildShiftSaveEnvelope(clean),
                timeoutMs: 5000,
            });
            handleShiftSaveSuccess(data, clean);
            return data;
        } catch (err) {
            for (const p of clean) await enqueueShiftPayload(p);
            throw err;
        }
    }

    async function updateProfile(data) {
        if (!data || typeof data !== 'object') return { ok: true, skipped: true };
        if (!global.navigator.onLine) {
            await idbPutMetaScoped('profile_pending', data);
            return { ok: true, queued: true };
        }
        const res = await apiFetch('/api/v1/profile', { method: 'POST', body: data });
        await idbPutMetaScoped('profile_pending', null);
        return res;
    }

    async function updateProfileDepot(depotId) {
        const nextDepot = String(depotId || '').trim().toLowerCase();
        if (!nextDepot) {
            throw new Error('invalid_depot_id');
        }
        return apiFetch('/api/v1/profile/depot', {
            method: 'PATCH',
            body: { depot_id: nextDepot },
        });
    }

    async function postToWall(card) {
        if (!card || typeof card !== 'object') {
            throw new Error('invalid_wall_card');
        }
        return apiFetch('/api/v1/wall/post', { method: 'POST', body: card });
    }

    function updateWallPost(postId, card) {
        return apiFetch(`/api/v1/wall/posts/${encodeURIComponent(postId)}`, { method: 'PATCH', body: card });
    }

    function deleteWallPost(postId) {
        return apiFetch(`/api/v1/wall/posts/${encodeURIComponent(postId)}`, { method: 'DELETE' });
    }

    async function fetchWallComments(postId) {
        const id = Number.parseInt(String(postId || ''), 10);
        if (!Number.isFinite(id) || id <= 0) {
            throw new Error('invalid_post_id');
        }
        return apiFetch(`/api/v1/wall/posts/${encodeURIComponent(id)}/comments`);
    }

    async function postWallComment(postId, messageText) {
        const id = Number.parseInt(String(postId || ''), 10);
        const text = String(messageText || '').trim();
        if (!Number.isFinite(id) || id <= 0) {
            throw new Error('invalid_post_id');
        }
        if (!text) {
            throw new Error('invalid_message');
        }
        return apiFetch(`/api/v1/wall/posts/${encodeURIComponent(id)}/comments`, {
            method: 'POST',
            body: { message_text: text }
        });
    }

    async function postWallHammer(postId) {
        const id = Number.parseInt(String(postId || ''), 10);
        if (!Number.isFinite(id) || id <= 0) {
            throw new Error('invalid_post_id');
        }
        return apiFetch(`/api/v1/wall/posts/${encodeURIComponent(id)}/hammer`, {
            method: 'POST',
            body: {}
        });
    }

    async function postWallLike(postId) {
        const id = Number.parseInt(String(postId || ''), 10);
        if (!Number.isFinite(id) || id <= 0) {
            throw new Error('invalid_post_id');
        }
        return apiFetch(`/api/v1/wall/posts/${encodeURIComponent(id)}/like`, {
            method: 'POST',
            body: {}
        });
    }

    async function flushOfflineQueue() {
        const { enabled } = cfg();
        if (!enabled || !global.navigator.onLine) return;
        const syncUserId = hooks.getSyncUserId?.() || '';
        if (!syncUserId) return;

        const tabNum = String(hooks.getTabNumber?.() || '').trim();
        const jwtUser = global.DaAuthSession?.getStoredUser?.();
        const verified = jwtUser && jwtUser.email_verified_at != null && String(jwtUser.email_verified_at).trim() !== '';
        const hasMail = jwtUser && String(jwtUser.email || '').trim();
        if (verified && hasMail && !tabNum) return;

        const pendingProfile = await idbGetMetaScoped('profile_pending');
        if (pendingProfile) {
            try {
                await updateProfile(pendingProfile);
            } catch (e) {
                console.warn('[crew-api] profile flush', e);
            }
        }

        const rows = await readShiftQueue();
        const mine = rows.filter((r) => String(r.syncUserId || r.tab) === String(syncUserId));
        if (!mine.length) return;

        const byDate = new Map();
        mine.forEach((row) => {
            const p = row.payload;
            if (p?.shift_date) {
                const key = shiftPushHashKey(syncUserId, p);
                byDate.set(key, row);
            }
        });
        const queueRows = [...byDate.values()];
        const savePayloads = [];
        try {
            for (const row of queueRows) {
                const p = row.payload;
                if (p._delete) {
                    await apiFetch('/api/v1/shifts/delete', {
                        method: 'POST',
                        body: { shift_date: p.shift_date },
                    });
                    delete lastPushedHash[shiftPushHashKey(syncUserId, p)];
                } else {
                    savePayloads.push(p);
                }
            }
            if (savePayloads.length) {
                const data = await apiFetch('/api/v1/shifts/save', {
                    method: 'POST',
                    body: buildShiftSaveEnvelope(savePayloads),
                });
                handleShiftSaveSuccess(data, savePayloads);
            }
            await deleteQueueIds(mine.map((r) => r.id));
            global.confirmNetworkOnline?.();
        } catch (e) {
            console.warn('[crew-api] shift queue flush', e);
        }
    }

    async function hasPendingChanges() {
        try {
            const [rows, pendingProfile] = await Promise.all([
                readShiftQueue(),
                idbGetMetaScoped('profile_pending'),
            ]);
            return rows.length > 0 || Boolean(pendingProfile);
        } catch (_) {
            return false;
        }
    }

    function seedShiftPushHashesFromMap(calendarShifts) {
        const syncUserId = hooks.getSyncUserId?.() || '';
        if (!syncUserId || typeof hooks.buildShiftPayload !== 'function') return 0;
        const map = calendarShifts && typeof calendarShifts === 'object' ? calendarShifts : {};
        let count = 0;
        Object.keys(map).forEach((dateKey) => {
            const raw = map[dateKey];
            let list = typeof global.normalizeDayShiftsRecord === 'function'
                ? global.normalizeDayShiftsRecord(raw)
                : (Array.isArray(raw) ? raw : raw ? [raw] : []);
            if (typeof global.sortDayShiftsForDisplay === 'function') {
                list = global.sortDayShiftsForDisplay(list);
            }
            list.forEach((shift, index) => {
                const p = hooks.buildShiftPayload(dateKey, shift, index);
                if (!p) return;
                const hashKey = shiftPushHashKey(syncUserId, p);
                lastPushedHash[hashKey] = JSON.stringify(p);
                count += 1;
            });
        });
        return count;
    }

    function buildPendingShiftPushPayloads(calendarShifts) {
        const { enabled } = cfg();
        if (!enabled || typeof hooks.buildShiftPayload !== 'function') return [];
        const syncUserId = hooks.getSyncUserId?.() || '';
        if (!syncUserId) return [];
        const payloads = [];
        const map = calendarShifts && typeof calendarShifts === 'object' ? calendarShifts : {};
        Object.keys(map).forEach((dateKey) => {
            const raw = map[dateKey];
            let list = typeof global.normalizeDayShiftsRecord === 'function'
                ? global.normalizeDayShiftsRecord(raw)
                : (Array.isArray(raw) ? raw : raw ? [raw] : []);
            if (typeof global.sortDayShiftsForDisplay === 'function') {
                list = global.sortDayShiftsForDisplay(list);
            }
            list.forEach((shift, index) => {
                const p = hooks.buildShiftPayload(dateKey, shift, index);
                if (!p) return;
                const h = JSON.stringify(p);
                const hashKey = shiftPushHashKey(syncUserId, p);
                if (lastPushedHash[hashKey] === h) return;
                payloads.push(p);
            });
        });
        return payloads;
    }

    function schedulePushShifts(calendarShifts) {
        if (global.isHydratingFromServer) return;
        const { enabled } = cfg();
        if (!enabled || typeof hooks.buildShiftPayload !== 'function') return;
        if (!hooks.getSyncUserId?.()) return;
        clearTimeout(pushTimer);
        pushTimer = setTimeout(() => {
            pushTimer = null;
            const payloads = buildPendingShiftPushPayloads(calendarShifts);
            if (!payloads.length) return;
            saveShift(payloads).catch((err) => {
                console.warn('[crew-api] saveShift', err);
            });
        }, CREW_SERVER_PUSH_DEBOUNCE_MS);
    }

    async function flushScheduledPushShifts(calendarShifts) {
        clearTimeout(pushTimer);
        pushTimer = null;
        const payloads = buildPendingShiftPushPayloads(calendarShifts);
        if (!payloads.length) return { ok: true, skipped: true };
        return saveShift(payloads);
    }

    async function pushProfileUpdateNow() {
        if (global.isHydratingFromServer) {
            return { ok: true, skipped: true, reason: 'hydrating' };
        }
        const { enabled } = cfg();
        if (!enabled || typeof hooks.buildProfilePayload !== 'function') {
            return { ok: false, skipped: true, reason: 'disabled' };
        }
        const body = hooks.buildProfilePayload();
        if (!body) {
            return { ok: false, skipped: true, reason: 'empty' };
        }
        try {
            await updateProfile(body);
            return { ok: true };
        } catch (err) {
            if (body.payroll_settings && typeof hooks.buildProfilePayload === 'function') {
                if (typeof global.markCrewPayrollSettingsUnsupported === 'function') {
                    global.markCrewPayrollSettingsUnsupported(err);
                }
                const fallback = hooks.buildProfilePayload({ includePayroll: false });
                if (fallback) {
                    try {
                        await updateProfile(fallback);
                        return { ok: true, payroll_settings: false };
                    } catch (err2) {
                        console.warn('[crew-api] updateProfile', err2);
                        throw err2;
                    }
                }
            }
            console.warn('[crew-api] updateProfile', err);
            throw err;
        }
    }

    function scheduleProfileUpdate() {
        const { enabled } = cfg();
        if (!enabled || typeof hooks.buildProfilePayload !== 'function') return;
        clearTimeout(profileTimer);
        profileTimer = setTimeout(() => {
            profileTimer = null;
            void pushProfileUpdateNow().catch(() => {});
        }, CREW_SERVER_PUSH_DEBOUNCE_MS);
    }

    async function flushProfileUpdate() {
        clearTimeout(profileTimer);
        profileTimer = null;
        return pushProfileUpdateNow();
    }

    async function onTabNumberChanged(_prevTab, _nextTab) {
        Object.keys(lastPushedHash).forEach((k) => delete lastPushedHash[k]);
        scheduleProfileUpdate();
        if (!hooks.getSyncUserId?.()) return;
        const now = new Date();
        const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
        try {
            await sync(month);
        } catch (e) {
            console.warn('[crew-api] sync after tab label change', e);
        }
    }

    async function syncCurrentMonth(date = new Date(), options) {
        const month = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
        return sync(month, options);
    }

    async function submitFeedback(body) {
        const { baseUrl, enabled } = cfg();
        if (!enabled) {
            throw new Error('crew_api_disabled');
        }
        const url = `${baseUrl}/api/v1/feedback`;
        requireJwtOrLockApp();
        const h = { 'Content-Type': 'application/json' };
        const authH = global.DaAuthSession?.authHeaders?.() || {};
        Object.assign(h, authH);
        const tab = hooks.getTabNumber?.() || '';
        if (tab) h['x-tab-number'] = tab;
        const { res, data } = await crewFetch(
            url,
            { method: 'POST', headers: h, body: JSON.stringify(body || {}) },
            25000,
            async (res) => ({ res, data: await res.json().catch(() => null) }),
        );
        if (!res.ok) {
            const err = new Error((data && data.message) || (data && data.error) || `http_${res.status}`);
            err.status = res.status;
            err.payload = data;
            handleCrewUnauthorized(err);
            throw err;
        }
        return data;
    }

    function configure(nextHooks) {
        Object.assign(hooks, nextHooks || {});
        bindCrewBackgroundVisibilityGuard();
        void bootstrapCrewSessionAnchor();
        void hasPendingChanges().then((pending) => {
            if (pending && global.navigator?.onLine === false) global.setNetworkStatus?.('offline');
        });
    }

    global.DaCrewApi = {
        configure,
        sync,
        cancelMonthRequests,
        fetchWallFeed,
        syncCurrentMonth,
        saveShift,
        previewShift,
        profileAnalytics,
        deleteShift,
        updateProfile,
        updateProfileDepot,
        postToWall,
        updateWallPost,
        deleteWallPost,
        fetchWallComments,
        postWallComment,
        postWallHammer,
        postWallLike,
        flushOfflineQueue,
        hasPendingChanges,
        flushScheduledPushShifts,
        schedulePushShifts,
        seedShiftPushHashesFromMap,
        scheduleProfileUpdate,
        flushProfileUpdate,
        onTabNumberChanged,
        clearIndexedDbCaches,
        submitFeedback,
        isEnabled: () => cfg().enabled,
        useCrewDataMirror,
        hasValidJwt,
        dataAuthHeaders,
        dataMirrorUrlForRel,
        dataMirrorUrlForKey,
        isCrewDataUrl,
        crewFetch,
        apiFetch,
        getSyncUserId: () => hooks.getSyncUserId?.() || '',
        getTabNumber: () => hooks.getTabNumber?.() || ''
    };

    global.addEventListener('online', () => {
        if (!bgSyncAllowed()) return;
        flushOfflineQueue().catch(() => {});
    });
})(typeof window !== 'undefined' ? window : globalThis);
