/**
 * Постоянный sync_user_id устройства — первичный ключ облачной синхронизации (не табельный номер).
 */
(function (global) {
    'use strict';

    const SYNC_USER_ID_KEY = 'app_sync_user_id';
    function generateSyncUserId() {
        const suffix = typeof global.crypto !== 'undefined' && typeof global.crypto.randomUUID === 'function'
            ? global.crypto.randomUUID()
            : `${Math.random().toString(36).substring(2)}${Date.now().toString(36)}`;
        return `usr_${suffix}`;
    }

    function getOrCreateSyncUserId() {
        let id = '';
        try {
            id = String(global.localStorage.getItem(SYNC_USER_ID_KEY) || '').trim();
        } catch (_) {
            id = '';
        }
        if (id && !/^usr_[a-zA-Z0-9_-]{8,128}$/.test(id)) {
            id = '';
        }
        if (!id) {
            id = generateSyncUserId();
            try {
                global.localStorage.setItem(SYNC_USER_ID_KEY, id);
            } catch (_) { /* */ }
        }
        return id;
    }

    function setSyncUserId(nextId) {
        const id = String(nextId || '').trim();
        if (!/^usr_[a-zA-Z0-9_-]{8,128}$/.test(id)) {
            return false;
        }
        try {
            global.localStorage.setItem(SYNC_USER_ID_KEY, id);
            return true;
        } catch (_) {
            return false;
        }
    }

    global.getOrCreateSyncUserId = getOrCreateSyncUserId;
    global.setSyncUserId = setSyncUserId;
    global.SYNC_USER_ID_STORAGE_KEY = SYNC_USER_ID_KEY;
})(typeof window !== 'undefined' ? window : globalThis);
