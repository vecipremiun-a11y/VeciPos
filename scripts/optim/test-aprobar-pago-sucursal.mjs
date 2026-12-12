// Aprobar el pago de una sucursal adicional (tarifa branch_extra).
//
// El 12-dic-2026 aprobar ese pago en Admin → Pagos falló con "FOREIGN KEY
// constraint failed": en poskem `subscriptions.plan_id` apunta a
// `subscription_plans`, que solo tenía 'monthly' y 'yearly'. La migración 0046
// agrega los planes v2.
//
// Corre el handler REAL de api/admin/actions.js contra una base local en un
// archivo temporal, con el esquema de poskem copiado tal cual (llave foránea
// incluida). Nunca toca producción: las variables de Turso apuntan al archivo.
//
//   node scripts/optim/test-aprobar-pago-sucursal.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createClient } from '@libsql/client';

const archivo = path.join(os.tmpdir(), `prueba-aprobar-pago-${Date.now()}.db`);
process.env.VITE_TURSO_DATABASE_URL = 'file:' + archivo.replace(/\\/g, '/');
process.env.VITE_TURSO_AUTH_TOKEN = 'local';
process.env.JWT_SECRET = 'clave-de-prueba-local-no-es-real';

const db = createClient({ url: process.env.VITE_TURSO_DATABASE_URL });
let fallos = 0;
const ok = (cond, texto) => { console.log(`${cond ? 'OK   ' : 'FALLA'} ${texto}`); if (!cond) fallos++; };

// Esquema de poskem, copiado de sqlite_master (solo lo que usa la aprobación).
await db.executeMultiple(`
PRAGMA foreign_keys = ON;
CREATE TABLE companies (id TEXT PRIMARY KEY, name TEXT NOT NULL, status TEXT DEFAULT 'active', plan TEXT, subscription_id TEXT, access_until TEXT, parent_company_id TEXT);
CREATE TABLE subscription_plans (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, price REAL NOT NULL, currency TEXT DEFAULT 'CLP',
    frequency TEXT NOT NULL, description TEXT, features TEXT, is_active INTEGER DEFAULT 1,
    created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')));
CREATE TABLE subscriptions (
    id TEXT PRIMARY KEY, company_id TEXT NOT NULL, plan_id TEXT NOT NULL, status TEXT DEFAULT 'pending',
    amount REAL NOT NULL, currency TEXT DEFAULT 'CLP', current_period_start TEXT, current_period_end TEXT,
    trial_end TEXT, cancelled_at TEXT, created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (company_id) REFERENCES companies(id),
    FOREIGN KEY (plan_id) REFERENCES subscription_plans(id));
CREATE TABLE payments (id TEXT PRIMARY KEY, company_id TEXT, amount REAL, currency TEXT, status TEXT, payment_method TEXT,
    description TEXT, plan_id TEXT, billing_cycle TEXT, subscription_id TEXT, updated_at TEXT, created_at TEXT);
INSERT INTO subscription_plans (id, name, price, frequency) VALUES ('monthly', 'Plan Mensual', 30000, 'monthly'), ('yearly', 'Plan Anual', 300000, 'yearly');
INSERT INTO companies (id, name, status, plan) VALUES ('principal', 'Principal', 'active', 'professional');
INSERT INTO companies (id, name, status, plan, parent_company_id) VALUES ('sucursal', 'veci 2', 'pending_payment', 'professional', 'principal');
INSERT INTO payments (id, company_id, amount, currency, status, payment_method, description, plan_id, billing_cycle, created_at)
    VALUES ('pago-1', 'sucursal', 20000, 'CLP', 'pending', 'transfer', 'Transferencia: Sucursal adicional (Mensual)', 'branch_extra', 'monthly', '2026-12-12T18:32:11Z');
`);

const { signSession } = await import('../../api/_lib/auth.js');
const { default: handler } = await import('../../api/admin/actions.js');
const cookie = `pv_session=${signSession({ uid: 1, role: 'super_admin' })}`;
const aprobar = async (paymentId) => {
    let salida = null;
    const res = { status: () => res, json: (x) => { salida = x; return res; } };
    await handler({ method: 'POST', headers: { cookie }, body: { action: 'approvePayment', paymentId } }, res);
    return salida;
};
const empresa = async () => (await db.execute("SELECT status, plan, subscription_id, access_until FROM companies WHERE id = 'sucursal'")).rows[0];
const pago = async () => (await db.execute("SELECT status, subscription_id FROM payments WHERE id = 'pago-1'")).rows[0];

// 1) Sin la migración: reproduce el error de Kevin y no deja nada a medias.
let r = await aprobar('pago-1');
ok(r?.success === false && /FOREIGN KEY/i.test(r?.error || ''), `sin la migración falla como en la pantalla: ${r?.error}`);
ok((await empresa()).status === 'pending_payment', 'la sucursal sigue pendiente de pago (no quedó a medias)');
ok((await pago()).status === 'pending', 'el pago sigue pendiente: se puede volver a aprobar');
ok(Number((await db.execute('SELECT COUNT(*) n FROM subscriptions')).rows[0].n) === 0, 'no quedó ninguna suscripción suelta');

// 2) Se aplica la migración 0046 tal cual está en el repo.
const sql = fs.readFileSync(new URL('../../migrations/0046_subscription_plans_v2.sql', import.meta.url), 'utf8');
await db.executeMultiple(sql);
const planes = (await db.execute('SELECT id FROM subscription_plans ORDER BY id')).rows.map((x) => x.id);
ok(['branch_extra', 'professional', 'standard', 'basico', 'medium', 'pro'].every((p) => planes.includes(p)), `planes después: ${planes.join(', ')}`);

// 3) Idempotente: correrla dos veces no rompe ni duplica.
await db.executeMultiple(sql);
ok(Number((await db.execute('SELECT COUNT(*) n FROM subscription_plans')).rows[0].n) === planes.length, 'correrla otra vez no duplica');

// 4) Con la migración, aprobar funciona y activa la sucursal.
r = await aprobar('pago-1');
ok(r?.success === true, `con la migración se aprueba: ${JSON.stringify(r)}`);
const e = await empresa();
const p = await pago();
ok(e.status === 'active', 'la sucursal queda activa');
ok(e.plan === 'professional', 'con plan Profesional (la sucursal adicional es Profesional)');
ok(!!e.subscription_id && e.subscription_id === p.subscription_id, 'empresa y pago apuntan a la misma suscripción');
ok(p.status === 'approved', 'el pago queda aprobado');
const sub = (await db.execute('SELECT plan_id, amount, status FROM subscriptions')).rows[0];
ok(sub?.plan_id === 'branch_extra' && Number(sub.amount) === 20000 && sub.status === 'active', `suscripción: ${JSON.stringify(sub)}`);
const dias = (new Date(e.access_until) - Date.now()) / 86400000;
ok(dias > 27 && dias < 32, `acceso hasta dentro de un mes (${dias.toFixed(1)} días)`);

// 5) Los otros planes que puede traer un pago también pasan la llave foránea.
for (const plan of ['standard', 'professional', 'basico', 'medium', 'pro']) {
    await db.execute({ sql: "INSERT INTO companies (id, name, status) VALUES (?, ?, 'pending_payment')", args: [`c-${plan}`, plan] });
    await db.execute({ sql: "INSERT INTO payments (id, company_id, amount, currency, status, plan_id, billing_cycle) VALUES (?, ?, 1, 'CLP', 'pending', ?, 'annual')", args: [`p-${plan}`, `c-${plan}`, plan] });
    const x = await aprobar(`p-${plan}`);
    ok(x?.success === true, `aprobar un pago de plan "${plan}" (anual)`);
}

db.close();
try { fs.unlinkSync(archivo); } catch { /* Windows puede tenerlo tomado */ }
console.log(fallos ? `\n${fallos} FALLA(S)` : '\nTodo OK');
process.exit(fallos ? 1 : 0);
