// Fondos v2: dónde está la plata del negocio (migración 0045).
//
// EL PEDIDO. Kevin, 4-dic-2026: «fondos debería ser el total de todas las ventas,
// y llevar el control, sin errores». Cada lugar donde hay plata es una cuenta:
//
//   Efectivo        + lo que contó cada cajera al cerrar su caja
//                   − el sencillo con que abrió (sale del efectivo de fondos)
//   Cuenta X        + las transferencias que llegaron a esa cuenta
//   Datáfono X      + lo vendido con esa máquina: plata POR COBRAR hasta que
//                     llega el depósito
//   Caja chica…     los fondos de antes, a mano
//
// y en todas: + lo que se ingresa a mano (capital, préstamo), − los pagos que
// salen de ella, ± los traspasos entre cuentas y los depósitos de los datáfonos.
//
// NADA SE ESCRIBE EN LA VENTA NI EN EL CIERRE. Todo se calcula leyendo lo que ya
// existe (cash_registers, sales, preorder_payments), así que no se toca la venta
// principal, el cobro, ni el modo sin conexión, y no hay doble conteo: una caja
// cerrada sin conexión que sube después aparece sola cuando llega.
//
// EL EFECTIVO SOLO ENTRA POR EL CIERRE. Las ventas en efectivo, los abonos y los
// cobros de encargos en efectivo ya están dentro de lo que la cajera contó.
// Sumarlos aparte los contaría dos veces.
//
// CUADRAR. Una cuadratura (finance_fund_counts) dice cuánto había de verdad en una
// cuenta en un momento; desde ahí se sigue sumando. Se puede cuadrar cuando se
// quiera y las veces que se quiera: lo que no calzó queda como «descuadre» de esa
// fecha, sin borrar nada. Una cuenta automática (efectivo, banco, datáfono) existe
// desde su primera cuadratura; si nunca se cuadró, desde que se creó, partiendo en
// cero («sin cuadrar»). Un fondo a mano trae toda su historia.
//
// POR MES (Kevin): del 1 al último día, y lo que quedó pasa al mes siguiente.
//   Inicio + Entró − Salió ± Descuadre = Quedó
// La cuenta cierra siempre: el descuadre se recalcula con lo que hay hoy en la
// base (si después subió una venta sin conexión, el descuadre de ese día cambia).
//
// LECTURAS. Lo pesado son las ventas: se leen las del mes con tarjeta,
// transferencia o pago mixto (más las de antes del mes, si la última cuadratura
// quedó atrás). Por eso solo se calcula al abrir la pestaña Fondos, no en cada
// carga de Administración.

import { getTimezoneOffset } from 'date-fns-tz';

const TZ_DEFECTO = 'America/Santiago';
const HORA = 3600000;
const DIA = 24 * HORA;

export class SinFondosV2 extends Error {}
const faltaMigracion = (e) => /no such table|no such column/i.test(String(e?.message || ''));

const leerJSON = (v) => {
    if (v && typeof v === 'object') return v;
    try { const x = JSON.parse(v || '{}'); return x && typeof x === 'object' ? x : {}; } catch { return {}; }
};
export const plata = (x) => Math.round((Number(x) || 0) * 100) / 100;
const normal = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

// ── Horas ────────────────────────────────────────────────────────────────

// Las horas vienen en ISO con Z (ventas, cajas) o como 'YYYY-MM-DD HH:MM:SS' sin
// zona (datetime('now') de SQLite, en UTC: los abonos de encargos).
export function msDe(ts) {
    if (ts === null || ts === undefined || ts === '') return NaN;
    let s = String(ts).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return NaN;
    if (!/(z|[+-]\d{2}:?\d{2})$/i.test(s)) s = `${s.replace(' ', 'T')}Z`;
    return Date.parse(s);
}

const cacheDesfase = new Map();
function desfase(tz, ms) {
    const clave = `${tz}:${Math.floor(ms / HORA)}`;
    let v = cacheDesfase.get(clave);
    if (v === undefined) {
        v = getTimezoneOffset(tz, new Date(ms)) || 0;
        if (cacheDesfase.size > 50000) cacheDesfase.clear();
        cacheDesfase.set(clave, v);
    }
    return v;
}

/** Día de la empresa ('YYYY-MM-DD') de un instante. */
export function diaLocal(ms, tz) {
    return new Date(ms + desfase(tz, ms)).toISOString().slice(0, 10);
}

/** Un día y una hora de la empresa → instante UTC (ms). */
export function instanteLocal(dia, tz, h = 0, m = 0, s = 0, mil = 0) {
    const [a, mes, d] = String(dia).split('-').map(Number);
    const pared = Date.UTC(a, mes - 1, d, h, m, s, mil);
    const t = pared - desfase(tz, pared);
    return pared - desfase(tz, t);
}

/** Del 1 a las 00:00 al 1 del mes siguiente, en la hora de la empresa. */
export function limitesDelMes(mes, tz) {
    const [a, m] = String(mes).split('-').map(Number);
    const siguiente = new Date(Date.UTC(a, m, 1)).toISOString().slice(0, 10);
    return { desde: instanteLocal(`${mes}-01`, tz), hasta: instanteLocal(siguiente, tz) };
}

// Un movimiento o un pago anotado a mano tiene fecha, no hora. Si se anotó ese
// mismo día, cuenta desde la hora en que se anotó; si se anotó después (con la
// fecha atrasada), al final de ese día. Así una cuadratura de la mañana no se
// come un pago de la tarde.
function momentoDeFecha(fecha, anotado, tz) {
    const dia = String(fecha || '').slice(0, 10);
    const t = msDe(anotado);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dia)) return Number.isFinite(t) ? t : NaN;
    const ini = instanteLocal(dia, tz);
    const fin = instanteLocal(dia, tz, 23, 59, 59, 999);
    if (!Number.isFinite(t)) return fin;
    return Math.max(ini, Math.min(t, fin));
}

const diaUTC = (ms) => new Date(ms).toISOString().slice(0, 10);

// ── Lo que hay en la base ────────────────────────────────────────────────

async function leerBase(turso, companyId) {
    let r;
    try {
        r = await turso.batch([
            { sql: 'SELECT timezone FROM companies WHERE id = ?', args: [companyId] },
            {
                sql: `SELECT id, name, active, kind, source_id, created_at
                      FROM finance_funds WHERE company_id = ? ORDER BY id`,
                args: [companyId],
            },
            {
                sql: `SELECT id, fund_id, batch_id, counted_at, counted_amount, expected_amount, created_at
                      FROM finance_fund_counts WHERE company_id = ? ORDER BY counted_at, id`,
                args: [companyId],
            },
            {
                sql: `SELECT id, fund_id, kind, subtype, amount, movement_date, description, group_id, detail, created_at
                      FROM finance_fund_movements WHERE company_id = ?`,
                args: [companyId],
            },
            {
                sql: `SELECT id, fund_id, amount, paid_at, expense_date, description, supplier, updated_at, created_at
                      FROM business_expenses
                      WHERE company_id = ? AND fund_id IS NOT NULL AND status = 'paid'`,
                args: [companyId],
            },
            {
                sql: `SELECT id, bank_name, owner_name, account_number, is_active, created_at
                      FROM bank_accounts WHERE company_id = ? ORDER BY id`,
                args: [companyId],
            },
            {
                sql: `SELECT id, name, is_active, commission_rate, fixed_fee, commission_includes_iva, created_at
                      FROM payment_terminals WHERE company_id = ? ORDER BY id`,
                args: [companyId],
            },
        ], 'read');
    } catch (e) {
        if (faltaMigracion(e)) throw new SinFondosV2('Falta la migración 0045');
        throw e;
    }
    const [emp, fondos, conteos, movs, gastos, bancos, maquinas] = r;
    const base = {
        tz: emp.rows[0]?.timezone || TZ_DEFECTO,
        filas: fondos.rows,
        conteos: conteos.rows.map((c) => ({
            id: Number(c.id), fondo: Number(c.fund_id), lote: c.batch_id, t: msDe(c.counted_at),
            contado: Number(c.counted_amount) || 0,
            esperado: c.expected_amount === null || c.expected_amount === undefined ? null : Number(c.expected_amount),
        })).filter((c) => Number.isFinite(c.t)),
        movs: movs.rows,
        gastos: gastos.rows,
        bancos: bancos.rows.map((b) => ({
            id: Number(b.id), banco: String(b.bank_name || '').trim(), titular: String(b.owner_name || '').trim(),
            numero: String(b.account_number || ''), activo: Number(b.is_active) !== 0, creado: msDe(b.created_at),
        })),
        maquinas: maquinas.rows.map((m) => ({
            id: Number(m.id), nombre: String(m.name || '').trim(), activo: Number(m.is_active) !== 0,
            comision: Number(m.commission_rate) || 0, fijo: Number(m.fixed_fee) || 0,
            conIva: Number(m.commission_includes_iva) === 1, creado: msDe(m.created_at),
        })),
    };
    armarCuentas(base);
    return base;
}

// Nombre visible de cada cuenta. El de un banco o un datáfono sale de su ficha
// (si se renombra, Fondos lo muestra con el nombre nuevo). Dos cuentas del mismo
// banco y titular se distinguen por los últimos cuatro dígitos.
function armarCuentas(base) {
    const repetidos = new Map();
    for (const b of base.bancos) {
        const k = normal(`${b.banco} ${b.titular}`);
        repetidos.set(k, (repetidos.get(k) || 0) + 1);
    }
    const nombreBanco = (b) => {
        const k = normal(`${b.banco} ${b.titular}`);
        const fin = repetidos.get(k) > 1 && b.numero ? ` (…${b.numero.replace(/\D/g, '').slice(-4)})` : '';
        return `${b.titular || 'Cuenta'} · ${b.banco || 'Banco'}${fin}`;
    };
    const bancoPorId = new Map(base.bancos.map((b) => [b.id, b]));
    const maquinaPorId = new Map(base.maquinas.map((m) => [m.id, m]));
    base.cuentas = base.filas.map((f) => {
        const kind = f.kind || 'manual';
        const src = f.source_id === null || f.source_id === undefined ? null : Number(f.source_id);
        let nombre = String(f.name || '');
        let origenActivo = true;
        let maquina = null;
        if (kind === 'cash') nombre = 'Efectivo';
        if (kind === 'bank' && bancoPorId.has(src)) { const b = bancoPorId.get(src); nombre = nombreBanco(b); origenActivo = b.activo; }
        if (kind === 'terminal' && maquinaPorId.has(src)) { maquina = maquinaPorId.get(src); nombre = `Datáfono ${maquina.nombre}`; origenActivo = maquina.activo; }
        return {
            id: Number(f.id), kind, src, nombre, activa: Number(f.active) !== 0, origenActivo, maquina,
            creada: msDe(f.created_at),
        };
    });
    base.cuentaPorId = new Map(base.cuentas.map((c) => [c.id, c]));
    base.nombreBanco = nombreBanco;
}

/** Ya se cuadró alguna vez: Fondos lleva las cuentas automáticas desde ese momento. */
const inicioDelControl = (base) => base.conteos.length ? Math.min(...base.conteos.map((c) => c.t)) : null;

const cuentaDe = (base, kind, src) => base.cuentas.find((c) => c.kind === kind && (kind === 'cash' || c.src === src));

/**
 * Las cuentas automáticas que faltan: el efectivo, cada cuenta de transferencias
 * activa y cada datáfono activo. Se crean recién cuando la empresa empezó a llevar
 * sus fondos (primera cuadratura), nunca antes.
 *   momento: ms desde el que existe la cuenta nueva (la cuadratura que la crea, o
 *            el momento en que se agregó el banco o el datáfono).
 */
export async function asegurarCuentas(turso, companyId, base, { momento, uid = null } = {}) {
    const ahora = new Date().toISOString();
    const nuevas = [];
    const desde = (creado) => new Date(Math.max(momento, Number.isFinite(creado) ? creado : momento)).toISOString();
    if (!cuentaDe(base, 'cash')) nuevas.push(['cash', 0, 'Efectivo', new Date(momento).toISOString()]);
    for (const b of base.bancos) if (b.activo && !cuentaDe(base, 'bank', b.id)) nuevas.push(['bank', b.id, base.nombreBanco(b), desde(b.creado)]);
    for (const m of base.maquinas) if (m.activo && !cuentaDe(base, 'terminal', m.id)) nuevas.push(['terminal', m.id, `Datáfono ${m.nombre}`, desde(m.creado)]);
    if (!nuevas.length) return false;
    await turso.batch(nuevas.map(([kind, src, nombre, creada]) => ({
        sql: `INSERT OR IGNORE INTO finance_funds (company_id, name, active, kind, source_id, created_by, created_at, updated_at)
              VALUES (?, ?, 1, ?, ?, ?, ?, ?)`,
        args: [companyId, nombre.slice(0, 60), kind, src, uid, creada, ahora],
    })), 'write');
    return true;
}

// ── Desde dónde hay que leer ─────────────────────────────────────────────

// Las cuadraturas de una cuenta para recorrerla: las reales y, si una cuenta
// automática nunca se cuadró, una en cero el día que se creó.
function conteosDe(base, cuenta) {
    const reales = base.conteos.filter((c) => c.fondo === cuenta.id);
    if (reales.length || cuenta.kind === 'manual') return reales;
    return Number.isFinite(cuenta.creada) ? [{ id: null, fondo: cuenta.id, t: cuenta.creada, contado: 0, pseudo: true }] : [];
}

// La última cuadratura antes de `instante` (lo anterior ya está adentro de ella),
// o la primera si todas son posteriores. null = la cuenta no tiene punto de partida.
function puntoDePartida(conteos, instante) {
    let punto = null;
    for (const c of conteos) {
        if (c.t <= instante) punto = c;
        else { if (!punto) punto = c; break; }
    }
    return punto;
}

/** Desde cuándo hay que leer ventas y cajas para saber los saldos desde `instante`. */
function leerDesde(base, instante) {
    let desde = Infinity;
    for (const c of base.cuentas) {
        if (c.kind === 'manual') continue;
        const p = puntoDePartida(conteosDe(base, c), instante);
        if (p && p.t < desde) desde = p.t;
    }
    return desde;
}

// ── Lo que entra solo: cierres, tarjeta, transferencias ──────────────────

function armarBuscadores(base) {
    const cuentaPorBanco = new Map();
    const cuentaPorMaquina = new Map();
    let efectivo = null;
    for (const c of base.cuentas) {
        if (c.kind === 'cash') efectivo = c.id;
        if (c.kind === 'bank') cuentaPorBanco.set(c.src, c.id);
        if (c.kind === 'terminal') cuentaPorMaquina.set(c.src, c.id);
    }
    // El cobro guarda la cuenta como texto «Banco - Titular» (y desde v3.6 también
    // su número). Con dos iguales, la activa de menor número.
    const bancoPorTexto = new Map();
    for (const b of [...base.bancos].sort((x, y) => Number(y.activo) - Number(x.activo) || x.id - y.id)) {
        const k = normal(`${b.banco} - ${b.titular}`);
        if (!bancoPorTexto.has(k)) bancoPorTexto.set(k, b.id);
    }
    // El datáfono se guarda con su nombre; en ventas viejas, con su número.
    const maquinaPorNombre = new Map();
    for (const m of [...base.maquinas].sort((x, y) => Number(y.activo) - Number(x.activo) || x.id - y.id)) {
        const k = normal(m.nombre);
        if (k && !maquinaPorNombre.has(k)) maquinaPorNombre.set(k, m.id);
    }
    const bancos = new Set(base.bancos.map((b) => b.id));
    const maquinas = new Set(base.maquinas.map((m) => m.id));
    return {
        efectivo,
        banco(id, texto) {
            const n = Number(id);
            if (id !== null && id !== undefined && id !== '' && bancos.has(n)) return cuentaPorBanco.get(n) ?? null;
            const k = normal(texto);
            const b = k ? bancoPorTexto.get(k) : undefined;
            return b === undefined ? null : (cuentaPorBanco.get(b) ?? null);
        },
        maquina(valor) {
            if (valor === null || valor === undefined || valor === '') return null;
            const porNombre = maquinaPorNombre.get(normal(valor));
            if (porNombre !== undefined) return cuentaPorMaquina.get(porNombre) ?? null;
            const n = Number(valor);
            return Number.isFinite(n) && maquinas.has(n) ? (cuentaPorMaquina.get(n) ?? null) : null;
        },
    };
}

/**
 * Cierres y aperturas de caja, ventas con tarjeta o transferencia (también la
 * parte de un pago mixto) y abonos de encargos con tarjeta o transferencia, entre
 * `desde` y `hasta` (ms). Lo que no se puede asignar a una cuenta va a `avisos`.
 *   mes: { desde, hasta } para los avisos (solo los del mes que se mira).
 */
export async function eventosDeVentas(turso, companyId, base, desde, hasta, mes = { desde, hasta }, { soloMaquina = null } = {}) {
    const busca = armarBuscadores(base);
    const lo = diaUTC(desde - DIA);
    const hi = diaUTC(hasta + DIA);
    const consultas = [
        {
            sql: `SELECT id, date, total, payment_method, payment_details FROM sales
                  WHERE company_id = ? AND date >= ? AND date < ? AND status != 'cancelled'
                    AND payment_method IN ('Tarjeta', 'Transferencia', 'Mixto')`,
            args: [companyId, lo, hi],
        },
        {
            sql: `SELECT pp.id, pp.amount, pp.method, pp.created_at, pp.terminal_id, pp.bank_account_id
                  FROM preorder_payments pp JOIN preorders po ON po.id = pp.preorder_id
                  WHERE po.company_id = ? AND pp.created_at >= ? AND pp.created_at < ?
                    AND pp.method IN ('Tarjeta', 'Transferencia') AND po.status != 'canceled'`,
            args: [companyId, lo, hi],
        },
    ];
    if (!soloMaquina) {
        consultas.push({
            sql: `SELECT cr.id, cr.opening_amount, cr.opening_time, cr.closing_time, cr.status, cr.final_amount,
                         cr.difference, COALESCE(u.name, u.username, 'Sin nombre') AS usuario
                  FROM cash_registers cr LEFT JOIN users u ON u.id = cr.user_id
                  WHERE cr.company_id = ? AND (cr.status = 'open' OR cr.opening_time >= ? OR cr.closing_time >= ?)`,
            args: [companyId, lo, lo],
        });
    }
    const [ventas, encargos, cajas] = await turso.batch(consultas, 'read');
    const tz = base.tz;
    const eventos = [];
    const enRango = (t) => t > desde && t < hasta;
    const enMes = (t) => t >= mes.desde && t < mes.hasta;
    const avisos = { sinCuenta: new Map(), sinDatafono: new Map(), cajasAbiertas: [], cierresSinMonto: 0, diferencias: [] };
    const anotarAviso = (mapa, t, monto) => {
        if (!enMes(t) || !(monto > 0)) return;
        const dia = diaLocal(t, tz);
        const g = mapa.get(dia) || { dia, total: 0, cantidad: 0 };
        g.total += monto; g.cantidad += 1;
        mapa.set(dia, g);
    };
    const tarjeta = (t, monto, maquina, origen) => {
        if (!(monto) || !enRango(t)) return;
        const cuenta = busca.maquina(maquina);
        if (soloMaquina && cuenta !== soloMaquina) return;
        if (cuenta === null) return soloMaquina ? undefined : anotarAviso(avisos.sinDatafono, t, monto);
        eventos.push({ cuenta, t, monto, tipo: 'tarjeta', origen });
    };
    const transferencia = (t, monto, id, texto, origen) => {
        if (soloMaquina || !(monto) || !enRango(t)) return;
        const cuenta = busca.banco(id, texto);
        if (cuenta === null) return anotarAviso(avisos.sinCuenta, t, monto);
        eventos.push({ cuenta, t, monto, tipo: 'transferencia', origen });
    };

    for (const s of ventas.rows) {
        const t = msDe(s.date);
        if (!enRango(t)) continue;
        const det = leerJSON(s.payment_details);
        const total = Number(s.total) || 0;
        if (s.payment_method === 'Tarjeta') tarjeta(t, total, det.terminal, 'venta');
        else if (s.payment_method === 'Transferencia') transferencia(t, total, det.bankAccountId, det.observations, 'venta');
        else {
            const partes = Array.isArray(det.mixedPayments) ? det.mixedPayments : Array.isArray(det.methods) ? det.methods : [];
            for (const p of partes) {
                const monto = Number(p?.amount) || 0;
                if (p?.method === 'Tarjeta') tarjeta(t, monto, p.terminal, 'venta');
                else if (p?.method === 'Transferencia') transferencia(t, monto, p.accountId, p.account, 'venta');
            }
        }
    }
    for (const p of encargos.rows) {
        const t = msDe(p.created_at);
        const monto = Number(p.amount) || 0;
        if (p.method === 'Tarjeta') tarjeta(t, monto, p.terminal_id, 'encargo');
        else transferencia(t, monto, p.bank_account_id, null, 'encargo');
    }
    // Lo que el repartidor cobró con tarjeta o transferencia por una venta a crédito
    // o un encargo (Fase 2): no genera venta ni abono, así que no se sabe a qué
    // cuenta llegó. Va a «Para revisar», para que el descuadre tenga explicación.
    // (Un pedido cobrado al entregar sí crea su venta: ese ya está arriba.)
    if (!soloMaquina) {
        let reparto = [];
        try {
            reparto = (await turso.execute({
                sql: `SELECT delivered_at, collected_amount, collected_method FROM deliveries
                      WHERE company_id = ? AND status = 'delivered' AND sale_id IS NULL AND collected_amount > 0
                        AND collected_method IN ('Tarjeta', 'Transferencia') AND delivered_at >= ? AND delivered_at < ?`,
                args: [companyId, diaUTC(mes.desde - DIA), diaUTC(mes.hasta + DIA)],
            })).rows;
        } catch {
            reparto = [];   // empresa sin la tabla de envíos
        }
        for (const d of reparto) {
            anotarAviso(d.collected_method === 'Tarjeta' ? avisos.sinDatafono : avisos.sinCuenta, msDe(d.delivered_at), Number(d.collected_amount) || 0);
        }
    }
    for (const c of cajas?.rows || []) {
        const usuario = String(c.usuario || '');
        const abre = msDe(c.opening_time);
        const cierra = msDe(c.closing_time);
        const cerrada = c.status === 'closed' && Number.isFinite(cierra);
        if (c.status === 'open') avisos.cajasAbiertas.push({ usuario, apertura: plata(c.opening_amount), desde: Number.isFinite(abre) ? new Date(abre).toISOString() : null });
        if (busca.efectivo === null) continue;
        if (Number.isFinite(abre) && enRango(abre) && Number(c.opening_amount) > 0) {
            eventos.push({ cuenta: busca.efectivo, t: abre, monto: -Number(c.opening_amount), tipo: 'apertura', usuario, caja: Number(c.id) });
        }
        if (cerrada && enRango(cierra)) {
            const contado = c.final_amount === null || c.final_amount === undefined ? null : Number(c.final_amount);
            if (contado === null && enMes(cierra)) avisos.cierresSinMonto += 1;
            if (contado) eventos.push({ cuenta: busca.efectivo, t: cierra, monto: contado, tipo: 'cierre', usuario, caja: Number(c.id) });
            const dif = Number(c.difference) || 0;
            if (enMes(cierra) && Math.abs(dif) >= 1) avisos.diferencias.push({ usuario, t: new Date(cierra).toISOString(), diferencia: plata(dif), caja: Number(c.id) });
        }
    }
    const lista = (mapa) => {
        const dias = [...mapa.values()].sort((a, b) => a.dia.localeCompare(b.dia)).map((d) => ({ ...d, total: plata(d.total) }));
        return { total: plata(dias.reduce((s, d) => s + d.total, 0)), cantidad: dias.reduce((s, d) => s + d.cantidad, 0), dias };
    };
    avisos.diferencias.sort((a, b) => a.t.localeCompare(b.t));
    return {
        eventos,
        avisos: { ...avisos, sinCuenta: lista(avisos.sinCuenta), sinDatafono: lista(avisos.sinDatafono) },
    };
}

// ── Lo que se anota a mano: ingresos, retiros, traspasos, pagos ──────────

const SUBTIPOS_TEXTO = {
    capital: 'Capital ingresado', loan: 'Préstamo recibido', other: 'Ingreso', owner: 'Retiro del dueño',
    loan_payment: 'Pago de préstamo', transfer: 'Traspaso', settle: 'Depósito del datáfono',
    // Fase 2 (saleDeFondos.js y la caja): pagos y movimientos que nacen en otra pantalla.
    purchase: 'Pago a proveedor', advance: 'Adelanto de sueldo', from_register: 'Desde la caja', to_register: 'A la caja',
};

function eventosAMano(base) {
    const tz = base.tz;
    const eventos = [];
    for (const m of base.movs) {
        const t = momentoDeFecha(m.movement_date, m.created_at, tz);
        if (!Number.isFinite(t)) continue;
        const monto = Number(m.amount) || 0;
        const entra = m.kind === 'deposit';
        eventos.push({
            cuenta: Number(m.fund_id), t, monto: entra ? monto : -monto, tipo: 'movimiento',
            subtipo: m.subtype || null, texto: String(m.description || '').trim(),
            mov: Number(m.id), grupo: m.group_id || null, fecha: String(m.movement_date || '').slice(0, 10),
            detalle: m.subtype === 'settle' ? leerJSON(m.detail) : null,
        });
    }
    for (const g of base.gastos) {
        const fecha = g.paid_at || g.expense_date;
        const t = momentoDeFecha(fecha, g.updated_at || g.created_at, tz);
        if (!Number.isFinite(t)) continue;
        eventos.push({
            cuenta: Number(g.fund_id), t, monto: -(Number(g.amount) || 0), tipo: 'gasto',
            texto: [g.description, g.supplier].filter(Boolean).join(' · ') || 'Pago', gasto: Number(g.id),
            fecha: String(fecha || '').slice(0, 10),
        });
    }
    return eventos;
}

// ── El recorrido de una cuenta ───────────────────────────────────────────

function recorrer(cuenta, eventos, conteos, desde, hasta) {
    const items = [
        ...eventos.map((e) => ({ ...e, _c: 0 })),
        ...conteos.map((c) => ({ ...c, _c: 1 })),
    ].filter((x) => x.t < hasta).sort((a, b) => a.t - b.t || a._c - b._c);

    // Un fondo a mano trae su historia; una cuenta automática empieza en su
    // primera cuadratura.
    let empezada = cuenta.kind === 'manual';
    let saldo = 0;
    let inicio = null;
    let marcado = false;
    let entro = 0;
    let salio = 0;
    let descuadre = 0;
    const detalle = [];
    const marcar = () => { if (!marcado) { inicio = empezada ? saldo : null; marcado = true; } };

    for (const x of items) {
        if (x.t >= desde) marcar();
        if (x._c) {
            if (!empezada) {
                empezada = true;
                saldo = x.contado;
                if (x.t >= desde) {
                    inicio = saldo;
                    detalle.push({ tipo: 'inicio', t: x.t, monto: x.contado, lote: x.lote || null, sinCuadrar: Boolean(x.pseudo) });
                }
                continue;
            }
            const dif = x.contado - saldo;
            if (x.t >= desde) {
                descuadre += dif;
                detalle.push({ tipo: 'cuadratura', t: x.t, contado: x.contado, sistema: plata(saldo), monto: plata(dif), lote: x.lote || null });
            }
            saldo = x.contado;
            continue;
        }
        if (!empezada) continue;
        saldo += x.monto;
        if (x.t >= desde) {
            if (x.monto >= 0) entro += x.monto; else salio -= x.monto;
            detalle.push(x);
        }
    }
    marcar();
    return {
        empezada,
        inicio: inicio === null ? null : plata(inicio),
        entro: plata(entro), salio: plata(salio), descuadre: plata(descuadre),
        quedo: empezada ? plata(saldo) : null,
        detalle,
    };
}

// Las ventas con tarjeta y las transferencias se agrupan por día: en el detalle
// de una cuenta, «Ventas con tarjeta · 3 dic (14)» en vez de catorce filas.
function agrupar(detalle, tz) {
    const salida = [];
    const grupos = new Map();
    for (const x of detalle) {
        if (x.tipo !== 'tarjeta' && x.tipo !== 'transferencia') { salida.push(x); continue; }
        const dia = diaLocal(x.t, tz);
        const clave = `${x.tipo}:${dia}`;
        let g = grupos.get(clave);
        if (!g) {
            g = { tipo: x.tipo, t: x.t, dia, monto: 0, cantidad: 0 };
            grupos.set(clave, g);
            salida.push(g);
        }
        g.monto += x.monto;
        g.cantidad += 1;
    }
    return salida.map((x) => {
        const limpio = {
            tipo: x.tipo, t: new Date(x.t).toISOString(), monto: plata(x.monto),
            ...(x.dia ? { dia: x.dia } : {}),
            ...(x.cantidad ? { cantidad: x.cantidad } : {}),
            ...(x.texto ? { texto: x.texto } : {}),
            ...(x.subtipo ? { subtipo: x.subtipo } : {}),
            ...(x.usuario ? { usuario: x.usuario } : {}),
            ...(x.mov ? { mov: x.mov } : {}),
            ...(x.grupo ? { grupo: x.grupo } : {}),
            ...(x.gasto ? { gasto: x.gasto } : {}),
            ...(x.fecha ? { fecha: x.fecha } : {}),
            ...(x.lote ? { lote: x.lote } : {}),
            ...(x.contado !== undefined ? { contado: plata(x.contado), sistema: x.sistema } : {}),
            ...(x.sinCuadrar ? { sinCuadrar: true } : {}),
        };
        return limpio;
    }).sort((a, b) => b.t.localeCompare(a.t));
}

const ORDEN = { cash: 0, bank: 1, manual: 2, terminal: 3 };

function calcular(base, eventos, desde, hasta) {
    const porCuenta = new Map(base.cuentas.map((c) => [c.id, []]));
    for (const e of eventos) porCuenta.get(e.cuenta)?.push(e);
    return base.cuentas.map((c) => {
        const conteos = conteosDe(base, c);
        const r = recorrer(c, porCuenta.get(c.id) || [], conteos, desde, hasta);
        const reales = base.conteos.filter((x) => x.fondo === c.id && x.t < hasta);
        return {
            cuenta: c, ...r,
            sinCuadrar: c.kind !== 'manual' && !base.conteos.some((x) => x.fondo === c.id),
            ultimaCuadratura: reales.length ? new Date(reales[reales.length - 1].t).toISOString() : null,
        };
    }).sort((a, b) => ORDEN[a.cuenta.kind] - ORDEN[b.cuenta.kind] || a.cuenta.nombre.localeCompare(b.cuenta.nombre));
}

const sumar = (filas, k) => plata(filas.reduce((s, f) => s + (Number(f[k]) || 0), 0));
const totalesDe = (filas) => ({
    inicio: sumar(filas, 'inicio'), entro: sumar(filas, 'entro'), salio: sumar(filas, 'salio'),
    descuadre: sumar(filas, 'descuadre'), quedo: sumar(filas, 'quedo'),
});

async function cargar(turso, companyId, base, desde, hasta, mes) {
    const leer = leerDesde(base, desde);
    const manuales = eventosAMano(base);
    if (!(leer < hasta)) {
        return { eventos: manuales, avisos: { sinCuenta: { total: 0, cantidad: 0, dias: [] }, sinDatafono: { total: 0, cantidad: 0, dias: [] }, cajasAbiertas: [], cierresSinMonto: 0, diferencias: [] }, leidoDesde: null };
    }
    const r = await eventosDeVentas(turso, companyId, base, leer, hasta, mes);
    return { eventos: [...manuales, ...r.eventos], avisos: r.avisos, leidoDesde: leer };
}

// ── Lo que se pide desde afuera ──────────────────────────────────────────

/**
 * El mes de Fondos: por cuenta, Inicio / Entró / Salió / Descuadre / Quedó y su
 * detalle; los totales (disponible, por cobrar) y los avisos.
 *   mes: 'YYYY-MM' en la hora de la empresa.
 */
export async function estadoDeFondos(turso, companyId, { mes, uid = null } = {}) {
    let base = await leerBase(turso, companyId);
    const control = inicioDelControl(base);
    // Llegó un banco o un datáfono nuevo después de empezar: su cuenta parte en cero.
    if (control !== null && await asegurarCuentas(turso, companyId, base, { momento: control, uid })) {
        base = await leerBase(turso, companyId);
    }
    const tz = base.tz;
    if (!/^\d{4}-\d{2}$/.test(String(mes || ''))) mes = diaLocal(Date.now(), tz).slice(0, 7);
    const { desde, hasta } = limitesDelMes(mes, tz);
    const { eventos, avisos, leidoDesde } = await cargar(turso, companyId, base, desde, hasta, { desde, hasta });
    const filas = calcular(base, eventos, desde, hasta)
        // Se muestra lo que existía en el mes; un fondo a mano archivado y en cero, no.
        .filter((f) => f.quedo !== null && (f.cuenta.activa || Math.abs(f.quedo) >= 1 || f.entro || f.salio));
    const cuentas = filas.map((f) => ({
        id: f.cuenta.id, nombre: f.cuenta.nombre, kind: f.cuenta.kind, activa: f.cuenta.activa,
        origenActivo: f.cuenta.origenActivo, sinCuadrar: f.sinCuadrar, ultimaCuadratura: f.ultimaCuadratura,
        inicio: f.inicio ?? 0, entro: f.entro, salio: f.salio, descuadre: f.descuadre, quedo: f.quedo,
        detalle: agrupar(f.detalle, tz),
    }));
    const disponible = cuentas.filter((c) => c.kind !== 'terminal');
    const porCobrar = cuentas.filter((c) => c.kind === 'terminal');
    const lotes = new Map();
    for (const c of base.conteos) {
        const l = lotes.get(c.lote) || { lote: c.lote, t: c.t, cuentas: 0 };
        l.cuentas += 1;
        lotes.set(c.lote, l);
    }
    return {
        success: true,
        iniciado: control !== null,
        tz, mes,
        desde: new Date(desde).toISOString(),
        hasta: new Date(hasta).toISOString(),
        leidoDesde: leidoDesde === null ? null : new Date(leidoDesde).toISOString(),
        cuentas,
        totales: { disponible: totalesDe(disponible), porCobrar: totalesDe(porCobrar), total: totalesDe(cuentas) },
        avisos,
        cuadraturas: [...lotes.values()].sort((a, b) => b.t - a.t).slice(0, 10)
            .map((l) => ({ lote: l.lote, t: new Date(l.t).toISOString(), cuentas: l.cuentas })),
    };
}

/**
 * Lo que dice el sistema en un momento: para «Cuadrar fondos». Trae también las
 * cuentas que se van a crear al guardar (efectivo, bancos y datáfonos activos),
 * sin saldo.
 */
export async function saldosAl(turso, companyId, instante, base = null) {
    base = base || await leerBase(turso, companyId);
    const { eventos } = await cargar(turso, companyId, base, instante, instante + 1, { desde: instante, hasta: instante + 1 });
    const filas = calcular(base, eventos, instante, instante + 1);
    const lineas = filas
        .filter((f) => f.cuenta.activa && (f.cuenta.kind === 'manual' || f.cuenta.origenActivo || Math.abs(f.quedo || 0) >= 1))
        .map((f) => ({
            fund_id: f.cuenta.id, kind: f.cuenta.kind, nombre: f.cuenta.nombre,
            sistema: f.quedo, sinCuadrar: f.sinCuadrar, ultimaCuadratura: f.ultimaCuadratura,
        }));
    if (!cuentaDe(base, 'cash')) lineas.unshift({ fund_id: null, kind: 'cash', source_id: 0, nombre: 'Efectivo', sistema: null });
    for (const b of base.bancos) if (b.activo && !cuentaDe(base, 'bank', b.id)) lineas.push({ fund_id: null, kind: 'bank', source_id: b.id, nombre: base.nombreBanco(b), sistema: null });
    for (const m of base.maquinas) if (m.activo && !cuentaDe(base, 'terminal', m.id)) lineas.push({ fund_id: null, kind: 'terminal', source_id: m.id, nombre: `Datáfono ${m.nombre}`, sistema: null });
    lineas.sort((a, b) => ORDEN[a.kind] - ORDEN[b.kind]);
    return { base, lineas };
}

/**
 * Lo que tiene cada cuenta en este momento, por id (null: una cuenta automática
 * que todavía no se cuadra, así que no se sabe). Para «Sale de» (Kevin,
 * 7-dic-2026): no se paga con una cuenta que no tiene la plata. A diferencia de
 * saldosAl, trae todas las cuentas, también las que están en cero.
 */
export async function saldosAhora(turso, companyId, ahora = Date.now(), base = null) {
    base = base || await leerBase(turso, companyId);
    const { eventos } = await cargar(turso, companyId, base, ahora, ahora + 1, { desde: ahora, hasta: ahora + 1 });
    return new Map(calcular(base, eventos, ahora, ahora + 1).map((f) => [Number(f.cuenta.id), f.quedo]));
}

/** Lo que tiene una cuenta ahora; null si no se sabe (sin cuadrar o sin la migración 0045). */
export async function saldoDeCuenta(turso, companyId, fondoId) {
    try {
        const s = (await saldosAhora(turso, companyId)).get(Number(fondoId));
        return s === undefined || s === null ? null : s;
    } catch (e) {
        if (e instanceof SinFondosV2) return null;
        throw e;
    }
}

/** El nombre de una cuenta (alias f de finance_funds), como lo ve quien paga. */
export const NOMBRE_CUENTA_SQL = `CASE f.kind
    WHEN 'cash' THEN 'Efectivo de fondos'
    WHEN 'bank' THEN COALESCE((SELECT b.owner_name || ' · ' || b.bank_name FROM bank_accounts b
                               WHERE b.id = f.source_id AND b.company_id = f.company_id), f.name)
    ELSE f.name END`;

const pesos = (n) => `$${(Number(n) || 0).toLocaleString('es-CL', { maximumFractionDigits: 2 })}`;

/**
 * null si alcanza; si no, el texto para quien paga. No dice cuánto tiene la
 * cuenta: quien paga puede ser una cajera que no ve los saldos.
 */
export function faltaSaldo(nombre, tiene, monto) {
    if (tiene === null || tiene === undefined) return null;
    if (plata(tiene) >= plata(monto)) return null;
    return `${nombre} no tiene saldo suficiente para pagar ${pesos(monto)}. Elige otra cuenta.`;
}

/** Las cajas abiertas en un momento: su sencillo ya salió del efectivo. */
export async function cajasAbiertasAl(turso, companyId, instante) {
    const iso = new Date(instante).toISOString();
    const r = await turso.execute({
        sql: `SELECT cr.opening_amount, cr.opening_time, COALESCE(u.name, u.username, 'Sin nombre') AS usuario
              FROM cash_registers cr LEFT JOIN users u ON u.id = cr.user_id
              WHERE cr.company_id = ? AND cr.opening_time <= ?
                AND (cr.status = 'open' OR cr.closing_time > ?)`,
        args: [companyId, iso, iso],
    });
    return r.rows.map((c) => ({ usuario: c.usuario, apertura: plata(c.opening_amount), desde: c.opening_time }));
}

/**
 * Lo que un datáfono todavía no deposita, por día de venta, para «Llegó plata
 * del datáfono». Desde su última cuadratura: lo que había al cuadrar es una
 * línea aparte («Saldo al cuadrar»). Cada depósito anota qué días cubrió y cuánto
 * de cada uno, así que un día se puede pagar en dos depósitos (débito y crédito).
 */
export async function pendientesDelDatafono(turso, companyId, fondoId, ahora = Date.now(), base = null) {
    base = base || await leerBase(turso, companyId);
    const cuenta = base.cuentaPorId.get(Number(fondoId));
    if (!cuenta || cuenta.kind !== 'terminal') return { error: 'Datáfono no encontrado' };
    const conteos = conteosDe(base, cuenta);
    const punto = puntoDePartida(conteos.filter((c) => c.t <= ahora), ahora);
    if (!punto) return { error: 'Este datáfono todavía no se cuadra. Cuádralo primero.' };
    const { eventos } = await eventosDeVentas(turso, companyId, base, punto.t, ahora + HORA, { desde: punto.t, hasta: ahora + HORA }, { soloMaquina: cuenta.id });
    const tz = base.tz;
    const dias = new Map();
    for (const e of eventos) {
        const dia = diaLocal(e.t, tz);
        const d = dias.get(dia) || { clave: dia, monto: 0, cantidad: 0 };
        d.monto += e.monto; d.cantidad += 1;
        dias.set(dia, d);
    }
    let inicial = punto.contado;
    for (const m of base.movs) {
        if (Number(m.fund_id) !== cuenta.id || m.subtype !== 'settle') continue;
        const det = leerJSON(m.detail);
        if (punto.id && Number(det.conteo) === punto.id) inicial -= Number(det.inicial) || 0;
        const t = momentoDeFecha(m.movement_date, m.created_at, tz);
        if (!(t > punto.t)) continue;
        for (const [dia, monto] of Object.entries(det.dias || {})) {
            const d = dias.get(dia);
            if (d) d.monto -= Number(monto) || 0;
        }
    }
    const items = [];
    if (inicial >= 1) items.push({ clave: 'inicial', monto: plata(inicial), cantidad: 0, desde: new Date(punto.t).toISOString() });
    for (const d of [...dias.values()].sort((a, b) => a.clave.localeCompare(b.clave))) {
        if (d.monto >= 1) items.push({ clave: d.clave, monto: plata(d.monto), cantidad: d.cantidad });
    }
    const m = cuenta.maquina;
    return {
        cuenta: { id: cuenta.id, nombre: cuenta.nombre },
        conteo: punto.id,
        comision: m ? { porcentaje: m.comision, fijo: m.fijo, conIva: m.conIva } : null,
        pendientes: items,
        base,
    };
}

/** Saldos de hoy por cuenta (para VECI: «¿cuánta plata tengo y dónde?»). */
export async function saldosDeHoy(turso, companyId) {
    const r = await estadoDeFondos(turso, companyId, { mes: null });
    return {
        iniciado: r.iniciado,
        cuentas: r.cuentas.map((c) => ({ cuenta: c.nombre, tipo: c.kind, saldo: c.quedo, porCobrar: c.kind === 'terminal', sinCuadrar: c.sinCuadrar })),
        disponible: r.totales.disponible.quedo,
        porCobrar: r.totales.porCobrar.quedo,
        total: r.totales.total.quedo,
    };
}

export { leerBase, inicioDelControl, cuentaDe, SUBTIPOS_TEXTO };
