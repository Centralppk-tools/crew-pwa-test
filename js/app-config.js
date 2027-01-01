window.APP_BUILD_ID = '6.2.9-b1798811982902-a53c30fa';

window.APP_CONFIG = {
    APP_BUILD_ID: '6.2.9-b1798811982902-a53c30fa',
    yandexProxy: '',
    yandexClientToken: '',
    webPushVapidPublicKey: 'BAPWYGUxo-sOl6osknXeMQy3J7YEutFIey-S9fNc1fFgMa7CSe-waVrXeFLVDv4uvbErUDYaRVjDxZ9GDeRvH8o',
    cloudtipsLayoutId: '0c990fdb',
    cloudtipsPaymentUrl: 'https://pay.cloudtips.ru/p/0c990fdb',
    cloudtipsFeeApiUrl: 'https://api.cloudtips.ru/api/payment/fee',
    scheduleMaintenance: false,
    scheduleMaintenanceMessage: 'Ведутся технические работы',
    crewApi: {
        baseUrl: 'https://api.digipom.ru',
        enabled: true
    },
    sheduleMax: {
        s3BaseUrl: '',
        functionUrl: '',
        useCrewDataMirror: true,
        useDirectS3: false,
        preferStopsApi: false,
        preferBoardApi: false,
        threadRev: 14
    }
};

if ((window.location.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(window.location.hostname)) || window.location.hostname === 'test-6111.digipom.ru' || window.DIGIPOM_RUNTIME?.environment === 'TEST') {
    window.APP_CONFIG.crewApi.baseUrl = window.location.origin;
    Object.assign(window.APP_CONFIG, {
        cloudtipsLayoutId: '',
        cloudtipsPaymentUrl: '',
        cloudtipsFeeApiUrl: '',
        webPushVapidPublicKey: ''
    });
}

window.daYandexProxyBase = function daYandexProxyBase() {
    return '';
};

window.daBuildProxyFetchInit = function daBuildProxyFetchInit(init = {}) {
    return { ...init };
};

window.daIsYandexProxyUrl = function daIsYandexProxyUrl() {
    return false;
};

// digipom-runtime/v1
if (window.DIGIPOM_RUNTIME?.environment === "TEST") {
    window.APP_CONFIG.crewApi = { ...window.APP_CONFIG.crewApi, baseUrl: window.location.origin };
    Object.assign(window.APP_CONFIG, { cloudtipsLayoutId: "", cloudtipsPaymentUrl: "", cloudtipsFeeApiUrl: "", webPushVapidPublicKey: "" });
}
