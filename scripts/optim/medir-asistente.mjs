// ¿Cuántas filas lee la revisión diaria del asistente? (Turso cobra filas
// recorridas, y es lo que está al borde del límite.)
//
// Base LOCAL con un volumen parecido al de un minimarket grande; no toca ninguna
// base real. libsql local no informa filas leídas, así que se cuentan las que
// recorre cada índice y se multiplican por 2 (índice + tabla): es un techo.
//
//   node scripts/optim/medir-asistente.mjs

import { createClient } from '@libsql/client';
import { readFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { revisarNegocio, sumarDias } from '../../api/_lib/asistenteDiario.js';

const HOY = '2026-12-03';
const PRODUCTOS = 4360, POR_DIA = 400, DIAS = 365, VENTAS_DIA = 200, COMPRAS = 3000, RENGLONES = 12;
const dir = mkdtempSync(join(tmpdir(), 'medir-'));
const db = createClient({ url: `file:${join(dir, 'm.db').split(String.fromCharCode(92)).join('/')}` });
for (const f of readdirSync('migrations').filter((x) => /^\d{4}_.*\.sql$/.test(x)).sort()) {
    for (const s of readFileSync(join('migrations', f), 'utf8').replace(/--[^\n]*/g, '').split(/;\s*(?:\n|$)/).map((x) => x.trim()).filter(Boolean)) {
        try { await db.execute(s); } catch (e) { if (!/duplicate column|already exists/i.test(e.message)) throw e; }
    }
}
const serie = (n) => `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${n - 1})`;
await db.execute("INSERT INTO companies (id, name) VALUES ('acme', 'Acme')");
await db.execute(`${serie(PRODUCTOS)} INSERT INTO products (id, name, price, stock, category, sku, cost, tax_rate, unit, company_id)
    SELECT i + 1, 'Producto ' || i, 1190, 20, 'x', 's' || i, 700, 19, 'Und', 'acme' FROM n`);
await db.execute(`${serie(DIAS * POR_DIA)} INSERT INTO product_daily_profit (company_id, product_id, day, total_quantity, total_revenue, total_cost, total_profit)
    SELECT 'acme', (i * 7919) % ${PRODUCTOS} + 1, date('${HOY}', '-' || (i / ${POR_DIA} + 1) || ' day'), 3, 3570, 2100, 900 FROM n WHERE true
    ON CONFLICT DO NOTHING`);
await db.execute(`${serie(DIAS)} INSERT INTO sales_daily_summary (company_id, day, total_sales, total_orders) SELECT 'acme', date('${HOY}', '-' || (i + 1) || ' day'), 900000, ${VENTAS_DIA} FROM n`);
await db.execute(`${serie(DIAS * 14)} INSERT INTO hourly_sales_stats (id, company_id, date, hour, total_sales, total_amount, created_at, updated_at)
    SELECT 'h' || i, 'acme', date('${HOY}', '-' || (i / 14 + 1) || ' day'), 8 + i % 14, 10, 60000, 'x', 'x' FROM n`);
await db.execute(`${serie(DIAS * VENTAS_DIA)} INSERT INTO sales (date, total, items, payment_method, status, client_id, company_id, payment_due_date, amount_paid)
    SELECT date('${HOY}', '-' || (i / ${VENTAS_DIA} + 1) || ' day') || 'T15:00:00Z', 4500, '[]', CASE WHEN i % 100 = 0 THEN 'Crédito' ELSE 'Efectivo' END,
           CASE WHEN i % 300 = 0 THEN 'completed' ELSE 'paid' END, CASE WHEN i % 100 = 0 THEN i % 60 + 1 END, 'acme', '2026-11-01T00:00:00Z', 0 FROM n`);
await db.execute(`${serie(COMPRAS)} INSERT INTO purchases (id, supplier_name, date, total, items, is_credit, status, company_id) SELECT i + 1, 'P' || (i % 60), date('${HOY}', '-' || (i % ${DIAS}) || ' day'), 100000, '[]', i % 3 = 0, 'completed', 'acme' FROM n`);
await db.execute(`${serie(COMPRAS * RENGLONES)} INSERT INTO purchase_items (purchase_id, company_id, product_id, name, quantity, cost, purchase_date, created_at)
    SELECT i / ${RENGLONES} + 1, 'acme', (i * 31) % ${PRODUCTOS} + 1, 'x', 10, 700 + (i % 5) * 20, date('${HOY}', '-' || ((i / ${RENGLONES}) % ${DIAS}) || ' day'), 'x' FROM n`);
await db.execute(`${serie(2500)} INSERT INTO product_lots (product_id, expiry_date, quantity, cost, company_id) SELECT i % ${PRODUCTOS} + 1, date('${HOY}', (i % 400 - 30) || ' day'), 5, 700, 'acme' FROM n`);
await db.execute(`${serie(1500)} INSERT INTO cash_registers (user_id, status, opening_time, closing_time, difference, company_id) SELECT 1, 'closed', '2026-11-01', '2026-11-01', 0, 'acme' FROM n`);

const n = async (sql) => Number((await db.execute(sql)).rows[0].n);
const filas = {
    'ventas por día (35 días)': await n(`SELECT COUNT(*) n FROM sales_daily_summary WHERE company_id='acme' AND day BETWEEN '${sumarDias(HOY, -35)}' AND '${HOY}'`),
    'productos vendidos, 28 días': await n(`SELECT COUNT(*) n FROM product_daily_profit WHERE company_id='acme' AND day BETWEEN '${sumarDias(HOY, -28)}' AND '${HOY}'`),
    'productos de ayer': POR_DIA,
    'horas (5 días)': 5 * 14,
    'stock de los que se venden': await n(`SELECT COUNT(*) n FROM (SELECT product_id FROM product_daily_profit WHERE company_id='acme' AND day >= '${sumarDias(HOY, -28)}' GROUP BY +product_id)`),
    'lotes, 15 días': await n(`SELECT COUNT(*) n FROM product_lots WHERE company_id='acme' AND quantity > 0 AND expiry_date BETWEEN '${sumarDias(HOY, -7)}' AND '${sumarDias(HOY, 7)}'`),
    'facturas de compra, 150 días': await n(`SELECT COUNT(*) n FROM purchases WHERE company_id='acme' AND date >= '${sumarDias(HOY, -150)}'`),
    'ventas a crédito abiertas': await n("SELECT COUNT(*) n FROM sales WHERE company_id='acme' AND payment_method='Crédito' AND client_id IS NOT NULL AND status NOT IN ('paid','cancelled')"),
    'cajas': 30,
    'renglones comprados, 7 días (con su compra anterior)': 2 * Math.min(600, await n(`SELECT COUNT(*) n FROM purchase_items WHERE company_id='acme' AND purchase_date >= '${sumarDias(HOY, -7)}'`)),
    'precio anterior de los que subieron': 40 * 35,
    'cuentas, vacaciones y guardado': 200,
};
const t = performance.now();
const avisos = await revisarNegocio(db, 'acme', { hoy: HOY, tz: 'America/Santiago' });
const ms = performance.now() - t;
const suma = Object.values(filas).reduce((a, b) => a + b, 0);
for (const [k, v] of Object.entries(filas)) console.log(`${String(v).padStart(8)}  ${k}`);
console.log(`${String(suma).padStart(8)}  filas por revisión; techo ×2 = ${suma * 2}`);
console.log(`Al mes: ${(suma * 2 * 30 / 1e6).toFixed(2)} M por empresa que abre la app todos los días (límite del plan: 2.500 M)`);
console.log(`Una consulta a la historia completa habría leído ${DIAS * POR_DIA} filas solo en productos.`);
// Para comparar: lo que recorren las consultas de dashboard() en api/data/actions.js,
// que se repiten cada 60 s: utilidad del día, más vendidos (con su producto), mes,
// últimas ventas y sin stock.
console.log(`Un refresco del Dashboard: unas ${Number(HOY.slice(8)) + POR_DIA * 3 + 40} filas.`);
console.log(`Tiempo local: ${Math.round(ms)} ms, ${avisos.length} avisos.`);
db.close();
try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows la suelta después */ }
