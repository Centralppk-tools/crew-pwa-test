// Service Worker v6.2.9 da_v6_2_9-b1798811982902-a53c30fa (network-first shell + query-aware cache)
importScripts('./js/da-push-ledger.js?v=6.2.9-b1798811982902-a53c30fa');
const APP_RELEASE_VERSION = '6.2.9';
const CACHE_NAME = 'da_v6_2_9-b1798811982902-a53c30fa';
const UPDATE_POLICY_PATH = new URL('data/pwa-update-policy.json', self.registration.scope).pathname;
const CRITICAL_MODULE_NETWORK_TIMEOUT_MS = 3000;
const APP_SHELL_NETWORK_TIMEOUT_MS = 1200;
const SHEDULE_MAX_NETWORK_TIMEOUT_MS = 9000;
const NOTIFICATION_ICON = './assets/app-icon.png';

async function matchNavigationFallback(cache) {
    return await cache.match('./index.html')
        || await cache.match('index.html')
        || await cache.match('./')
        || cache.match('/');
}

async function matchCachedRequest(cache, request, { allowNavigateFallback = false } = {}) {
    const direct = await cache.match(request);
    if (direct) return direct;

    if (allowNavigateFallback) {
        const url = new URL(request.url);
        const path = url.pathname;
        if (request.mode === 'navigate' || path.endsWith('/') || path.endsWith('/index.html')) {
            return matchNavigationFallback(cache);
        }
    }

    return matchRetainedResponse(cache, request);
}

async function previousReleaseCaches() {
    const compare = (left, right) => left.localeCompare(right, 'en', { numeric: true });
    return (await caches.keys())
        .filter((key) => /^da_v\d+_\d+_\d+(?:-b\d+-[a-f0-9]+)?$/.test(key) && compare(key, CACHE_NAME) < 0)
        .sort((left, right) => compare(right, left));
}

async function pruneOldShells() {
    const scope = new URL(self.registration.scope);
    const previous = await previousReleaseCaches();
    for (const name of previous.slice(1)) {
        const version = name.slice(4).replaceAll('_', '.');
        const cache = await caches.open(name);
        for (const request of await cache.keys()) {
            const url = new URL(request.url);
            if (url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) continue;
            const relative = url.pathname.slice(scope.pathname.length);
            const shell = relative === '' || relative === 'index.html'
                || relative === 'js/catalog-json-worker.js'
                || relative === 'digipom-runtime.js'
                || (/^(?:js|styles)\/.+\.(?:m?js|css)$/.test(relative) && url.searchParams.get('v') === version);
            if (shell) await cache.delete(request);
        }
        if (!(await cache.keys()).length) await caches.delete(name);
    }
}

async function matchRetainedResponse(cache, request) {
    const previous = await previousReleaseCaches();
    for (const key of previous) {
        const response = await caches.match(request, { cacheName: key });
        if (response) return response;
    }
    return null;
}

function isAppShellRequest(url) {
    const scope = new URL(self.registration.scope);
    return url.pathname === scope.pathname || url.pathname === new URL('index.html', scope).pathname;
}

function isReleaseNotesRequest(pathname) {
    return pathname.endsWith('/data/release-notes.json') || pathname.endsWith('release-notes.json');
}

function isTrainUidsRequest(pathname) {
    return pathname.endsWith('/data/trains-uids.json') || pathname.endsWith('trains-uids.json');
}

function isSheduleMaxModuleRequest(pathname) {
    return pathname.endsWith('/js/shedule-max-source.js')
        || pathname.endsWith('shedule-max-source.js');
}

function isVersionedStaticRequest(url) {
    if (url.origin !== self.location.origin) return false;
    const v = url.searchParams.get('v');
    return typeof v === 'string' && v.length > 0;
}

function isDepotCatalogJsonRequest(pathname) {
    const path = String(pathname || '');
    if (path.includes('/data/depots/')) return true;
    return path.endsWith('/depots.json')
        || path.endsWith('depots.json')
        || path.endsWith('/depot-config.json')
        || path.endsWith('depot-config.json')
        || path.endsWith('/meta_version.json')
        || path.endsWith('meta_version.json');
}

function isSameOriginStaticAsset(pathname) {
    const path = String(pathname || '');
    if (path.endsWith('/manifest.json') || path.endsWith('manifest.json')) return true;
    return /\.(?:js|css|png|jpe?g|webp|svg|json|mjs|woff2?|html|txt)$/i.test(path);
}

async function networkFirstWithTimeout(request, timeoutMs, options = {}) {
    const cache = await caches.open(CACHE_NAME);
    const ms = Number(timeoutMs) > 0 ? Number(timeoutMs) : APP_SHELL_NETWORK_TIMEOUT_MS;
    const allowNavigateFallback = options.allowNavigateFallback === true;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);

    try {
        const response = await fetch(request, {
            signal: controller.signal,
            ...(allowNavigateFallback ? { cache: 'no-store' } : {}),
        });
        clearTimeout(timer);
        if (response.status >= 500) {
            const cached = await matchCachedRequest(cache, request, { allowNavigateFallback });
            if (cached) return cached;
        }
        if (response && response.ok) {
            const writing = cache.put(request, response.clone()).catch(() => {});
            options.event?.waitUntil(writing);
        }
        return response;
    } catch (err) {
        clearTimeout(timer);
        const cached = await matchCachedRequest(cache, request, { allowNavigateFallback });
        if (cached) return cached;
        throw err;
    }
}

/** Мгновенно из кэша, обновление в фоне — для офлайн F5 */
async function staleWhileRevalidate(request, event) {
    const cache = await caches.open(CACHE_NAME);
    const cached = await matchCachedRequest(cache, request);

    const networkUpdate = fetch(request)
        .then((response) => {
            if (response && response.ok) {
                return cache.put(request, response.clone()).catch(() => {}).then(() => response);
            }
            return response;
        })
        .catch(() => null);

    if (cached) {
        event.waitUntil(networkUpdate);
        return cached;
    }

    const response = await networkUpdate;
    if (response) return response;

    const fallback = await matchCachedRequest(cache, request, { allowNavigateFallback: true });
    if (fallback) return fallback;
    return networkFirstWithTimeout(request, APP_SHELL_NETWORK_TIMEOUT_MS);
}

async function cacheFirst(request) {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(request);

    if (cached) return cached;

    const response = await fetch(request);
    if (response.ok) {
        cache.put(request, response.clone());
    }
    return response;
}

// A legacy page cannot report worker events. Keep one entry per phase for
// the next version of the page to pass to the existing diagnostics queue.
async function recordUpdatePhase(phase, kind = 'success') {
    try {
        const cache = await caches.open('da-pwa-update-diagnostics');
        const key = new URL('data/pwa-update-policy.json?phase=' + phase, self.registration.scope);
        await cache.put(key.href, new Response(JSON.stringify({ phase, kind })));
    } catch {
        // Diagnostics never block installation or activation.
    }
}

self.addEventListener('install', (event) => {
    event.waitUntil((async () => {
        await recordUpdatePhase('detected');
        try {
            const cache = await caches.open(CACHE_NAME);
            const shell = new Request(new URL('index.html', self.registration.scope), {
                cache: 'no-store',
            });
            const response = await fetch(shell);
            if (!response.ok) throw new Error('app_shell_unavailable');
            const html = await response.clone().text();
            const shellVersion = html.match(/const APP_RELEASE_VERSION = '([^']+)'/)?.[1];
            if (shellVersion !== APP_RELEASE_VERSION) throw new Error('app_shell_version_mismatch');
            if (!html.includes("name=\"digipom-build\" content=\"6.2.9-b1798811982902-a53c30fa\"")) throw new Error('app_shell_build_mismatch');
            const files = [...html.matchAll(/(?:src|href)="((?:js|styles)\/[^"]+\?v=[^"]+)"/g)]
                .map((match) => new URL(match[1], self.registration.scope).href);
            if (!files.length) throw new Error('app_shell_manifest_empty');
            files.push(new URL(['js', 'catalog-json-worker.js'].join('/'), self.registration.scope).href);
            if (html.includes('src="./digipom-runtime.js"')) {
                files.push(new URL('digipom-runtime.js', self.registration.scope).href);
            }
            await cache.addAll([...new Set(files)].map((url) => new Request(url, { cache: 'reload' })));
            await cache.put(shell, response);
            await recordUpdatePhase('prepared');
            await self.skipWaiting();
        } catch (error) {
            await recordUpdatePhase('install', 'unavailable');
            throw error;
        }
    })());
});

self.addEventListener('activate', (event) => {
    event.waitUntil((async () => {
        try {
            await self.clients.claim();
            await recordUpdatePhase('activated');
        } catch (error) {
            await recordUpdatePhase('activate', 'unavailable');
            throw error;
        }
        await pruneOldShells().catch(() => {});
    })());
});

async function showScheduleSystemNotification(payload = {}) {
    const title = String(payload.title || 'Цифровой помощник').trim();
    const kicker = String(payload.kicker || '').trim();
    const bodyText = String(payload.body || '').trim();
    const body = [kicker, bodyText].filter(Boolean).join(' — ') || title;
    const tag = String(payload.tag || payload.key || 'schedule-alert').trim();

    await self.registration.showNotification(title, {
        body,
        tag,
        renotify: true,
        icon: NOTIFICATION_ICON,
        badge: NOTIFICATION_ICON,
        vibrate: [140, 70, 140],
        requireInteraction: true,
        silent: false,
        data: {
            key: tag,
            url: './',
            screen: 'schedule'
        }
    });
}

function parseWebPushPayload(event) {
    if (!event?.data) return {};
    try {
        return event.data.json();
    } catch {
        try {
            const text = event.data.text();
            return text ? JSON.parse(text) : {};
        } catch {
            return {};
        }
    }
}

async function handleIncomingWebPush(event) {
    const payload = parseWebPushPayload(event);
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const visibleClient = clients.find((client) => client.visibilityState === 'visible');

    if (visibleClient) {
        visibleClient.postMessage({
            type: 'REMOTE_SCHEDULE_NOTIFICATION',
            payload
        });
        return;
    }

    if (await self.DaPushLedger.claim(payload.userId, payload.key)) {
        await showScheduleSystemNotification(payload);
    }
}

self.addEventListener('push', (event) => {
    event.waitUntil(
        handleIncomingWebPush(event)
            .catch((err) => console.warn('[sw] web push failed:', err))
    );
});

self.addEventListener('message', (event) => {
    const data = event.data;
    if (!data || !data.type) return;

    if (data.type === 'SKIP_WAITING') {
        event.waitUntil(self.skipWaiting());
        return;
    }

    if (data.type === 'GET_APP_VERSION') {
        event.ports[0]?.postMessage({ version: APP_RELEASE_VERSION });
        return;
    }

    if (data.type === 'SHOW_SCHEDULE_NOTIFICATION') {
        event.waitUntil(
            showScheduleSystemNotification(data.payload || {})
                .catch((err) => console.warn('[sw] schedule notification failed:', err))
        );
    }
});

self.addEventListener('notificationclick', (event) => {
    event.notification.close();
    const targetUrl = event.notification.data?.url || './';

    event.waitUntil(
        self.clients.matchAll({ type: 'window', includeUncontrolled: true })
            .then((clientList) => {
                for (const client of clientList) {
                    if ('focus' in client) {
                        return client.focus();
                    }
                }
                if (self.clients.openWindow) {
                    return self.clients.openWindow(targetUrl);
                }
                return null;
            })
    );
});

function isSheduleMaxDataRequest(url) {
    const host = String(url.hostname || '');
    const path = String(url.pathname || '');
    if (host.endsWith('s3.cloud.ru') && /cache_(schedule|stops)|cppk_export\/stops/.test(path)) return true;
    return false;
}

/** API на том же origin — только сеть, без CacheStorage */
function isSameOriginApiRequest(url) {
    const path = String(url.pathname || '');
    return path.startsWith('/api/') || path.includes('/dev-local-pay/api/');
}

function isPrivateCrewApiRequest(url) {
    const host = String(url.hostname || '').toLowerCase();
    if (host !== 'api.digipom.ru' && host !== '127.0.0.1' && host !== 'localhost') return false;
    return /\/api\/(v1\/(data|sync|profile|shifts|wall)|auth\/)/i.test(String(url.pathname || ''));
}

self.addEventListener('fetch', (event) => {
    const { request } = event;
    if (request.method !== 'GET') return;

    const url = new URL(request.url);
    if (isPrivateCrewApiRequest(url)
        || (url.origin === self.location.origin && isSameOriginApiRequest(url))) return;
    if (isSheduleMaxDataRequest(url)) {
        event.respondWith(networkFirstWithTimeout(request, SHEDULE_MAX_NETWORK_TIMEOUT_MS, { event }));
        return;
    }
    if (url.origin !== self.location.origin) return;

    if (['localhost', '127.0.0.1'].includes(url.hostname)
        && (url.pathname === '/js/app-config.js' || isSheduleMaxModuleRequest(url.pathname))) {
        event.respondWith(fetch(request, { cache: 'no-store' }));
        return;
    }

    if (url.pathname === UPDATE_POLICY_PATH) {
        event.respondWith(fetch(request, { cache: 'no-store' }));
        return;
    }

    if (isAppShellRequest(url)) {
        event.respondWith((async () => {
            const cache = await caches.open(CACHE_NAME);
            return await matchNavigationFallback(cache) || fetch(request);
        })());
        return;
    }

    if (isVersionedStaticRequest(url)) {
        event.respondWith(cacheFirst(request));
        return;
    }

    if (isSheduleMaxModuleRequest(url.pathname)) {
        event.respondWith(staleWhileRevalidate(request, event));
        return;
    }

    if (isReleaseNotesRequest(url.pathname) || isTrainUidsRequest(url.pathname)) {
        event.respondWith(staleWhileRevalidate(request, event));
        return;
    }

    if (isDepotCatalogJsonRequest(url.pathname)) {
        event.respondWith(networkFirstWithTimeout(request, CRITICAL_MODULE_NETWORK_TIMEOUT_MS, { event }));
        return;
    }

    if (isSameOriginStaticAsset(url.pathname)) {
        event.respondWith(staleWhileRevalidate(request, event));
    }
});