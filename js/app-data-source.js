/** Справочники PWA: crew-api /api/v1/data/* (JWT) или S3, локальные файлы — только на 127.0.0.1. */
(function (global) {
    function cfg() {
        return global.APP_CONFIG?.sheduleMax || {};
    }

    function s3Base() {
        const raw = String(cfg().s3BaseUrl || '').trim();
        return raw ? raw.replace(/\/$/, '') : '';
    }

    function useDirectS3() {
        return Boolean(s3Base()) && cfg().useDirectS3 === true;
    }

    function canFetchProtectedCatalogs() {
        return global.DaCrewApi?.hasValidJwt?.() === true && useCrewDataMirror();
    }

    function useCrewDataMirror() {
        return global.DaCrewApi?.useCrewDataMirror?.() === true
            && global.DaCrewApi?.hasValidJwt?.() === true;
    }

    function isLocalDevHost() {
        const host = String(global.location?.hostname || '');
        return host === '127.0.0.1' || host === 'localhost';
    }

    function normalizeRelPath(path) {
        let rel = String(path || '').trim().replace(/^\.\//, '').replace(/^\/+/, '');
        if (rel === 'spr.json') return 'data/spr.json';
        if (rel === 'trains-local.json') return 'data/trains-local.json';
        if (!rel.startsWith('data/')) return `data/${rel}`;
        return rel;
    }

    const DEPOT_SCOPED_CATALOGS = new Set([
        'data/spr.json',
        'data/trains-local.json',
        'data/calendar-local-routes.json',
        'data/shift-templates.json',
        'data/meta_version.json',
        'data/depot-config.json',
    ]);

    function isDepotScopedCatalog(path) {
        return DEPOT_SCOPED_CATALOGS.has(normalizeRelPath(path));
    }

    const ACTIVE_DEPOT_LS_KEY = 'da_active_depot_id';

    function activeDepotId() {
        const stored = global.DaAuthSession?.getStoredUser?.()?.depot_id;
        let lsDepot = '';
        try {
            lsDepot = global.localStorage?.getItem?.(ACTIVE_DEPOT_LS_KEY) || '';
        } catch (_) { /* */ }
        const fromCfg = cfg().depotId;
        const raw = String(stored || lsDepot || fromCfg || 'yaroslavl').trim().toLowerCase();
        return raw || 'yaroslavl';
    }

    function setActiveDepotId(nextDepotId) {
        const clean = String(nextDepotId || '').trim().toLowerCase() || 'yaroslavl';
        try {
            global.localStorage?.setItem?.(ACTIVE_DEPOT_LS_KEY, clean);
        } catch (_) { /* */ }
        if (global.APP_CONFIG && global.APP_CONFIG.sheduleMax) {
            global.APP_CONFIG.sheduleMax.depotId = clean;
        }
        try {
            const user = global.DaAuthSession?.getStoredUser?.();
            if (user && typeof user === 'object' && user.depot_id !== clean) {
                global.DaAuthSession.persistSession(null, { ...user, depot_id: clean });
            }
        } catch (_) { /* */ }
        return clean;
    }

    function depotRelPath(relPath) {
        const norm = normalizeRelPath(relPath);
        const depot = activeDepotId();
        if (norm.startsWith('data/depots/')) return norm;
        if (norm === 'data/depot-config.json') return `data/depots/${depot}/depot-config.json`;
        if (depot === 'yaroslavl') return norm;
        return `data/depots/${depot}/${norm.replace(/^data\//, '')}`;
    }

    function resolveDepotCatalogRel(relPath) {
        return isDepotScopedCatalog(relPath) ? depotRelPath(relPath) : normalizeRelPath(relPath);
    }

    function s3UrlForRel(relPath) {
        const key = resolveDepotCatalogRel(relPath);
        return `${s3Base()}/${key}`;
    }

    function crewDataUrlForRel(relPath) {
        if (!useCrewDataMirror()) return '';
        const target = isDepotScopedCatalog(relPath) ? depotRelPath(relPath) : relPath;
        return global.DaCrewApi?.dataMirrorUrlForRel?.(target) || '';
    }

    function isRootDepotConfigCandidate(url) {
        const clean = String(url || '').trim().split(/[?#]/)[0];
        return clean === './data/depot-config.json'
            || clean === '/data/depot-config.json'
            || clean === 'data/depot-config.json';
    }

    function urlsFor(localPath) {
        const raw = String(localPath || '').trim();
        const depotScoped = isDepotScopedCatalog(raw);
        const rel = depotScoped ? depotRelPath(raw) : raw;
        const localRel = depotScoped && activeDepotId() === 'yaroslavl' && normalizeRelPath(raw) === 'data/spr.json'
            ? raw
            : rel;
        const urls = [];
        const crewUrl = crewDataUrlForRel(rel);
        if (crewUrl) urls.push(crewUrl);
        if (useDirectS3() && !useCrewDataMirror()) {
            urls.push(s3UrlForRel(rel));
        }
        if (!urls.length && isLocalDevHost()) {
            const local = localRel.startsWith('./') || localRel.startsWith('/') ? localRel : `./${localRel}`;
            urls.push(local);
        }
        return urls.filter((u) => !isRootDepotConfigCandidate(u));
    }

    function resolveAssetUrl(relOrAbs) {
        const raw = String(relOrAbs || '').trim();
        if (!raw || /^https?:\/\//i.test(raw)) return raw;
        const rel = raw.replace(/^\.\//, '');
        const crewUrl = crewDataUrlForRel(rel);
        if (crewUrl) return crewUrl;
        if (useDirectS3() && !useCrewDataMirror()) return s3UrlForRel(rel);
        return raw.startsWith('./') ? raw : `./${rel}`;
    }

    function resolveFetchCacheMode(url, options = {}) {
        if (options.cacheBust === true) return 'no-store';
        if (options.cache != null) return options.cache;
        const u = String(url || '');
        if (/\/meta_version\.json(?:\?|$)/i.test(u)) return 'no-cache';
        if (global.DaCrewApi?.isCrewDataUrl?.(u)) return 'default';
        return 'default';
    }

    async function fetchResource(url, init = {}, consume) {
        const target = String(url || '');
        const cacheMode = resolveFetchCacheMode(target, init);
        const { cacheBust, externalDeadline, ...restInit } = init;
        const merged = { ...restInit, cache: cacheMode };
        if (global.DaCrewApi?.isCrewDataUrl?.(target)) {
            if (!global.DaCrewApi.hasValidJwt()) {
                const err = new Error('missing_token');
                err.code = 'missing_token';
                throw err;
            }
            const headers = { ...merged.headers, ...global.DaCrewApi.dataAuthHeaders() };
            if (externalDeadline) {
                const response = await fetch(target, { ...merged, headers });
                return consume ? consume(response) : response;
            }
            return global.DaCrewApi.crewFetch(
                target,
                { ...merged, headers },
                merged.timeoutMs || undefined,
                consume,
            );
        }
        const response = await fetch(target, merged);
        return consume ? consume(response) : response;
    }

    async function readJsonResponse(response, signal) {
        if (!response.ok) throw new Error(`HTTP ${response.status} для ${response.url}`);
        const body = await response.text();
        if (body.length < 512 * 1024 || typeof Worker !== 'function') return JSON.parse(body);
        let worker;
        try {
            worker = new Worker(new URL('./js/catalog-json-worker.js', global.location.href));
        } catch (_) {
            return JSON.parse(body);
        }
        try {
            return await new Promise((resolve, reject) => {
                const abort = () => reject(signal.reason || new DOMException('Aborted', 'AbortError'));
                if (signal.aborted) return abort();
                signal.addEventListener('abort', abort, { once: true });
                worker.onmessage = ({ data }) => {
                    signal.removeEventListener('abort', abort);
                    if (data.error) reject(new Error(data.error));
                    else resolve(data.value);
                };
                worker.onerror = () => {
                    signal.removeEventListener('abort', abort);
                    reject(new Error('catalog_parse_worker_failed'));
                };
                worker.postMessage(body);
            });
        } finally {
            worker.terminate();
        }
    }

    async function fetchJsonUrl(url, options = {}) {
        const controller = new AbortController();
        const timer = global.setTimeout(() => controller.abort(), options.timeoutMs || 10000);
        try {
            return await fetchResource(
                url,
                { ...options, signal: controller.signal },
                (response) => readJsonResponse(response, controller.signal),
            );
        } finally {
            global.clearTimeout(timer);
        }
    }

    async function fetchJson(localPath, options = {}) {
        if (options.requireAuth !== false && !isLocalDevHost() && !canFetchProtectedCatalogs() && !useDirectS3()) {
            const err = new Error('auth_required');
            err.code = 'auth_required';
            throw err;
        }
        const bust = options.cacheBust === true;
        const candidates = urlsFor(localPath);
        if (!candidates.length) {
            const err = new Error('no_data_source');
            err.code = 'no_data_source';
            throw err;
        }
        let lastError = null;
        for (const url of candidates) {
            const fetchUrl = bust ? `${url}${url.includes('?') ? '&' : '?'}_t=${Date.now()}` : url;
            try {
                return await fetchJsonUrl(fetchUrl, {
                    cacheBust: bust,
                    timeoutMs: options.timeoutMs,
                });
            } catch (err) {
                lastError = err;
            }
        }
        throw lastError || new Error(`Не удалось загрузить ${localPath}`);
    }

    global.AppDataSource = {
        s3Base,
        useDirectS3,
        useCrewDataMirror,
        canFetchProtectedCatalogs,
        isLocalDevHost,
        activeDepotId,
        setActiveDepotId,
        depotRelPath,
        urlsFor,
        resolveAssetUrl,
        fetchResource,
        fetchJson,
        fetchJsonUrl,
        s3UrlForRel,
        crewDataUrlForRel,
    };
})(window);