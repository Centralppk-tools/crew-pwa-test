/**
 * Последние клиентские ошибки и диагностика для обратной связи (без PII/токенов).
 */
(function daClientDiag(global) {
    const MAX = 20;
    const buffer = [];
    let consoleHooked = false;

    function redact(text) {
        let s = String(text || "");
        s = s.replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, "Bearer [redacted]");
        s = s.replace(/(password|passwd|token|jwt|authorization)\s*[:=]\s*\S+/gi, "$1=[redacted]");
        s = s.replace(/da_auth_[a-z_]+/gi, "[storage-key]");
        return s.slice(0, 800);
    }

    function stackFrom(err) {
        if (!err) return "";
        if (typeof err === "string") return "";
        const st = err.stack || err.reason?.stack;
        return redact(String(st || "")).slice(0, 1200);
    }

    function pushEntry(type, message, stack) {
        buffer.push({
            type: String(type || "error").slice(0, 32),
            message: redact(message),
            stack: redact(stack || "").slice(0, 1200),
            at: new Date().toISOString(),
        });
        while (buffer.length > MAX) buffer.shift();
    }

    global.addEventListener("error", (event) => {
        const err = event?.error;
        const msg = event?.message || (err && err.message) || "error";
        pushEntry("error", msg, stackFrom(err));
    });

    global.addEventListener("unhandledrejection", (event) => {
        const reason = event?.reason;
        const msg =
            (reason && reason.message)
            || (typeof reason === "string" ? reason : "unhandledrejection");
        pushEntry("unhandledrejection", msg, stackFrom(reason));
    });

    function hookConsoleError() {
        if (consoleHooked || !global.console) return;
        consoleHooked = true;
        const orig = global.console.error?.bind(global.console);
        if (!orig) return;
        global.console.error = function patchedConsoleError(...args) {
            try {
                const parts = args.map((a) => {
                    if (a instanceof Error) return a.message;
                    if (typeof a === "object") {
                        try {
                            return JSON.stringify(a);
                        } catch (_) {
                            return String(a);
                        }
                    }
                    return String(a);
                });
                const errObj = args.find((a) => a instanceof Error);
                pushEntry("console.error", parts.join(" "), stackFrom(errObj));
            } catch (_) {
                /* ignore */
            }
            orig(...args);
        };
    }
    hookConsoleError();

    // Automatic telemetry uses only structured fields. The feedback buffer is never sent here.
    const QUEUE_KEY = "da_critical_diag_v1";
    const RETENTION_MS = 7 * 86400000;
    const DEDUP_MS = 60000;
    const MAX_QUEUE = 40;
    const BATCH_SIZE = 8;
    const recent = new Map();
    const kinds = new Set(["timeout", "network", "http", "invalid_response", "unavailable", "success"]);
    const phases = new Set(["headers", "body", "json", "structure", "apply", "policy", "detected", "prepared", "activated", "install", "activate", "detection", "version", "reload", "register", "preflight", "cache"]);
    function requestId(value) {
        return typeof value === "string" && /^[0-9a-f]{32}$/i.test(value) ? value : null;
    }
    let queue = [];
    let useStorage = true;
    let timer = null;
    let sending = false;
    let retryDelay = 5000;

    function requestPath(area, url) {
        try {
            const path = new URL(url, global.location.origin).pathname;
            if (area === "pwa") return path.match(/\/(?:sw\.js|data\/pwa-update-policy\.json)$/)?.[0] || null;
            if (area === "auth") {
                return /^\/api\/auth\/(?:login|register|verify-registration|resend-registration-code|forgot-password|reset-password-confirm|check-reset-token|bind-email|me)$/.test(path)
                    || path === "/api/v1/me/accept-terms" ? path : null;
            }
            if (area === "schedule") {
                if (/\/cache_schedule\//.test(path)) return "/data/cache_schedule/:date.json";
                if (/\/cppk_export\/stops\/|\/stops-bundle(?:\/|$)/.test(path)) return "/data/cppk_export/stops/:date.json";
                if (/\/cache_stops\//.test(path)) return "/data/cache_stops/:id.json";
            }
            if (area === "network" && /^\/api\/v1\/(?:sync|me|profile|shifts\/(?:save|delete))$/.test(path)) return path;
        } catch { /* No safe route to include. */ }
        return null;
    }

    function browserVersion() {
        const ua = global.navigator?.userAgent || "";
        const vendors = [
            ["Edge", /Edg(?:A|iOS)?\/(\d{1,3})(?:\.|$)/],
            ["Firefox", /(?:Firefox|FxiOS)\/(\d{1,3})(?:\.|$)/],
            ["Chrome", /(?:Chrome|CriOS)\/(\d{1,3})(?:\.|$)/],
            ["Safari", /Version\/(\d{1,3})(?:\.|$).*Safari\//],
        ];
        for (const [family, pattern] of vendors) {
            const match = ua.match(pattern);
            if (match) return family + "/" + match[1];
        }
        return "Other";
    }

    function loadQueue() {
        if (useStorage) {
            try {
                const stored = JSON.parse(global.localStorage.getItem(QUEUE_KEY) || "[]");
                if (Array.isArray(stored)) queue = stored;
            } catch { /* Keep the in-memory queue when storage is disabled. */ }
        }
        const cutoff = Date.now() - RETENTION_MS;
        queue = queue.slice(-MAX_QUEUE).filter((event) => Date.parse(event?.at) > cutoff);
        return queue;
    }

    function saveQueue(events) {
        queue = events.slice(-MAX_QUEUE);
        if (!useStorage) return;
        try {
            if (queue.length) global.localStorage.setItem(QUEUE_KEY, JSON.stringify(queue));
            else global.localStorage.removeItem(QUEUE_KEY);
        } catch {
            useStorage = false;
        }
    }

    function scheduleSend(delay) {
        if (sending || timer !== null || global.navigator?.onLine === false) return;
        timer = global.setTimeout(() => {
            timer = null;
            void sendQueued();
        }, delay);
    }

    function normalizeBoardContext(value) {
      if (!value || !['ready', 'incomplete', 'denied'].includes(value.profile)
        || !['allowed', 'denied', 'unknown'].includes(value.access)
        || !['none', 'cache_storage', 'indexeddb'].includes(value.cacheStage)
        || !['none', 'error', 'blocked', 'timeout'].includes(value.cacheResult)
        || typeof value.standalone !== 'boolean' || typeof value.worker !== 'string'
        || !/^(?:none|unknown|[0-9]{1,5}(?:[.][0-9]{1,5}){2,3})$/.test(value.worker)) return null;
      const { profile, access, cacheStage, cacheResult, standalone, worker } = value;
      return { profile, access, cacheStage, cacheResult, standalone, worker };
    }

    async function reportBoardPreflight(phase, profile, access, cacheStage = 'none', cacheResult = 'none') {
        const standalone = global.navigator?.standalone === true
            || global.matchMedia?.('(display-mode: standalone)')?.matches === true;
        const controller = global.navigator?.serviceWorker?.controller;
        const worker = controller ? await new Promise((resolve) => {
            const channel = new MessageChannel();
            const finish = (version) => {
                global.clearTimeout(timer);
                channel.port1.close();
                resolve(version);
            };
            const timer = global.setTimeout(() => finish('unknown'), 250);
            channel.port1.onmessage = ({ data }) => {
                finish(typeof data?.version === 'string' && /^[0-9]{1,5}(?:[.][0-9]{1,5}){2,3}$/.test(data.version)
                    ? data.version : 'unknown');
            };
            try {
                controller.postMessage({ type: 'GET_APP_VERSION' }, [channel.port2]);
            } catch {
                channel.port2.close();
                finish('unknown');
            }
        }).catch(() => 'unknown') : 'none';
        reportCritical('schedule', 'unavailable', null, null, {
            phase, board: { profile, access, cacheStage, cacheResult, standalone, worker },
        });
    }

    function serializeEvent(event) {
        const { area, kind } = event;
        if (!kinds.has(kind) || !["auth", "schedule", "network", "pwa"].includes(area) || (kind === "success" && area !== "pwa")) return null;
        if (typeof event.id !== "string" || !/^[0-9a-f-]{36}$/i.test(event.id)) return null;
        const path = requestPath(area, event.path);
        if (!path && (area !== "schedule" || kind !== "unavailable")) return null;
        return {
            id: event.id, area, kind, path,
            phase: phases.has(event.phase) ? event.phase : null,
            request_id: requestId(event.request_id),
            board: area === "schedule" ? normalizeBoardContext(event.board) : null,
            at: new Date(Date.parse(event.at)).toISOString(),
            status: Number.isInteger(event.status) && event.status >= 100 && event.status <= 599 ? event.status : null,
            depot: ["mked", "yaroslavl"].includes(event.depot) ? event.depot : null,
            version: typeof event.version === "string" && /^\d{1,5}(?:\.\d{1,5}){2,3}$/.test(event.version) ? event.version : null,
            browser: typeof event.browser === "string" && /^(?:Chrome|Firefox|Edge|Safari|Other)(?:\/\d{1,3})?$/.test(event.browser)
                ? event.browser : "Other",
        };
    }

    async function sendQueued() {
        if (sending || global.navigator?.onLine === false) return;
        const pending = loadQueue().map(serializeEvent).filter(Boolean);
        saveQueue(pending);
        const batch = pending.slice(0, BATCH_SIZE);
        const base = global.APP_CONFIG?.crewApi?.baseUrl;
        if (!batch.length || !base) return;
        sending = true;
        const controller = new AbortController();
        const abort = global.setTimeout(() => controller.abort(), 5000);
        let delay = 10000;
        try {
            const response = await global.fetch(new URL("/api/v1/client-diagnostics", base), {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                credentials: "omit",
                body: JSON.stringify({ events: batch }),
                signal: controller.signal,
            });
            if (response.status !== 204 && response.status !== 400) throw new Error("diagnostics_offline");
            const sent = new Set(batch.map((event) => event.id));
            saveQueue(loadQueue().filter((event) => !sent.has(event.id)));
            retryDelay = 5000;
        } catch {
            delay = retryDelay;
            retryDelay = Math.min(retryDelay * 2, 15 * 60000);
        } finally {
            global.clearTimeout(abort);
            sending = false;
            if (loadQueue().length) scheduleSend(delay);
        }
    }

    function reportCritical(area, kind, url, status, detail = {}) {
        try {
            if (!kinds.has(kind) || !["auth", "schedule", "network", "pwa"].includes(area) || (kind === "success" && area !== "pwa")) return;
            const path = requestPath(area, url);
            if (!path && (area !== "schedule" || kind !== "unavailable")) return;
            const httpStatus = Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
            const depotId = global.DaAuthSession?.getStoredUser?.()?.depot_id;
            const depot = ["mked", "yaroslavl"].includes(depotId) ? depotId : null;
            const phase = phases.has(detail.phase) ? detail.phase : null;
            const board = area === "schedule" ? normalizeBoardContext(detail.board) : null;
            const key = JSON.stringify([area, kind, path, httpStatus, depot, phase, board]);
            const now = Date.now();
            for (const [signature, at] of recent) {
                if (now - at >= DEDUP_MS) recent.delete(signature);
            }
            if (recent.has(key) || recent.size >= 8) return;
            const events = loadQueue();
            if (events.some((event) => now - Date.parse(event.at) < DEDUP_MS
                && event.area === area && event.kind === kind && event.path === path
                && event.status === httpStatus && event.depot === depot && (event.phase || null) === phase
                && JSON.stringify(event.board ?? null) === JSON.stringify(board))) return;
            const id = global.crypto?.randomUUID?.();
            if (!id) return;
            recent.set(key, now);
            const version = global.APP_BUILD_ID || global.APP_CONFIG?.APP_BUILD_ID || "";
            events.push({
                id, area, kind, path, status: httpStatus, depot, phase, board, request_id: requestId(detail.requestId),
                version: /^\d{1,5}(?:\.\d{1,5}){2,3}$/.test(version) ? version : null,
                browser: browserVersion(),
                at: new Date(now).toISOString(),
            });
            saveQueue(events);
            scheduleSend(1000);
        } catch { /* Diagnostics must never interfere with the action being reported. */ }
    }

    global.addEventListener("online", () => {
        if (timer !== null) global.clearTimeout(timer);
        timer = null;
        retryDelay = 5000;
        scheduleSend(0);
    });
    saveQueue(loadQueue());
    global.setInterval(() => saveQueue(loadQueue()), 60 * 60000);
    if (queue.length) scheduleSend(1000);

    function snapshotExtra() {
        let syncState = null;
        try {
            syncState = {
                crewApiEnabled: Boolean(global.DaCrewApi?.isEnabled?.()),
                online: Boolean(global.navigator?.onLine),
                cloudMigrated: global.localStorage?.getItem("da_cloud_migrated_v1") ? true : false,
            };
        } catch (_) {
            syncState = { online: Boolean(global.navigator?.onLine) };
        }
        return syncState;
    }

    function buildFeedbackDiagnostic(appVersion, activeScreen) {
        const screen = String(activeScreen || "").trim().slice(0, 64);
        const viewport = `${global.innerWidth || 0}x${global.innerHeight || 0} @${global.devicePixelRatio || 1}`;
        const ua = String(global.navigator?.userAgent || "").slice(0, 512);
        const errors = global.DaClientDiag.getRecentErrors();
        const lines = [
            `Экран: ${screen || "—"}`,
            `Версия: ${String(appVersion || "").slice(0, 32) || "—"}`,
            `Разрешение: ${viewport}`,
            `Онлайн: ${global.navigator?.onLine ? "да" : "нет"}`,
        ];
        if (errors.length) {
            lines.push("Последние ошибки:");
            errors.slice(-10).forEach((row, idx) => {
                lines.push(`${idx + 1}. [${row.at}] ${row.type}: ${row.message}`);
                if (row.stack) lines.push(row.stack.slice(0, 280));
            });
        }
        return {
            screen,
            app_version: String(appVersion || "").slice(0, 32),
            viewport,
            userAgent: ua,
            online: Boolean(global.navigator?.onLine),
            recentErrors: errors,
            diagnosticText: lines.join("\n").slice(0, 3500),
        };
    }

    global.DaClientDiag = {
        getRecentErrors() {
            return buffer.map((row) => ({ ...row }));
        },
        buildClientMeta(appVersion) {
            let standalone = false;
            try {
                standalone = Boolean(
                    global.matchMedia
                    && global.matchMedia("(display-mode: standalone)").matches,
                );
            } catch (_) { /* */ }
            return {
                userAgent: String(global.navigator?.userAgent || "").slice(0, 512),
                platform: String(global.navigator?.platform || "").slice(0, 64),
                standalone,
                online: Boolean(global.navigator?.onLine),
                app_version: String(appVersion || "").slice(0, 32),
                recentErrors: global.DaClientDiag.getRecentErrors(),
                syncState: snapshotExtra(),
            };
        },
        buildFeedbackDiagnostic,
        reportCritical,
        reportBoardPreflight,
    };
})(typeof window !== "undefined" ? window : globalThis);
