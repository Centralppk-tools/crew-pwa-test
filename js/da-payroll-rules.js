/**
 * Правила расчёта ЗП — синхронизировать с Human/расчет-зп/исходная-таблица-зп.html (#payroll-rules).
 */
(function (global) {
    const BASE_PAYROLL_RULES = {
        version: '2026-03-24',
        source: 'Human/расчет-зп/исходная-таблица-зп.html',
        roles: {
            machinist: {
                id: 'machinist',
                label: 'Машинист электропоезда',
                chts: 426.86,
                premium: 0.84,
                rightsLabel: 'Права на другой вид тяги',
                qualificationClasses: { 1: 0.2, 2: 0.1, 3: 0.05, 4: 0 }
            },
            assistant: {
                id: 'assistant',
                label: 'Помощник машиниста',
                chts: 332.67,
                premium: 0.7,
                rightsLabel: 'Права управления',
                qualificationClasses: null
            }
        },
        common: {
            regional: 0.5,
            harm: 0.04,
            extraRightEach: 0.05,
            extraRightMax: 3,
            nightPremium: 0.4,
            nightWindow: { from: '22:00', to: '06:00' },
            holidayPremium: 1.0,
            mealPerShift: 406,
            mcdIntensityPerShift: 800,
            overtimeFirstTwoHours: 0.5,
            overtimeAfter: 1.0,
            overtimeFirstTwoCapPerShift: 2,
            yearlyOvertimeHourCap: 120,
            unionFee: 0.01,
            ndflLow: 0.13,
            ndflHigh: 0.15,
            ndflHighThresholdYear: 2400000,
            advanceDayEnd: 15,
            sickEmployerDays: 3,
            sickExperienceRates: { under5: 0.6, from5to8: 0.8, over8: 1.0 },
            vacationDivisor: 29.3,
            odExtraHours: 4,
            alimonyRates: { none: 0, quarter: 0.25, third: 1 / 3, half: 0.5 }
        }
    };

    function clonePlain(obj) {
        return JSON.parse(JSON.stringify(obj));
    }

    function mergeRoleConfig(baseRole, overrideRole) {
        if (!overrideRole || typeof overrideRole !== 'object') return clonePlain(baseRole);
        const merged = { ...clonePlain(baseRole), ...overrideRole };
        if (baseRole?.qualificationClasses && overrideRole.qualificationClasses && typeof overrideRole.qualificationClasses === 'object') {
            merged.qualificationClasses = { ...baseRole.qualificationClasses, ...overrideRole.qualificationClasses };
        }
        return merged;
    }

    function mergePayrollRules(base, overrides) {
        const result = clonePlain(base);
        if (!overrides || typeof overrides !== 'object') return result;
        if (typeof overrides.version === 'string' && overrides.version) result.version = overrides.version;
        if (typeof overrides.source === 'string' && overrides.source) result.source = overrides.source;
        if (overrides.roles && typeof overrides.roles === 'object') {
            Object.keys(overrides.roles).forEach((roleId) => {
                const baseRole = result.roles[roleId] || {};
                result.roles[roleId] = mergeRoleConfig(baseRole, overrides.roles[roleId]);
            });
        }
        if (overrides.common && typeof overrides.common === 'object') {
            Object.entries(overrides.common).forEach(([k, v]) => {
                if (v !== undefined && v !== null && typeof v === 'object' && !Array.isArray(v) && typeof result.common[k] === 'object' && result.common[k] !== null) {
                    result.common[k] = { ...result.common[k], ...v };
                } else if (v !== undefined) {
                    result.common[k] = v;
                }
            });
        }
        return result;
    }

    const PAYROLL_RULES = mergePayrollRules(BASE_PAYROLL_RULES, global.DA_DEPOT_CONFIG?.payrollRules);

    PAYROLL_RULES.applyOverrides = function applyOverrides(overrides) {
        const merged = mergePayrollRules(BASE_PAYROLL_RULES, overrides);
        PAYROLL_RULES.version = merged.version;
        PAYROLL_RULES.source = merged.source;
        PAYROLL_RULES.roles = merged.roles;
        PAYROLL_RULES.common = merged.common;
        return PAYROLL_RULES;
    };

    PAYROLL_RULES.getEffective = function getEffective() {
        const depotOverrides = global.DA_DEPOT_CONFIG?.payrollRules;
        if (depotOverrides && typeof depotOverrides === 'object') {
            return mergePayrollRules(BASE_PAYROLL_RULES, depotOverrides);
        }
        return PAYROLL_RULES;
    };

    global.DaPayrollRules = PAYROLL_RULES;
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = PAYROLL_RULES;
    }
})(typeof globalThis !== 'undefined' ? globalThis : this);