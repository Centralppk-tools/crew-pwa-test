(function (global) {
    'use strict';

    /**
     * Разделяет хвост 7000-й серии из слэш-номера (напр. 6871/6872/6871/7779 -> ['6871/6872/6871', '7779']).
     * Логика совместима с splitTrailingSeries7000FromSlashToken в app/index.html.
     */
    function splitTrailing7000FromSlash(rawToken) {
        const clean = String(rawToken || '').replace(/\s*\/\s*/g, '/').trim();
        if (!clean || !clean.includes('/')) return clean ? [clean] : [];
        const parts = clean.split('/').filter(Boolean);
        if (parts.length < 2) return clean ? [clean] : [];
        const last = parts[parts.length - 1];
        if (/^7\d{3}$/.test(last) && parts.slice(0, -1).every((p) => !/^7\d{3}$/.test(p))) {
            const head = parts.slice(0, -1).join('/');
            return head ? [head, last] : [last];
        }
        return [clean];
    }

    function normalizeSlashBackslashes(text) {
        // Встречаются опечатки вида 7001\7002-7019\7020
        return String(text || '').replace(/(?<=\d)\\(?=\d)/g, '/');
    }

    /**
     * Разбивает строку по разделителям верхнего уровня (запятая, точка с запятой), не заходя внутрь скобок.
     */
    function splitTopLevelClauses(text) {
        const s = String(text || '').trim();
        if (!s) return [];
        const out = [];
        let buf = '';
        let depth = 0;
        for (let i = 0; i < s.length; i += 1) {
            const ch = s[i];
            if (ch === '(') depth += 1;
            else if (ch === ')' && depth > 0) depth -= 1;

            if (depth === 0 && (ch === ';' || ch === ',')) {
                const trimmed = buf.trim();
                if (trimmed) out.push(trimmed);
                buf = '';
                continue;
            }
            buf += ch;
        }
        const tail = buf.trim();
        if (tail) out.push(tail);
        return out;
    }

    /**
     * Выделяет условие по дням недели в скобках, напр. "(вт, ср выдают...)" или "(по чт 7883 в депо)".
     */
    function unwrapClauseParens(clause) {
        let text = String(clause || '').trim();
        let weekdayHint = '';

        // "(6793 в депо)-7798" — оставляем как есть, разберём по частям
        const fullParen = text.match(/^\(([^)]+)\)$/);
        if (fullParen) {
            text = fullParen[1].trim();
        }

        const wdMatch = text.match(/^(?:по\s+)?((?:(?:пн|вт|ср|чт|пт|сб|вс)(?:\s*[-,]\s*)?)+)\s+(.+)$/i);
        if (wdMatch) {
            weekdayHint = wdMatch[1].replace(/\s+/g, ' ').replace(/,\s*$/, '').trim();
            if (/^по\s+/i.test(text)) weekdayHint = `по ${weekdayHint}`;
            text = wdMatch[2].trim();
        }
        return { text, weekdayHint };
    }

    function extractConsistLabel(text) {
        const m1 = text.match(/состав\s+(\d{1,3})\s*(м|марш?)\.?(?=\s|$|[,.;])/i);
        if (m1) {
            const num = m1[1];
            const unit = m1[2].toLowerCase().startsWith('мар') ? ' мар.' : 'м';
            return `${num}${unit}`;
        }
        const m2 = text.match(/\b(\d{1,3})\s*мар\.(?=\s|$|[,.;])/i);
        if (m2) {
            return `${m2[1]} мар.`;
        }
        return '';
    }

    function extractStationLabel(text) {
        const stMatch = text.match(/(?:по|до|на)\s+ст\.?\s*([А-ЯЁA-Z][А-ЯЁа-яёA-Za-z0-9.\-]+(?:\s+[А-ЯЁа-яё0-9.\-]+)?)/i);
        if (stMatch) {
            let st = stMatch[1].trim();
            st = st.replace(/\s+(?:сдают|берут|принимают|с\s+п\.?|от\s+п\.?|п\.\d+|состав).*$/i, '').trim();
            return st;
        }
        const shortDest = text.match(/(?:пасс\.?\s+(?:в|до)|до)\s+(Мкур|НИ|КЛ|АП)\b/i);
        if (shortDest) return shortDest[1];
        return '';
    }

    function normalizeTrainToken(raw) {
        return String(raw || '').replace(/\s*\/\s*/g, '/').trim();
    }

    function pushWorkTrainsFromChunk(chunk, steps, weekdayHint) {
        const matches = String(chunk || '').match(/\d{4}(?:\s*\/\s*\d{4})*/g) || [];
        matches.forEach((raw) => {
            splitTrailing7000FromSlash(raw).forEach((num) => {
                if (!num) return;
                const step = { kind: 'train', train: num };
                if (weekdayHint) step.weekdayHint = weekdayHint;
                steps.push(step);
            });
        });
    }

    function classifyActionChunk(rawChunk, weekdayHint) {
        const chunk = String(rawChunk || '').trim();
        if (!chunk) return [];
        const lower = chunk.toLowerCase();

        // Если в чанке только номера поездов и разделители
        if (!/[а-яёa-z]/i.test(chunk)) {
            const steps = [];
            pushWorkTrainsFromChunk(chunk, steps, weekdayHint);
            return steps;
        }

        // Резерв / ТЧД
        if (/^(?:горячий\s+резерв|резерв|в\s+распоряжении\s+тчд)$/i.test(chunk)) {
            const step = {
                kind: 'reserve',
                label: chunk.charAt(0).toUpperCase() + chunk.slice(1),
                raw: chunk,
            };
            if (weekdayHint) step.weekdayHint = weekdayHint;
            return [step];
        }

        // ОБЕД внутри строки
        if (/^обед$/i.test(chunk)) {
            return [{ kind: 'lunch', label: 'Обед', raw: chunk }];
        }

        // 1) Маскируем технологические поезда (refTrains), чтобы они не попали в рабочие:
        //    - "от [п./№] 6161"
        //    - "с п.6117" (при следовании пассажиром)
        //    - "под п.6106", "под п №6630", "готовят/выдают/сдают ... под 6283"
        let masked = chunk;
        masked = masked.replace(
            /(^|[\s,(.;])от\s+(?:п\.?\s*№?\s*)?(\d{4})(?!\d)/gi,
            '$1__REF_FROM_$2__'
        );
        if (/пасс/i.test(lower)) {
            masked = masked.replace(
                /(^|[\s,(.;])(?:с\s+)?п\.?\s*№?\s*(\d{4})(?!\d)/gi,
                '$1__REF_PASS_$2__'
            );
        }
        masked = masked.replace(
            /(^|[\s,(.;])под\s+(?:п\.?\s*№?\s*|поезд\s*№?\s*)(\d{4})(?!\d)/gi,
            '$1__REF_UNDER_$2__'
        );
        if (/(?:готов|выда|сдают|сдач)/i.test(lower)) {
            masked = masked.replace(
                /(^|[\s,(.;])под\s+(\d{4})(?!\s*[-\/]\s*\d{4})(?!\d)/gi,
                '$1__REF_UNDER_$2__'
            );
        }

        // 2) Режем masked по блокам рабочих поездов: числа 4 цифры (включая слэш и дефис-группы), не внутри __REF_...__
        const trainBlockRe = /(?<![A-Z0-9_])(\d{4}(?:\s*\/\s*\d{4})*(?:\s*[-–]\s*\d{4}(?:\s*\/\s*\d{4})*)*)(?![A-Z0-9_])/g;
        const segments = [];
        let lastIdx = 0;
        let m;
        while ((m = trainBlockRe.exec(masked)) !== null) {
            if (m.index > lastIdx) {
                segments.push({ type: 'text', value: masked.slice(lastIdx, m.index) });
            }
            segments.push({ type: 'trains', value: m[1] });
            lastIdx = m.index + m[0].length;
        }
        if (lastIdx < masked.length) {
            segments.push({ type: 'text', value: masked.slice(lastIdx) });
        }

        const steps = [];
        segments.forEach((seg) => {
            if (seg.type === 'trains') {
                pushWorkTrainsFromChunk(seg.value, steps, weekdayHint);
                return;
            }
            const textStep = buildTextMarkStep(seg.value, weekdayHint);
            if (textStep) steps.push(textStep);
        });

        return steps;
    }

    function buildTextMarkStep(rawMaskedText, weekdayHint) {
        const refTrains = [];
        const refRe = /__REF_(FROM|PASS|UNDER)_(\d{4})__/g;
        let rm;
        while ((rm = refRe.exec(rawMaskedText)) !== null) {
            refTrains.push({ role: rm[1].toLowerCase(), train: rm[2] });
        }

        const restored = rawMaskedText
            .replace(/__REF_(?:FROM|PASS|UNDER)_(\d{4})__/g, 'п.$1')
            .replace(/\s+/g, ' ')
            .replace(/^[\s\-–,.;():]+|[\s\-–,.;():]+$/g, '')
            .trim();

        if (!restored || !/[а-яёa-z]/i.test(restored)) return null;

        const actLower = restored.toLowerCase();
        const consist = extractConsistLabel(restored);
        const passengerDestination = restored.match(
            /(?:^|\s)пасс(?:ажиром)?\.?\s+до\s+(?:ст\.?\s+)?(.+?)(?=\s+п\.?\s*\d{4}|\s+состав\s|$)/i
        )?.[1]?.trim();
        const station = passengerDestination || extractStationLabel(restored);
        const boundary = restored.match(/^(до|из)\s+(?:ст\.?\s+)?([а-яёa-z][а-яёa-z0-9.\-\s]*)$/i);
        if (boundary && !consist && !/^(?:депо|парка|отстоя|тупиков)$/i.test(boundary[2])) {
            return {
                kind: 'work-boundary',
                side: boundary[1].toLowerCase() === 'до' ? 'end' : 'start',
                station: boundary[2]
                    .replace(/\s+на\s+тех(?:ническую)?\.?\s+стоянку\s*$/i, '')
                    .trim()
                    .replace(/^Павловского Посада$/i, 'Павловский Посад'),
                label: restored,
                raw: restored,
                weekdayHint,
            };
        }
        const primaryRef = refTrains.length ? refTrains[0].train : '';

        let kind = 'note';
        let label = '';

        if (/сдают\s+по\s+сме[п]?не/i.test(actLower)) {
            kind = 'handover';
            label = station
                ? `Сдают по смене по ст. ${station}${primaryRef ? ` под п. ${primaryRef}` : ''}`
                : `Сдают по смене${primaryRef ? ` под п. ${primaryRef}` : ''}`;
        } else if (/готов|выда[еёю]т/i.test(actLower)) {
            kind = 'prepare';
            const fromPark = /из\s+парка/i.test(actLower) ? 'из парка ' : '';
            const verb = /готов[ия]т\s+и\s+выда/i.test(actLower)
                ? 'Готовят и выдают'
                : /выда/i.test(actLower)
                ? 'Выдают'
                : 'Готовят';
            label = `${verb} ${fromPark}состав${primaryRef ? ` под п. ${primaryRef}` : ''}`.replace(/\s+/g, ' ').trim();
        } else if (/берут|принимают/i.test(actLower)) {
            kind = 'take';
            const actionVerb = /принимают/i.test(actLower) ? 'Принимают' : 'Берут';
            const parts = [];
            if (station) parts.push(`По ст. ${station}:`);
            parts.push(`${actionVerb} состав`);
            if (consist) parts.push(consist);
            if (primaryRef) parts.push(`от п. ${primaryRef}`);
            if (/в\s+отстой/i.test(actLower)) parts.push('в отстой');
            if (/в\s+тупики/i.test(actLower)) parts.push('в тупики');
            label = parts.join(' ');
        } else if (/пасс/i.test(actLower)) {
            kind = 'passenger';
            const inDepot = /в\s+депо/i.test(actLower) ? ' в депо' : '';
            const stText = passengerDestination ? `до ${passengerDestination}` : station
                ? (/[А-ЯЁа-яё]{3,}/.test(station) && !/^(Мкур|НИ|КЛ|АП)$/.test(station) ? `до ст. ${station}` : `в ${station}`)
                : '';
            const consistSuffix = consist ? ` · состав ${consist}` : '';
            label = `Пассажиром${stText ? ` ${stText}` : inDepot}${consistSuffix}${primaryRef ? ` (п. ${primaryRef})` : ''}`;
        } else if (/(?:в\s+депо|в\s+парк|из\s+депо|из\s+парка|в\s+отстой|в\s+тупики)/i.test(actLower)) {
            kind = 'depot';
            if (/из\s+депо/i.test(actLower)) label = 'Из депо';
            else if (/из\s+парка/i.test(actLower)) label = 'Из парка';
            else if (/в\s+отстой/i.test(actLower)) label = 'Ставят в отстой';
            else if (/в\s+тупики/i.test(actLower)) label = 'Состав в тупики';
            else if (/в\s+парк/i.test(actLower)) label = `В парк${primaryRef ? ` (от п. ${primaryRef})` : ''}`;
            else label = 'В депо';
        } else if (consist && /^состав\s+/i.test(actLower)) {
            kind = 'consist';
            label = `Состав ${consist}`;
        } else if (/^ап$/i.test(actLower)) {
            kind = 'depot';
            label = 'АП (депо)';
        } else {
            label = restored.charAt(0).toUpperCase() + restored.slice(1);
        }

        const step = {
            kind,
            label,
            raw: restored,
        };
        if (consist) step.consist = consist;
        if (station) step.station = station;
        if (kind === 'passenger' && passengerDestination) step.destination = passengerDestination;
        if (primaryRef) step.refTrain = primaryRef;
        if (refTrains.length > 1) step.refTrains = refTrains.map((r) => r.train);
        if (weekdayHint) step.weekdayHint = weekdayHint;
        return step;
    }

    /**
     * Разбирает строку поля `trains` в структурированный таймлайн смены.
     */
    function parse(rawText) {
        const normalized = normalizeSlashBackslashes(String(rawText || '').trim());
        if (!normalized) {
            return { raw: '', steps: [], workTrains: [], refTrains: [], consists: [], marks: [] };
        }

        const clauses = splitTopLevelClauses(normalized);
        const steps = [];

        clauses.forEach((rawClause) => {
            const { text, weekdayHint } = unwrapClauseParens(rawClause);
            if (!text) return;

            // Особый случай "(6793 в депо)-7798"
            const parenLead = text.match(/^\(([^)]+)\)\s*[-–]\s*(.+)$/);
            if (parenLead) {
                classifyActionChunk(parenLead[1], weekdayHint).forEach((s) => steps.push(s));
                classifyActionChunk(parenLead[2], weekdayHint).forEach((s) => steps.push(s));
                return;
            }

            // Особый случай "из парка 6423-6434-(состав 3м 6437-6448)"
            const parenTail = text.match(/^(.+?)\s*[-–]\s*\(([^)]+)\)$/);
            if (parenTail) {
                classifyActionChunk(parenTail[1], weekdayHint).forEach((s) => steps.push(s));
                classifyActionChunk(parenTail[2], weekdayHint).forEach((s) => steps.push(s));
                return;
            }

            // Разделение по ОБЕД, если встречается внутри клаузы
            const lunchParts = text.split(/\bОБЕД\b/i);
            if (lunchParts.length > 1) {
                lunchParts.forEach((part, idx) => {
                    if (idx > 0) steps.push({ kind: 'lunch', label: 'Обед', raw: 'ОБЕД' });
                    const p = part.trim().replace(/^[-–\s]+|[-–\s]+$/g, '');
                    if (p) classifyActionChunk(p, weekdayHint).forEach((s) => steps.push(s));
                });
                return;
            }

            classifyActionChunk(text, weekdayHint).forEach((s) => steps.push(s));
        });

        const workTrains = [];
        const workSeen = new Set();
        const refTrains = [];
        const refSeen = new Set();
        const consists = [];
        const consistSeen = new Set();
        const marks = [];

        steps.forEach((step) => {
            if (step.kind === 'train' && step.train) {
                const key = normalizeTrainToken(step.train);
                if (!workSeen.has(key)) {
                    workSeen.add(key);
                    workTrains.push(key);
                }
            } else {
                marks.push(step);
                if (step.consist && !consistSeen.has(step.consist)) {
                    consistSeen.add(step.consist);
                    consists.push(step.consist);
                }
                if (step.refTrain && !refSeen.has(step.refTrain)) {
                    refSeen.add(step.refTrain);
                    refTrains.push(step.refTrain);
                }
                if (Array.isArray(step.refTrains)) {
                    step.refTrains.forEach((rt) => {
                        if (rt && !refSeen.has(rt)) {
                            refSeen.add(rt);
                            refTrains.push(rt);
                        }
                    });
                }
            }
        });

        return {
            raw: normalized,
            steps,
            workTrains,
            refTrains,
            consists,
            marks,
        };
    }

    function extractWorkTrainNumbers(rawText) {
        const s = String(rawText || '').trim();
        if (!s) return [];
        if (!/[А-Яа-яA-Za-z]/.test(s)) {
            const matches = s.match(/\d{4}(?:\s*\/\s*\d{4})*/g) || [];
            const out = [];
            matches.forEach((tok) => {
                splitTrailing7000FromSlash(tok).forEach((p) => {
                    if (p) out.push(p);
                });
            });
            return out;
        }
        return parse(s).workTrains;
    }

    function hasMarks(rawText) {
        return /[А-Яа-яA-Za-z]/.test(String(rawText || '')) && parse(rawText).marks.length > 0;
    }

    /**
     * Короткая подпись отметки для компактных чипов (в Календаре и шапке).
     */
    function formatCompactMarkBadge(step) {
        if (!step) return '';
        switch (step.kind) {
            case 'consist':
                return step.consist ? `Состав ${step.consist}` : step.label;
            case 'take':
                return step.refTrain
                    ? `Берут от п.${step.refTrain}${step.consist ? ` (${step.consist})` : ''}`
                    : step.label;
            case 'prepare':
                return step.refTrain ? `Под п.${step.refTrain}` : step.label;
            case 'handover':
                return step.refTrain
                    ? `Сдача под п.${step.refTrain}`
                    : (step.station ? `Сдача (${step.station})` : 'Сдача по смене');
            case 'passenger':
                return step.station ? `Пасс. ${step.station}` : 'Пассажиром';
            case 'depot':
                return step.label;
            case 'lunch':
                return 'Обед';
            case 'reserve':
                return step.label;
            default:
                return step.label || '';
        }
    }

    global.RouteMarks = {
        parse,
        extractWorkTrainNumbers,
        hasMarks,
        formatCompactMarkBadge,
    };
})(typeof window !== 'undefined' ? window : globalThis);
