// «Con fechas reales» en el Resumen de Administración (Kevin, 9-dic-2026): «los
// gastos no son así: el día 3 pago el arriendo y el 1 y el 2 no tengo gastos».
// La utilidad bruta de cada día suma y cada pago resta el día en que se hizo.
//
// Revisa lo que manda el servidor (financeBootstrap → pagos): qué pagos entran,
// con qué día y de qué tipo. Contra una base local con todas las migraciones;
// no toca ninguna base real.
//
//   node scripts/optim/test-pagos-reales.mjs

import { createClient } from '@libsql/client';
import { readFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { financeActions as F } from '../../api/_lib/financeActions.js';
import { personalActions as PE } from '../../api/_lib/personalActions.js';

let fallas = 0;
const check = (l, ok, extra = '') => {
    console.log(`${ok ? '  OK  ' : ' FALLA'} ${l}${extra ? ' -> ' + extra : ''}`);
    if (!ok) fallas++;
};

const dir = mkdtempSync(join(tmpdir(), 'pagos-reales-'));
const db = createClient({ url: `file:${join(dir, 't.db').split(String.fromCharCode(92)).join('/')}` });
try {
    for (const f of readdirSync('migrations').filter((x) => /^\d{4}_.*\.sql$/.test(x)).sort()) {
        const sql = readFileSync(join('migrations', f), 'utf8').replace(/--[^\n]*/g, '');
        for (const s of sql.split(/;\s*(?:\n|$)/).map((x) => x.trim()).filter(Boolean)) {
            try { await db.execute(s); } catch (e) {
                if (!/duplicate column|already exists/i.test(e.message)) throw e;
            }
        }
    }
    const q = (sql, args = []) => db.execute({ sql, args });
    await q("INSERT INTO companies (id, name) VALUES ('acme', 'Acme'), ('otra', 'Otra')");
    await q("INSERT INTO users (id, username, password, name, role) VALUES (1, 'kevin', 'x', 'Kevin', 'owner'), (2, 'ana', 'x', 'Ana Pérez', 'user')");
    const S = { uid: 1, username: 'kevin', role: 'super_admin' };
    const dic = { startDate: '2026-12-01', endDate: '2026-12-31' };
    const nov = { startDate: '2026-11-01', endDate: '2026-11-30' };

    // Ventas: utilidad bruta del 1 al 4 de diciembre.
    for (const [day, profit] of [['2026-12-01', 200000], ['2026-12-02', 200000], ['2026-12-03', 200000], ['2026-12-04', 150000]]) {
        await q("INSERT INTO product_daily_profit (company_id, product_id, day, total_quantity, total_revenue, total_cost, total_tax, total_profit) VALUES ('acme', 1, ?, 10, ?, ?, 0, ?)", [day, profit * 4, profit * 3, profit]);
    }

    // Arriendo: cuenta mensual de $450.000 que vence el 3 y se paga ese día.
    let r = await F.recurringSave(db, 'acme', S, { data: { description: 'Arriendo', amount: 450000, start_date: '2026-01-01', due_day: 3 } });
    check('crea el arriendo', r.success, r.error);
    await q("UPDATE recurring_expenses SET created_at = '2026-10-01T12:00:00Z'");
    const arriendo = Number((await q("SELECT id FROM recurring_expenses WHERE description = 'Arriendo'")).rows[0].id);
    r = await F.expensePay(db, 'acme', S, { data: { recurring_expense_id: arriendo, period_key: '2026-12', amount: 450000, payment_method: 'Transferencia', paid_at: '2026-12-03' } });
    check('paga el arriendo de diciembre el día 3', r.success, r.error);
    // El de noviembre se pagó atrasado, el 2 de diciembre: es plata que salió en diciembre.
    r = await F.expensePay(db, 'acme', S, { data: { recurring_expense_id: arriendo, period_key: '2026-11', amount: 440000, payment_method: 'Transferencia', paid_at: '2026-12-02' } });
    check('paga el arriendo de noviembre, atrasado, el 2 de diciembre', r.success, r.error);

    // Gastos sueltos: uno pagado (con categoría), uno pendiente y uno anulado.
    await F.financeBootstrap(db, 'acme', S, dic);   // crea las categorías de siempre
    const cat = Number((await q("SELECT id FROM expense_categories WHERE company_id = 'acme' AND name = 'Mantención'")).rows[0].id);
    r = await F.expenseSave(db, 'acme', S, { data: { description: 'Arreglo refrigerador', amount: 80000, expense_date: '2026-12-04', status: 'paid', category_id: cat } });
    check('gasto pagado el 4', r.success, r.error);
    r = await F.expenseSave(db, 'acme', S, { data: { description: 'Gas', amount: 30000, expense_date: '2026-12-04', due_date: '2026-12-20', status: 'pending' } });
    check('gasto pendiente', r.success, r.error);
    r = await F.expenseSave(db, 'acme', S, { data: { description: 'Anulado', amount: 99999, expense_date: '2026-12-04', status: 'cancelled' } });
    check('gasto anulado', r.success, r.error);
    // Uno pagado en noviembre: no es de diciembre.
    await F.expenseSave(db, 'acme', S, { data: { description: 'Pintura', amount: 50000, expense_date: '2026-11-20', status: 'paid' } });
    // Uno de otra empresa, el mismo día.
    await F.expenseSave(db, 'otra', S, { data: { description: 'Ajeno', amount: 70000, expense_date: '2026-12-04', status: 'paid' } });
    // Uno viejo con la fecha de pago guardada con hora.
    await q("INSERT INTO business_expenses (company_id, description, amount, expense_date, paid_at, status, created_at, updated_at) VALUES ('acme', 'Con hora', 1000, '2026-12-01', '2026-12-01T15:30:00.000Z', 'paid', 'x', 'x')");

    // Adelanto de sueldo a Ana el 4.
    r = await PE.advanceCreate(db, 'acme', S, { data: { user_id: 2, amount: 60000, date: '2026-12-04' } });
    check('adelanto a Ana el 4', r.success, r.error);

    const b = await F.financeBootstrap(db, 'acme', S, dic);
    const pagos = b.pagos || [];
    const resumen = pagos.map((p) => `${p.dia.slice(8)} ${p.texto} ${p.monto} ${p.tipo}`);
    console.log('       ', resumen.join(' | '));
    const hay = (dia, texto, monto, tipo) => pagos.some((p) => p.dia === dia && p.texto === texto && p.monto === monto && p.tipo === tipo);
    check('el arriendo de diciembre resta el día 3', hay('2026-12-03', 'Arriendo', 450000, 'cuenta'));
    check('el de noviembre resta el día en que se pagó (2 de diciembre)', hay('2026-12-02', 'Arriendo', 440000, 'cuenta'));
    check('el gasto pagado resta el 4, con su categoría', pagos.some((p) => p.dia === '2026-12-04' && p.texto === 'Arreglo refrigerador' && p.tipo === 'gasto' && p.categoria === 'Mantención'));
    check('el adelanto resta el 4, con el nombre', hay('2026-12-04', 'Adelanto · Ana Pérez', 60000, 'adelanto'));
    check('la fecha con hora se lee como día', hay('2026-12-01', 'Con hora', 1000, 'gasto'));
    check('lo pendiente no resta (todavía no salió)', !pagos.some((p) => p.texto === 'Gas'));
    check('lo anulado no resta', !pagos.some((p) => p.texto === 'Anulado'));
    check('lo pagado en noviembre no es de diciembre', !pagos.some((p) => p.texto === 'Pintura'));
    check('otra empresa no se mezcla', !pagos.some((p) => p.texto === 'Ajeno'));
    check('ordenados por día', pagos.every((p, i) => i === 0 || pagos[i - 1].dia <= p.dia));
    check('son 5 pagos', pagos.length === 5, String(pagos.length));

    // Lo que se ve en el gráfico (la misma cuenta que hace la pantalla).
    const utilidad = new Map(b.dailySeries.map((d) => [d.day, d.grossProfit]));
    let queda = 0;
    const porDia = [];
    for (let d = 1; d <= 4; d++) {
        const key = `2026-12-0${d}`;
        queda += (utilidad.get(key) || 0) - pagos.filter((p) => p.dia === key).reduce((a, p) => a + p.monto, 0);
        porDia.push(queda);
    }
    // 1: 200.000 − 1.000 · 2: +200.000 − 440.000 · 3: +200.000 − 450.000 · 4: +150.000 − 80.000 − 60.000
    check('te va quedando: 199.000, −41.000, −291.000, −281.000', JSON.stringify(porDia) === JSON.stringify([199000, -41000, -291000, -281000]), JSON.stringify(porDia));

    const bn = await F.financeBootstrap(db, 'acme', S, nov);
    check('noviembre: solo lo pagado en noviembre', bn.pagos.length === 1 && bn.pagos[0].texto === 'Pintura', JSON.stringify(bn.pagos));
    check('el gas pendiente sigue en Vencimientos (para «Falta pagar»)', b.obligations.some((o) => o.description === 'Gas' && o.dueDate === '2026-12-20'));
} finally {
    db.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows: el archivo puede seguir tomado */ }
}

console.log(fallas ? `\n${fallas} falla(s)` : '\nTodo OK');
process.exit(fallas ? 1 : 0);
