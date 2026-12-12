import {
    SinFondosV2, estadoDeFondos, saldosAl, cajasAbiertasAl, asegurarCuentas, leerBase, cuentaDe,
    pendientesDelDatafono, msDe, plata, inicioDelControl, saldosAhora, saldoDeCuenta, faltaSaldo, NOMBRE_CUENTA_SQL,
} from './fondosCuentas.js';
import { efectivoEnCaja } from './registerActions.js';

const DEFAULT_CATEGORIES = [
    ['Arriendo', '#8b5cf6'],
    ['Electricidad', '#f59e0b'],
    ['Agua', '#06b6d4'],
    ['Internet y telefonía', '#3b82f6'],
    ['Remuneraciones', '#10b981'],
    ['Publicidad', '#ec4899'],
    ['Mantención', '#f97316'],
    ['Transporte', '#6366f1'],
    ['Contabilidad y software', '#14b8a6'],
    ['Impuestos', '#ef4444'],
    ['Otros', '#64748b'],
];

const nowIso = () => new Date().toISOString();
const asNumber = (value) => Math.max(0, Number(value) || 0);
const validStatus = (value) => ['pending', 'paid', 'cancelled'].includes(value) ? value : 'pending';

function dateOnly(value) {
    return String(value || '').slice(0, 10);
}

function parseDate(value) {
    const [year, month, day] = dateOnly(value).split('-').map(Number);
    return new Date(Date.UTC(year, month - 1, day));
}

function formatDate(date) {
    return date.toISOString().slice(0, 10);
}

function daysInclusive(start, end) {
    return Math.max(0, Math.floor((end - start) / 86400000) + 1);
}

function overlapDays(startA, endA, startB, endB) {
    const start = startA > startB ? startA : startB;
    const end = endA < endB ? endA : endB;
    return start <= end ? daysInclusive(start, end) : 0;
}

function monthBounds(periodKey) {
    const [year, month] = periodKey.split('-').map(Number);
    return {
        start: new Date(Date.UTC(year, month - 1, 1)),
        end: new Date(Date.UTC(year, month, 0)),
    };
}

function previousMonthRange(startDate) {
    const [year, month] = dateOnly(startDate).split('-').map(Number);
    const start = new Date(Date.UTC(year, month - 2, 1));
    const end = new Date(Date.UTC(year, month - 1, 0));
    return { start: formatDate(start), end: formatDate(end) };
}

// Fecha de vencimiento de una plantilla recurrente en el mes: due_day acotado
// al último día real del mes (due_day 31 en meses de 30 días / febrero).
function clampDueDay(periodKey, dueDay) {
    const { end } = monthBounds(periodKey);
    const day = Math.min(Math.max(1, Number(dueDay) || 1), end.getUTCDate());
    return `${periodKey}-${String(day).padStart(2, '0')}`;
}

// '2026-11' + (-3) → '2026-08'
function shiftPeriod(periodKey, delta) {
    const [year, month] = periodKey.split('-').map(Number);
    return formatDate(new Date(Date.UTC(year, month - 1 + delta, 1))).slice(0, 7);
}

// Fecha escrita por el usuario (YYYY-MM-DD) o null.
const validDate = (value) => (/^\d{4}-\d{2}-\d{2}$/.test(String(value || '')) ? String(value) : null);
// Mañana en UTC: la fecha del navegador puede ir hasta un día adelante del
// servidor (Chile de noche ya es mañana en UTC… y al revés en otros países).
const tomorrowUtc = () => formatDate(new Date(Date.now() + 86400000));

// Los fondos (migración 0041) pueden no existir todavía en una base: entre el
// push y migrate-all, o en desarrollo. Sin ellos, Administración sigue igual.
const missingFunds = (error) => /no such table|no such column/i.test(String(error?.message || ''));

// Fondos v2 (migración 0045): las cuentas automáticas (efectivo, bancos,
// datáfonos) también son filas de finance_funds, así que «Sale de» en un pago ya
// puede elegir «Efectivo» o la cuenta de Kevin. Su saldo depende de las ventas y
// se calcula en la pestaña Fondos (estadoDeFondos), no aquí: en esta lista solo
// trae saldo un fondo a mano que nunca se cuadró (aportes − retiros − pagos).
export async function loadFunds(turso, companyId) {
    try {
        const res = await turso.execute({
            sql: `SELECT f.id, f.active, f.kind, f.source_id,
                         CASE f.kind
                           WHEN 'cash' THEN 'Efectivo'
                           WHEN 'bank' THEN COALESCE((SELECT b.owner_name || ' · ' || b.bank_name FROM bank_accounts b
                                                      WHERE b.id = f.source_id AND b.company_id = f.company_id), f.name)
                           WHEN 'terminal' THEN COALESCE((SELECT 'Datáfono ' || t.name FROM payment_terminals t
                                                          WHERE t.id = f.source_id AND t.company_id = f.company_id), f.name)
                           ELSE f.name END AS name,
                         EXISTS (SELECT 1 FROM finance_fund_counts c
                                 WHERE c.company_id = f.company_id AND c.fund_id = f.id) AS counted,
                         COALESCE((SELECT SUM(CASE WHEN m.kind = 'deposit' THEN m.amount ELSE -m.amount END)
                                   FROM finance_fund_movements m
                                   WHERE m.company_id = f.company_id AND m.fund_id = f.id), 0)
                       - COALESCE((SELECT SUM(e.amount) FROM business_expenses e
                                   WHERE e.company_id = f.company_id AND e.fund_id = f.id AND e.status = 'paid'), 0) AS balance
                  FROM finance_funds f
                  WHERE f.company_id = ?
                  ORDER BY f.active DESC, CASE f.kind WHEN 'cash' THEN 0 WHEN 'bank' THEN 1 WHEN 'manual' THEN 2 ELSE 3 END, f.name`,
            args: [companyId],
        });
        return res.rows.map(row => {
            const kind = row.kind || 'manual';
            const conSaldo = kind === 'manual' && !Number(row.counted);
            return {
                id: row.id, name: row.name, active: Number(row.active) === 1, kind,
                balance: conSaldo ? Number(row.balance) || 0 : null,
            };
        });
    } catch (error) {
        if (!missingFunds(error)) throw error;
    }
    // Sin la migración 0045: como antes.
    try {
        const res = await turso.execute({
            sql: `SELECT f.id, f.name, f.active,
                         COALESCE((SELECT SUM(CASE WHEN m.kind = 'deposit' THEN m.amount ELSE -m.amount END)
                                   FROM finance_fund_movements m
                                   WHERE m.company_id = f.company_id AND m.fund_id = f.id), 0)
                       - COALESCE((SELECT SUM(e.amount) FROM business_expenses e
                                   WHERE e.company_id = f.company_id AND e.fund_id = f.id AND e.status = 'paid'), 0) AS balance
                  FROM finance_funds f
                  WHERE f.company_id = ?
                  ORDER BY f.active DESC, f.name`,
            args: [companyId],
        });
        return res.rows.map(row => ({
            id: row.id, name: row.name, active: Number(row.active) === 1, kind: 'manual', balance: Number(row.balance) || 0,
        }));
    } catch (error) {
        if (missingFunds(error)) return null;
        throw error;
    }
}

// Cuántos meses atrás se sigue mostrando un recurrente sin pagar en
// Vencimientos (Kevin, 14-nov-2026). Más atrás no: una empresa que nunca usó
// el botón Pagar vería un año entero de cuentas "vencidas".
const UNPAID_MONTHS_BACK = 3;

function periodKeysBetween(start, end) {
    const keys = [];
    let cursor = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1));
    const last = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), 1));
    while (cursor <= last) {
        keys.push(formatDate(cursor).slice(0, 7));
        cursor = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 1));
    }
    return keys;
}

// Lo que muestra Vencimientos. Lo usan la pantalla y la revisión diaria del
// asistente: una sola regla de qué cuenta sigue por pagar.
const SQL_GASTOS_PENDIENTES = `SELECT e.id, e.description, e.supplier, e.amount, e.recurring_expense_id,
                         c.name category_name, COALESCE(e.due_date, e.expense_date) due_date
                  FROM business_expenses e
                  LEFT JOIN expense_categories c ON c.id = e.category_id
                  WHERE e.company_id = ? AND e.status = 'pending'
                  ORDER BY due_date ASC LIMIT 100`;
const SQL_PAGOS_VINCULADOS = `SELECT recurring_expense_id, period_key FROM business_expenses
                  WHERE company_id = ? AND recurring_expense_id IS NOT NULL
                    AND status != 'cancelled' AND period_key BETWEEN ? AND ?`;

function armarObligaciones({ recurring, pending, linkedPayments, firstOpenPeriod, periodKey }) {
    const linked = new Set(linkedPayments.map(row => `${row.recurring_expense_id}:${row.period_key}`));
    const obligations = pending.map(row => ({
        kind: 'expense',
        id: row.id,
        description: row.description,
        supplier: row.supplier,
        amount: asNumber(row.amount),
        categoryName: row.category_name,
        dueDate: dateOnly(row.due_date),
        recurringExpenseId: row.recurring_expense_id,
    }));
    for (const template of recurring) {
        if (Number(template.active) !== 1) continue;
        // Un recurrente sin pagar sigue en Vencimientos hasta 3 meses atrás.
        // Nunca desde antes de que empiece ni de que se anotara en el sistema:
        // esos meses se pagaron por fuera.
        const from = [firstOpenPeriod, dateOnly(template.start_date).slice(0, 7), dateOnly(template.created_at).slice(0, 7)]
            .filter(key => /^\d{4}-\d{2}$/.test(key))
            .sort()
            .at(-1);
        for (let key = from; key <= periodKey; key = shiftPeriod(key, 1)) {
            if (template.end_date && dateOnly(template.end_date) < `${key}-01`) break;
            if (linked.has(`${template.id}:${key}`)) continue;
            obligations.push({
                kind: 'recurring',
                templateId: template.id,
                description: template.description,
                supplier: template.supplier,
                amount: asNumber(template.amount),
                categoryName: template.category_name,
                dueDate: clampDueDay(key, template.due_day),
                periodKey: key,
            });
        }
    }
    obligations.sort((a, b) => a.dueDate.localeCompare(b.dueDate));
    return obligations;
}

/** Todo lo que sigue por pagar al mes de `hoy` (AAAA-MM-DD), por vencimiento. */
export async function obligacionesPendientes(turso, companyId, hoy) {
    const periodKey = dateOnly(hoy).slice(0, 7);
    const firstOpenPeriod = shiftPeriod(periodKey, -UNPAID_MONTHS_BACK);
    const [recurring, pending, linkedPayments] = await turso.batch([
        { sql: 'SELECT * FROM recurring_expenses WHERE company_id = ? AND active = 1', args: [companyId] },
        { sql: SQL_GASTOS_PENDIENTES, args: [companyId] },
        { sql: SQL_PAGOS_VINCULADOS, args: [companyId, firstOpenPeriod, periodKey] },
    ], 'read');
    return armarObligaciones({
        recurring: recurring.rows, pending: pending.rows, linkedPayments: linkedPayments.rows,
        firstOpenPeriod, periodKey,
    });
}

async function seedCategories(turso, companyId) {
    await turso.batch(DEFAULT_CATEGORIES.map(([name, color]) => ({
        sql: `INSERT OR IGNORE INTO expense_categories
              (company_id, name, color, active, created_at) VALUES (?, ?, ?, 1, ?)`,
        args: [companyId, name, color, nowIso()],
    })));
}

async function canManageFinance(turso, companyId, session) {
    if (session?.role === 'super_admin' || session?.role === 'owner') return true;
    const membership = await turso.execute({
        sql: 'SELECT role FROM user_companies WHERE user_id = ? AND company_id = ? LIMIT 1',
        args: [session?.uid, companyId],
    });
    const role = membership.rows[0]?.role;
    if (role === 'owner' || role === 'super_admin' || role === 'Administrador') return true;
    if (!role) return false;
    const permission = await turso.execute({
        sql: `SELECT granted FROM role_permissions
              WHERE company_id = ? AND role = ? AND permission = 'finance.manage' LIMIT 1`,
        args: [companyId, role],
    });
    return Number(permission.rows[0]?.granted) === 1;
}

async function requireManage(turso, companyId, session) {
    if (await canManageFinance(turso, companyId, session)) return null;
    return { success: false, error: 'No tienes permiso para gestionar gastos' };
}

// Ver los fondos (saldos de caja, bancos y datáfonos): quien administra o quien
// tiene «finance.view».
async function requireView(turso, companyId, session) {
    if (await canManageFinance(turso, companyId, session)) return null;
    const membership = await turso.execute({
        sql: 'SELECT role FROM user_companies WHERE user_id = ? AND company_id = ? LIMIT 1',
        args: [session?.uid, companyId],
    });
    const role = membership.rows[0]?.role;
    if (role) {
        const permission = await turso.execute({
            sql: `SELECT granted FROM role_permissions
                  WHERE company_id = ? AND role = ? AND permission = 'finance.view' LIMIT 1`,
            args: [companyId, role],
        });
        if (Number(permission.rows[0]?.granted) === 1) return null;
    }
    return { success: false, error: 'No tienes permiso para ver los fondos' };
}

export async function summarizeFinancials(turso, companyId, startDate, endDate) {
    const startText = dateOnly(startDate);
    const endText = dateOnly(endDate);
    if (!startText || !endText || startText > endText) throw new Error('Rango de fechas inválido');

    const rangeStart = parseDate(startText);
    const rangeEnd = parseDate(endText);
    const periodKeys = periodKeysBetween(rangeStart, rangeEnd);
    const firstPeriod = periodKeys[0];
    const lastPeriod = periodKeys[periodKeys.length - 1];

    const [profitRes, oneOffRes, recurringRes, linkedRes, payrollRes, staffRes, pendingRes] = await Promise.all([
        turso.execute({
            sql: `SELECT COALESCE(SUM(total_revenue), 0) total_revenue,
                         COALESCE(SUM(total_cost), 0) total_cost,
                         COALESCE(SUM(total_profit), 0) total_profit,
                         COALESCE(SUM(total_tax), 0) total_tax
                  FROM product_daily_profit
                  WHERE company_id = ? AND day BETWEEN ? AND ?`,
            args: [companyId, startText, endText],
        }),
        turso.execute({
            sql: `SELECT e.*, c.name category_name, c.color category_color
                  FROM business_expenses e
                  LEFT JOIN expense_categories c ON c.id = e.category_id
                  WHERE e.company_id = ? AND e.recurring_expense_id IS NULL
                    AND e.status != 'cancelled' AND e.expense_date BETWEEN ? AND ?`,
            args: [companyId, startText, endText],
        }),
        turso.execute({
            sql: `SELECT r.*, c.name category_name, c.color category_color
                  FROM recurring_expenses r
                  LEFT JOIN expense_categories c ON c.id = r.category_id
                  WHERE r.company_id = ? AND r.active = 1
                    AND r.start_date <= ? AND (r.end_date IS NULL OR r.end_date = '' OR r.end_date >= ?)`,
            args: [companyId, endText, startText],
        }),
        turso.execute({
            sql: `SELECT * FROM business_expenses
                  WHERE company_id = ? AND recurring_expense_id IS NOT NULL
                    AND status != 'cancelled' AND period_key BETWEEN ? AND ?`,
            args: [companyId, firstPeriod, lastPeriod],
        }),
        turso.execute({
            sql: `SELECT id, user_id, period_start, period_end, total_to_pay
                  FROM payroll_periods
                  WHERE company_id = ? AND is_closed = 1
                    AND period_start <= ? AND period_end >= ?`,
            args: [companyId, endText, startText],
        }),
        turso.execute({
            sql: `SELECT id, pay_base_amount, labor_start_date
                  FROM users
                  WHERE company_id = ? AND has_labor_profile = 1
                    AND COALESCE(labor_status, 'active') = 'active'`,
            args: [companyId],
        }),
        turso.execute({
            sql: `SELECT COALESCE(SUM(amount), 0) total
                  FROM business_expenses
                  WHERE company_id = ? AND status = 'pending'
                    AND COALESCE(due_date, expense_date) <= ?`,
            args: [companyId, endText],
        }),
    ]);

    const profit = profitRes.rows[0] || {};
    let oneOffExpenses = 0;
    const categoryTotals = new Map();
    for (const row of oneOffRes.rows) {
        const amount = asNumber(row.amount);
        oneOffExpenses += amount;
        const key = row.category_name || 'Otros';
        categoryTotals.set(key, (categoryTotals.get(key) || 0) + amount);
    }

    const linkedByTemplatePeriod = new Map();
    for (const row of linkedRes.rows) {
        linkedByTemplatePeriod.set(`${row.recurring_expense_id}:${row.period_key}`, row);
    }

    let recurringExpenses = 0;
    for (const template of recurringRes.rows) {
        const templateStart = parseDate(template.start_date);
        const templateEnd = template.end_date ? parseDate(template.end_date) : rangeEnd;
        for (const key of periodKeys) {
            const bounds = monthBounds(key);
            const activeStart = templateStart > bounds.start ? templateStart : bounds.start;
            const activeEnd = templateEnd < bounds.end ? templateEnd : bounds.end;
            if (activeStart > activeEnd) continue;
            const overlap = overlapDays(activeStart, activeEnd, rangeStart, rangeEnd);
            if (!overlap) continue;
            const actual = linkedByTemplatePeriod.get(`${template.id}:${key}`);
            const monthlyAmount = actual ? asNumber(actual.amount) : asNumber(template.amount);
            const daysInMonth = daysInclusive(bounds.start, bounds.end);
            const allocated = daysInMonth ? monthlyAmount * (overlap / daysInMonth) : 0;
            recurringExpenses += allocated;
            const category = template.category_name || 'Otros';
            categoryTotals.set(category, (categoryTotals.get(category) || 0) + allocated);
        }
    }

    let payrollExpense = 0;
    const closedIntervals = new Map();
    for (const row of payrollRes.rows) {
        const periodStart = parseDate(row.period_start);
        const periodEnd = parseDate(row.period_end);
        const overlap = overlapDays(periodStart, periodEnd, rangeStart, rangeEnd);
        const periodDays = daysInclusive(periodStart, periodEnd);
        payrollExpense += periodDays ? asNumber(row.total_to_pay) * overlap / periodDays : 0;
        const intervals = closedIntervals.get(String(row.user_id)) || [];
        intervals.push({ start: periodStart, end: periodEnd });
        closedIntervals.set(String(row.user_id), intervals);
    }

    for (const user of staffRes.rows) {
        const staffStart = user.labor_start_date ? parseDate(user.labor_start_date) : rangeStart;
        const covered = closedIntervals.get(String(user.id)) || [];
        for (const key of periodKeys) {
            const bounds = monthBounds(key);
            const activeStart = staffStart > bounds.start ? staffStart : bounds.start;
            if (activeStart > bounds.end) continue;
            const allocationStart = activeStart > rangeStart ? activeStart : rangeStart;
            const allocationEnd = bounds.end < rangeEnd ? bounds.end : rangeEnd;
            if (allocationStart > allocationEnd) continue;
            let uncoveredDays = 0;
            for (let cursor = new Date(allocationStart); cursor <= allocationEnd; cursor = new Date(cursor.getTime() + 86400000)) {
                if (!covered.some(interval => cursor >= interval.start && cursor <= interval.end)) uncoveredDays += 1;
            }
            const daysInMonth = daysInclusive(bounds.start, bounds.end);
            payrollExpense += daysInMonth ? asNumber(user.pay_base_amount) * uncoveredDays / daysInMonth : 0;
        }
    }

    if (payrollExpense) categoryTotals.set('Remuneraciones', (categoryTotals.get('Remuneraciones') || 0) + payrollExpense);
    const operatingExpenses = oneOffExpenses + recurringExpenses;
    const grossProfit = Number(profit.total_profit) || 0;
    const netOperatingProfit = grossProfit - operatingExpenses - payrollExpense;

    return {
        startDate: startText,
        endDate: endText,
        revenue: Number(profit.total_revenue) || 0,
        productCost: Number(profit.total_cost) || 0,
        taxes: Number(profit.total_tax) || 0,
        grossProfit,
        oneOffExpenses,
        recurringExpenses,
        payrollExpense,
        operatingExpenses,
        totalExpenses: operatingExpenses + payrollExpense,
        netOperatingProfit,
        pendingObligations: Number(pendingRes.rows[0]?.total) || 0,
        categories: [...categoryTotals.entries()]
            .map(([name, amount]) => ({ name, amount }))
            .sort((a, b) => b.amount - a.amount),
    };
}

// Lo que de verdad salió cada día del mes (Kevin, 9-dic-2026): «los gastos no
// son así: el día 3 pago el arriendo y el 1 y el 2 no tengo gastos». Para el
// gráfico «Con fechas reales» del Resumen: la utilidad bruta de cada día suma y
// cada pago resta el día en que se hizo.
//   - gastos y cuentas mensuales pagados, por su fecha de pago;
//   - adelantos de sueldo, por su fecha.
// (payroll_payments no: ninguna pantalla lo usa y no tiene índice por empresa.)
// Las compras a proveedores no van: su costo ya está restado en la utilidad bruta.
async function pagosDelMes(turso, companyId, desde, hasta) {
    const [gastos, adelantos] = await turso.batch([
        {
            sql: `SELECT substr(COALESCE(e.paid_at, e.expense_date), 1, 10) dia, e.description, e.amount,
                         e.recurring_expense_id, c.name category_name
                  FROM business_expenses e LEFT JOIN expense_categories c ON c.id = e.category_id
                  WHERE e.company_id = ? AND e.status = 'paid'
                    AND substr(COALESCE(e.paid_at, e.expense_date), 1, 10) BETWEEN ? AND ?`,
            args: [companyId, desde, hasta],
        },
        {
            sql: `SELECT substr(sa.advance_date, 1, 10) dia, sa.amount, COALESCE(u.name, u.username) quien
                  FROM salary_advances sa LEFT JOIN users u ON u.id = sa.user_id
                  WHERE sa.company_id = ? AND substr(sa.advance_date, 1, 10) BETWEEN ? AND ?`,
            args: [companyId, desde, hasta],
        },
    ], 'read');
    const pagos = [
        ...gastos.rows.map((row) => ({
            dia: row.dia, texto: row.description, monto: asNumber(row.amount),
            tipo: row.recurring_expense_id ? 'cuenta' : 'gasto', categoria: row.category_name || null,
        })),
        ...adelantos.rows.map((row) => ({ dia: row.dia, texto: `Adelanto · ${row.quien || 'Personal'}`, monto: asNumber(row.amount), tipo: 'adelanto', categoria: null })),
    ].filter((x) => x.monto > 0);
    return pagos.sort((a, b) => a.dia.localeCompare(b.dia) || b.monto - a.monto);
}

async function financeBootstrap(turso, companyId, session, { startDate, endDate }) {
    await seedCategories(turso, companyId);
    const startText = dateOnly(startDate);
    const endText = dateOnly(endDate);
    const periodKey = startText.slice(0, 7);
    const firstOpenPeriod = shiftPeriod(periodKey, -UNPAID_MONTHS_BACK);
    const prev = previousMonthRange(startText);

    const [categories, expenses, recurring, summary, previousSummary, dailyProfit, dailyOneOff, pendingExpenses, linkedPayments, funds, pagos] = await Promise.all([
        turso.execute({
            sql: 'SELECT * FROM expense_categories WHERE company_id = ? AND active = 1 ORDER BY name',
            args: [companyId],
        }),
        turso.execute({
            sql: `SELECT e.*, c.name category_name, r.description recurring_description
                  FROM business_expenses e
                  LEFT JOIN expense_categories c ON c.id = e.category_id
                  LEFT JOIN recurring_expenses r ON r.id = e.recurring_expense_id
                  WHERE e.company_id = ? ORDER BY e.expense_date DESC, e.id DESC LIMIT 300`,
            args: [companyId],
        }),
        turso.execute({
            sql: `SELECT r.*, c.name category_name
                  FROM recurring_expenses r LEFT JOIN expense_categories c ON c.id = r.category_id
                  WHERE r.company_id = ? ORDER BY r.active DESC, r.description`,
            args: [companyId],
        }),
        summarizeFinancials(turso, companyId, startText, endText),
        summarizeFinancials(turso, companyId, prev.start, prev.end),
        // Serie diaria de ventas/costo/utilidad (mismo patrón que salesSummaryByRange)
        turso.execute({
            sql: `SELECT day, SUM(total_revenue) revenue, SUM(total_cost) cost, SUM(total_profit) profit
                  FROM product_daily_profit
                  WHERE company_id = ? AND day BETWEEN ? AND ? GROUP BY day ORDER BY day ASC`,
            args: [companyId, startText, endText],
        }),
        // Gastos puntuales por día (los recurrentes van en la línea de costo fijo)
        turso.execute({
            sql: `SELECT expense_date day, SUM(amount) amount
                  FROM business_expenses
                  WHERE company_id = ? AND recurring_expense_id IS NULL AND status != 'cancelled'
                    AND expense_date BETWEEN ? AND ? GROUP BY expense_date`,
            args: [companyId, startText, endText],
        }),
        // Obligaciones: todo gasto pendiente, ordenado por vencimiento
        turso.execute({
            sql: SQL_GASTOS_PENDIENTES,
            args: [companyId],
        }),
        // Pagos recurrentes ya vinculados al mes y a los anteriores que todavía
        // se muestran (para detectar plantillas sin pagar)
        turso.execute({
            sql: SQL_PAGOS_VINCULADOS,
            args: [companyId, firstOpenPeriod, periodKey],
        }),
        loadFunds(turso, companyId),
        pagosDelMes(turso, companyId, startText, endText),
    ]);

    const oneOffByDay = new Map(dailyOneOff.rows.map(row => [row.day, asNumber(row.amount)]));
    const dailySeries = dailyProfit.rows.map(row => ({
        day: row.day,
        revenue: asNumber(row.revenue),
        cost: asNumber(row.cost),
        grossProfit: Number(row.profit) || 0,
        oneOffExpense: oneOffByDay.get(row.day) || 0,
    }));
    for (const [day, amount] of oneOffByDay) {
        if (!dailySeries.some(item => item.day === day)) {
            dailySeries.push({ day, revenue: 0, cost: 0, grossProfit: 0, oneOffExpense: amount });
        }
    }
    dailySeries.sort((a, b) => a.day.localeCompare(b.day));

    const obligations = armarObligaciones({
        recurring: recurring.rows, pending: pendingExpenses.rows, linkedPayments: linkedPayments.rows,
        firstOpenPeriod, periodKey,
    });

    return {
        success: true,
        categories: categories.rows,
        expenses: expenses.rows,
        recurring: recurring.rows,
        summary,
        previousSummary,
        dailySeries,
        // Pagos reales del mes, por día (gráfico «Con fechas reales»).
        pagos,
        obligations,
        // null = la base todavía no tiene fondos (migración 0041).
        funds,
        fixedCosts: {
            monthlyFixed: summary.recurringExpenses + summary.payrollExpense,
            recurring: summary.recurringExpenses,
            payroll: summary.payrollExpense,
        },
    };
}

async function categoryCreate(turso, companyId, session, { data }) {
    const denied = await requireManage(turso, companyId, session);
    if (denied) return denied;
    const name = String(data?.name || '').trim();
    if (!name) return { success: false, error: 'Ingresa el nombre de la categoría' };
    await turso.execute({
        sql: `INSERT INTO expense_categories (company_id, name, color, active, created_at)
              VALUES (?, ?, ?, 1, ?)`,
        args: [companyId, name, data?.color || '#64748b', nowIso()],
    });
    return { success: true };
}

// Un gasto pagado con una cuenta de Fondos no puede sacar más de lo que esa
// cuenta tiene (Kevin, 7-dic-2026). Al editar un gasto que ya había salido de la
// misma cuenta, se revisa solo lo que sale de más: corregir la nota de un gasto
// viejo no se bloquea porque hoy la cuenta esté corta.
//   anterior: { status, fund_id, amount } del gasto antes de guardarlo, si existía.
async function faltaParaGasto(turso, companyId, fondoId, monto, anterior = null) {
    if (!fondoId) return null;
    let f;
    try {
        f = (await turso.execute({
            sql: `SELECT f.id, ${NOMBRE_CUENTA_SQL} AS nombre FROM finance_funds f WHERE f.id = ? AND f.company_id = ?`,
            args: [fondoId, companyId],
        })).rows[0];
    } catch (error) {
        if (missingFunds(error)) return null;
        throw error;
    }
    if (!f) return null;
    const devolver = anterior && anterior.status === 'paid' && Number(anterior.fund_id) === Number(f.id) ? asNumber(anterior.amount) : 0;
    if (asNumber(monto) - devolver <= 0) return null;
    const tiene = await saldoDeCuenta(turso, companyId, f.id);
    return faltaSaldo(String(f.nombre || 'La cuenta'), tiene === null ? null : tiene + devolver, monto);
}

async function expenseSave(turso, companyId, session, { data }) {
    const denied = await requireManage(turso, companyId, session);
    if (denied) return denied;
    if (!String(data?.description || '').trim()) return { success: false, error: 'Ingresa una descripción' };
    if (asNumber(data?.amount) <= 0) return { success: false, error: 'El monto debe ser mayor que cero' };
    if (!dateOnly(data?.expense_date)) return { success: false, error: 'Ingresa la fecha del gasto' };
    const timestamp = nowIso();
    const status = validStatus(data.status);
    const recurringId = data.recurring_expense_id || null;
    const periodKey = recurringId ? (data.period_key || dateOnly(data.expense_date).slice(0, 7)) : null;
    const paidAt = status === 'paid' ? (data.paid_at || dateOnly(data.expense_date)) : null;

    // De qué fondo sale (caja chica, capital…). Solo se toca si viene en el
    // pedido: sin la migración 0041 la columna no existe y lo demás sigue igual.
    // Un fondo de otra empresa queda en NULL.
    const withFund = data.fund_id !== undefined;
    const fundStatement = (where, args) => ({
        sql: `UPDATE business_expenses
              SET fund_id = (SELECT id FROM finance_funds WHERE id = ? AND company_id = ?)
              WHERE company_id = ? AND ${where}`,
        args: [data.fund_id || null, companyId, companyId, ...args],
    });
    const run = async (main, fund) => {
        if (withFund) await turso.batch([main, fund], 'write');
        else await turso.execute(main);
    };
    if (withFund && data.fund_id && status === 'paid') {
        let anterior = null;
        try {
            anterior = data.id || recurringId
                ? (await turso.execute(data.id
                    ? { sql: 'SELECT status, fund_id, amount FROM business_expenses WHERE id = ? AND company_id = ?', args: [data.id, companyId] }
                    : { sql: 'SELECT status, fund_id, amount FROM business_expenses WHERE recurring_expense_id = ? AND period_key = ? AND company_id = ?', args: [recurringId, periodKey, companyId] })).rows[0] || null
                : null;
        } catch (error) {
            if (!missingFunds(error)) throw error;
        }
        const falta = await faltaParaGasto(turso, companyId, data.fund_id, data.amount, anterior);
        if (falta) return { success: false, error: falta };
    }

    if (data.id) {
        await run({
            sql: `UPDATE business_expenses SET recurring_expense_id = ?, category_id = ?, period_key = ?,
                  description = ?, supplier = ?, amount = ?, expense_date = ?, due_date = ?, paid_at = ?,
                  status = ?, payment_method = ?, notes = ?, updated_at = ?
                  WHERE id = ? AND company_id = ?`,
            args: [recurringId, data.category_id || null, periodKey, String(data.description).trim(),
                data.supplier || null, asNumber(data.amount), dateOnly(data.expense_date),
                dateOnly(data.due_date) || null, paidAt, status, data.payment_method || null,
                data.notes || null, timestamp, data.id, companyId],
        }, fundStatement('id = ?', [data.id]));
    } else if (recurringId) {
        await run({
            sql: `INSERT INTO business_expenses
                  (company_id, recurring_expense_id, category_id, period_key, description, supplier,
                   amount, expense_date, due_date, paid_at, status, payment_method, notes,
                   created_by, created_at, updated_at)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                  ON CONFLICT(company_id, recurring_expense_id, period_key) DO UPDATE SET
                    category_id = excluded.category_id, description = excluded.description,
                    supplier = excluded.supplier, amount = excluded.amount,
                    expense_date = excluded.expense_date, due_date = excluded.due_date,
                    paid_at = excluded.paid_at, status = excluded.status,
                    payment_method = excluded.payment_method, notes = excluded.notes,
                    updated_at = excluded.updated_at`,
            args: [companyId, recurringId, data.category_id || null, periodKey,
                String(data.description).trim(), data.supplier || null, asNumber(data.amount),
                dateOnly(data.expense_date), dateOnly(data.due_date) || null, paidAt, status,
                data.payment_method || null, data.notes || null, session?.uid || null, timestamp, timestamp],
        }, fundStatement('recurring_expense_id = ? AND period_key = ?', [recurringId, periodKey]));
    } else {
        await run({
            sql: `INSERT INTO business_expenses
                  (company_id, recurring_expense_id, category_id, period_key, description, supplier,
                   amount, expense_date, due_date, paid_at, status, payment_method, notes,
                   created_by, created_at, updated_at)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            args: [companyId, recurringId, data.category_id || null, periodKey,
                String(data.description).trim(), data.supplier || null, asNumber(data.amount),
                dateOnly(data.expense_date), dateOnly(data.due_date) || null, paidAt, status,
                data.payment_method || null, data.notes || null, session?.uid || null, timestamp, timestamp],
        // Mismo batch = misma conexión: last_insert_rowid() es el gasto recién creado.
        }, fundStatement('id = last_insert_rowid()', []));
    }
    return { success: true };
}

// Botón «Pagar» de Vencimientos: el acceso rápido para pagar una cuenta del
// local. Solo se cambia el monto (el del recurrente es un estimado; el real
// llega con la boleta del mes) y el medio de pago. La fecha de pago es la del
// día en que se paga, aparte del vencimiento: pagar antes o después no cambia
// a qué mes pertenece la cuenta (period_key). Kevin, 14-nov-2026.
//   - { id }: un gasto ya anotado como pendiente → queda pagado.
//   - { recurring_expense_id, period_key }: el recurrente de ese mes → se
//     anota el gasto real del mes, ya pagado.
async function expensePay(turso, companyId, session, { data }) {
    const denied = await requireManage(turso, companyId, session);
    if (denied) return denied;
    const amount = asNumber(data?.amount);
    if (amount <= 0) return { success: false, error: 'El monto debe ser mayor que cero' };
    // La fecha la manda el navegador: «hoy» en el país del local (el servidor
    // está en UTC y de noche ya sería mañana), o el día real en que se pagó si
    // se anota después (Kevin: «pagué ayer y no alcancé a registrarlo»).
    const paidAt = validDate(data?.paid_at) || formatDate(new Date());
    if (paidAt > tomorrowUtc()) return { success: false, error: 'La fecha de pago no puede ser futura' };
    const method = String(data?.payment_method || '').trim() || null;
    const timestamp = nowIso();
    // Fondo del que sale la plata (caja chica, capital…), si se eligió.
    const withFund = data?.fund_id !== undefined;

    const marcarPagado = async (id) => {
        // Un pendiente todavía no había salido de ninguna cuenta.
        const falta = withFund ? await faltaParaGasto(turso, companyId, data.fund_id, amount) : null;
        if (falta) return { success: false, error: falta };
        const res = await turso.execute({
            sql: `UPDATE business_expenses SET amount = ?, status = 'paid', paid_at = ?,
                  payment_method = COALESCE(?, payment_method), updated_at = ?
                  ${withFund ? ', fund_id = (SELECT id FROM finance_funds WHERE id = ? AND company_id = ?)' : ''}
                  WHERE id = ? AND company_id = ? AND status = 'pending'`,
            args: [amount, paidAt, method, timestamp, ...(withFund ? [data.fund_id || null, companyId] : []), id, companyId],
        });
        return Number(res.rowsAffected) > 0
            ? { success: true }
            : { success: false, error: 'Esta cuenta ya no está pendiente. Actualiza la página.' };
    };

    if (data?.id) return marcarPagado(data.id);

    const periodKey = String(data?.period_key || '');
    if (!data?.recurring_expense_id || !/^\d{4}-\d{2}$/.test(periodKey)) {
        return { success: false, error: 'Falta indicar qué cuenta se paga' };
    }
    const [templateRes, existingRes] = await Promise.all([
        turso.execute({
            sql: 'SELECT * FROM recurring_expenses WHERE id = ? AND company_id = ?',
            args: [data.recurring_expense_id, companyId],
        }),
        turso.execute({
            sql: `SELECT id, status FROM business_expenses
                  WHERE company_id = ? AND recurring_expense_id = ? AND period_key = ? AND status != 'cancelled'
                  LIMIT 1`,
            args: [companyId, data.recurring_expense_id, periodKey],
        }),
    ]);
    const template = templateRes.rows[0];
    if (!template) return { success: false, error: 'Cuenta mensual no encontrada' };
    const existing = existingRes.rows[0];
    // Dos pestañas abiertas o un doble clic: no se paga dos veces el mismo mes.
    if (existing?.status === 'paid') return { success: false, error: 'Esta cuenta ya está pagada este mes' };
    if (existing) return marcarPagado(existing.id);

    const dueDate = clampDueDay(periodKey, template.due_day);
    return expenseSave(turso, companyId, session, {
        data: {
            recurring_expense_id: template.id,
            category_id: template.category_id,
            period_key: periodKey,
            description: template.description,
            supplier: template.supplier,
            amount,
            // En la lista de gastos sale en el mes de la cuenta: si se paga en
            // otro mes (adelantado o atrasado), con la fecha de vencimiento.
            expense_date: paidAt.startsWith(periodKey) ? paidAt : dueDate,
            due_date: dueDate,
            paid_at: paidAt,
            status: 'paid',
            payment_method: method || template.payment_method,
            notes: null,
            ...(withFund ? { fund_id: data.fund_id } : {}),
        },
    });
}

// ── Fondos: caja chica, capital… (migración 0041) ──
// La plata apartada para pagar los gastos del local, aparte de la caja de
// ventas (Kevin, 14-nov-2026). El saldo se calcula: aportes − retiros − gastos
// pagados con el fondo (ver loadFunds).

async function fundSave(turso, companyId, session, { data }) {
    const denied = await requireManage(turso, companyId, session);
    if (denied) return denied;
    const name = String(data?.name || '').trim().slice(0, 60);
    if (!name) return { success: false, error: 'Ingresa el nombre del fondo' };
    const timestamp = nowIso();
    if (data.id) {
        await turso.execute({
            sql: 'UPDATE finance_funds SET name = ?, active = ?, updated_at = ? WHERE id = ? AND company_id = ?',
            args: [name, data.active === false || Number(data.active) === 0 ? 0 : 1, timestamp, data.id, companyId],
        });
        return { success: true };
    }
    const insertFund = {
        sql: `INSERT INTO finance_funds (company_id, name, active, created_by, created_at, updated_at)
              VALUES (?, ?, 1, ?, ?, ?)`,
        args: [companyId, name, session?.uid || null, timestamp, timestamp],
    };
    const initial = asNumber(data.initial_amount);
    if (initial <= 0) {
        await turso.execute(insertFund);
        return { success: true };
    }
    const date = validDate(data.movement_date) || formatDate(new Date());
    if (date > tomorrowUtc()) return { success: false, error: 'La fecha no puede ser futura' };
    // Mismo batch = misma conexión: last_insert_rowid() es el fondo recién creado.
    await turso.batch([insertFund, {
        sql: `INSERT INTO finance_fund_movements
              (company_id, fund_id, kind, amount, movement_date, description, created_by, created_at)
              VALUES (?, last_insert_rowid(), 'deposit', ?, ?, 'Saldo inicial', ?, ?)`,
        args: [companyId, initial, date, session?.uid || null, timestamp],
    }], 'write');
    return { success: true };
}

// Plata que entra o sale a mano. Con la migración 0045 lleva además de qué se
// trata (Kevin, 4-dic-2026: «ingreso capital o un préstamo… plata que no
// proviene del negocio, pero como ya entró, pertenece a los fondos de la
// empresa»). No es venta: no cambia la utilidad.
const SUBTIPOS = { deposit: ['capital', 'loan', 'other'], withdrawal: ['owner', 'loan_payment', 'other'] };

async function fundMovementAdd(turso, companyId, session, { data }) {
    const denied = await requireManage(turso, companyId, session);
    if (denied) return denied;
    const kind = ['deposit', 'withdrawal'].includes(data?.kind) ? data.kind : null;
    if (!kind) return { success: false, error: 'Movimiento no válido' };
    const amount = asNumber(data?.amount);
    if (amount <= 0) return { success: false, error: 'El monto debe ser mayor que cero' };
    const date = validDate(data?.movement_date) || formatDate(new Date());
    if (date > tomorrowUtc()) return { success: false, error: 'La fecha no puede ser futura' };
    let fund;
    let v2 = true;
    try {
        fund = await turso.execute({
            sql: 'SELECT id, kind FROM finance_funds WHERE id = ? AND company_id = ? AND active = 1',
            args: [data?.fund_id, companyId],
        });
    } catch (error) {
        if (!missingFunds(error)) throw error;
        v2 = false;
        fund = await turso.execute({
            sql: 'SELECT id FROM finance_funds WHERE id = ? AND company_id = ? AND active = 1',
            args: [data?.fund_id, companyId],
        });
    }
    if (!fund.rows[0]) return { success: false, error: 'Fondo no encontrado' };
    if (fund.rows[0].kind === 'terminal') {
        return { success: false, error: 'A un datáfono no se le agrega ni se le saca plata a mano: usa «Llegó plata del datáfono».' };
    }
    const subtype = SUBTIPOS[kind].includes(data?.subtype) ? data.subtype : null;
    const description = String(data?.description || '').trim().slice(0, 200) || null;
    await turso.execute(v2 ? {
        sql: `INSERT INTO finance_fund_movements
              (company_id, fund_id, kind, subtype, amount, movement_date, description, created_by, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [companyId, fund.rows[0].id, kind, subtype, amount, date, description, session?.uid || null, nowIso()],
    } : {
        sql: `INSERT INTO finance_fund_movements
              (company_id, fund_id, kind, amount, movement_date, description, created_by, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [companyId, fund.rows[0].id, kind, amount, date, description, session?.uid || null, nowIso()],
    });
    return { success: true };
}

// Un traspaso o un depósito de datáfono son varias filas (y quizás el gasto de
// la comisión): se borran juntas.
async function fundMovementDelete(turso, companyId, session, { id }) {
    const denied = await requireManage(turso, companyId, session);
    if (denied) return denied;
    let group = null;
    try {
        const res = await turso.execute({
            sql: 'SELECT group_id FROM finance_fund_movements WHERE id = ? AND company_id = ?',
            args: [id, companyId],
        });
        group = res.rows[0]?.group_id || null;
    } catch (error) {
        if (!missingFunds(error)) throw error;
    }
    if (!group) {
        await turso.execute({ sql: 'DELETE FROM finance_fund_movements WHERE id = ? AND company_id = ?', args: [id, companyId] });
        return { success: true };
    }
    await turso.batch([
        { sql: 'DELETE FROM finance_fund_movements WHERE company_id = ? AND group_id = ?', args: [companyId, group] },
        { sql: 'DELETE FROM business_expenses WHERE company_id = ? AND notes = ?', args: [companyId, `fondos:${group}`] },
    ], 'write');
    return { success: true };
}

// ── Fondos v2: cuentas automáticas, cuadraturas, traspasos, datáfonos ──
// (migración 0045; el cálculo está en fondosCuentas.js)

const sinV2 = { success: false, error: 'Fondos todavía se está actualizando. Intenta en unos minutos.', sinV2: true };
const nuevoGrupo = (letra) => `${letra}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const conV2 = (fn) => async (...args) => {
    try {
        return await fn(...args);
    } catch (error) {
        if (error instanceof SinFondosV2 || missingFunds(error)) return sinV2;
        throw error;
    }
};

// El mes de Fondos (pestaña Fondos de Administración).
async function fundsStatement(turso, companyId, session, { month }) {
    const denied = await requireView(turso, companyId, session);
    if (denied) return denied;
    try {
        return await estadoDeFondos(turso, companyId, { mes: month, uid: session?.uid || null });
    } catch (error) {
        // Sin la migración 0045 la pestaña sigue como antes (fondos a mano).
        if (error instanceof SinFondosV2 || missingFunds(error)) return { success: true, v2: false };
        throw error;
    }
}

// «Sale de» (Fondos, Fase 2): las cuentas de donde puede salir un pago de
// proveedor, una compra o un adelanto, y a donde puede ir un retiro de caja. Solo
// nombres, sin saldos: la ve también la cajera (basta con ser de la empresa).
//   iniciado:    la empresa ya cuadró sus fondos → elegir es obligatorio.
//   cajaAbierta: quien pregunta tiene una caja abierta (opción «De mi caja»).
async function fundsOptions(turso, companyId, session) {
    const caja = await turso.execute({
        sql: "SELECT id FROM cash_registers WHERE user_id = ? AND company_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1",
        args: [session?.uid ?? null, companyId],
    });
    const cajaAbierta = Boolean(caja.rows[0]);
    let iniciado = false;
    let saldos = new Map();
    // Los saldos de las cuentas, solo para quien puede ver los fondos; una cajera
    // ve los nombres (y el servidor igual frena un pago que no alcanza).
    const verSaldos = !(await requireView(turso, companyId, session));
    try {
        const c = await turso.execute({ sql: 'SELECT 1 FROM finance_fund_counts WHERE company_id = ? LIMIT 1', args: [companyId] });
        iniciado = c.rows.length > 0;
        if (iniciado) {
            // Un banco agregado después de cuadrar todavía no tiene su cuenta: se crea
            // como lo hace la pestaña Fondos, para que se pueda elegir ya.
            const r = await turso.execute({
                sql: `SELECT EXISTS (SELECT 1 FROM bank_accounts b WHERE b.company_id = ? AND b.is_active = 1
                                       AND NOT EXISTS (SELECT 1 FROM finance_funds f
                                                       WHERE f.company_id = b.company_id AND f.kind = 'bank' AND f.source_id = b.id)) AS falta_banco,
                             EXISTS (SELECT 1 FROM finance_funds f WHERE f.company_id = ? AND f.kind = 'cash') AS hay_efectivo`,
                args: [companyId, companyId],
            });
            const { falta_banco: faltaBanco, hay_efectivo: hayEfectivo } = r.rows[0] || {};
            if (Number(faltaBanco) === 1 || Number(hayEfectivo) !== 1) {
                const base = await leerBase(turso, companyId);
                await asegurarCuentas(turso, companyId, base, { momento: inicioDelControl(base), uid: session?.uid || null });
            }
        }
        // Lo que tiene cada cuenta ahora: el selector muestra el saldo y no deja
        // elegir una cuenta que no alcanza (Kevin, 7-dic-2026).
        if (verSaldos) saldos = await saldosAhora(turso, companyId);
    } catch (error) {
        if (!(error instanceof SinFondosV2) && !missingFunds(error)) throw error;
    }
    const [fondos, cajaSaldo] = await Promise.all([
        loadFunds(turso, companyId),
        cajaAbierta ? efectivoEnCaja(turso, companyId, Number(caja.rows[0].id)) : null,
    ]);
    const cuentas = (fondos || [])
        .filter((f) => f.active && f.kind !== 'terminal')
        .map((f) => {
            const saldo = saldos.get(Number(f.id));
            return { id: f.id, nombre: f.name, kind: f.kind, saldo: !verSaldos ? null : saldo === undefined ? (f.balance ?? null) : saldo };
        });
    return { success: true, iniciado, cajaAbierta, cajaSaldo, cuentas };
}

// «Cuadrar fondos»: lo que dice el sistema en ese momento, por cuenta.
async function fundsAt(turso, companyId, session, { at }) {
    const denied = await requireManage(turso, companyId, session);
    if (denied) return denied;
    const instante = msDe(at);
    if (!Number.isFinite(instante)) return { success: false, error: 'Fecha no válida' };
    const [{ lineas }, cajas] = await Promise.all([
        saldosAl(turso, companyId, instante),
        cajasAbiertasAl(turso, companyId, instante),
    ]);
    return { success: true, lineas, cajasAbiertas: cajas };
}

// Guarda una cuadratura: cuánto se contó en cada cuenta. Una línea vacía no se
// cuadra. La primera vez crea las cuentas automáticas (efectivo, bancos,
// datáfonos), desde ese momento.
async function fundCount(turso, companyId, session, { at, lines }) {
    const denied = await requireManage(turso, companyId, session);
    if (denied) return denied;
    const instante = msDe(at);
    if (!Number.isFinite(instante)) return { success: false, error: 'Fecha no válida' };
    if (instante > Date.now() + 10 * 60000) return { success: false, error: 'La cuadratura no puede ser en el futuro' };
    const contadas = (Array.isArray(lines) ? lines : [])
        .filter(l => l && l.counted !== '' && l.counted !== null && l.counted !== undefined && Number.isFinite(Number(l.counted)));
    if (!contadas.length) return { success: false, error: 'Anota cuánto hay en al menos una cuenta' };

    const antes = await leerBase(turso, companyId);
    const { lineas } = await saldosAl(turso, companyId, instante, antes);
    const sistema = new Map(lineas.filter(l => l.fund_id).map(l => [Number(l.fund_id), l.sistema]));
    let base = antes;
    if (await asegurarCuentas(turso, companyId, base, { momento: instante, uid: session?.uid || null })) {
        base = await leerBase(turso, companyId);
    }
    const lote = nuevoGrupo('c');
    const cuando = new Date(instante).toISOString();
    const timestamp = nowIso();
    const filas = [];
    for (const l of contadas) {
        const cuenta = l.fund_id
            ? base.cuentaPorId.get(Number(l.fund_id))
            : cuentaDe(base, l.kind, Number(l.source_id));
        if (!cuenta || !cuenta.activa) continue;
        filas.push({
            sql: `INSERT INTO finance_fund_counts
                  (company_id, fund_id, batch_id, counted_at, counted_amount, expected_amount, created_by, created_at)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            args: [companyId, cuenta.id, lote, cuando, plata(l.counted),
                sistema.has(cuenta.id) && sistema.get(cuenta.id) !== null ? sistema.get(cuenta.id) : null,
                session?.uid || null, timestamp],
        });
    }
    if (!filas.length) return { success: false, error: 'Ninguna de esas cuentas está disponible' };
    await turso.batch(filas, 'write');
    return { success: true, lote, cuentas: filas.length };
}

async function fundCountDelete(turso, companyId, session, { batch }) {
    const denied = await requireManage(turso, companyId, session);
    if (denied) return denied;
    if (!batch) return { success: false, error: 'Falta indicar la cuadratura' };
    await turso.execute({ sql: 'DELETE FROM finance_fund_counts WHERE company_id = ? AND batch_id = ?', args: [companyId, String(batch)] });
    return { success: true };
}

// Las cuentas a las que se puede mover plata a mano: todas menos los datáfonos
// (su plata llega sola con las ventas y sale con el depósito).
function cuentaParaMover(base, id) {
    const cuenta = base.cuentaPorId.get(Number(id));
    return cuenta && cuenta.activa && cuenta.kind !== 'terminal' ? cuenta : null;
}

// Mover plata de una cuenta a otra (depositar el efectivo en el banco, sacar del
// banco para la caja fuerte): el total no cambia.
async function fundTransfer(turso, companyId, session, { data }) {
    const denied = await requireManage(turso, companyId, session);
    if (denied) return denied;
    const amount = asNumber(data?.amount);
    if (amount <= 0) return { success: false, error: 'El monto debe ser mayor que cero' };
    const date = validDate(data?.movement_date) || formatDate(new Date());
    if (date > tomorrowUtc()) return { success: false, error: 'La fecha no puede ser futura' };
    const base = await leerBase(turso, companyId);
    const desde = cuentaParaMover(base, data?.from);
    const hacia = cuentaParaMover(base, data?.to);
    if (!desde || !hacia) return { success: false, error: 'Elige de qué cuenta sale y a cuál entra' };
    if (desde.id === hacia.id) return { success: false, error: 'La cuenta de origen y la de destino son la misma' };
    const nota = String(data?.description || '').trim().slice(0, 120);
    const grupo = nuevoGrupo('t');
    const timestamp = nowIso();
    const fila = (fondo, kind, texto) => ({
        sql: `INSERT INTO finance_fund_movements
              (company_id, fund_id, kind, subtype, amount, movement_date, description, group_id, created_by, created_at)
              VALUES (?, ?, ?, 'transfer', ?, ?, ?, ?, ?, ?)`,
        args: [companyId, fondo, kind, amount, date, [texto, nota].filter(Boolean).join(' · ').slice(0, 200), grupo, session?.uid || null, timestamp],
    });
    await turso.batch([
        fila(desde.id, 'withdrawal', `Traspaso a ${hacia.nombre}`),
        fila(hacia.id, 'deposit', `Traspaso desde ${desde.nombre}`),
    ], 'write');
    return { success: true };
}

// Lo que un datáfono todavía no deposita, por día de venta.
async function fundTerminalPending(turso, companyId, session, { fundId }) {
    const denied = await requireManage(turso, companyId, session);
    if (denied) return denied;
    const r = await pendientesDelDatafono(turso, companyId, fundId);
    if (r.error) return { success: false, error: r.error };
    return { success: true, cuenta: r.cuenta, comision: r.comision, pendientes: r.pendientes };
}

const diaCorto = (dia) => {
    const [, m, d] = String(dia).split('-').map(Number);
    const meses = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
    return m && d ? `${d} ${meses[m - 1]}` : String(dia);
};

// «Llegó plata del datáfono» (Kevin, 4-dic-2026: «a mediodía me llega el saldo
// en débito del día anterior… lo agrego a la cuenta que llegó, ingresando el
// monto exacto que me llegó»). Las ventas que cubre salen de lo por cobrar del
// datáfono, lo que llegó entra a la cuenta elegida y la diferencia queda como
// gasto «Comisiones» (si el datáfono tiene su comisión configurada, la pantalla
// muestra cuánto se esperaba). El gasto no sale de ningún fondo: la plata nunca
// llegó.
async function fundTerminalDeposit(turso, companyId, session, { data }) {
    const denied = await requireManage(turso, companyId, session);
    if (denied) return denied;
    const recibido = asNumber(data?.received);
    if (recibido <= 0) return { success: false, error: 'Anota cuánto llegó' };
    const date = validDate(data?.movement_date) || formatDate(new Date());
    if (date > tomorrowUtc()) return { success: false, error: 'La fecha no puede ser futura' };
    const pend = await pendientesDelDatafono(turso, companyId, data?.terminal);
    if (pend.error) return { success: false, error: pend.error };
    const destino = cuentaParaMover(pend.base, data?.to);
    if (!destino) return { success: false, error: 'Elige a qué cuenta llegó la plata' };

    const porClave = new Map(pend.pendientes.map(p => [p.clave, p]));
    const dias = {};
    let inicial = 0;
    for (const item of Array.isArray(data?.items) ? data.items : []) {
        const p = porClave.get(String(item?.clave));
        const monto = plata(item?.monto);
        if (!p || monto <= 0) continue;
        if (monto > p.monto + 1) return { success: false, error: 'Una de esas ventas ya tiene menos por cobrar. Actualiza la página.' };
        if (p.clave === 'inicial') inicial += Math.min(monto, p.monto);
        else dias[p.clave] = Math.min(monto, p.monto);
    }
    const bruto = plata(inicial + Object.values(dias).reduce((s, x) => s + x, 0));
    if (bruto <= 0) return { success: false, error: 'Elige qué ventas cubre el depósito' };
    const comision = plata(bruto - recibido);
    const grupo = nuevoGrupo('d');
    const timestamp = nowIso();
    const nombreMaquina = pend.cuenta.nombre;
    const queCubre = [
        ...(inicial > 0 ? ['saldo al cuadrar'] : []),
        ...Object.keys(dias).sort().map(diaCorto),
    ].join(', ');
    const detalle = JSON.stringify({ dias, inicial, conteo: pend.conteo, bruto, recibido });
    const filas = [
        {
            sql: `INSERT INTO finance_fund_movements
                  (company_id, fund_id, kind, subtype, amount, movement_date, description, group_id, detail, created_by, created_at)
                  VALUES (?, ?, 'withdrawal', 'settle', ?, ?, ?, ?, ?, ?, ?)`,
            args: [companyId, pend.cuenta.id, bruto, date, `Depósito a ${destino.nombre} · ventas ${queCubre}`.slice(0, 200),
                grupo, detalle, session?.uid || null, timestamp],
        },
        {
            sql: `INSERT INTO finance_fund_movements
                  (company_id, fund_id, kind, subtype, amount, movement_date, description, group_id, created_by, created_at)
                  VALUES (?, ?, 'deposit', 'settle', ?, ?, ?, ?, ?, ?)`,
            args: [companyId, destino.id, recibido, date, `Depósito del ${nombreMaquina} · ventas ${queCubre}`.slice(0, 200),
                grupo, session?.uid || null, timestamp],
        },
    ];
    if (comision >= 1) {
        filas.push({
            // UNIQUE(company_id, name): si ya existe (aunque esté archivada), se usa esa.
            sql: `INSERT OR IGNORE INTO expense_categories (company_id, name, color, active, created_at)
                  VALUES (?, 'Comisiones', '#0ea5e9', 1, ?)`,
            args: [companyId, timestamp],
        }, {
            sql: `INSERT INTO business_expenses
                  (company_id, category_id, description, supplier, amount, expense_date, paid_at, status,
                   payment_method, notes, created_by, created_at, updated_at)
                  VALUES (?, (SELECT id FROM expense_categories WHERE company_id = ? AND name = 'Comisiones' LIMIT 1),
                          ?, ?, ?, ?, ?, 'paid', 'Descontado por el datáfono', ?, ?, ?, ?)`,
            args: [companyId, companyId, `Comisión ${nombreMaquina} · ventas ${queCubre}`.slice(0, 200),
                nombreMaquina.replace(/^Datáfono /, ''), comision, date, date, `fondos:${grupo}`,
                session?.uid || null, timestamp, timestamp],
        });
    }
    await turso.batch(filas, 'write');
    return { success: true, bruto, recibido, comision: Math.max(0, comision) };
}

// Historial de un fondo: aportes y retiros, y los gastos pagados con él.
async function fundMovements(turso, companyId, session, { fundId }) {
    const res = await turso.execute({
        sql: `SELECT 'movement' source, id, kind, amount, movement_date date, description, created_at
              FROM finance_fund_movements WHERE company_id = ? AND fund_id = ?
              UNION ALL
              SELECT 'expense' source, id, 'expense' kind, amount, COALESCE(paid_at, expense_date) date, description, created_at
              FROM business_expenses WHERE company_id = ? AND fund_id = ? AND status = 'paid'
              ORDER BY date DESC, created_at DESC
              LIMIT 200`,
        args: [companyId, fundId, companyId, fundId],
    });
    return {
        success: true,
        movements: res.rows.map(row => ({
            source: row.source, id: row.id, kind: row.kind, amount: asNumber(row.amount),
            date: dateOnly(row.date), description: row.description || '',
        })),
    };
}

async function expenseDelete(turso, companyId, session, { id }) {
    const denied = await requireManage(turso, companyId, session);
    if (denied) return denied;
    await turso.execute({ sql: 'DELETE FROM business_expenses WHERE id = ? AND company_id = ?', args: [id, companyId] });
    return { success: true };
}

async function recurringSave(turso, companyId, session, { data }) {
    const denied = await requireManage(turso, companyId, session);
    if (denied) return denied;
    if (!String(data?.description || '').trim()) return { success: false, error: 'Ingresa una descripción' };
    if (asNumber(data?.amount) <= 0) return { success: false, error: 'El monto debe ser mayor que cero' };
    if (!dateOnly(data?.start_date)) return { success: false, error: 'Ingresa la fecha de inicio' };
    const timestamp = nowIso();
    if (data.id) {
        await turso.execute({
            sql: `UPDATE recurring_expenses SET category_id = ?, description = ?, supplier = ?, amount = ?,
                  start_date = ?, end_date = ?, due_day = ?, payment_method = ?, active = ?, notes = ?, updated_at = ?
                  WHERE id = ? AND company_id = ?`,
            args: [data.category_id || null, String(data.description).trim(), data.supplier || null,
                asNumber(data.amount), dateOnly(data.start_date), dateOnly(data.end_date) || null,
                Math.min(31, Math.max(1, Number(data.due_day) || 1)), data.payment_method || null,
                data.active === false || Number(data.active) === 0 ? 0 : 1, data.notes || null,
                timestamp, data.id, companyId],
        });
    } else {
        await turso.execute({
            sql: `INSERT INTO recurring_expenses
                  (company_id, category_id, description, supplier, amount, frequency, start_date,
                   end_date, due_day, payment_method, active, notes, created_by, created_at, updated_at)
                  VALUES (?, ?, ?, ?, ?, 'monthly', ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
            args: [companyId, data.category_id || null, String(data.description).trim(),
                data.supplier || null, asNumber(data.amount), dateOnly(data.start_date),
                dateOnly(data.end_date) || null, Math.min(31, Math.max(1, Number(data.due_day) || 1)),
                data.payment_method || null, data.notes || null, session?.uid || null, timestamp, timestamp],
        });
    }
    return { success: true };
}

async function recurringDelete(turso, companyId, session, { id }) {
    const denied = await requireManage(turso, companyId, session);
    if (denied) return denied;
    await turso.execute({
        sql: 'UPDATE recurring_expenses SET active = 0, updated_at = ? WHERE id = ? AND company_id = ?',
        args: [nowIso(), id, companyId],
    });
    return { success: true };
}

async function recurringRegisterPeriod(turso, companyId, session, { id, data }) {
    const denied = await requireManage(turso, companyId, session);
    if (denied) return denied;
    const templateRes = await turso.execute({
        sql: 'SELECT * FROM recurring_expenses WHERE id = ? AND company_id = ?',
        args: [id, companyId],
    });
    const template = templateRes.rows[0];
    if (!template) return { success: false, error: 'Cuenta mensual no encontrada' };
    return expenseSave(turso, companyId, session, {
        data: {
            recurring_expense_id: template.id,
            category_id: template.category_id,
            period_key: data.period_key,
            description: template.description,
            supplier: template.supplier,
            amount: data.amount ?? template.amount,
            expense_date: data.expense_date,
            due_date: data.due_date,
            status: data.status || 'paid',
            payment_method: data.payment_method || template.payment_method,
            notes: data.notes,
        },
    });
}

export const financeActions = {
    financeBootstrap,
    categoryCreate,
    expenseSave,
    expensePay,
    expenseDelete,
    recurringSave,
    recurringDelete,
    recurringRegisterPeriod,
    fundSave,
    fundMovementAdd,
    fundMovementDelete,
    fundMovements,
    fundsStatement: conV2(fundsStatement),
    fundsAt: conV2(fundsAt),
    fundCount: conV2(fundCount),
    fundCountDelete: conV2(fundCountDelete),
    fundTransfer: conV2(fundTransfer),
    fundTerminalPending: conV2(fundTerminalPending),
    fundTerminalDeposit: conV2(fundTerminalDeposit),
    fundsOptions,
};
