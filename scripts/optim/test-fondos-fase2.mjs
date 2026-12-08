// Fondos, Fase 2 (Kevin, 7-dic-2026): «voy a pagar una factura vencida con plata
// de fondos: ¿cómo hago que se descuente?» y «revisa bien dónde se necesita para
// que cada movimiento del negocio cuadre».
//
// - Factura de proveedor (pago parcial y total), compra al contado y abono inicial
//   de una compra a crédito: «Sale de» una cuenta de Fondos, de mi caja, o fuera.
// - El abono inicial ya cuenta como pagado en la factura.
// - Adelanto de sueldo desde una cuenta; borrarlo lo saca de Fondos.
// - Retiro de caja a una cuenta (lo guardo, lo deposito) e ingreso desde una.
// - Abono de cliente por transferencia o tarjeta: a qué cuenta o datáfono llegó.
// - Lo cobrado por el repartidor con tarjeta o transferencia aparece en «Para revisar».
// - No se paga con más de lo que hay: ni desde una cuenta, ni desde la caja, ni un
//   gasto (Kevin: «si una cuenta no tiene fondos suficientes no debería dejar»).
//
// Contra una base local con todas las migraciones. No toca ninguna base real.
//
//   node scripts/optim/test-fondos-fase2.mjs

import { createClient } from '@libsql/client';
import { readFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { financeActions as F } from '../../api/_lib/financeActions.js';
import { purchaseActions as P } from '../../api/_lib/purchaseActions.js';
import { personalActions as PE } from '../../api/_lib/personalActions.js';
import { registerActions as R } from '../../api/_lib/registerActions.js';
import { clientRegisterPayment } from '../../api/data/actions.js';
import { instanteLocal, diaLocal } from '../../api/_lib/fondosCuentas.js';

let fallas = 0;
const check = (l, ok, extra = '') => {
    console.log(`${ok ? '  OK  ' : ' FALLA'} ${l}${!ok && extra !== '' ? ' -> ' + extra : ''}`);
    if (!ok) fallas++;
};

const dir = mkdtempSync(join(tmpdir(), 'fondos2-'));
const db = createClient({ url: `file:${join(dir, 't.db').split(String.fromCharCode(92)).join('/')}` });
const TZ = 'America/Santiago';
const S = { uid: 1, username: 'kevin', role: 'super_admin' };
const hoy = diaLocal(Date.now(), TZ);
const mes = hoy.slice(0, 7);
const q = (sql, args = []) => db.execute({ sql, args });
const fila = async (sql, args = []) => (await q(sql, args)).rows[0];

try {
    for (const f of readdirSync('migrations').filter((x) => /^\d{4}_.*\.sql$/.test(x)).sort()) {
        const sql = readFileSync(join('migrations', f), 'utf8').replace(/--[^\n]*/g, '');
        for (const s of sql.split(/;\s*(?:\n|$)/).map((x) => x.trim()).filter(Boolean)) {
            try { await db.execute(s); } catch (e) { if (!/duplicate column|already exists/i.test(e.message)) throw e; }
        }
    }
    await db.executeMultiple(`
        INSERT INTO companies (id, name, timezone) VALUES ('acme', 'Acme', 'America/Santiago'), ('otra', 'Otra', 'America/Santiago');
        INSERT INTO users (id, username, password, name, role) VALUES (1, 'kevin', 'x', 'Kevin', 'owner'), (2, 'ana', 'x', 'Ana Pérez', 'user');
        INSERT INTO bank_accounts (id, company_id, bank_name, account_number, account_type, owner_name, is_active, created_at) VALUES
            (1, 'acme', 'BancoEstado', '12345678', 'Cuenta RUT', 'Kevin', 1, '2026-01-01T00:00:00Z'),
            (2, 'acme', 'Santander', '99887766', 'Corriente', 'Hilda', 1, '2026-01-01T00:00:00Z'),
            (9, 'otra', 'BancoEstado', '1', 'Cuenta RUT', 'Kevin', 1, '2026-01-01T00:00:00Z');
        INSERT INTO payment_terminals (id, company_id, name, is_active, created_at) VALUES
            (1, 'acme', 'TU', 1, '2026-01-01T00:00:00Z'), (9, 'otra', 'TU', 1, '2026-01-01T00:00:00Z');
        INSERT INTO suppliers (id, company_id, name) VALUES (1, 'acme', 'Ñuble');
        INSERT INTO products (id, company_id, name, sku, price, cost, stock, tax_rate, unit, category)
            VALUES (100, 'acme', 'Aceite 1L', 'ACE-1L', 2000, 1200, 5, 19, 'Und', 'Abarrotes');
    `);

    // ── Antes de usar Fondos: no se muestra «Sale de» ──
    let o = await F.fundsOptions(db, 'acme', S, {});
    check('sin fondos: nada que elegir (no se muestra)', o.success && o.cuentas.length === 0 && o.iniciado === false, JSON.stringify(o));

    // ── Cuadrar el 1 del mes a las 00:30 ──
    const inicio = new Date(instanteLocal(`${mes}-01`, TZ, 0, 30)).toISOString();
    const at = await F.fundsAt(db, 'acme', S, { at: inicio });
    const nueva = (kind, src) => at.lineas.find((l) => l.kind === kind && (kind === 'cash' || l.source_id === src));
    let r = await F.fundCount(db, 'acme', S, { at: inicio, lines: [
        { ...nueva('cash'), counted: 500000 },
        { ...nueva('bank', 1), counted: 300000 },
        { ...nueva('bank', 2), counted: 0 },
        { ...nueva('terminal', 1), counted: 0 },
    ] });
    check('primera cuadratura', r.success, JSON.stringify(r));
    const id = async (kind, src) => (await fila('SELECT id FROM finance_funds WHERE company_id = ? AND kind = ? AND source_id = ?', ['acme', kind, src]))?.id;
    const EF = Number(await id('cash', 0)); const KEV = Number(await id('bank', 1)); const HIL = Number(await id('bank', 2)); const TU = Number(await id('terminal', 1));

    o = await F.fundsOptions(db, 'acme', S, {});
    check('ya cuadró: elegir es obligatorio', o.iniciado === true);
    check('se puede elegir el efectivo y las dos cuentas, no el datáfono', o.cuentas.length === 3 && !o.cuentas.some((c) => c.kind === 'terminal')
        && o.cuentas[0].kind === 'cash', JSON.stringify(o.cuentas));
    check('sin caja abierta: no ofrece «de mi caja»', o.cajaAbierta === false);
    const saldoDe = (op, fid) => op.cuentas.find((c) => Number(c.id) === fid)?.saldo;
    check('cada cuenta trae su saldo: efectivo 500.000, Kevin 300.000, Hilda 0', saldoDe(o, EF) === 500000 && saldoDe(o, KEV) === 300000 && saldoDe(o, HIL) === 0, JSON.stringify(o.cuentas));
    const oAna = await F.fundsOptions(db, 'acme', { uid: 2, role: 'user' }, {});
    check('la cajera también ve las cuentas (solo nombres, sin saldos)', oAna.success && oAna.cuentas.length === 3 && oAna.cuentas.every((c) => c.saldo === null) && !('balance' in oAna.cuentas[0]), JSON.stringify(oAna.cuentas[0]));

    // ── Un banco agregado después de cuadrar se puede elegir ya ──
    await q("INSERT INTO bank_accounts (id, company_id, bank_name, account_number, account_type, owner_name, is_active, created_at) VALUES (3, 'acme', 'BCI', '555', 'Vista', 'Kevin', 1, ?)", [new Date().toISOString()]);
    o = await F.fundsOptions(db, 'acme', S, {});
    check('banco nuevo: aparece en «Sale de» sin abrir la pestaña Fondos', o.cuentas.some((c) => c.nombre === 'Kevin · BCI'), JSON.stringify(o.cuentas));
    await q('UPDATE bank_accounts SET is_active = 0 WHERE id = 3');
    await q("UPDATE finance_funds SET active = 0 WHERE company_id = 'acme' AND kind = 'bank' AND source_id = 3");

    const compra = (extra = {}) => ({
        supplierId: 1, supplierName: 'Ñuble', invoiceNumber: 'F-100', date: hoy, total: 119000, paymentMethod: 'Efectivo',
        items: [{ id: 100, name: 'Aceite 1L', sku: 'ACE-1L', quantity: 10, cost: 10000, price: 15000, tax: 19, total: 100000 }],
        ...extra,
    });

    // ── Compra a crédito con abono inicial desde el efectivo ──
    r = await P.purchaseCreate(db, 'acme', S, { purchase: compra({ isCredit: true, creditDays: 30, deposit: 19000, saleDe: { fondo: EF } }) });
    check('compra a crédito guardada', r.success, r.error);
    const credito = Number(r.purchaseId);
    let c = await fila('SELECT amount_paid, status FROM purchases WHERE id = ?', [credito]);
    check('el abono inicial ya cuenta como pagado en la factura (19.000)', Number(c.amount_paid) === 19000, JSON.stringify(c));
    let m = await fila("SELECT fund_id, kind, subtype, amount, description FROM finance_fund_movements WHERE subtype = 'purchase' AND json_extract(detail, '$.compra') = ?", [credito]);
    check('…y sale del efectivo de fondos', m && Number(m.fund_id) === EF && m.kind === 'withdrawal' && Number(m.amount) === 19000, JSON.stringify(m));
    check('…con un texto que se entiende', m?.description === 'Abono inicial factura #F-100 · Ñuble', m?.description);

    // ── Compra al contado desde la cuenta de Kevin, y otra fuera de los fondos ──
    r = await P.purchaseCreate(db, 'acme', S, { purchase: compra({ invoiceNumber: 'F-101', total: 50000, saleDe: { fondo: KEV } }) });
    const contado = Number(r.purchaseId);
    m = await fila("SELECT fund_id, amount, description FROM finance_fund_movements WHERE json_extract(detail, '$.compra') = ?", [contado]);
    check('al contado: sale el total de la cuenta elegida', m && Number(m.fund_id) === KEV && Number(m.amount) === 50000 && m.description === 'Compra factura #F-101 · Ñuble', JSON.stringify(m));
    r = await P.purchaseCreate(db, 'acme', S, { purchase: compra({ invoiceNumber: 'F-102', total: 7000, saleDe: 'fuera' }) });
    check('fuera de los fondos: no se descuenta nada', r.success && !(await fila("SELECT 1 FROM finance_fund_movements WHERE json_extract(detail, '$.compra') = ?", [Number(r.purchaseId)])));
    r = await P.purchaseCreate(db, 'acme', S, { purchase: compra({ invoiceNumber: 'F-103', total: 7000 }) });
    check('sin elegir (la IA, una pantalla vieja): como antes, no se descuenta', r.success && !(await fila("SELECT 1 FROM finance_fund_movements WHERE json_extract(detail, '$.compra') = ?", [Number(r.purchaseId)])));

    // ── Un datáfono o una cuenta de otra empresa no sirven ──
    const nCompras = Number((await fila("SELECT COUNT(*) n FROM purchases WHERE company_id = 'acme'")).n);
    r = await P.purchaseCreate(db, 'acme', S, { purchase: compra({ invoiceNumber: 'F-104', saleDe: { fondo: TU } }) });
    check('de un datáfono no sale plata: no guarda la compra', !r.success && /datáfono/.test(r.error), r.error);
    await q("INSERT INTO finance_funds (company_id, name, active, kind, created_at, updated_at) VALUES ('otra', 'Caja de otra', 1, 'manual', ?, ?)", [new Date().toISOString(), new Date().toISOString()]);
    const otraCuenta = Number((await fila("SELECT id FROM finance_funds WHERE company_id = 'otra' LIMIT 1")).id);
    r = await P.purchaseCreate(db, 'acme', S, { purchase: compra({ invoiceNumber: 'F-105', saleDe: { fondo: otraCuenta } }) });
    check('una cuenta que no es de la empresa: tampoco', !r.success);
    r = await P.purchaseCreate(db, 'acme', S, { purchase: compra({ invoiceNumber: 'F-106', saleDe: 'caja' }) });
    check('«de mi caja» sin caja abierta: lo dice y no guarda', !r.success && /caja abierta/.test(r.error), r.error);
    r = await P.purchaseCreate(db, 'acme', S, { purchase: compra({ invoiceNumber: 'F-108', total: 50000, saleDe: { fondo: HIL } }) });
    check('al contado desde Hilda (tiene 0): no alcanza, no guarda la compra', !r.success && /Hilda · Santander no tiene saldo suficiente para pagar \$50\.000/.test(r.error), r.error);
    r = await P.purchaseCreate(db, 'acme', S, { purchase: compra({ invoiceNumber: 'F-109', isCredit: true, deposit: 1000, saleDe: { fondo: HIL } }) });
    check('el abono inicial también se revisa', !r.success && /no tiene saldo suficiente/.test(r.error), r.error);
    check('…ninguna de esas compras quedó a medias', Number((await fila("SELECT COUNT(*) n FROM purchases WHERE company_id = 'acme'")).n) === nCompras);

    // ── Pagar la factura vencida: un abono desde Kevin y el resto desde el efectivo ──
    r = await P.invoicePayPartial(db, 'acme', S, { id: credito, newPaid: 49000, isPaidFull: false, paymentDate: hoy, amount: 30000, saleDe: { fondo: KEV } });
    check('abono a la factura desde la cuenta de Kevin', r.success, r.error);
    m = await fila("SELECT fund_id, amount, description FROM finance_fund_movements WHERE json_extract(detail, '$.compra') = ? AND fund_id = ?", [credito, KEV]);
    check('…sale 30.000 de esa cuenta, «Pago factura #F-100 · Ñuble»', m && Number(m.amount) === 30000 && m.description === 'Pago factura #F-100 · Ñuble', JSON.stringify(m));
    r = await P.invoicePayFull(db, 'acme', S, { ids: [credito], paymentDate: hoy, saleDe: { fondo: EF } });
    check('pagar el resto', r.success, r.error);
    m = (await q("SELECT amount FROM finance_fund_movements WHERE json_extract(detail, '$.compra') = ? AND fund_id = ? ORDER BY id", [credito, EF])).rows;
    check('…sale lo que faltaba (119.000 − 49.000 = 70.000) del efectivo', m.length === 2 && Number(m[1].amount) === 70000, JSON.stringify(m));
    c = await fila('SELECT amount_paid, status FROM purchases WHERE id = ?', [credito]);
    check('…y la factura queda pagada', c.status === 'paid' && Number(c.amount_paid) === 119000, JSON.stringify(c));
    r = await P.invoicePayFull(db, 'acme', S, { ids: [credito], paymentDate: hoy, saleDe: { fondo: EF } });
    check('volver a pagarla no saca plata otra vez', (await q("SELECT 1 FROM finance_fund_movements WHERE json_extract(detail, '$.compra') = ?", [credito])).rows.length === 3);
    // Pantalla anterior (sin amount): se deduce de newPaid.
    r = await P.purchaseCreate(db, 'acme', S, { purchase: compra({ invoiceNumber: 'F-107', isCredit: true, deposit: 0 }) });
    const otraFactura = Number(r.purchaseId);
    r = await P.invoicePayPartial(db, 'acme', S, { id: otraFactura, newPaid: 9000, isPaidFull: false, paymentDate: hoy, amount: 9000, saleDe: { fondo: HIL } });
    check('abonar desde Hilda (tiene 0): no alcanza y la factura no cambia', !r.success && /no tiene saldo suficiente/.test(r.error)
        && Number((await fila('SELECT amount_paid FROM purchases WHERE id = ?', [otraFactura])).amount_paid) === 0
        && !(await fila("SELECT 1 FROM finance_fund_movements WHERE json_extract(detail, '$.compra') = ?", [otraFactura])), r.error);
    r = await P.invoicePayFull(db, 'acme', S, { ids: [otraFactura], paymentDate: hoy, saleDe: { fondo: HIL } });
    check('pagarla entera desde Hilda: tampoco', !r.success && (await fila('SELECT status FROM purchases WHERE id = ?', [otraFactura])).status !== 'paid', r.error);
    r = await P.invoicePayPartial(db, 'acme', S, { id: otraFactura, newPaid: 9000, isPaidFull: false, paymentDate: hoy, saleDe: { fondo: KEV } });
    m = await fila("SELECT amount FROM finance_fund_movements WHERE json_extract(detail, '$.compra') = ?", [otraFactura]);
    check('sin «amount» (pantalla vieja): sale lo que subió lo pagado (9.000)', Number(m?.amount) === 9000, JSON.stringify(m));
    r = await P.invoicePayPartial(db, 'acme', S, { id: otraFactura, newPaid: 10000, isPaidFull: false, paymentDate: hoy, amount: 1000, saleDe: 'caja' });
    check('pagar «de mi caja» sin caja abierta: no registra el pago', !r.success && Number((await fila('SELECT amount_paid FROM purchases WHERE id = ?', [otraFactura])).amount_paid) === 9000);

    // ── Con caja abierta: el pago queda como retiro de la caja ──
    await q("INSERT INTO cash_registers (id, user_id, opening_amount, opening_time, status, company_id) VALUES (50, 1, 20000, ?, 'open', 'acme')", [new Date(Date.now() - 60000).toISOString()]);
    o = await F.fundsOptions(db, 'acme', S, {});
    check('con caja abierta: ofrece «de mi caja»', o.cajaAbierta === true);
    r = await P.invoicePayPartial(db, 'acme', S, { id: otraFactura, newPaid: 14000, isPaidFull: false, paymentDate: hoy, amount: 5000, saleDe: 'caja' });
    const mc = await fila("SELECT register_id, type, amount, reason FROM cash_movements WHERE company_id = 'acme' ORDER BY id DESC LIMIT 1");
    check('«de mi caja»: retiro de 5.000 en la caja abierta', r.success && Number(mc.register_id) === 50 && mc.type === 'OUT' && Number(mc.amount) === 5000, JSON.stringify(mc));
    check('…con el motivo de la factura', mc.reason === 'Pago factura #F-107 · Ñuble', mc.reason);
    check('…y no toca las cuentas (el efectivo entra a Fondos al cerrar la caja)', (await q("SELECT 1 FROM finance_fund_movements WHERE json_extract(detail, '$.compra') = ?", [otraFactura])).rows.length === 1);
    o = await F.fundsOptions(db, 'acme', S, {});
    check('la caja tiene 20.000 − 5.000 = 15.000 (y lo dice)', o.cajaSaldo === 15000, JSON.stringify(o.cajaSaldo));
    r = await P.invoicePayPartial(db, 'acme', S, { id: otraFactura, newPaid: 30000, isPaidFull: false, paymentDate: hoy, amount: 16000, saleDe: 'caja' });
    check('pagar 16.000 «de mi caja» con 15.000: no alcanza, la caja no anota nada', !r.success && /Tu caja no tiene saldo suficiente/.test(r.error)
        && Number((await fila("SELECT COUNT(*) n FROM cash_movements WHERE register_id = 50")).n) === 1, r.error);

    // ── Adelanto de sueldo ──
    r = await PE.advanceCreate(db, 'acme', S, { data: { user_id: 2, amount: 15000, date: hoy, notes: 'Gas', saleDe: { fondo: EF } } });
    check('adelanto desde el efectivo', r.success, r.error);
    const adelanto = Number((await fila("SELECT id FROM salary_advances WHERE company_id = 'acme' ORDER BY id DESC LIMIT 1")).id);
    m = await fila("SELECT fund_id, amount, subtype, description FROM finance_fund_movements WHERE subtype = 'advance' AND json_extract(detail, '$.adelanto') = ?", [adelanto]);
    check('…sale 15.000, «Adelanto de sueldo · Ana Pérez»', m && Number(m.fund_id) === EF && Number(m.amount) === 15000 && m.description === 'Adelanto de sueldo · Ana Pérez', JSON.stringify(m));
    r = await PE.advanceCreate(db, 'acme', S, { data: { user_id: 2, amount: 4000, date: hoy, saleDe: { fondo: KEV } } });
    const adelanto2 = Number((await fila("SELECT id FROM salary_advances WHERE company_id = 'acme' ORDER BY id DESC LIMIT 1")).id);
    await PE.advanceDelete(db, 'acme', S, { id: adelanto2 });
    check('borrar un adelanto lo saca de Fondos', !(await fila("SELECT 1 FROM finance_fund_movements WHERE json_extract(detail, '$.adelanto') = ?", [adelanto2])));
    r = await PE.advanceCreate(db, 'acme', S, { data: { user_id: 2, amount: 4000, date: hoy, saleDe: { fondo: TU } } });
    check('adelanto desde un datáfono: no', !r.success);
    const nAdelantos = Number((await fila("SELECT COUNT(*) n FROM salary_advances WHERE company_id = 'acme'")).n);
    r = await PE.advanceCreate(db, 'acme', S, { data: { user_id: 2, amount: 4000, date: hoy, saleDe: { fondo: HIL } } });
    check('adelanto desde Hilda (tiene 0): no alcanza, no se guarda', !r.success && /no tiene saldo suficiente/.test(r.error)
        && Number((await fila("SELECT COUNT(*) n FROM salary_advances WHERE company_id = 'acme'")).n) === nAdelantos, r.error);

    // ── La caja: retiro a la cuenta de Kevin, ingreso desde el efectivo ──
    r = await R.cashMovementAdd(db, 'acme', S, { registerId: 50, type: 'OUT', amount: 40000, reason: 'Depósito', fondoId: KEV });
    check('retiro de caja depositado en la cuenta de Kevin', r.success, r.error);
    m = await fila("SELECT fund_id, kind, subtype, amount, description FROM finance_fund_movements WHERE subtype = 'from_register' ORDER BY id DESC LIMIT 1");
    check('…entra 40.000 a esa cuenta, «Retiro de caja · Kevin · Depósito»', m && Number(m.fund_id) === KEV && m.kind === 'deposit' && Number(m.amount) === 40000 && m.description === 'Retiro de caja · Kevin · Depósito', JSON.stringify(m));
    r = await R.cashMovementAdd(db, 'acme', S, { registerId: 50, type: 'IN', amount: 5000, reason: 'Sencillo', fondoId: EF });
    m = await fila("SELECT fund_id, kind, amount FROM finance_fund_movements WHERE subtype = 'to_register' ORDER BY id DESC LIMIT 1");
    check('ingreso a la caja desde el efectivo de fondos: sale de ahí', r.success && m && Number(m.fund_id) === EF && m.kind === 'withdrawal' && Number(m.amount) === 5000, JSON.stringify(m));
    const movCaja = Number((await fila("SELECT COUNT(*) n FROM cash_movements WHERE register_id = 50")).n);
    r = await R.cashMovementAdd(db, 'acme', S, { registerId: 50, type: 'IN', amount: 5000, reason: 'Sencillo', fondoId: HIL });
    check('ingreso a la caja desde Hilda (tiene 0): no alcanza y la caja no anota nada', !r.success && /no tiene saldo suficiente/.test(r.error)
        && Number((await fila("SELECT COUNT(*) n FROM cash_movements WHERE register_id = 50")).n) === movCaja, r.error);
    r = await R.cashMovementAdd(db, 'acme', S, { registerId: 50, type: 'OUT', amount: 1000, reason: 'x', fondoId: TU });
    check('a un datáfono no: y la caja no anota nada', !r.success && Number((await fila("SELECT COUNT(*) n FROM cash_movements WHERE register_id = 50")).n) === movCaja);
    r = await R.cashMovementAdd(db, 'acme', S, { registerId: 50, type: 'OUT', amount: 2000, reason: 'Pan' });
    check('sin cuenta: como siempre (solo la caja)', r.success && Number((await fila("SELECT COUNT(*) n FROM cash_movements WHERE register_id = 50")).n) === movCaja + 1);

    // ── Abono de cliente por transferencia y con tarjeta ──
    await q("INSERT INTO clients (id, name, company_id, credit_enabled) VALUES (5, 'Don José', 'acme', 1)");
    await q("INSERT INTO sales (id, date, total, payment_method, status, company_id, client_id, client_name, summary, items) VALUES (900, ?, 30000, 'Crédito', 'completed', 'acme', 5, 'Don José', 'fiado', '[]')", [new Date(Date.now() - 86400000).toISOString()]);
    const cliente = { id: 5, name: 'Don José' };
    r = await clientRegisterPayment(db, 'acme', S, { client: cliente, amount: 12000, distribution: [{ saleId: 900, amount: 12000, fullyPaid: false, newTotalPaid: 12000 }], paymentMethod: 'Transferencia', date: new Date().toISOString(), detalle: { bankAccountId: 2 } });
    check('abono por transferencia a la cuenta de Hilda', r.success, r.error);
    let v = await fila("SELECT payment_details FROM sales WHERE company_id = 'acme' AND summary LIKE 'Abono de Cliente%' ORDER BY id DESC LIMIT 1");
    let det = JSON.parse(v.payment_details);
    check('…guarda la cuenta como el cobro del POS (número y «Banco - Titular»)', det.bankAccountId === 2 && det.observations === 'Santander - Hilda' && det.type === 'debt_payment', v.payment_details);
    r = await clientRegisterPayment(db, 'acme', S, { client: cliente, amount: 8000, distribution: [{ saleId: 900, amount: 8000, fullyPaid: false, newTotalPaid: 20000 }], paymentMethod: 'Tarjeta', date: new Date().toISOString(), detalle: { terminalId: 1 } });
    v = await fila("SELECT payment_details FROM sales WHERE company_id = 'acme' AND summary LIKE 'Abono de Cliente%' ORDER BY id DESC LIMIT 1");
    check('abono con tarjeta: guarda el datáfono por su nombre', r.success && JSON.parse(v.payment_details).terminal === 'TU', v.payment_details);
    const ventas = Number((await fila("SELECT COUNT(*) n FROM sales WHERE company_id = 'acme'")).n);
    r = await clientRegisterPayment(db, 'acme', S, { client: cliente, amount: 1000, distribution: [{ saleId: 900, amount: 1000, fullyPaid: false, newTotalPaid: 21000 }], paymentMethod: 'Transferencia', date: new Date().toISOString(), detalle: { bankAccountId: 9 } });
    check('una cuenta de otra empresa: no registra el abono', !r.success && Number((await fila("SELECT COUNT(*) n FROM sales WHERE company_id = 'acme'")).n) === ventas, r.error);
    r = await clientRegisterPayment(db, 'acme', S, { client: cliente, amount: 1000, distribution: [{ saleId: 900, amount: 1000, fullyPaid: false, newTotalPaid: 21000 }], paymentMethod: 'Efectivo', date: new Date().toISOString() });
    v = await fila("SELECT register_id, payment_details FROM sales WHERE company_id = 'acme' AND summary LIKE 'Abono de Cliente%' ORDER BY id DESC LIMIT 1");
    check('abono en efectivo: entra a la caja abierta (como siempre), sin cuenta', r.success && Number(v.register_id) === 50 && !JSON.parse(v.payment_details).bankAccountId, JSON.stringify(v));

    // ── Lo que cobró el repartidor con transferencia (sin venta) → «Para revisar» ──
    await q(`INSERT INTO deliveries (company_id, source_type, source_id, status, collected_amount, collected_method, delivered_at, created_at)
             VALUES ('acme', 'sale', 900, 'delivered', 6000, 'Transferencia', ?, ?), ('acme', 'sale', 900, 'delivered', 0, 'Transferencia', ?, ?)`,
    [new Date().toISOString(), new Date().toISOString(), new Date().toISOString(), new Date().toISOString()]);

    // ── Borrar la compra al contado: deja de descontarse ──
    r = await P.purchaseDelete(db, 'acme', S, { id: contado });
    check('borrar la compra la saca de Fondos', r.success && !(await fila("SELECT 1 FROM finance_fund_movements WHERE json_extract(detail, '$.compra') = ?", [contado])));

    // ── El mes en Fondos ──
    const e = await F.fundsStatement(db, 'acme', S, { month: mes });
    const cta = (fid) => e.cuentas.find((x) => x.id === fid);
    // Efectivo: 500.000 − 19.000 (abono inicial) − 70.000 (resto factura) − 20.000 (apertura) − 15.000 (adelanto) − 5.000 (sencillo a la caja)
    check('Efectivo: 500.000 − 19.000 − 70.000 − 20.000 − 15.000 − 5.000 = 371.000', cta(EF)?.quedo === 371000, JSON.stringify(cta(EF)));
    // Kevin: 300.000 − 30.000 (abono factura) − 9.000 (pantalla vieja) + 40.000 (retiro de caja); la compra borrada ya no resta
    check('Kevin: 300.000 − 30.000 − 9.000 + 40.000 = 301.000 (la compra borrada ya no resta)', cta(KEV)?.quedo === 301000, JSON.stringify(cta(KEV)));
    // Hilda: nada pudo salir (no tenía) + 12.000 (abono de Don José)
    check('Hilda: 0 + 12.000 = 12.000 (lo que no alcanzó no salió)', cta(HIL)?.quedo === 12000, JSON.stringify(cta(HIL)));
    check('Datáfono TU: el abono con tarjeta queda por cobrar (8.000)', cta(TU)?.quedo === 8000, JSON.stringify(cta(TU)));
    const dEF = cta(EF)?.detalle || [];
    check('en el detalle se lee el pago a proveedor', dEF.some((x) => x.subtipo === 'purchase' && x.texto === 'Pago factura #F-100 · Ñuble' && x.monto === -70000), JSON.stringify(dEF.filter((x) => x.subtipo)));
    check('…y el adelanto', dEF.some((x) => x.subtipo === 'advance' && x.monto === -15000));
    check('lo del repartidor está en «Transferencias sin cuenta» (6.000; el de 0 no)', e.avisos.sinCuenta?.total === 6000 && e.avisos.sinCuenta?.cantidad === 1, JSON.stringify(e.avisos.sinCuenta));

    // ── Borrar desde Fondos un pago de factura: la factura sigue pagada ──
    const movEF = dEF.find((x) => x.subtipo === 'purchase' && x.monto === -70000);
    r = await F.fundMovementDelete(db, 'acme', S, { id: movEF.mov });
    c = await fila('SELECT status FROM purchases WHERE id = ?', [credito]);
    check('quitarlo de Fondos no des-paga la factura', r.success && c.status === 'paid');
    const e2 = await F.fundsStatement(db, 'acme', S, { month: mes });
    check('…y el efectivo vuelve a 441.000', e2.cuentas.find((x) => x.id === EF)?.quedo === 441000, JSON.stringify(e2.cuentas.find((x) => x.id === EF)));

    // ── Gastos y «Pagar» (Fase 1): tampoco dejan una cuenta en rojo ──
    // Hilda tiene 12.000.
    r = await F.expenseSave(db, 'acme', S, { data: { description: 'Luz', amount: 50000, expense_date: hoy, status: 'paid', payment_method: 'Transferencia', fund_id: HIL } });
    check('gasto pagado desde Hilda por 50.000 (tiene 12.000): no se guarda', !r.success && /no tiene saldo suficiente/.test(r.error)
        && !(await fila("SELECT 1 FROM business_expenses WHERE description = 'Luz'")), r.error);
    r = await F.expenseSave(db, 'acme', S, { data: { description: 'Agua', amount: 10000, expense_date: hoy, status: 'paid', payment_method: 'Transferencia', fund_id: HIL } });
    check('gasto de 10.000 desde Hilda: sí', r.success, r.error);
    const agua = await fila("SELECT id, amount, fund_id, status FROM business_expenses WHERE description = 'Agua'");
    r = await F.expenseSave(db, 'acme', S, { data: { ...agua, id: agua.id, description: 'Agua', amount: 10000, expense_date: hoy, status: 'paid', notes: 'boleta 123', fund_id: HIL } });
    check('editar la nota de ese gasto con Hilda en 2.000: se puede (no sale nada de más)', r.success, r.error);
    r = await F.expenseSave(db, 'acme', S, { data: { id: agua.id, description: 'Agua', amount: 14000, expense_date: hoy, status: 'paid', fund_id: HIL } });
    check('subirlo a 14.000 (4.000 de más, Hilda tiene 2.000): no', !r.success && Number((await fila('SELECT amount FROM business_expenses WHERE id = ?', [agua.id])).amount) === 10000, r.error);
    r = await F.expenseSave(db, 'acme', S, { data: { description: 'Gas', amount: 30000, expense_date: hoy, status: 'pending' } });
    const gas = Number((await fila("SELECT id FROM business_expenses WHERE description = 'Gas'")).id);
    r = await F.expensePay(db, 'acme', S, { data: { id: gas, amount: 30000, payment_method: 'Transferencia', paid_at: hoy, fund_id: HIL } });
    check('«Pagar» un pendiente de 30.000 desde Hilda: no alcanza, sigue pendiente', !r.success && (await fila('SELECT status FROM business_expenses WHERE id = ?', [gas])).status === 'pending', r.error);
    r = await F.expensePay(db, 'acme', S, { data: { id: gas, amount: 30000, payment_method: 'Transferencia', paid_at: hoy, fund_id: KEV } });
    check('…desde Kevin sí', r.success, r.error);
    r = await F.expensePay(db, 'acme', S, { data: { id: gas, amount: 30000, payment_method: 'Efectivo', paid_at: hoy } });
    check('sin cuenta (base sin fondos o fuera): como antes', !r.success && /ya no está pendiente/.test(r.error), r.error);

    // ── La otra empresa no ve nada de esto ──
    const eo = await F.fundsOptions(db, 'otra', S, {});
    check('otra empresa: solo su caja, nada de acme', eo.cuentas.length === 1 && eo.cuentas[0].nombre === 'Caja de otra' && eo.iniciado === false, JSON.stringify(eo));
} catch (e) {
    console.error(e);
    fallas++;
} finally {
    db.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows: archivo tomado */ }
}

console.log(fallas ? `\n${fallas} falla(s)` : '\nTodo OK');
process.exit(fallas ? 1 : 0);
