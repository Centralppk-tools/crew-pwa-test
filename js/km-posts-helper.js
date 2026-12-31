/**
 * Хелпер ординат (км/пк) и перегонных объектов (КТСМ, переезды)
 * для контура МКЭД (mked), МНЭД (mned) и МЦД-4 (mcd4).
 * Для Ярославского направления (yaroslavl) не применяется.
 */
(function initKmPostsHelper(global) {
    'use strict';

    const SUPPORTED_DEPOTS = new Set(['mked', 'mned', 'mcd4']);
    const STATION_TYPES = new Set(['station', 'op', 'station_op', 'block_post', 'park_station']);
    const HAZARD_TYPES = new Set(['ktsm', 'crossing', 'crossing_ktsm']);

    const STATION_ALIASES = {
        'савеловская': 'савеловская',
        'реутов': 'реутово',
        'вишняково': '33 км',
        'матвеевское': 'матвеевская',
        'поселок воровского': '43 км',
        'п воровского': '43 км',
        'воровского': '43 км',
        'малиновские луга': '87 км',
        'новое перепечино': '113 км',
        'угор': '170 км',
        'войново': 'воиново',
        'москва сортировочная': 'минская',
    };

    const D4_LINK_BREAK_KM = 1.8;
    const D4_LINK_BREAK_SKIP_BEGOVAYA_KM = 3.2;
    const KIEVSKY_D4_LINK_TRANSITION_KM = 1.5;
    const D4_LINK_GORKOVSKY_TRANSITION_KM = 3.0;
    const GORKOVSKY_JUNCTIONS = {
        balashikha: 'реутово',
        noginsk: 'фрязево',
        elektrogorsk: 'павловский посад',
    };

    let rawData = null;
    let compiled = null;
    let lastChainCacheKey = '';
    let lastChainResult = null;

    function isSupportedDepot(depotId) {
        const raw = depotId !== undefined && depotId !== null
            ? depotId
            : global.AppDataSource?.activeDepotId?.();
        const id = String(raw || '').trim().toLowerCase();
        return SUPPORTED_DEPOTS.has(id);
    }

    function stripEdgePrefixes(text) {
        return String(text || '')
            .replace(/^(?:ост[.]?\\s*пункт|о\.?\s*п\.?|пл\.?|платформа|ст\.?|станция|б\/п|блок-?пост|парк)\s+/gi, '')
            .trim();
    }

    function stripRouteSuffixes(text) {
        return String(text || '')
            .replace(/(?:\s+|[-–—(]+)(?:мцд[\s\-]*4|d[\s\-]*4)\)?$/gi, '')
            .replace(/\b(?:мцд[\s\-]*4|d[\s\-]*4)\b/gi, ' ')
            .trim();
    }

    function cleanBaseKey(text) {
        return stripEdgePrefixes(
            stripRouteSuffixes(
                String(text || '')
                    .toLowerCase()
                    .replace(/ё/g, 'е')
                    .replace(/\([^)]*\)/g, ' ')
            )
                .replace(/[—–\-./,]+/g, ' ')
                .replace(/\s+/g, ' ')
                .trim()
        )
            .replace(/\s+/g, ' ')
            .trim();
    }

    function canonicalStationKey(title) {
        const raw = String(title || '').toLowerCase().replace(/ё/g, 'е').trim();
        if (!raw) return '';

        // Вокзалы и пересадочные узлы (с учётом скобок до их удаления)
        if (raw.includes('курск') && (raw.includes('москва') || raw.includes('вокзал'))) {
            return 'москва курская';
        }
        if (raw.includes('киевск') && (raw.includes('москва') || raw.includes('вокзал')) && !raw.includes('сорт')) {
            return 'москва киевская';
        }
        if (raw.includes('белорус') || (raw.includes('москва') && raw.includes('смоленск'))) {
            if (raw.includes('тов')) return 'москва тов смоленская';
            return 'белорусская';
        }
        if (raw.includes('каланчев') || raw.includes('трех вокзал') || raw.includes('3 х вокзал') || raw.includes('3-х вокзал')) {
            return 'каланчевская';
        }
        if (raw.includes('москва-рижская') || raw.includes('марьина роща')) {
            return 'марьина роща';
        }
        if ((raw.includes('сорт') && raw.includes('киев')) || raw === 'минская') {
            return 'минская';
        }
        if (raw.includes('карачарово') || raw.includes('нижегородск')) {
            return 'нижегородская';
        }
        if (raw.includes('москва сити') || raw.includes('москва-сити') || raw.includes('тестовск')) {
            return 'москва сити';
        }
        if (raw.includes('матвеевск')) {
            return 'матвеевская';
        }
        if (raw.includes('мещерск') || raw.includes('сколково')) {
            return 'мещерская';
        }
        if (raw.includes('очаково')) {
            return 'очаково 1';
        }
        if (raw.includes('захарово')) {
            return 'захарово';
        }
        if (/(?:^|\s|\()97 км(?:$|\s|\))/.test(raw)) {
            return '97 км';
        }

        const key = cleanBaseKey(raw);
        if (key === 'бекасово сортировочное') return 'бекасово сорт';
        if (key === 'сухиничи главные') return 'сухиничи гл';
        if (key === 'терминал внуково') return 'аэропорт внуково';
        if (key === 'савеловская d4') return 'савеловская';
        if (STATION_ALIASES[key]) return STATION_ALIASES[key];
        if (key === 'москва пасс киевская') return 'москва киевская';
        if (key === 'москва пасс курская') return 'москва курская';
        return key;
    }

    function extractTitleKeys(title) {
        const raw = String(title || '').trim();
        if (!raw) return [];
        const keys = new Set();
        const full = canonicalStationKey(raw);
        if (full) keys.add(full);
        if (raw.includes('/')) {
            raw.split('/').forEach((part) => {
                const k = canonicalStationKey(part);
                if (k) keys.add(k);
            });
        }
        const cleaned = cleanBaseKey(raw);
        if (cleaned) keys.add(cleaned);
        return Array.from(keys);
    }

    function compileData(data) {
        if (!data || typeof data !== 'object' || !data.branches) return null;
        const branches = {};
        const stationToBranches = new Map();

        Object.entries(data.branches).forEach(([branchKey, branchDef]) => {
            const objects = Array.isArray(branchDef?.objects) ? branchDef.objects : [];
            const keyToIndex = new Map();
            objects.forEach((obj, idx) => {
                if (!obj || (!STATION_TYPES.has(obj.type) && obj.type !== 'junction')) return;
                const keys = extractTitleKeys(obj.name);
                keys.forEach((k) => {
                    if (!keyToIndex.has(k)) keyToIndex.set(k, idx);
                    if (obj.type === 'junction') return;
                    if (!stationToBranches.has(k)) stationToBranches.set(k, []);
                    const list = stationToBranches.get(k);
                    if (!list.some((item) => item.branchKey === branchKey)) {
                        list.push({ branchKey, index: idx });
                    }
                });
            });
            branches[branchKey] = {
                key: branchKey,
                name: String(branchDef?.name || branchKey),
                junction: branchDef?.junction || null,
                objects,
                keyToIndex,
            };
        });

        const powerSections = Object.values(data.powerSections || {}).map(rows => ({
            rows,
            indices: new Map(rows.map((row, i) => [row.station, i])),
        }));
        return { branches, stationToBranches, powerSections };
    }

    function setData(data) {
        rawData = data && typeof data === 'object' ? data : null;
        compiled = compileData(rawData);
        lastChainCacheKey = '';
        lastChainResult = null;
        return Boolean(compiled);
    }

    function getData() {
        return rawData;
    }

    function clearData() {
        rawData = null;
        compiled = null;
        lastChainCacheKey = '';
        lastChainResult = null;
    }

    function extractStopTitle(stop) {
        if (!stop) return '';
        if (typeof stop === 'string') return stop;
        return String(
            stop.referenceTitle
            || stop.threadStop?.station?.title
            || stop.station?.title
            || stop.title
            || ''
        ).trim();
    }

    function findCandidatesForStop(title) {
        if (!compiled) return [];
        const keys = extractTitleKeys(title);
        const found = new Map();
        for (const k of keys) {
            const list = compiled.stationToBranches.get(k);
            if (!list) continue;
            for (const entry of list) {
                if (!found.has(entry.branchKey)) {
                    found.set(entry.branchKey, entry.index);
                }
            }
        }
        return Array.from(found.entries()).map(([branchKey, index]) => ({ branchKey, index }));
    }

    function trackKeyForDirection(branchKey, isForward) {
        if (branchKey === 'd4_link') return isForward ? 'track_1' : 'track_2';
        if (branchKey === 'kievsky') {
            return isForward ? 'track_1_from_moscow' : 'track_2_to_moscow';
        }
        return isForward ? 'track_2' : 'track_1';
    }

    function formatOrdinateLabel(km, pk) {
        if (km === undefined || km === null || km === '') return '';
        const kmNum = Number(km);
        if (!Number.isFinite(kmNum)) return '';
        const pkNum = (pk === undefined || pk === null || pk === '') ? NaN : Number(pk);
        if (!Number.isFinite(pkNum)) return String(kmNum);
        return `${kmNum}.${pkNum}`;
    }

    function computeChainage(km, pk) {
        if (km === undefined || km === null || km === '') return null;
        const kmNum = Number(km);
        if (!Number.isFinite(kmNum)) return null;
        const pkNum = (pk === undefined || pk === null || pk === '') ? NaN : Number(pk);
        if (!Number.isFinite(pkNum)) return kmNum;
        return kmNum + (pkNum / 10);
    }

    function pickNearestNeighborBranch(assignedBranches, idx) {
        let prevBranch = null;
        let nextBranch = null;
        for (let j = idx - 1; j >= 0; j--) {
            if (assignedBranches[j]) {
                prevBranch = assignedBranches[j];
                break;
            }
        }
        for (let j = idx + 1; j < assignedBranches.length; j++) {
            if (assignedBranches[j]) {
                nextBranch = assignedBranches[j];
                break;
            }
        }
        return { prevBranch, nextBranch };
    }

    function inferDirectionForSingleStop(branchKey, assignedBranches, idx) {
        const { prevBranch, nextBranch } = pickNearestNeighborBranch(assignedBranches, idx);
        if (branchKey === 'd4_link') {
            if (prevBranch === 'gorkovsky' || nextBranch === 'kievsky') return true;
            if (prevBranch === 'kievsky' || nextBranch === 'gorkovsky') return false;
        }
        if (branchKey === 'kievsky') {
            if (prevBranch === 'd4_link' || prevBranch === 'gorkovsky') return true;
            if (nextBranch === 'd4_link' || nextBranch === 'gorkovsky') return false;
        }
        if (branchKey === 'gorkovsky') {
            if (prevBranch === 'd4_link' || prevBranch === 'kievsky') return true;
            if (nextBranch === 'd4_link' || nextBranch === 'kievsky') return false;
            if (nextBranch === 'balashikha' || nextBranch === 'noginsk' || nextBranch === 'elektrogorsk') return true;
            if (prevBranch === 'balashikha' || prevBranch === 'noginsk' || prevBranch === 'elektrogorsk') return false;
        }
        if (branchKey === 'balashikha' || branchKey === 'noginsk' || branchKey === 'elektrogorsk') {
            if (prevBranch === 'gorkovsky') return true;
            if (nextBranch === 'gorkovsky') return false;
        }
        return true;
    }

    function resolveRouteChain(stops, options = {}) {
        const list = Array.isArray(stops) ? stops : [];
        if (!compiled || !list.length) return list.map(() => null);
        if (options.depotId !== undefined && !isSupportedDepot(options.depotId)) {
            return list.map(() => null);
        }
        if (options.depotId === undefined && !isSupportedDepot()) {
            return list.map(() => null);
        }

        const titles = list.map(stop => {
            const station = stop?.threadStop?.station || stop?.station;
            const code = String(station?.code || '').replace(/^s/, '');
            const aliases = rawData.stationAliases;
            const esr = 'esr:' + station?.esr;
            const record = rawData.stations?.[aliases?.[code] || code]
                || rawData.stations?.[aliases?.[esr] || esr];
            return record?.kmName || record?.name || extractStopTitle(stop);
        });
        const cacheKey = `${options.depotId || ''}|${titles.join('>')}`;
        if (cacheKey === lastChainCacheKey && lastChainResult) {
            return lastChainResult;
        }

        const candidatesPerStop = titles.map(findCandidatesForStop);
        const assignedBranch = new Array(list.length).fill(null);

        // 1. Сначала проставляем однозначные остановки
        for (let i = 0; i < list.length; i++) {
            if (candidatesPerStop[i].length === 1) {
                assignedBranch[i] = candidatesPerStop[i][0].branchKey;
            }
        }

        // 2. Разрешаем узловые (многозначные) остановки по контексту соседей
        for (let i = 0; i < list.length; i++) {
            const cands = candidatesPerStop[i];
            if (cands.length <= 1) continue;
            const candKeys = new Set(cands.map((c) => c.branchKey));
            const { prevBranch, nextBranch } = pickNearestNeighborBranch(assignedBranch, i);

            // Приоритет: если есть сосед на главном ходе (gorkovsky), оставляем узловую на gorkovsky,
            // чтобы Реутово=14.9, Фрязево=54.5, Павловский Посад=68.5 сохраняли ординату главного хода
            if (candKeys.has('gorkovsky') && (prevBranch === 'gorkovsky' || nextBranch === 'gorkovsky')) {
                assignedBranch[i] = 'gorkovsky';
            } else if (prevBranch && candKeys.has(prevBranch)) {
                assignedBranch[i] = prevBranch;
            } else if (nextBranch && candKeys.has(nextBranch)) {
                assignedBranch[i] = nextBranch;
            } else {
                assignedBranch[i] = cands[0].branchKey;
            }
        }

        // 3. Индекс объекта на выбранной ветке для каждой остановки
        const assignedIndex = new Array(list.length).fill(-1);
        for (let i = 0; i < list.length; i++) {
            const bKey = assignedBranch[i];
            if (!bKey) continue;
            const cand = candidatesPerStop[i].find((c) => c.branchKey === bKey);
            if (cand) assignedIndex[i] = cand.index;
        }

        // 4. Определяем направление (isForward) для каждой остановки на её ветке
        const isForwardPerStop = new Array(list.length).fill(true);
        for (let i = 0; i < list.length; i++) {
            const bKey = assignedBranch[i];
            if (!bKey) continue;
            const branchObj = compiled.branches[bKey];
            if (!branchObj) continue;

            // Ищем ближайшую другую остановку на этой же ветке (или узловую, которая есть на этой ветке)
            let dir = null;
            for (let j = i + 1; j < list.length; j++) {
                const candNext = candidatesPerStop[j].find((c) => c.branchKey === bKey);
                if (candNext && candNext.index !== assignedIndex[i]) {
                    dir = candNext.index > assignedIndex[i];
                    break;
                }
            }
            if (dir === null) {
                for (let j = i - 1; j >= 0; j--) {
                    const candPrev = candidatesPerStop[j].find((c) => c.branchKey === bKey);
                    if (candPrev && candPrev.index !== assignedIndex[i]) {
                        dir = assignedIndex[i] > candPrev.index;
                        break;
                    }
                }
            }
            if (dir === null) {
                dir = inferDirectionForSingleStop(bKey, assignedBranch, i);
            }
            isForwardPerStop[i] = dir;
        }

        // 5. Собираем результат и перегонные КТСМ/переезды
        const results = list.map((_, i) => {
            const bKey = assignedBranch[i];
            const objIdx = assignedIndex[i];
            if (!bKey || objIdx < 0) return null;
            const branchObj = compiled.branches[bKey];
            const obj = branchObj?.objects?.[objIdx];
            if (!obj) return null;

            const isForward = isForwardPerStop[i];
            const trackKey = trackKeyForDirection(bKey, isForward);
            const pos = obj[trackKey] || obj.estimate;
            if (!pos) return null;

            // Ищем КТСМ и переезды на перегоне к следующей остановке (i -> i+1)
            const legHazards = [];
            if (i + 1 < list.length) {
                const nextCandOnSameBranch = candidatesPerStop[i + 1].find((c) => c.branchKey === bKey);
                let targetIdx = nextCandOnSameBranch ? nextCandOnSameBranch.index : -1;

                // Если следующая остановка на другой ветке, но текущая ветка — ответвление,
                // и мы едем от/к узловой, то перегон уже в другой ветке.
                if (targetIdx >= 0 && targetIdx !== objIdx) {
                    const step = targetIdx > objIdx ? 1 : -1;
                    const legTrackKey = trackKeyForDirection(bKey, step > 0);
                    for (let k = objIdx + step; k !== targetIdx; k += step) {
                        const mid = branchObj.objects[k];
                        if (!mid || !HAZARD_TYPES.has(mid.type)) continue;
                        const midPos = mid[legTrackKey];
                        if (!midPos) continue;
                        legHazards.push({
                            type: mid.type,
                            name: mid.name,
                            km: midPos.km,
                            pk: midPos.pk,
                            raw: midPos.raw,
                            label: formatOrdinateLabel(midPos.km, midPos.pk),
                        });
                    }
                }
            }

            return {
                branchKey: bKey,
                trackKey,
                objectIndex: objIdx,
                name: obj.name,
                type: obj.type,
                km: pos.km,
                pk: pos.pk,
                raw: pos.raw,
                approximate: Boolean(pos.approximate),
                label: (pos.approximate ? '≈' : '') + formatOrdinateLabel(pos.km, pos.pk),
                chainage: computeChainage(pos.km, pos.pk),
                legHazards,
            };
        });

        // Границы перегонов и порядок токоразделов заданы отдельно для каждого пути.
        for (const { rows, indices } of compiled.powerSections) {
            let prev = null;
            for (const node of results) {
                if (node?.name === 'Беговая' || node?.name === 'Рижская') continue;
                const end = indices.get(node?.name);
                const start = indices.get(prev?.name);
                if (start !== undefined && end > start) {
                    for (let j = start; j < end; j++) {
                        for (const label of rows[j].marks) {
                            prev.legHazards.push({ type: 'power_section', label });
                        }
                    }
                }
                prev = end === undefined ? null : node;
            }
        }

        lastChainCacheKey = cacheKey;
        lastChainResult = results;
        return results;
    }

    function findStopOrdinate(stationTitle, stops, stopIndex, options = {}) {
        if (!compiled) return null;
        if (!isSupportedDepot(options.depotId)) return null;
        if (Array.isArray(stops) && stops.length) {
            const chain = resolveRouteChain(stops, options);
            if (Number.isInteger(stopIndex) && stopIndex >= 0 && stopIndex < chain.length && chain[stopIndex]) {
                return chain[stopIndex];
            }
            const targetKeys = new Set(extractTitleKeys(stationTitle));
            for (let i = 0; i < stops.length; i++) {
                if (!chain[i]) continue;
                const stopTitle = extractStopTitle(stops[i]);
                const stopKeys = extractTitleKeys(stopTitle);
                if (stopKeys.some((k) => targetKeys.has(k))) {
                    return chain[i];
                }
            }
        }
        const cands = findCandidatesForStop(stationTitle);
        if (!cands.length) return null;
        const first = cands[0];
        const obj = compiled.branches[first.branchKey]?.objects?.[first.index];
        if (!obj) return null;
        const trackKey = trackKeyForDirection(first.branchKey, true);
        const pos = obj[trackKey] || obj.estimate;
        if (!pos) return null;
        return {
            branchKey: first.branchKey,
            trackKey,
            objectIndex: first.index,
            name: obj.name,
            type: obj.type,
            km: pos.km,
            pk: pos.pk,
            raw: pos.raw,
            approximate: Boolean(pos.approximate),
            label: (pos.approximate ? '≈' : '') + formatOrdinateLabel(pos.km, pos.pk),
            chainage: computeChainage(pos.km, pos.pk),
            legHazards: [],
        };
    }

    function findStationIndexOnBranch(branchKey, canonicalKey) {
        if (!compiled || !branchKey || !canonicalKey) return -1;
        const idx = compiled.branches[branchKey]?.keyToIndex?.get(canonicalKey);
        return Number.isInteger(idx) ? idx : -1;
    }

    function getStationChainageOnBranch(branchKey, objIdx, preferredTrackKey) {
        if (!compiled || objIdx < 0) return null;
        const obj = compiled.branches[branchKey]?.objects?.[objIdx];
        if (!obj) return null;
        const pos = (preferredTrackKey && obj[preferredTrackKey])
            || obj.track_2
            || obj.track_1
            || obj.track_1_from_moscow
            || obj.track_2_to_moscow || obj.estimate;
        if (!pos) return null;
        return computeChainage(pos.km, pos.pk);
    }

    function calcD4LinkSegmentDistance(prevNode, currNode) {
        const begIdx = findStationIndexOnBranch('d4_link', 'беговая');
        const belIdx = findStationIndexOnBranch('d4_link', 'белорусская');
        const mosTovIdx = findStationIndexOnBranch('d4_link', 'москва тов смоленская');
        if (begIdx < 0 || mosTovIdx < 0) {
            return Math.abs(currNode.chainage - prevNode.chainage);
        }

        const prevIsLeft = prevNode.objectIndex <= begIdx;
        const currIsLeft = currNode.objectIndex <= begIdx;
        if (prevIsLeft === currIsLeft) {
            return Math.abs(currNode.chainage - prevNode.chainage);
        }

        const left = prevIsLeft ? prevNode : currNode;
        const right = prevIsLeft ? currNode : prevNode;
        const mosTovCh = getStationChainageOnBranch('d4_link', mosTovIdx, right.trackKey);
        if (mosTovCh === null) return null;
        const tailAfterBreak = Math.abs(mosTovCh - right.chainage);

        if (left.objectIndex === begIdx) {
            return D4_LINK_BREAK_KM + tailAfterBreak;
        }
        if (belIdx >= 0 && left.objectIndex === belIdx) {
            return D4_LINK_BREAK_SKIP_BEGOVAYA_KM + tailAfterBreak;
        }
        if (belIdx >= 0) {
            const belCh = getStationChainageOnBranch('d4_link', belIdx, left.trackKey);
            if (belCh !== null) {
                return Math.abs(belCh - left.chainage) + D4_LINK_BREAK_SKIP_BEGOVAYA_KM + tailAfterBreak;
            }
        }
        const begCh = getStationChainageOnBranch('d4_link', begIdx, left.trackKey);
        if (begCh === null) return null;
        return Math.abs(begCh - left.chainage) + D4_LINK_BREAK_KM + tailAfterBreak;
    }

    function calcSegmentDistance(prevNode, currNode) {
        if (!prevNode || !currNode) return null;
        if (prevNode.chainage === null || currNode.chainage === null) return null;

        if (prevNode.branchKey === currNode.branchKey) {
            if (prevNode.branchKey === 'd4_link') {
                return calcD4LinkSegmentDistance(prevNode, currNode);
            }
            return Math.abs(currNode.chainage - prevNode.chainage);
        }

        const pair = [prevNode.branchKey, currNode.branchKey];
        // На узловой станции отсчёт километров меняется вместе с линией.
        for (const [main, branch, title] of [
            ['kievsky', 'bmo', 'Бекасово-1'],
            ['kievsky', 'vyazma', 'Муратовка'],
            ['kievsky', 'kozelsk', 'Сухиничи Узловые'],
            ['kievsky', 'airport', 'Лесной Городок'],
            ['kievsky', 'novo', 'Солнечная'],
        ]) {
            if (!pair.includes(main) || !pair.includes(branch)) continue;
            const key = canonicalStationKey(title);
            const left = getStationChainageOnBranch(prevNode.branchKey,
                findStationIndexOnBranch(prevNode.branchKey, key), prevNode.trackKey);
            const right = getStationChainageOnBranch(currNode.branchKey,
                findStationIndexOnBranch(currNode.branchKey, key), currNode.trackKey);
            if (left === null || right === null) return null;
            return Math.abs(prevNode.chainage - left) + Math.abs(currNode.chainage - right);
        }

        // Стык kievsky <-> d4_link (Поклонная <-> Кутузовская: 1.5 км)
        if (pair.includes('kievsky') && pair.includes('d4_link')) {
            const kNode = prevNode.branchKey === 'kievsky' ? prevNode : currNode;
            const dNode = prevNode.branchKey === 'd4_link' ? prevNode : currNode;
            const pokIdx = findStationIndexOnBranch('kievsky', 'поклонная');
            const kutIdx = findStationIndexOnBranch('d4_link', 'кутузовская');
            const pokCh = getStationChainageOnBranch('kievsky', pokIdx, kNode.trackKey);
            const kutCh = getStationChainageOnBranch('d4_link', kutIdx, dNode.trackKey);
            if (pokCh === null || kutCh === null) return null;
            const kutNode = { branchKey: 'd4_link', objectIndex: kutIdx, trackKey: dNode.trackKey, chainage: kutCh };
            const d4Dist = calcD4LinkSegmentDistance(dNode, kutNode);
            if (d4Dist === null) return null;
            return Math.abs(kNode.chainage - pokCh) + KIEVSKY_D4_LINK_TRANSITION_KM + d4Dist;
        }

        // Стык d4_link <-> gorkovsky (Пл. Трёх Вокзалов <-> Москва-Курская: 3.0 км)
        if (pair.includes('d4_link') && pair.includes('gorkovsky')) {
            const dNode = prevNode.branchKey === 'd4_link' ? prevNode : currNode;
            const gNode = prevNode.branchKey === 'gorkovsky' ? prevNode : currNode;
            const kurD4Idx = findStationIndexOnBranch('d4_link', 'москва курская');
            if (kurD4Idx >= 0 && dNode.objectIndex === kurD4Idx) {
                return Math.abs(gNode.chainage - 0);
            }
            const kalIdx = findStationIndexOnBranch('d4_link', 'каланчевская');
            const kalCh = getStationChainageOnBranch('d4_link', kalIdx, dNode.trackKey);
            if (kalCh === null) return null;
            const kalNode = { branchKey: 'd4_link', objectIndex: kalIdx, trackKey: dNode.trackKey, chainage: kalCh };
            const d4Dist = calcD4LinkSegmentDistance(dNode, kalNode);
            if (d4Dist === null) return null;
            return d4Dist + D4_LINK_GORKOVSKY_TRANSITION_KM + Math.abs(gNode.chainage - 0);
        }

        // Примыкания ответвлений Горьковского хода (стык = 0 км)
        if (pair.includes('gorkovsky')) {
            const gNode = prevNode.branchKey === 'gorkovsky' ? prevNode : currNode;
            const bNode = prevNode.branchKey === 'gorkovsky' ? currNode : prevNode;
            const jKey = GORKOVSKY_JUNCTIONS[bNode.branchKey];
            if (jKey) {
                const jGorkIdx = findStationIndexOnBranch('gorkovsky', jKey);
                const jBranchIdx = findStationIndexOnBranch(bNode.branchKey, jKey);
                const jGorkCh = getStationChainageOnBranch('gorkovsky', jGorkIdx, gNode.trackKey);
                const jBranchCh = getStationChainageOnBranch(bNode.branchKey, jBranchIdx, bNode.trackKey);
                if (jGorkCh === null || jBranchCh === null) return null;
                return Math.abs(gNode.chainage - jGorkCh) + Math.abs(bNode.chainage - jBranchCh);
            }
        }

        // Редкий сквозной случай kievsky <-> gorkovsky с полным пропуском d4_link
        if (pair.includes('kievsky') && pair.includes('gorkovsky')) {
            const kNode = prevNode.branchKey === 'kievsky' ? prevNode : currNode;
            const gNode = prevNode.branchKey === 'gorkovsky' ? prevNode : currNode;
            const pokIdx = findStationIndexOnBranch('kievsky', 'поклонная');
            const kutIdx = findStationIndexOnBranch('d4_link', 'кутузовская');
            const kalIdx = findStationIndexOnBranch('d4_link', 'каланчевская');
            const pokCh = getStationChainageOnBranch('kievsky', pokIdx, kNode.trackKey);
            const kutCh = getStationChainageOnBranch('d4_link', kutIdx, 'track_2');
            const kalCh = getStationChainageOnBranch('d4_link', kalIdx, 'track_2');
            if (pokCh === null || kutCh === null || kalCh === null) return null;
            const kutNode = { branchKey: 'd4_link', objectIndex: kutIdx, trackKey: 'track_2', chainage: kutCh };
            const kalNode = { branchKey: 'd4_link', objectIndex: kalIdx, trackKey: 'track_2', chainage: kalCh };
            const d4Dist = calcD4LinkSegmentDistance(kutNode, kalNode);
            if (d4Dist === null) return null;
            return Math.abs(kNode.chainage - pokCh)
                + KIEVSKY_D4_LINK_TRANSITION_KM
                + d4Dist
                + D4_LINK_GORKOVSKY_TRANSITION_KM
                + Math.abs(gNode.chainage - 0);
        }

        return null;
    }

    function calcRouteDistance(stops, options = {}) {
        const chain = resolveRouteChain(stops, options);
        if (!Array.isArray(chain) || chain.length < 2) return null;
        // Не выдаём длину известной части за пробег до станции за пределами справочника.
        if (!Number.isFinite(chain[0]?.chainage) || !Number.isFinite(chain[chain.length - 1]?.chainage)) return null;
        let prev = null;
        let total = 0;
        let segments = 0;
        for (let i = 0; i < chain.length; i++) {
            const curr = chain[i];
            if (!curr || curr.chainage === null || curr.chainage === undefined) continue;
            if (prev) {
                const seg = calcSegmentDistance(prev, curr);
                if (seg === null || !Number.isFinite(seg)) return null;
                total += seg;
                segments += 1;
            }
            prev = curr;
        }
        if (segments === 0) return null;
        if (options.mileageInfo) options.mileageInfo.approximate = chain.some(node => node?.approximate);
        return Math.round(total * 10) / 10;
    }

    global.KmPostsHelper = {
        SUPPORTED_DEPOTS,
        isSupportedDepot,
        canonicalStationKey,
        setData,
        getData,
        clearData,
        resolveRouteChain,
        findStopOrdinate,
        calcRouteDistance,
    };
})(window);
