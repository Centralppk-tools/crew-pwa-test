'use strict';

self.onmessage = ({ data }) => {
    try {
        self.postMessage({ value: JSON.parse(data) });
    } catch (error) {
        self.postMessage({ error: error.message });
    }
};
