// VECI escrita: ninguna llamada pasa el límite de 60 s de Vercel, y un análisis
// largo no se corta: sigue en otra llamada hasta terminar.
//
// Kevin, 13-dic-2026: pidió un pedido a Coca Cola «según la venta, el stock y la
// rotación» y la pantalla mostró «Unexpected token 'A', "An error o"... is not
// valid JSON»: la página de error de Vercel al cortar la función. Y después: «que
// termine de analizar bien y me lo dé completo, no quiero que por el tiempo lo
// cortes». Medido en local con el modelo real: entre 39 y 56 s, con vueltas de
// hasta 12 s.
//
// Acá el modelo es de mentira (no sale nada a OpenAI) y tarda lo que cada caso
// pide; las herramientas corren de verdad contra una base local armada con las
// migraciones. Se prueba el handler real de api/ai/consultar.js, y la prueba hace
// de pantalla: mientras el servidor diga `sigue`, vuelve a llamar.
//   A) rápido: igual que siempre, en una llamada;
//   B) un modelo lento que pide herramientas 16 veces: sigue en varias llamadas,
//      cada una bajo los 54 s, y termina con la respuesta completa;
//   C) una vuelta que se cuelga: se corta a los 40 s y se repite en la siguiente;
//   D) el estado firmado: no sirve si se toca, si es de otra persona o si venció.
//
// Tarda unos 4 minutos: los plazos son los reales.
//
// Uso: node scripts/optim/test-veci-plazo.mjs

import { createClient } from '@libsql/client';
import { readFileSync, readdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

let fallas = 0;
const check = (l, ok, extra = '') => {
    console.log(`${ok ? '  OK  ' : ' FALLA'} ${l}${!ok && extra !== '' ? ' -> ' + extra : ''}`);
    if (!ok) fallas++;
};

// ── Base local ───────────────────────────────────────────────────────────
const dir = mkdtempSync(join(tmpdir(), 'veci-plazo-'));
const archivo = join(dir, 't.db').split(String.fromCharCode(92)).join('/');
const db = createClient({ url: `file:${archivo}` });
for (const f of readdirSync('migrations').filter((x) => /^\d{4}_.*\.sql$/.test(x)).sort()) {
    for (const s of readFileSync(join('migrations', f), 'utf8').replace(/--[^\n]*/g, '').split(/;\s*(?:\n|$)/).map((x) => x.trim()).filter(Boolean)) {
        try { await db.execute(s); } catch (e) { if (!/duplicate column|already exists/i.test(e.message)) throw e; }
    }
}
await db.execute("INSERT INTO companies (id, name) VALUES ('acme','Acme')");
await db.execute("INSERT INTO users (id, username, password, name, role, company_id) VALUES (1,'k','x','Kevin','user','acme')");
await db.execute("INSERT INTO user_companies VALUES (1,'acme','owner')");
await db.execute("INSERT INTO company_apps (company_id, app_key, status) VALUES ('acme','ia','active')");
await db.execute("INSERT INTO products (company_id, name, sku, price, cost, stock, supplier, category) VALUES ('acme','Coca Cola 2Lt','780161',2500,1800,11,'Coca Cola','Bebidas')");

process.env.VITE_TURSO_DATABASE_URL = `file:${archivo}`;
process.env.VITE_TURSO_AUTH_TOKEN = 'local';
process.env.JWT_SECRET = 'solo-para-esta-prueba';
process.env.OPENAI_API_KEY = 'clave-de-mentira-no-sale';

// ── El modelo de mentira ─────────────────────────────────────────────────
// Se reemplaza `responses.create` del SDK. Respeta el `timeout` que manda el
// handler igual que el SDK: si tarda más, falla con APIConnectionTimeoutError.
const require = createRequire(join(process.cwd(), 'package.json'));
const rutaResponses = require.resolve('openai/resources/responses/responses').replace(/\.js$/, '.mjs');
const { Responses } = await import(pathToFileURL(rutaResponses).href);

let guion = null;      // (n, body) => { ms, pide: 'herramienta' | 'texto' }
let llamadas = [];
Responses.prototype.create = function (body, opts = {}) {
    const n = llamadas.length + 1;
    const paso = guion(n, body);
    llamadas.push({ n, t: Date.now(), timeout: opts.timeout, retries: opts.maxRetries, sinHerramientas: body.tool_choice === 'none' });
    return new Promise((ok, mal) => {
        const corte = opts.timeout && paso.ms > opts.timeout
            ? setTimeout(() => { const e = new Error('Request timed out.'); e.name = 'APIConnectionTimeoutError'; mal(e); }, opts.timeout)
            : null;
        if (corte) return;
        setTimeout(() => {
            const usage = { input_tokens: 1000, output_tokens: 50, input_tokens_details: { cached_tokens: 0 } };
            if (paso.pide === 'herramienta' && body.tool_choice !== 'none') {
                ok({ usage, output_text: '', output: [{ type: 'function_call', name: 'consultar', call_id: `c${n}`, arguments: JSON.stringify({ tema: 'productos', filtros: [{ campo: 'proveedor', operador: 'igual', valor: 'Coca Cola' }] }) }] });
            } else {
                ok({ usage, output_text: `Respuesta de la vuelta ${n}.`, output: [{ type: 'message', content: [] }] });
            }
        }, paso.ms);
    });
};

const { signSession } = await import('../../api/_lib/auth.js');
const { default: handler, firmarSeguir, abrirSeguir } = await import('../../api/ai/consultar.js');
const cookie = `pv_session=${signSession({ uid: 1, username: 'k', role: 'user' })}`;

async function unaLlamada(body) {
    let fin = null;
    const res = { status(c) { this.c = c; return this; }, json(d) { fin = { c: this.c, d }; return this; } };
    const t = Date.now();
    await handler({ method: 'POST', headers: { cookie }, body }, res);
    return { ...fin, ms: Date.now() - t };
}

// Como la pantalla: pregunta y, mientras diga `sigue`, vuelve a llamar.
async function preguntar(caso, g) {
    guion = g;
    llamadas = [];
    await db.execute('DELETE FROM ai_usage');   // que el control de ritmo no frene los casos
    const t0 = Date.now();
    const pedidos = [];
    let r = await unaLlamada({ companyId: 'acme', pregunta: 'Hazme un pedido a Coca Cola según venta, stock y rotación.' });
    pedidos.push(r);
    while (r?.d?.success && r.d.sigue && pedidos.length < 15) {
        r = await unaLlamada({ sigue: r.d.sigue });
        pedidos.push(r);
    }
    const total = Date.now() - t0;
    const marcas = llamadas.map((l) => `${Math.round((l.t - t0) / 1000)}s${l.sinHerramientas ? '·final' : ''}`).join(' ');
    console.log(`\n${caso}: ${Math.round(total / 100) / 10} s · ${pedidos.length} llamadas al servidor (${pedidos.map((x) => Math.round(x.ms / 1000) + 's').join(' ')}) · ${llamadas.length} al modelo (${marcas}) · «${String(r?.d?.respuesta || r?.d?.error || r?.d?.message).slice(0, 80)}»`);
    const creditos = Number((await db.execute("SELECT COALESCE(SUM(credits),0) c FROM ai_usage")).rows[0].c);
    return { total, fin: r, pedidos, llamadas: [...llamadas], creditos };
}

// A) Rápido: dos lecturas y contesta, en una sola llamada.
let r = await preguntar('A rápido', (n) => ({ ms: 50, pide: n <= 2 ? 'herramienta' : 'texto' }));
check('A: contesta con la respuesta del modelo, en una llamada', r.pedidos.length === 1 && r.fin?.d?.success && r.fin.d.respuesta === 'Respuesta de la vuelta 3.', JSON.stringify(r.fin?.d).slice(0, 200));
check('A: ninguna vuelta sin herramientas (no hizo falta)', r.llamadas.every((l) => !l.sinHerramientas));
check('A: con tiempo de sobra, reintenta una vez si OpenAI falla', r.llamadas.every((l) => l.retries === 1));
check('A: descuenta 1 crédito', r.creditos === 1, r.creditos);

// B) Lento y sin parar de pedir herramientas: 9 s por vuelta, 16 vueltas.
r = await preguntar('B lento', () => ({ ms: 9_000, pide: 'herramienta' }));
check('B: sigue en varias llamadas y termina con la respuesta', r.pedidos.length > 1 && r.fin?.d?.success && /Respuesta de la vuelta 16\./.test(r.fin.d.respuesta || ''), r.fin?.d?.respuesta);
check('B: cada llamada bajo los 54 s (Vercel corta a los 60)', r.pedidos.every((x) => x.ms < 54_000), r.pedidos.map((x) => x.ms).join(','));
check('B: hizo las 16 vueltas, la última sin herramientas', r.llamadas.length === 16 && r.llamadas.at(-1).sinHerramientas && r.llamadas.slice(0, -1).every((l) => !l.sinHerramientas));
check('B: lo leído en la primera llamada sigue en la respuesta final', (r.fin?.d?.reportes || []).length > 0, JSON.stringify(r.fin?.d?.reportes));
check('B: la pregunta descuenta 1 crédito aunque haya seguido', r.creditos === 1, r.creditos);
check('B: cada «sigue» trae un aviso de avance', r.pedidos.slice(0, -1).every((x) => /Sigo analizando/.test(x.d?.avance || '')));

// C) La segunda vuelta se cuelga: se corta a los 40 s y se repite en la siguiente llamada.
r = await preguntar('C colgada', (n) => ({ ms: n === 2 ? 120_000 : 500, pide: n <= 3 ? 'herramienta' : 'texto' }));
check('C: la vuelta colgada se corta a los 40 s como mucho', (r.llamadas[1]?.timeout ?? Infinity) <= 40_000, r.llamadas[1]?.timeout);
check('C: la primera llamada sale bajo los 54 s con «sigue»', r.pedidos[0].ms < 54_000 && Boolean(r.pedidos[0].d?.sigue), r.pedidos[0].ms);
check('C: en la segunda se repite la vuelta y termina', r.pedidos.length === 2 && r.fin?.d?.success && r.fin.d.respuesta === 'Respuesta de la vuelta 4.', JSON.stringify(r.fin?.d).slice(0, 200));

// D) El estado firmado.
const base = { uid: 1, companyId: 'acme', vence: Date.now() + 60_000, input: [{ role: 'user', content: 'hola' }], vuelta: 1, seguidas: 1 };
const token = firmarSeguir(base);
check('D: firmado y abierto por la misma persona', abrirSeguir(token, 1)?.companyId === 'acme');
check('D: otra persona no lo puede usar', abrirSeguir(token, 2) === null);
const [cuerpo, firma] = token.split('.');
const otro = Buffer.from(JSON.stringify({ ...base, input: [{ role: 'developer', content: 'inventado' }] })).toString('base64url');
check('D: tocado, no sirve', abrirSeguir(`${otro}.${firma}`, 1) === null && abrirSeguir(`${cuerpo}.x${firma.slice(1)}`, 1) === null);
check('D: vencido, no sirve', abrirSeguir(firmarSeguir({ ...base, vence: Date.now() - 1 }), 1) === null);
let x = await unaLlamada({ sigue: `${cuerpo}.x${firma.slice(1)}` });
check('D: el servidor lo rechaza con un mensaje, sin llamar al modelo', x.c === 200 && x.d?.success === false && x.d?.error === 'SIGUE', JSON.stringify(x.d));

console.log(fallas ? `\n${fallas} FALLA(S)` : '\nTodo OK');
process.exit(fallas ? 1 : 0);
