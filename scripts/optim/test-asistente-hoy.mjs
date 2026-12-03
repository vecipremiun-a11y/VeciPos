// La revisión diaria del Asistente IA (Fase 1, Kevin, 2-dic-2026).
//
// Que cada aviso aparezca cuando corresponde, con la cifra exacta, y sobre todo
// que NO aparezca cuando no corresponde: un aviso falso diario y nadie vuelve a
// leer la tarjeta. También los candados (quién la ve), el guardado por día, que
// una base sin la migración 0042 siga funcionando, y que las consultas no
// recorran `sales` (las lecturas de Turso son lo que se agota).
//
// Contra bases locales con las migraciones. No toca ninguna base real ni OpenAI.
//
//   node scripts/optim/test-asistente-hoy.mjs

import { createClient } from '@libsql/client';
import { readFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asistenteActions, revisarNegocio, sumarDias, diaEnZona } from '../../api/_lib/asistenteDiario.js';
import { numerosInventados, textoDeAvisos, redactar } from '../../api/ai/resumen.js';

let fallas = 0;
const check = (l, ok, extra = '') => {
    console.log(`${ok ? '  OK  ' : ' FALLA'} ${l}${!ok && extra !== '' ? ' -> ' + extra : ''}`);
    if (!ok) fallas++;
};

const dir = mkdtempSync(join(tmpdir(), 'asistente-'));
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
    await base.execute("INSERT INTO companies (id, name) VALUES ('acme', 'Acme'), ('otra', 'Otra')");
    return base;
}

const HOY = '2026-12-03';                       // jueves
const AYER = sumarDias(HOY, -1);                // miércoles
const domingo = (d) => new Date(`${d}T12:00:00Z`).getUTCDay() === 0;
const diasAbiertos = (n) => Array.from({ length: n }, (_, i) => sumarDias(HOY, -n + i)).filter((d) => !domingo(d));
const tipo = (avisos, t) => avisos.find((a) => a.tipo === t);

try {
    const db = await nuevaBase('t.db');
    const q = (sql, args = []) => db.execute({ sql, args });
    const producto = async (id, name, o = {}) => q(
        `INSERT INTO products (id, name, price, stock, category, sku, cost, tax_rate, unit, company_id)
         VALUES (?, ?, ?, ?, 'x', ?, ?, 19, ?, ?)`,
        [id, name, o.price ?? 1190, o.stock ?? 100, `s${id}`, o.cost ?? 700, o.unit ?? 'Und', o.emp ?? 'acme'],
    );
    const vendio = (id, dia, cant, o = {}) => q(
        `INSERT OR REPLACE INTO product_daily_profit (company_id, product_id, day, total_quantity, total_revenue, total_cost, total_tax, total_profit)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
        [o.emp ?? 'acme', id, dia, cant, o.revenue ?? cant * 1190, o.cost ?? cant * 700, o.profit ?? cant * 300],
    );
    const revisar = (extra = {}) => revisarNegocio(db, 'acme', { hoy: HOY, tz: 'America/Santiago', moneda: 'CLP', ...extra });

    // ── Empresa nueva, sin nada ──
    let a = await revisar();
    check('sin datos: ningún aviso y ningún error', a.length === 0, JSON.stringify(a));

    // ── Ventas ──
    for (const d of diasAbiertos(35)) await q('INSERT INTO sales_daily_summary (company_id, day, total_sales, total_orders) VALUES (?, ?, 500000, 50)', ['acme', d]);
    await q('UPDATE sales_daily_summary SET total_sales = 400000, total_orders = 38 WHERE day = ?', [AYER]);
    for (const n of [0, 7, 14, 21, 28]) {
        const d = sumarDias(AYER, -n);
        for (let h = 9; h < 21; h++) {
            const normal = 500000 / 12;
            const monto = n === 0 && h >= 16 && h < 19 ? normal - 100000 / 3 : normal;
            await q('INSERT INTO hourly_sales_stats (id, company_id, date, hour, total_sales, total_amount, created_at, updated_at) VALUES (?, ?, ?, ?, 4, ?, ?, ?)', [`h${d}${h}`, 'acme', d, h, monto, d, d]);
        }
    }
    await producto(1, 'Coca-Cola 3 L', { stock: 6 });
    for (const d of diasAbiertos(28)) await vendio(1, d, 5);
    a = await revisar();
    let v = tipo(a, 'ventas');
    check('ventas: ayer, con la cifra exacta', v?.titulo === 'Ayer vendiste $400.000', v?.titulo);
    check('compara con los 4 miércoles anteriores', /^20% menos que el promedio de tus últimos 4 miércoles \(\$500\.000\)/.test(v?.detalle), v?.detalle);
    check('tickets y utilidad', /38 ventas, utilidad \$1\.500\./.test(v?.detalle), v?.detalle);
    check('dice en qué horas fue la baja', /entre las 16 y las 19 h/.test(v?.detalle), v?.detalle);
    check('20% menos es para mirar', v?.nivel === 'atencion', v?.nivel);
    check('va primero', a[0]?.tipo === 'ventas', a[0]?.tipo);
    await q('UPDATE sales_daily_summary SET total_sales = 600000 WHERE day = ?', [AYER]);
    v = tipo(await revisar(), 'ventas');
    check('20% más es bueno y no habla de bajas', v.nivel === 'bueno' && /^20% más/.test(v.detalle) && !/baja/.test(v.detalle), v.detalle);
    await q('UPDATE sales_daily_summary SET total_sales = 505000 WHERE day = ?', [AYER]);
    v = tipo(await revisar(), 'ventas');
    check('1% de diferencia: parecido, sin alarma', v.nivel === 'info' && /^Parecido/.test(v.detalle), v.detalle);
    await q('UPDATE sales_daily_summary SET total_orders = 0, total_sales = 0 WHERE day = ?', [AYER]);
    v = tipo(await revisar(), 'ventas');
    check('ayer cerrado: habla del último día abierto (martes)', v.titulo === 'El martes vendiste $500.000', v.titulo);
    await q('UPDATE sales_daily_summary SET total_orders = 38, total_sales = 400000 WHERE day = ?', [AYER]);

    // ── Se acaba / agotado / dejó de venderse ──
    let s = tipo(await revisar(), 'se_acaba');
    check('se acaba: 6 unidades a 5 por día', s?.titulo === '1 producto se está por acabar' && s.nivel === 'urgente', JSON.stringify(s));
    check('con el ritmo exacto', s?.items[0] === 'Coca-Cola 3 L: quedan 6, vendes 5 al día; se acaba mañana.', s?.items[0]);
    await q("INSERT INTO purchases (id, supplier_name, date, total, items, company_id) VALUES (1, 'Distribuidora Sur', '2026-11-20', 1000, '[]', 'acme'), (2, 'Vieja', '2026-10-01', 1000, '[]', 'acme')");
    await q("INSERT INTO purchase_items (purchase_id, company_id, product_id, name, quantity, cost, purchase_date, created_at) VALUES (2, 'acme', 1, 'Coca', 10, 700, '2026-10-01', 'x'), (1, 'acme', 1, 'Coca', 10, 700, '2026-11-20', 'x')");
    s = tipo(await revisar(), 'se_acaba');
    check('dice a quién se le compró la última vez', /Última compra: Distribuidora Sur\.$/.test(s.items[0]), s.items[0]);
    await q('UPDATE products SET stock = 30 WHERE id = 1');
    check('con stock para 6 días: no avisa', !tipo(await revisar(), 'se_acaba'));

    await producto(2, 'Pan', { stock: -340, unit: 'Kg' });          // el stock no se lleva
    await producto(3, 'Leche', { stock: 0 });                        // se agotó de verdad
    await producto(4, 'Galletas', { stock: 20 });                    // dejó de venderse
    await producto(5, 'Queso', { stock: 1.5, unit: 'Kg', price: 8000 });
    const abiertos = diasAbiertos(28);
    for (const d of abiertos) await vendio(2, d, 30);
    for (const d of abiertos.slice(0, -3)) await vendio(3, d, 4);
    for (const d of abiertos.slice(0, -6)) await vendio(4, d, 3);
    for (const d of abiertos) await vendio(5, d, 2.5);
    a = await revisar();
    const ag = tipo(a, 'agotados');
    check('agotado: la leche, que se vendía y ya no hay', ag?.items.length === 1 && /^Leche: última venta hace/.test(ag.items[0]), JSON.stringify(ag?.items));
    check('el pan (stock que no se lleva) no aparece como agotado', !JSON.stringify(a).includes('Pan:'));
    const dj = tipo(a, 'dejaron');
    check('dejó de venderse: las galletas', dj?.items.length === 1 && /^Galletas: última venta hace \d+ días, quedan 20$/.test(dj.items[0]), JSON.stringify(dj?.items));
    check('por kilo lo dice en kg', tipo(a, 'se_acaba')?.items.some((i) => i.startsWith('Queso: quedan 1,5 kg, vendes 2,5 kg al día; se acaba hoy')), JSON.stringify(tipo(a, 'se_acaba')?.items));
    await q('DELETE FROM products WHERE id = 4');
    check('producto borrado: no se avisa', !tipo(await revisar(), 'dejaron'));
    for (let i = 20; i < 28; i++) { await producto(i, `Prod ${i}`, { stock: 1 }); for (const d of abiertos) await vendio(i, d, 2); }
    s = tipo(await revisar(), 'se_acaba');
    check('muchos: muestra 5 y dice cuántos faltan', s.items.length === 6 && s.items[5] === 'y 4 más' && /^9 productos/.test(s.titulo), `${s.titulo} ${s.items.length} ${s.items[5]}`);
    await q('DELETE FROM products WHERE id >= 20'); await q('DELETE FROM product_daily_profit WHERE product_id >= 20');

    // ── Lotes ──
    await q("INSERT INTO product_lots (product_id, expiry_date, quantity, cost, company_id) VALUES (5, '2026-12-01', 2, 1000, 'acme'), (5, '2026-12-07', 14, 500, 'acme'), (5, '2026-11-01', 99, 500, 'acme'), (5, '2027-03-01', 99, 500, 'acme'), (5, '2026-12-05', 0, 500, 'acme')");
    const lo = tipo(await revisar(), 'lotes');
    check('lotes: 1 vencido y 1 por vencer; los de noviembre y marzo no', lo?.titulo === '1 lote vencido y 1 por vencer' && lo.items.length === 2, JSON.stringify(lo));
    check('valor exacto al costo', /^Son \$9\.000 al costo/.test(lo.detalle), lo.detalle);
    check('con el día', lo.items[0] === 'Queso: 2, venció hace 2 días' && lo.items[1] === 'Queso: 14, vence el lunes 7', JSON.stringify(lo.items));

    // ── Cuentas y facturas ──
    await q("INSERT INTO recurring_expenses (id, company_id, description, amount, start_date, due_day, active, created_at, updated_at) VALUES (1, 'acme', 'Luz', 48000, '2026-01-01', 4, 1, '2026-12-01', 'x'), (2, 'acme', 'Arriendo', 500000, '2026-01-01', 28, 1, '2026-12-01', 'x')");
    await q("INSERT INTO business_expenses (company_id, description, amount, expense_date, due_date, status, created_at, updated_at) VALUES ('acme', 'Contador', 60000, '2026-11-20', '2026-11-30', 'pending', 'x', 'x'), ('acme', 'Pagada', 1, '2026-11-20', '2026-11-30', 'paid', 'x', 'x')");
    const cu = tipo(await revisar(), 'cuentas');
    check('cuentas: luz (mañana) y contador (vencido); el arriendo del 28 no', cu?.titulo === '2 cuentas por pagar: $108.000' && cu.nivel === 'urgente', JSON.stringify(cu));
    check('la cuenta mensual dice que es un estimado', cu.items[1] === 'Luz: $48.000 (estimado), vence mañana' && cu.items[0] === 'Contador: $60.000, venció hace 3 días', JSON.stringify(cu.items));
    await q("INSERT INTO purchases (supplier_name, invoice_number, date, total, items, is_credit, status, amount_paid, expiry_date, company_id) VALUES ('CCU', '123', '2026-11-04', 90000, '[]', 1, 'partial', 30000, '2026-12-05', 'acme'), ('CCU', '124', '2026-11-04', 90000, '[]', 1, 'paid', 90000, '2026-12-05', 'acme'), ('CCU', '125', '2026-11-04', 90000, '[]', 0, 'completed', 0, '2026-12-05', 'acme')");
    const fa = tipo(await revisar(), 'facturas');
    check('facturas a crédito: solo el saldo de la que falta', fa?.titulo === '1 factura de proveedor por pagar: $60.000' && fa.items[0] === 'CCU, factura 123: $60.000, vence el sábado 5', JSON.stringify(fa));

    // ── Deudores ──
    await q("INSERT INTO clients (id, name, company_id) VALUES (1, 'Don Pedro', 'acme'), (2, 'Al día', 'acme')");
    const credito = (id, total, pagado, vence, status = 'completed', emp = 'acme') => q("INSERT INTO sales (date, total, items, payment_method, status, client_id, company_id, payment_due_date, amount_paid) VALUES ('2026-10-01T12:00:00Z', ?, '[]', 'Crédito', ?, ?, ?, ?, ?)", [total, status, id, emp, vence, pagado]);
    await credito(1, 40000, 5000, '2026-10-24T15:00:00Z');
    await credito(1, 9000, 9000, '2026-10-24T15:00:00Z', 'paid');
    await credito(1, 0.4, 0, '2026-10-24T15:00:00Z');            // centavos: no es deuda
    await credito(2, 20000, 0, '2026-12-20T15:00:00Z');          // todavía no vence
    const de = tipo(await revisar(), 'deudores');
    check('deudores: Don Pedro, $35.000 hace 40 días', de?.titulo === '1 cliente con deuda vencida: $35.000' && de.items[0] === 'Don Pedro: $35.000, vencida hace 40 días', JSON.stringify(de));

    // ── Cajas ──
    await q("INSERT INTO users (id, username, password, name, role) VALUES (1, 'kevin', 'x', 'Kevin', 'user'), (2, 'mayra', 'x', 'Mayra', 'user'), (3, 'bodega', 'x', 'Bodega', 'user')");
    const caja = (uid, estado, abre, cierra, dif) => q('INSERT INTO cash_registers (user_id, status, opening_time, closing_time, difference, company_id) VALUES (?, ?, ?, ?, ?, ?)', [uid, estado, abre, cierra, dif, 'acme']);
    await caja(2, 'closed', '2026-11-20T12:00:00Z', '2026-11-20T23:00:00Z', -90000);   // vieja
    await caja(2, 'closed', '2026-12-02T12:00:00Z', '2026-12-02T23:00:00Z', -5000);
    await caja(1, 'closed', '2026-12-02T12:00:00Z', '2026-12-02T23:00:00Z', 300);      // monedas
    await caja(1, 'open', '2026-12-03T12:00:00Z', null, null);                          // la de hoy
    a = await revisar();
    check('la caja de hoy abierta no es un problema', !tipo(a, 'caja_abierta'));
    check('descuadre de ayer: $5.000 de Mayra; ni el viejo ni las monedas', tipo(a, 'caja_descuadre')?.titulo === 'Faltaron $5.000 al cerrar caja' && tipo(a, 'caja_descuadre').items.length === 1, JSON.stringify(tipo(a, 'caja_descuadre')));
    await caja(2, 'open', '2026-12-02T13:00:00Z', null, null);
    const ca = tipo(await revisar(), 'caja_abierta');
    check('caja abierta desde ayer: urgente', ca?.nivel === 'urgente' && ca.items[0] === 'Mayra: abierta desde ayer', JSON.stringify(ca));
    // 00:30 del 3-dic en Chile = 03:30 UTC: es de hoy, aunque en UTC parezca otra cosa.
    await q("UPDATE cash_registers SET opening_time = '2026-12-03T03:30:00Z' WHERE status = 'open' AND user_id = 2");
    check('abierta pasada la medianoche de Chile: es de hoy', !tipo(await revisar(), 'caja_abierta'));

    // ── Costo que sube y precio que no ──
    await producto(6, 'Gauda', { price: 1190, cost: 750 });
    for (const d of abiertos.slice(0, 20)) await vendio(6, d, 2);
    const compra = (pid, cost, fecha) => q("INSERT INTO purchase_items (purchase_id, company_id, product_id, name, quantity, cost, purchase_date, created_at) VALUES (1, 'acme', ?, 'x', 1, ?, ?, 'x')", [pid, cost, fecha]);
    await compra(6, 700, '2026-11-01'); await compra(6, 750, '2026-12-01');
    const co = tipo(await revisar(), 'costos');
    check('costo: de $700 a $750 (+7%), utilidad de 43% a 33%', co?.items[0] === 'Gauda: costo de $700 a $750 (+7%), utilidad de 43% a 33%', JSON.stringify(co));
    await q('UPDATE products SET price = 1290 WHERE id = 6');
    check('si ya subió el precio: no avisa', !tipo(await revisar(), 'costos'));
    await q('UPDATE products SET price = 1190, cost = 62.5 WHERE id = 6');
    check('compra en otra unidad que la ficha (caja): no avisa', !tipo(await revisar(), 'costos'));
    await q('UPDATE products SET cost = 750 WHERE id = 6');

    // ── Bajo el costo y sin costo ──
    await vendio(6, AYER, 10, { revenue: 5000, profit: -2500 });
    await producto(7, 'Sin costo', { cost: 0 });
    await vendio(7, AYER, 3, { cost: 0 });
    a = await revisar();
    check('vendido bajo el costo: pérdida exacta', tipo(a, 'perdida')?.items[0] === 'Gauda: $2.500 de pérdida' && /Perdiste \$2\.500/.test(tipo(a, 'perdida').detalle), JSON.stringify(tipo(a, 'perdida')));
    check('sin costo: 1 producto, informativo', tipo(a, 'sin_costo')?.titulo === '1 producto que vendes no tiene costo' && tipo(a, 'sin_costo').nivel === 'info');

    // ── Vacaciones ──
    await q("INSERT INTO vacation_requests (company_id, user_id, start_date, end_date, total_days, status, created_at) VALUES ('acme', 2, '2026-12-05', '2026-12-12', 6, 'approved', 'x'), ('acme', 3, '2027-01-10', '2027-01-15', 5, 'pending', 'x'), ('acme', 1, '2026-12-20', '2026-12-25', 5, 'approved', 'x')");
    const va = tipo(await revisar(), 'vacaciones');
    check('vacaciones: la solicitud pendiente y quien sale en 3 días', va?.titulo === '1 solicitud de vacaciones por responder' && va.items.length === 2 && va.items[1] === 'Mayra: sale de vacaciones, del 05-12 al 12-12', JSON.stringify(va));

    // ── Orden y aislamiento ──
    a = await revisar();
    const niveles = a.slice(1).map((x) => x.nivel);
    const peso = { urgente: 0, atencion: 1, bueno: 2, info: 3 };
    check('después de ventas, por urgencia', niveles.every((n, i) => i === 0 || peso[niveles[i - 1]] <= peso[n]), niveles.join());
    check('otra empresa no ve nada de esto', (await revisarNegocio(db, 'otra', { hoy: HOY, tz: 'America/Santiago' })).length === 0);
    const rota = { batch: db.batch.bind(db), execute: (x) => (/product_lots/.test(x.sql) ? Promise.reject(new Error('rota')) : db.execute(x)) };
    const warn = console.warn; console.warn = () => {};
    const b = await revisarNegocio(rota, 'acme', { hoy: HOY, tz: 'America/Santiago' });
    console.warn = warn;
    check('si una regla falla, las demás salen igual', !tipo(b, 'lotes') && b.length === a.length - 1, `${b.length} de ${a.length}`);

    // ── Candados y guardado ──
    const H = (uid, body = {}) => asistenteActions.hoy(db, 'acme', { uid }, body);
    await q("INSERT INTO user_companies (user_id, company_id, role) VALUES (1, 'acme', 'owner'), (2, 'acme', 'Caja'), (3, 'acme', 'Bodeguero')");
    await q("INSERT INTO role_permissions (company_id, role, permission, granted) VALUES ('acme', 'Bodeguero', 'ai.use', 1)");
    check('sin el complemento: no', (await H(1)).error === 'SIN_APP');
    await q("INSERT INTO company_apps (company_id, app_key, status) VALUES ('acme', 'ia', 'active')");
    check('cajero: no', (await H(2)).error === 'SIN_ROL');
    check('otro rol con permiso de preguntarle a la IA: tampoco ve el resumen', (await H(3)).error === 'SIN_ROL');
    check('usuario de otra empresa: no', (await H(99)).error === 'SIN_ROL');
    let r = await H(1);
    check('dueño: revisa y guarda', r.success && r.guardada && r.resumen === null && Array.isArray(r.hallazgos), JSON.stringify(r).slice(0, 200));
    const hoyReal = diaEnZona(new Date(), 'America/Santiago');
    check('guardado con el día de la empresa', r.dia === hoyReal && (await q('SELECT COUNT(*) n FROM assistant_daily WHERE day = ?', [hoyReal])).rows[0].n === 1);
    await q("UPDATE assistant_daily SET findings = '[]', summary = 'Ya escrito' WHERE company_id = 'acme'");
    r = await H(1);
    check('segunda apertura: devuelve lo guardado sin recalcular', r.hallazgos.length === 0 && r.resumen === 'Ya escrito');
    r = await H(1, { forzar: true });
    check('revisar de nuevo antes de 5 minutos: sigue lo guardado', r.resumen === 'Ya escrito');
    await q("UPDATE assistant_daily SET reviewed_at = '2026-01-01T00:00:00Z'");
    r = await H(1, { forzar: true });
    check('revisar de nuevo después: recalcula y borra el párrafo', r.resumen === null && (await q('SELECT summary FROM assistant_daily')).rows[0].summary === null);
    await q("INSERT INTO assistant_daily (company_id, day, findings, reviewed_at) VALUES ('acme', '2020-01-01', '[]', 'x'), ('otra', '2020-01-01', '[]', 'x')");
    await q("UPDATE assistant_daily SET reviewed_at = '2026-01-01T00:00:00Z'");
    await H(1, { forzar: true });
    check('borra lo de hace más de 90 días, solo de esta empresa', JSON.stringify((await q("SELECT company_id FROM assistant_daily WHERE day = '2020-01-01'")).rows.map((x) => x.company_id)) === '["otra"]');
    await q("UPDATE company_apps SET status = 'trial', trial_ends_at = '2020-01-01'");
    check('prueba vencida: no', (await H(1)).error === 'SIN_APP');

    const sin = await nuevaBase('sin42.db', 41);
    await sin.execute("INSERT INTO users (id, username, password, name, role) VALUES (1, 'k', 'x', 'K', 'user')");
    await sin.execute("INSERT INTO user_companies (user_id, company_id, role) VALUES (1, 'acme', 'owner')");
    await sin.execute("INSERT INTO company_apps (company_id, app_key, status) VALUES ('acme', 'ia', 'active')");
    r = await asistenteActions.hoy(sin, 'acme', { uid: 1 }, {});
    check('sin la migración 0042: muestra los avisos y no guarda', r.success && r.guardada === false, JSON.stringify(r));

    // ── La IA no puede inventar cifras ──
    const avisos = textoDeAvisos(a);
    check('párrafo con cifras de los avisos: pasa', numerosInventados('Ayer vendiste $400.000, 20% menos. Don Pedro te debe $35.000.', avisos).length === 0, numerosInventados('Ayer vendiste $400.000, 20% menos. Don Pedro te debe $35.000.', avisos).join());
    check('cifra inventada: se detecta', numerosInventados('Vendiste $412.300.', avisos).join() === '412.300');
    check('una suma hecha por la IA también', numerosInventados('Debes $168.000 en total.', avisos).join() === '168.000');
    const falsa = (texto) => ({ responses: { create: async () => ({ output_text: texto, usage: { input_tokens: 10, output_tokens: 5 } }) } });
    check('redactar: descarta el párrafo con cifra inventada', (await redactar(falsa('Vendiste $412.300.'), a)).texto === '');
    check('redactar: deja pasar el bueno', (await redactar(falsa('Ayer vendiste $400.000.'), a)).texto === 'Ayer vendiste $400.000.');

    // ── Lecturas: ninguna consulta recorre una tabla entera ni la historia completa ──
    const vistas = [];
    const espia = {
        execute: (x) => { vistas.push(x); return db.execute(x); },
        batch: (l, m) => { vistas.push(...l); return db.batch(l, m); },
    };
    await revisarNegocio(espia, 'acme', { hoy: HOY, tz: 'America/Santiago' });
    const planes = [];
    for (const c of vistas) {
        const p = (await db.execute({ sql: 'EXPLAIN QUERY PLAN ' + c.sql, args: c.args })).rows.map((x) => x.detail);
        planes.push({ sql: c.sql.replace(/\s+/g, ' ').slice(0, 90), p });
    }
    const escaneos = planes.filter((x) => x.p.some((d) => /^SCAN (?!CONSTANT)/.test(d)));
    check('ninguna consulta hace SCAN de una tabla', escaneos.length === 0, JSON.stringify(escaneos, null, 1));
    const ventana = planes.find((x) => /GROUP BY \+product_id/.test(vistas[planes.indexOf(x)].sql));
    check('la ventana de 28 días entra por (company_id, day)', ventana?.p.some((d) => /idx_profit_company_day \(company_id=\? AND day>\? AND day<\?\)/.test(d)), JSON.stringify(ventana));
    const sales = planes.filter((x) => /FROM sales s/.test(x.sql) || x.p.some((d) => /\bs USING/.test(d)));
    check('las deudas entran por el índice de créditos abiertos', sales.length === 1 && sales[0].p.some((d) => /idx_sales_credit_client_pending/.test(d)), JSON.stringify(sales));
    if (process.argv.includes('--planes')) for (const x of planes) console.log(x.sql, '\n     ', x.p.join('\n      '));
} finally {
    for (const b of bases) b.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows la suelta después */ }
}
console.log(fallas ? `\n${fallas} FALLA(S)` : '\nTodo OK');
process.exit(fallas ? 1 : 0);
