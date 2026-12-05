// Fondos v2 (Kevin, 4-dic-2026): dónde está la plata del negocio.
//
// Efectivo ← lo que contó cada cajera al cerrar (la apertura sale de ahí);
// cuentas ← transferencias; datáfonos ← ventas con tarjeta, por cobrar hasta el
// depósito; ingresos de capital y préstamos; traspasos; cuadraturas cuando se
// quiera, con descuadre. Por mes: Inicio + Entró − Salió ± Descuadre = Quedó.
//
// Contra bases locales con las migraciones (una sin la 0045, para el rato entre
// el push y migrate-all). No toca ninguna base real.
//
//   node scripts/optim/test-fondos.mjs

import { createClient } from '@libsql/client';
import { readFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { financeActions, loadFunds } from '../../api/_lib/financeActions.js';
import { instanteLocal, diaLocal, limitesDelMes, msDe } from '../../api/_lib/fondosCuentas.js';
import { porPagar } from '../../api/_lib/asistenteConsultas.js';

let fallas = 0;
const check = (l, ok, extra = '') => {
    console.log(`${ok ? '  OK  ' : ' FALLA'} ${l}${!ok && extra !== '' ? ' -> ' + extra : ''}`);
    if (!ok) fallas++;
};

const dir = mkdtempSync(join(tmpdir(), 'fondos-'));
const bases = [];
async function nuevaBase(nombre, hasta = 9999) {
    const base = createClient({ url: `file:${join(dir, nombre).split(String.fromCharCode(92)).join('/')}` });
    bases.push(base);
    for (const f of readdirSync('migrations').filter((x) => /^\d{4}_.*\.sql$/.test(x) && Number(x.slice(0, 4)) <= hasta).sort()) {
        const sql = readFileSync(join('migrations', f), 'utf8').replace(/--[^\n]*/g, '');
        for (const s of sql.split(/;\s*(?:\n|$)/).map((x) => x.trim()).filter(Boolean)) {
            try { await base.execute(s); } catch (e) {
                if (!/duplicate column|already exists/i.test(e.message)) throw e;
            }
        }
    }
    await base.execute("INSERT INTO companies (id, name, timezone) VALUES ('acme', 'Acme', 'America/Santiago'), ('otra', 'Otra', 'America/Santiago')");
    return base;
}

const TZ = 'America/Santiago';
// Hora de Chile → ISO UTC (noviembre: UTC-3).
const L = (dia, h = 12, m = 0) => new Date(instanteLocal(dia, TZ, h, m)).toISOString();
const S = { uid: 1, username: 'kevin', role: 'super_admin' };
const F = financeActions;

try {
    // ── Las horas de Chile ──
    check('hora local → UTC (noviembre, UTC-3)', L('2026-11-01', 8, 0) === '2026-11-01T11:00:00.000Z', L('2026-11-01', 8, 0));
    check('hora local → UTC (julio, UTC-4)', L('2026-07-01', 8, 0) === '2026-07-01T12:00:00.000Z', L('2026-07-01', 8, 0));
    check('día de Chile de una venta de las 23:30', diaLocal(msDe(L('2026-11-30', 23, 30)), TZ) === '2026-11-30');
    check('hora sin zona de SQLite = UTC', msDe('2026-11-02 13:00:00') === Date.parse('2026-11-02T13:00:00Z'));
    const lm = limitesDelMes('2026-11', TZ);
    check('noviembre va del 1 a las 00:00 al 1 de diciembre, hora de Chile',
        new Date(lm.desde).toISOString() === '2026-11-01T03:00:00.000Z' && new Date(lm.hasta).toISOString() === '2026-12-01T03:00:00.000Z');

    const db = await nuevaBase('t.db');
    const q = (sql, args = []) => db.execute({ sql, args });
    const fila = async (sql, args = []) => (await q(sql, args)).rows[0];

    await q("INSERT INTO users (id, username, password, name, role) VALUES (1, 'kevin', 'x', 'Kevin', 'owner'), (2, 'ana', 'x', 'Ana', 'user'), (3, 'luis', 'x', 'Luis', 'user')");
    await q(`INSERT INTO bank_accounts (id, company_id, bank_name, account_number, account_type, owner_name, is_active, created_at) VALUES
        (1, 'acme', 'BancoEstado', '12345678', 'Cuenta RUT', 'Kevin', 1, '2026-01-01T00:00:00Z'),
        (2, 'acme', 'Santander', '99887766', 'Corriente', 'Hilda', 1, '2026-01-01T00:00:00Z'),
        (9, 'otra', 'BancoEstado', '1', 'Cuenta RUT', 'Kevin', 1, '2026-01-01T00:00:00Z')`);
    await q(`INSERT INTO payment_terminals (id, company_id, name, is_active, commission_rate, fixed_fee, commission_includes_iva, created_at) VALUES
        (1, 'acme', 'TU', 1, 2.5, 0, 0, '2026-01-01T00:00:00Z'),
        (2, 'acme', 'Compraquí', 1, 0, 0, 0, '2026-01-01T00:00:00Z'),
        (9, 'otra', 'TU', 1, 0, 0, 0, '2026-01-01T00:00:00Z')`);

    // ── Antes de empezar: un fondo a mano como los de antes ──
    let r = await F.fundSave(db, 'acme', S, { data: { name: 'Caja chica', initial_amount: 100000, movement_date: '2026-10-20' } });
    check('fondo a mano con saldo inicial', r.success, r.error);
    const cajaChica = (await fila("SELECT id FROM finance_funds WHERE name = 'Caja chica'")).id;
    r = await F.expenseSave(db, 'acme', S, { data: { description: 'Gas', amount: 30000, expense_date: '2026-10-25', status: 'paid', paid_at: '2026-10-25', fund_id: cajaChica } });
    check('gasto pagado con la caja chica', r.success, r.error);

    let e = await F.fundsStatement(db, 'acme', S, { month: '2026-11' });
    check('sin cuadrar nunca: no empezó', e.success && e.iniciado === false, JSON.stringify(e).slice(0, 300));
    check('…y se ve solo el fondo a mano con su historia (100.000 − 30.000)', e.cuentas.length === 1 && e.cuentas[0].quedo === 70000 && e.cuentas[0].inicio === 70000, JSON.stringify(e.cuentas));
    let lf = await loadFunds(db, 'acme');
    check('lista para «Sale de»: la caja chica con su saldo', lf.length === 1 && lf[0].balance === 70000 && lf[0].kind === 'manual', JSON.stringify(lf));

    // ── Lo que dice el sistema al cuadrar por primera vez ──
    let at = await F.fundsAt(db, 'acme', S, { at: L('2026-11-01', 8, 0) });
    const kinds = at.lineas.map((l) => `${l.kind}:${l.fund_id ?? 'nueva'}`).join(',');
    check('cuadrar: efectivo, 2 cuentas, 2 datáfonos (por crear) y la caja chica', at.success && at.lineas.length === 6 && at.lineas[0].kind === 'cash', kinds);
    check('las nuevas vienen sin saldo; la caja chica con el suyo', at.lineas.filter((l) => l.fund_id === null).every((l) => l.sistema === null) && at.lineas.find((l) => l.fund_id === cajaChica)?.sistema === 70000, JSON.stringify(at.lineas));
    check('no aparecen cuentas de otra empresa', !JSON.stringify(at.lineas).includes('"source_id":9'));

    // ── Primera cuadratura: 1-nov 08:00. Hilda y Compraquí quedan sin cuadrar ──
    const nueva = (kind, src) => at.lineas.find((l) => l.kind === kind && (kind === 'cash' || l.source_id === src));
    r = await F.fundCount(db, 'acme', S, { at: L('2026-11-01', 8, 0), lines: [
        { ...nueva('cash'), counted: 500000 },
        { ...nueva('bank', 1), counted: 1000000 },
        { ...nueva('terminal', 1), counted: 96000 },
        { fund_id: cajaChica, counted: 70000 },
    ] });
    check('guarda la primera cuadratura (4 cuentas)', r.success && r.cuentas === 4, JSON.stringify(r));
    const id = async (kind, src) => (await fila('SELECT id FROM finance_funds WHERE company_id = ? AND kind = ? AND source_id = ?', ['acme', kind, src]))?.id;
    const EF = await id('cash', 0); const KEV = await id('bank', 1); const HIL = await id('bank', 2); const TU = await id('terminal', 1); const CQ = await id('terminal', 2);
    check('crea el efectivo, las 2 cuentas y los 2 datáfonos', EF && KEV && HIL && TU && CQ, JSON.stringify({ EF, KEV, HIL, TU, CQ }));
    const cc = await fila('SELECT expected_amount FROM finance_fund_counts WHERE fund_id = ?', [cajaChica]);
    check('la caja chica guarda lo que decía el sistema (70.000)', Number(cc?.expected_amount) === 70000, cc?.expected_amount);
    const ne = await fila('SELECT expected_amount FROM finance_fund_counts WHERE fund_id = ?', [EF]);
    check('una cuenta nueva no tiene «sistema» anterior', ne?.expected_amount === null, ne?.expected_amount);

    // ── Lo que pasa en noviembre ──
    await q(`INSERT INTO cash_registers (id, user_id, opening_amount, opening_time, closing_time, status, final_amount, difference, company_id) VALUES
        (1, 2, 50000, ?, ?, 'closed', 450000, -2000, 'acme'),
        (2, 3, 50000, ?, NULL, 'open', NULL, NULL, 'acme'),
        (3, 2, 40000, ?, ?, 'closed', 300000, 0, 'acme'),
        (9, 2, 10000, ?, ?, 'closed', 777777, 0, 'otra')`,
    [L('2026-11-01', 9), L('2026-11-01', 21), L('2026-11-02', 9), L('2026-10-31', 9), L('2026-10-31', 21), L('2026-11-01', 9), L('2026-11-01', 21)]);
    const venta = (fecha, total, medio, det, extra = {}) => q(
        'INSERT INTO sales (date, total, payment_method, payment_details, status, company_id, summary) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [fecha, total, medio, JSON.stringify(det), extra.status || 'completed', extra.company || 'acme', extra.summary || 'venta']);
    await venta(L('2026-11-01', 10), 20000, 'Tarjeta', { terminal: 'TU' });
    await venta(L('2026-11-01', 11), 10000, 'Tarjeta', { terminal: 1 });                       // venta vieja: el datáfono con su número
    await venta(L('2026-11-01', 12), 5000, 'Tarjeta', {});                                       // sin datáfono → aviso
    await venta(L('2026-11-01', 13), 15000, 'Transferencia', { observations: 'BancoEstado - Kevin' });
    await venta(L('2026-11-01', 14), 7000, 'Transferencia', { observations: 'Banco Falso - X' }); // sin cuenta → aviso
    await venta(L('2026-11-01', 15), 9000, 'Mixto', { mixedPayments: [
        { method: 'Efectivo', amount: '3000' }, { method: 'Tarjeta', amount: '4000', terminal: 'Compraquí' },
        { method: 'Transferencia', amount: '2000', account: 'Santander - Hilda' }] });
    await venta(L('2026-11-01', 16), 9000, 'Transferencia', { observations: 'BancoEstado - Kevin', bankAccountId: 2 }); // el número manda
    await venta(L('2026-11-01', 16, 30), 3000, 'Mixto', { mixedPayments: [                         // en un mixto, también
        { method: 'Efectivo', amount: '2000' }, { method: 'Transferencia', amount: '1000', account: 'BancoEstado - Kevin', accountId: 2 }] });
    await venta(L('2026-11-01', 7), 50000, 'Tarjeta', { terminal: 'TU' });                       // antes de cuadrar: ya estaba en los 96.000
    await venta(L('2026-11-01', 17), 99999, 'Tarjeta', { terminal: 'TU' }, { status: 'cancelled' });
    await venta(L('2026-11-01', 18), 12345, 'Crédito', {});
    await venta(L('2026-11-01', 19), 3000, 'Efectivo', {});                                     // el efectivo entra por el cierre
    await venta(L('2026-11-01', 19), 8888, 'Tarjeta', { terminal: 'TU' }, { company: 'otra' });
    await venta(L('2026-11-01', 20), 4500, 'Transferencia', { observations: 'BancoEstado - Kevin' }, { summary: 'Abono de Cliente: Juan' });
    await venta(L('2026-11-30', 23, 30), 1000, 'Tarjeta', { terminal: 'TU' });                  // último minuto de noviembre
    await venta(L('2026-12-01', 0, 30), 2000, 'Tarjeta', { terminal: 'TU' });                   // ya es diciembre
    await q(`INSERT INTO preorders (id, company_id, due_date, due_time, status) VALUES (1, 'acme', '2026-11-03', '10:00', 'delivered'), (2, 'acme', '2026-11-03', '10:00', 'canceled')`);
    const sinZona = (iso) => iso.replace('T', ' ').slice(0, 19);
    await q(`INSERT INTO preorder_payments (preorder_id, amount, method, type, created_at, terminal_id, bank_account_id) VALUES
        (1, 8000, 'Tarjeta', 'deposit', ?, 2, NULL),
        (1, 6000, 'Transferencia', 'final', ?, NULL, 1),
        (1, 1500, 'Efectivo', 'final', ?, NULL, NULL),
        (2, 5555, 'Tarjeta', 'deposit', ?, 2, NULL)`,
    [sinZona(L('2026-11-02', 10)), sinZona(L('2026-11-02', 11)), sinZona(L('2026-11-02', 12)), sinZona(L('2026-11-02', 13))]);

    // A mano: capital, un pago desde la cuenta de Kevin, un traspaso.
    r = await F.fundMovementAdd(db, 'acme', S, { data: { fund_id: EF, kind: 'deposit', subtype: 'capital', amount: 200000, movement_date: '2026-11-03', description: 'Aporte' } });
    check('ingresa capital al efectivo', r.success, r.error);
    r = await F.fundMovementAdd(db, 'acme', S, { data: { fund_id: TU, kind: 'deposit', amount: 1000, movement_date: '2026-11-03' } });
    check('a un datáfono no se le agrega plata a mano', !r.success && /datáfono/.test(r.error), r.error);
    r = await F.expenseSave(db, 'acme', S, { data: { description: 'Proveedor pan', amount: 40000, expense_date: '2026-11-03', status: 'paid', paid_at: '2026-11-03', fund_id: KEV } });
    check('pago que sale de la cuenta de Kevin', r.success, r.error);
    r = await F.fundTransfer(db, 'acme', S, { data: { from: EF, to: KEV, amount: 100000, movement_date: '2026-11-04', description: 'Depósito' } });
    check('traspaso efectivo → cuenta de Kevin', r.success, r.error);
    r = await F.fundTransfer(db, 'acme', S, { data: { from: EF, to: TU, amount: 1, movement_date: '2026-11-04' } });
    check('no se traspasa a un datáfono', !r.success, JSON.stringify(r));

    // ── Llegó plata del datáfono TU ──
    let p = await F.fundTerminalPending(db, 'acme', S, { fundId: TU });
    const claves = p.pendientes?.map((x) => `${x.clave}=${x.monto}`).join(',');
    check('TU por cobrar: saldo al cuadrar 96.000, 1-nov 30.000, 30-nov 1.000, 1-dic 2.000', p.success && claves === 'inicial=96000,2026-11-01=30000,2026-11-30=1000,2026-12-01=2000', claves);
    check('trae la comisión configurada del datáfono', p.comision?.porcentaje === 2.5 && p.comision?.conIva === false, JSON.stringify(p.comision));
    r = await F.fundTerminalDeposit(db, 'acme', S, { data: { terminal: TU, to: KEV, received: 122000, movement_date: '2026-11-02',
        items: [{ clave: 'inicial', monto: 96000 }, { clave: '2026-11-01', monto: 30000 }] } });
    check('registra el depósito: 126.000 en ventas, llegaron 122.000', r.success && r.bruto === 126000 && r.comision === 4000, JSON.stringify(r));
    const com = await fila("SELECT e.*, c.name cat FROM business_expenses e LEFT JOIN expense_categories c ON c.id = e.category_id WHERE e.notes LIKE 'fondos:%'");
    check('la comisión queda en Gastos (Comisiones), sin salir de ningún fondo', Number(com?.amount) === 4000 && com?.cat === 'Comisiones' && com?.fund_id === null && com?.status === 'paid', JSON.stringify(com));
    p = await F.fundTerminalPending(db, 'acme', S, { fundId: TU });
    check('después del depósito, TU solo debe lo del 30-nov y 1-dic', p.pendientes.map((x) => x.clave).join(',') === '2026-11-30,2026-12-01', JSON.stringify(p.pendientes));
    r = await F.fundTerminalDeposit(db, 'acme', S, { data: { terminal: TU, to: KEV, received: 100, items: [{ clave: '2026-11-01', monto: 30000 }] } });
    check('no se cobra dos veces el mismo día', !r.success, JSON.stringify(r));
    r = await F.fundTerminalDeposit(db, 'acme', S, { data: { terminal: TU, to: TU, received: 900, items: [{ clave: '2026-11-30', monto: 1000 }] } });
    check('el depósito no puede llegar a un datáfono', !r.success, JSON.stringify(r));

    // ── El mes de noviembre ──
    e = await F.fundsStatement(db, 'acme', S, { month: '2026-11' });
    const c = (fid) => e.cuentas.find((x) => x.id === fid);
    const cuadra = (x) => Math.abs(x.inicio + x.entro - x.salio + x.descuadre - x.quedo) < 0.01;
    check('ya empezó', e.iniciado === true);
    check('Efectivo: 500.000 − 50.000 + 450.000 − 50.000 + 200.000 − 100.000 = 950.000', c(EF)?.quedo === 950000, JSON.stringify(c(EF)));
    check('Efectivo: entró 650.000 (cierre + capital), salió 200.000 (2 aperturas + traspaso)', c(EF)?.entro === 650000 && c(EF)?.salio === 200000 && c(EF)?.inicio === 500000, JSON.stringify(c(EF)));
    check('la caja del 31-oct (antes de cuadrar) no suma', !c(EF).detalle.some((x) => x.tipo === 'cierre' && x.monto === 300000));
    check('Kevin: 1.000.000 + 15.000 + 4.500 (abono) + 6.000 (encargo) − 40.000 + 100.000 + 122.000 = 1.207.500', c(KEV)?.quedo === 1207500, JSON.stringify(c(KEV)));
    check('Hilda (sin cuadrar): 2.000 (mixto) + 9.000 (por número) + 1.000 (mixto por número) = 12.000', c(HIL)?.quedo === 12000 && c(HIL)?.sinCuadrar === true, JSON.stringify(c(HIL)));
    check('TU: 96.000 + 30.000 + 1.000 (30-nov 23:30) − 126.000 = 1.000; la de diciembre no', c(TU)?.quedo === 1000, JSON.stringify(c(TU)));
    check('Compraquí (sin cuadrar): 4.000 (mixto) + 8.000 (encargo); el encargo anulado no', c(CQ)?.quedo === 12000 && c(CQ)?.sinCuadrar, JSON.stringify(c(CQ)));
    check('Caja chica: inicio 70.000, cuadratura sin descuadre', c(cajaChica)?.inicio === 70000 && c(cajaChica)?.descuadre === 0 && c(cajaChica)?.quedo === 70000, JSON.stringify(c(cajaChica)));
    check('todas las cuentas cuadran: Inicio + Entró − Salió ± Descuadre = Quedó', e.cuentas.every(cuadra), JSON.stringify(e.cuentas.map((x) => [x.nombre, x.inicio, x.entro, x.salio, x.descuadre, x.quedo])));
    check('disponible = 950.000 + 1.207.500 + 12.000 + 70.000', e.totales.disponible.quedo === 2239500, e.totales.disponible.quedo);
    check('por cobrar = 1.000 + 12.000', e.totales.porCobrar.quedo === 13000, e.totales.porCobrar.quedo);
    check('aviso: tarjeta sin datáfono 5.000', e.avisos.sinDatafono.total === 5000 && e.avisos.sinDatafono.cantidad === 1, JSON.stringify(e.avisos.sinDatafono));
    check('aviso: transferencia sin cuenta 7.000', e.avisos.sinCuenta.total === 7000, JSON.stringify(e.avisos.sinCuenta));
    check('aviso: la caja de Luis sigue abierta', e.avisos.cajasAbiertas.length === 1 && e.avisos.cajasAbiertas[0].usuario === 'Luis', JSON.stringify(e.avisos.cajasAbiertas));
    check('aviso: a Ana le faltaron 2.000 al cerrar', e.avisos.diferencias.length === 1 && e.avisos.diferencias[0].diferencia === -2000 && e.avisos.diferencias[0].usuario === 'Ana', JSON.stringify(e.avisos.diferencias));
    check('nada de la otra empresa (777.777, 8.888)', !JSON.stringify(e).includes('777777') && !JSON.stringify(e).includes('8888'));
    const nombres = e.cuentas.map((x) => x.nombre);
    check('nombres: Efectivo, Kevin · BancoEstado, Datáfono TU', nombres.includes('Efectivo') && nombres.includes('Kevin · BancoEstado') && nombres.includes('Datáfono TU'), nombres.join(' | '));
    const det = c(TU).detalle.find((x) => x.tipo === 'tarjeta' && x.dia === '2026-11-01');
    check('detalle del datáfono agrupado por día: 1-nov 30.000 (2 ventas)', det?.monto === 30000 && det?.cantidad === 2, JSON.stringify(c(TU).detalle));

    // ── Segunda cuadratura: 5-nov 22:00, faltan 10.000 en efectivo ──
    at = await F.fundsAt(db, 'acme', S, { at: L('2026-11-05', 22) });
    check('al 5-nov el sistema dice 950.000 en efectivo', at.lineas.find((l) => l.fund_id === EF)?.sistema === 950000, JSON.stringify(at.lineas.find((l) => l.fund_id === EF)));
    check('…y avisa la caja abierta de Luis', at.cajasAbiertas.length === 1, JSON.stringify(at.cajasAbiertas));
    r = await F.fundCount(db, 'acme', S, { at: L('2026-11-05', 22), lines: [{ fund_id: EF, counted: 940000 }, { fund_id: HIL, counted: 50000 }] });
    check('guarda la segunda cuadratura', r.success, r.error);
    const lote2 = r.lote;
    e = await F.fundsStatement(db, 'acme', S, { month: '2026-11' });
    check('Efectivo: descuadre −10.000, quedó 940.000', c(EF)?.descuadre === -10000 && c(EF)?.quedo === 940000, JSON.stringify(c(EF)));
    check('Hilda arranca en su primera cuadratura (50.000), ya no «sin cuadrar»', c(HIL)?.inicio === 50000 && c(HIL)?.quedo === 50000 && !c(HIL)?.sinCuadrar, JSON.stringify(c(HIL)));
    check('sigue cuadrando todo', e.cuentas.every(cuadra), JSON.stringify(e.cuentas.map((x) => [x.nombre, x.inicio, x.entro, x.salio, x.descuadre, x.quedo])));

    // ── Diciembre parte con lo que quedó en noviembre ──
    let d = await F.fundsStatement(db, 'acme', S, { month: '2026-12' });
    const cd = (fid) => d.cuentas.find((x) => x.id === fid);
    check('diciembre: Inicio = lo que quedó en noviembre', cd(EF)?.inicio === 940000 && cd(KEV)?.inicio === 1207500 && cd(TU)?.inicio === 1000, JSON.stringify(d.cuentas.map((x) => [x.nombre, x.inicio])));
    check('diciembre: la venta de las 00:30 del 1-dic entra a TU', cd(TU)?.entro === 2000 && cd(TU)?.quedo === 3000, JSON.stringify(cd(TU)));
    check('diciembre cuadra', d.cuentas.every(cuadra));
    let o = await F.fundsStatement(db, 'acme', S, { month: '2026-10' });
    check('octubre (antes de empezar): solo la caja chica', o.cuentas.length === 1 && o.cuentas[0].id === cajaChica && o.cuentas[0].quedo === 70000, JSON.stringify(o.cuentas));

    // ── Deshacer y borrar ──
    r = await F.fundCountDelete(db, 'acme', S, { batch: lote2 });
    e = await F.fundsStatement(db, 'acme', S, { month: '2026-11' });
    check('deshacer la segunda cuadratura: vuelve a 950.000 y Hilda a sin cuadrar', r.success && c(EF)?.quedo === 950000 && c(HIL)?.sinCuadrar === true, JSON.stringify([c(EF), c(HIL)].map((x) => x && [x.quedo, x.sinCuadrar])));
    const tr = await fila("SELECT id FROM finance_fund_movements WHERE subtype = 'transfer' AND fund_id = ?", [EF]);
    r = await F.fundMovementDelete(db, 'acme', S, { id: tr.id });
    check('borrar un traspaso lo saca de las dos cuentas', r.success && Number((await fila("SELECT COUNT(*) n FROM finance_fund_movements WHERE subtype = 'transfer'")).n) === 0);
    const st = await fila("SELECT id FROM finance_fund_movements WHERE subtype = 'settle' AND fund_id = ?", [TU]);
    r = await F.fundMovementDelete(db, 'acme', S, { id: st.id });
    const quedan = Number((await fila("SELECT COUNT(*) n FROM finance_fund_movements WHERE subtype = 'settle'")).n);
    const gastoCom = Number((await fila("SELECT COUNT(*) n FROM business_expenses WHERE notes LIKE 'fondos:%'")).n);
    check('borrar un depósito del datáfono borra sus dos filas y la comisión', r.success && quedan === 0 && gastoCom === 0, `${quedan} ${gastoCom}`);
    e = await F.fundsStatement(db, 'acme', S, { month: '2026-11' });
    check('TU vuelve a deber todo: 96.000 + 30.000 + 1.000', c(TU)?.quedo === 127000, JSON.stringify(c(TU)));

    // ── Permisos ──
    await q("INSERT INTO user_companies (user_id, company_id, role) VALUES (2, 'acme', 'Cajero'), (3, 'acme', 'Contador')");
    await q("INSERT INTO role_permissions (company_id, role, permission, granted) VALUES ('acme', 'Contador', 'finance.view', 1)");
    r = await F.fundsStatement(db, 'acme', { uid: 2, role: 'user' }, { month: '2026-11' });
    check('un cajero no ve los fondos', !r.success, JSON.stringify(r).slice(0, 120));
    r = await F.fundsStatement(db, 'acme', { uid: 3, role: 'user' }, { month: '2026-11' });
    check('con finance.view sí los ve', r.success && r.cuentas.length > 0, JSON.stringify(r).slice(0, 120));
    r = await F.fundCount(db, 'acme', { uid: 3, role: 'user' }, { at: L('2026-11-06'), lines: [{ fund_id: EF, counted: 1 }] });
    check('…pero sin finance.manage no cuadra', !r.success, JSON.stringify(r));
    r = await F.fundCount(db, 'acme', S, { at: new Date(Date.now() + 3600000).toISOString(), lines: [{ fund_id: EF, counted: 1 }] });
    check('no se cuadra en el futuro', !r.success, JSON.stringify(r));
    r = await F.fundCount(db, 'acme', S, { at: L('2026-11-06'), lines: [{ fund_id: EF, counted: '' }] });
    check('una cuadratura sin montos no se guarda', !r.success, JSON.stringify(r));

    // ── «Sale de» y VECI ──
    lf = await loadFunds(db, 'acme');
    check('«Sale de» lista efectivo, cuentas, caja chica y datáfonos (estos se filtran en pantalla)', lf.some((f) => f.kind === 'cash' && f.name === 'Efectivo') && lf.some((f) => f.name === 'Kevin · BancoEstado') && lf.some((f) => f.kind === 'terminal'), JSON.stringify(lf));
    check('una cuenta automática no trae saldo en esa lista (depende de las ventas)', lf.filter((f) => f.kind !== 'manual').every((f) => f.balance === null));
    const pp = await porPagar(db, 'acme', { hoy: '2026-12-04' });
    check('VECI: fondos con efectivo, cuentas y lo por cobrar', Array.isArray(pp.fondos) && pp.fondos.some((f) => f.fondo === 'Efectivo') && pp.fondos.some((f) => f.por_cobrar) && typeof pp.fondos_total === 'number', JSON.stringify(pp).slice(0, 400));

    // ── Dos cuentas del mismo banco y titular se distinguen ──
    await q("INSERT INTO bank_accounts (id, company_id, bank_name, account_number, account_type, owner_name, is_active, created_at) VALUES (3, 'acme', 'BancoEstado', '55554321', 'Corriente', 'Kevin', 1, '2026-11-20T00:00:00Z')");
    e = await F.fundsStatement(db, 'acme', S, { month: '2026-11' });
    const nk = e.cuentas.filter((x) => x.nombre.startsWith('Kevin · BancoEstado')).map((x) => x.nombre).sort();
    check('cuenta nueva del mismo banco: «(…4321)» y «(…5678)»', nk.length === 2 && nk[0].includes('4321') && nk[1].includes('5678'), nk.join(' | '));
    const nueva3 = e.cuentas.find((x) => x.nombre.includes('4321'));
    check('la cuenta agregada después parte en cero, sin cuadrar', nueva3?.quedo === 0 && nueva3?.sinCuadrar, JSON.stringify(nueva3));

    // ── Sin la migración 0045 ──
    const vieja = await nuevaBase('vieja.db', 44);
    r = await F.fundsStatement(vieja, 'acme', S, { month: '2026-11' });
    check('sin 0045: la pestaña sigue como antes', r.success && r.v2 === false, JSON.stringify(r));
    r = await F.fundSave(vieja, 'acme', S, { data: { name: 'Caja', initial_amount: 5000 } });
    lf = await loadFunds(vieja, 'acme');
    check('sin 0045: los fondos a mano funcionan igual', r.success && lf.length === 1 && lf[0].balance === 5000, JSON.stringify(lf));
    r = await F.fundMovementAdd(vieja, 'acme', S, { data: { fund_id: lf[0].id, kind: 'withdrawal', subtype: 'owner', amount: 1000 } });
    lf = await loadFunds(vieja, 'acme');
    check('sin 0045: sacar plata funciona', r.success && lf[0].balance === 4000, JSON.stringify([r, lf]));
    r = await F.fundCount(vieja, 'acme', S, { at: L('2026-11-06'), lines: [{ fund_id: 1, counted: 1 }] });
    check('sin 0045: cuadrar avisa que se está actualizando', !r.success && r.sinV2, JSON.stringify(r));
    const ppv = await porPagar(vieja, 'acme', { hoy: '2026-12-04' });
    check('sin 0045: VECI lee los fondos de antes', ppv.fondos?.[0]?.saldo === 4000, JSON.stringify(ppv.fondos));
} catch (err) {
    console.error(err);
    fallas++;
} finally {
    for (const b of bases) b.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows */ }
}

console.log(fallas ? `\n${fallas} FALLA(S)` : '\nTodo OK');
process.exit(fallas ? 1 : 0);
