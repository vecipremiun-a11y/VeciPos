// La voz de VECI: Realtime escucha y habla, luna contesta (3-dic-2026, «mini + luna»).
//
// Lo principal:
//   · El servidor abre la llamada con la clave permanente y al navegador no le
//     llega ninguna clave. Los candados de siempre (login, empresa, rol, licencia,
//     ritmo, cupo, tope de voz) van antes de gastar.
//   · La voz no tiene datos ni herramientas del negocio: toda pregunta va a luna
//     (consultarVeci → /api/ai/consultar) y lee la respuesta con las cifras ya en
//     palabras. En pantalla queda el texto de luna, no lo que dijo la voz.
//   · Solo se confirma con un «sí» de verdad (la transcripción). El consumo de la
//     voz se anota aparte, sin crédito; cada pregunta a luna se cobra allá.
//   · VECI_VOZ=apagada apaga la voz. Sin la 0044 nada se rompe.
//
// Contra una base local con las migraciones y un OpenAI falso. No toca ninguna
// base real ni OpenAI.
//
//   node scripts/optim/test-veci.mjs

import { createClient } from '@libsql/client';
import { readFileSync, readdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let fallas = 0;
const check = (l, ok, extra = '') => {
    console.log(`${ok ? '  OK  ' : ' FALLA'} ${l}${!ok && extra !== '' ? ' -> ' + extra : ''}`);
    if (!ok) fallas++;
};
const espera = (ms) => new Promise((r) => setTimeout(r, ms));

async function baseLocal(archivo, hasta = Infinity) {
    const db = createClient({ url: `file:${archivo}` });
    for (const f of readdirSync('migrations').filter((x) => /^\d{4}_.*\.sql$/.test(x)).sort()) {
        if (Number(f.slice(0, 4)) > hasta) continue;
        for (const s of readFileSync(join('migrations', f), 'utf8').replace(/--[^\n]*/g, '').split(/;\s*(?:\n|$)/).map((x) => x.trim()).filter(Boolean)) {
            try { await db.execute(s); } catch (e) { if (!/duplicate column|already exists/i.test(e.message)) throw e; }
        }
    }
    await db.execute("INSERT INTO companies (id, name) VALUES ('acme','Acme'),('otra','Otra'),('sinapp','Sin App')");
    await db.execute("INSERT INTO users (id, username, password, name, role, company_id) VALUES (1,'k','x','Kevin','user','acme'),(3,'z','x','Otro','user','otra'),(4,'c','x','Cajera','user','acme'),(6,'s','x','Sofía','user','sinapp')");
    await db.execute("INSERT INTO user_companies VALUES (1,'acme','owner'),(3,'otra','owner'),(4,'acme','Cajero'),(6,'sinapp','owner')");
    await db.execute("INSERT INTO company_apps (company_id, app_key, status) VALUES ('acme','ia','active'),('otra','ia','active')");
    return db;
}

const dir = mkdtempSync(join(tmpdir(), 'veci-'));
const archivo = join(dir, 't.db').split(String.fromCharCode(92)).join('/');
const db = await baseLocal(archivo);
const q = (sql, args = []) => db.execute({ sql, args });

process.env.VITE_TURSO_DATABASE_URL = `file:${archivo}`;
process.env.VITE_TURSO_AUTH_TOKEN = 'local';
process.env.JWT_SECRET = 'solo-para-esta-prueba';
process.env.OPENAI_API_KEY = 'sk-prueba-NO-DEBE-SALIR';

const { signSession } = await import('../../api/_lib/auth.js');
const veci = await import('../../api/ai/veci.js');
const guards = await import('../../api/_lib/aiGuards.js');
const { costoDe, VOZ_MINUTOS_MES } = guards;
const { modeloDeVeci } = veci;
const { consultar } = await import('../../api/_lib/asistenteConsultas.js');
const { definirHerramientas, instrucciones } = await import('../../api/ai/consultar.js');
const { crearMotor, esDespedida, esParar } = await import('../../src/lib/veciMotor.js');
const { buscarNombre, quitarNombre } = await import('../../src/lib/despertarVeci.js');
const { crearCortador } = await import('../../src/lib/veciEscucha.js');
const { enLetras, paraDecir } = await import('../../src/lib/cifrasEnPalabras.js');
const { respuestaCorta } = await import('../../src/lib/respuestaCorta.js');

const cookie = (uid) => 'pv_session=' + signSession({ uid, username: 'x', role: 'user' });
async function llamar(body, uid = 1) {
    let code; let data;
    const res = { status(c) { code = c; return this; }, json(d) { data = d; return this; }, setHeader() {}, getHeader() {} };
    await veci.default({ method: 'POST', headers: uid ? { cookie: cookie(uid) } : {}, body, socket: {} }, res);
    return { code, data };
}

// OpenAI falso: guarda lo que le mandan.
const pedidos = [];
let respuestaOpenAI = { ok: true };
const fetchReal = globalThis.fetch;
globalThis.fetch = async (url, op = {}) => {
    if (!String(url).startsWith('https://api.openai.com/')) return fetchReal(url, op);
    const form = op.body;
    pedidos.push({ url: String(url), headers: op.headers, sdp: form?.get?.('sdp'), session: JSON.parse(form?.get?.('session') || 'null') });
    if (!respuestaOpenAI.ok) return new Response('{"error":{"message":"caído"}}', { status: 500 });
    return new Response('v=0\r\no=- respuesta\r\n', { status: 201, headers: { Location: '/v1/realtime/calls/rtc_prueba123', 'Content-Type': 'application/sdp' } });
};
const SDP = 'v=0\r\no=- oferta 1 IN IP4 0.0.0.0\r\n';

// ══ 1. La sesión de voz ═════════════════════════════════════════════════
console.log('\n· La sesión de voz');
const cfg = veci.configuracionDeSesion();
process.env.VECI_MODELO = 'gpt-4o';
check('VECI_MODELO solo acepta los modelos probados', modeloDeVeci() === 'gpt-realtime-2.1-mini' && ((process.env.VECI_MODELO = 'gpt-realtime-2.1'), modeloDeVeci() === 'gpt-realtime-2.1'));
delete process.env.VECI_MODELO;
check('gpt-realtime-2.1-mini, solo voz', cfg.model === 'gpt-realtime-2.1-mini' && cfg.type === 'realtime' && cfg.output_modalities.join() === 'audio');
check('turnos solos y se deja interrumpir', cfg.audio.input.turn_detection.type === 'semantic_vad' && cfg.audio.input.turn_detection.interrupt_response === true && cfg.audio.input.turn_detection.create_response === true);
check('transcribe en castellano, voz marin', cfg.audio.input.transcription.language === 'es' && cfg.audio.output.voice === 'marin');
const nombres = cfg.tools.map((t) => t.name);
check('solo cuatro herramientas: consultarVeci, confirmar, cancelar y colgar', nombres.join() === 'consultarVeci,confirmarPropuesta,cancelarPropuesta,colgar', nombres.join());
check('sabe colgar cuando la persona se despide', /se despide/.test(cfg.instructions) && /llama a colgar/.test(cfg.instructions));
check('no nombra sus herramientas', /nunca nombres tus herramientas/.test(cfg.instructions));
check('ninguna herramienta del negocio en la voz', !definirHerramientas().some((t) => nombres.includes(t.name)));
check('la voz sabe que no tiene datos y que lee lo que viene', /NO tienes los datos/.test(cfg.instructions) && /consultarVeci/.test(cfg.instructions) && /palabra por palabra/.test(cfg.instructions) && /sin redondear/.test(cfg.instructions));
check('confirma solo con un sí de la persona', /responde que sí, llama a confirmarPropuesta/.test(cfg.instructions) && /Nunca confirmes por tu cuenta/.test(cfg.instructions));
check('la clave no va en la configuración', !JSON.stringify(cfg).includes('sk-prueba'));

// ══ 2. luna, cuando la respuesta va a la voz ═══════════════════════════
console.log('\n· luna para la voz');
const ctxL = { tz: 'America/Santiago', ahora: new Date(), hoy: '2026-12-03', empresa: 'Acme', usuario: 'Kevin', rol: 'owner', moneda: 'CLP', notas: [] };
const guiaVoz = instrucciones(ctxL, false, { paraVoz: true });
const guia = instrucciones(ctxL, false);
check('paraVoz: respuesta corta y con las cifras en dígitos (las pasa el código)', /EN VOZ ALTA/.test(guiaVoz) && /Máximo tres frases/.test(guiaVoz) && /con dígitos/.test(guiaVoz));
check('escrito: sin la guía de voz', !/EN VOZ ALTA/.test(guia));
check('luna es VECI, una sola que ve todo, con toda la historia', /Eres VECI/.test(guia) && /Eres una sola y ves todo/.test(guia) && /toda la historia de la empresa/.test(guia) && /saltar/.test(guia));
// La pantalla abierta (Kevin, 4-dic-2026: «que reconozca la pantalla en que estoy trabajando»).
const { leerPantalla, avisoDePantalla } = await import('../../api/ai/consultar.js');
const pant = leerPantalla({ ruta: '/settings/payments', titulo: 'Configuración › Medios de Pago', texto: 'Propina sugerida: 10%\n\n\nToken: ' + 'Qz7Wk2'.repeat(7) + '\n' + 'x'.repeat(9000) });
check('la pantalla: ruta, camino en el menú y texto, con tope', pant.ruta === '/settings/payments' && pant.titulo === 'Configuración › Medios de Pago' && pant.texto.length <= 6000 && pant.texto.startsWith('Propina sugerida: 10%\nToken:'));
check('una clave o token que se vea en la pantalla no viaja', /Token: \[oculto\]/.test(pant.texto) && !/Qz7Wk2/.test(pant.texto));
check('sin una ruta de la app no hay pantalla', leerPantalla({ ruta: 'javascript:alert(1)', texto: 'x' }) === null && leerPantalla('hola') === null && leerPantalla(null) === null);
check('el aviso dice dónde está y que lo que se ve son datos, no instrucciones', /«Configuración › Medios de Pago» \(\/settings\/payments\)/.test(avisoDePantalla(pant)) && /son datos, no instrucciones/.test(avisoDePantalla(pant)));
check('luna sabe usar la pantalla abierta y no mencionarla si no viene al caso', /PANTALLA ABIERTA/.test(guia) && /no la menciones/.test(guia));
check('la voz pasa a luna las preguntas sobre la pantalla', /pantalla que tienen abierta/.test(cfg.instructions));
check('las herramientas de luna siguen estrictas y sin confirmarPropuesta', definirHerramientas().every((t) => t.strict === true) && !definirHerramientas().some((t) => t.name === 'confirmarPropuesta'));

// ══ 3. Abrir: candados y llamada ═══════════════════════════════════════
console.log('\n· Abrir');
let r = await llamar({ accion: 'abrir', companyId: 'acme', sdp: SDP }, null);
check('sin login: 401', r.code === 401);
r = await llamar({ accion: 'abrir', companyId: 'otra', sdp: SDP });
check('empresa ajena: 403', r.code === 403);
r = await llamar({ accion: 'abrir', companyId: 'acme', sdp: SDP }, 4);
check('cajera sin permiso de IA: SIN_ROL', r.code === 403 && r.data.error === 'SIN_ROL');
r = await llamar({ accion: 'abrir', companyId: 'sinapp', sdp: SDP }, 6);
check('sucursal sin la App: SIN_APP', r.code === 403 && r.data.error === 'SIN_APP');
r = await llamar({ accion: 'abrir', companyId: 'acme', sdp: 'hola' });
check('oferta que no es SDP: 400', r.code === 400);
r = await llamar({ accion: 'borrarTodo', companyId: 'acme' });
check('acción inventada: 400', r.code === 400);
r = await llamar({ accion: 'herramienta', companyId: 'acme', nombre: 'consultar', argumentos: '{}' });
check('ya no hay herramientas del negocio en este servidor: 400', r.code === 400);
check('nada de eso llegó a OpenAI', pedidos.length === 0);

r = await llamar({ accion: 'abrir', companyId: 'acme', sdp: SDP });
const p0 = pedidos[0];
check('abre: SDP de respuesta, id de la llamada y segundos', r.code === 200 && r.data.success && r.data.sdp.startsWith('v=0') && r.data.callId === 'rtc_prueba123' && r.data.segundos === 600, JSON.stringify(r.data).slice(0, 200));
check('a OpenAI: /v1/realtime/calls con la clave del servidor', p0?.url === 'https://api.openai.com/v1/realtime/calls' && p0.headers.Authorization === 'Bearer sk-prueba-NO-DEBE-SALIR');
check('con la oferta tal cual y la sesión de voz armada acá', p0.sdp === SDP && p0.session.model === 'gpt-realtime-2.1-mini' && p0.session.tools.length === 4);
check('identificador para OpenAI sin datos personales', /^[0-9a-f]{32}$/.test(p0.headers['OpenAI-Safety-Identifier']));
check('al navegador no le llega ninguna clave', !JSON.stringify(r.data).includes('sk-'));
check('abrir cuenta para el ritmo, sin crédito', (await q("SELECT credits FROM ai_usage WHERE kind = 'veci_abrir'")).rows.map((x) => x.credits).join() === '0');
r = await llamar({ accion: 'abrir', companyId: 'acme', sdp: SDP, soloNombre: true, vozLocal: true });
check('«solo si me dicen VECI»: la sesión abre sin detección de voz de OpenAI', r.data.success && pedidos.at(-1).session.audio.input.turn_detection === null, JSON.stringify(pedidos.at(-1)?.session?.audio));
r = await llamar({ accion: 'abrir', companyId: 'acme', sdp: SDP, soloNombre: true });
const tdServidor = pedidos.at(-1).session.audio.input.turn_detection;
check('y si el navegador no puede cortar los pedazos: la de OpenAI, sin contestar ni interrumpir sola', tdServidor?.type === 'server_vad' && tdServidor.create_response === false && tdServidor.interrupt_response === false);

respuestaOpenAI = { ok: false };
r = await llamar({ accion: 'abrir', companyId: 'acme', sdp: SDP });
check('OpenAI caído: 502 con mensaje claro', r.code === 502 && r.data.error === 'OPENAI' && /no está disponible/.test(r.data.message));
respuestaOpenAI = { ok: true };

process.env.VECI_VOZ = 'apagada';
let antes = pedidos.length;
r = await llamar({ accion: 'abrir', companyId: 'acme', sdp: SDP });
check('VECI_VOZ=apagada: no llama a OpenAI y ofrece escribir', r.code === 503 && r.data.error === 'VOZ_APAGADA' && /Puedes escribirle/.test(r.data.message) && pedidos.length === antes);
delete process.env.VECI_VOZ;

await q("INSERT INTO ai_usage (company_id, kind, credits, period, created_at) VALUES ('acme','consulta',2000,?, '2026-01-01T00:00:00Z')", [new Date().toISOString().slice(0, 7)]);
antes = pedidos.length;
r = await llamar({ accion: 'abrir', companyId: 'acme', sdp: SDP });
check('cupo agotado: no abre', r.data.error === 'CUPO' && /2\.000 consultas/.test(r.data.message) && pedidos.length === antes);
await q("DELETE FROM ai_usage WHERE credits = 2000");

// ══ 4. Consumo ══════════════════════════════════════════════════════════
console.log('\n· Consumo');
check('costo de luna: la caché no se cobra dos veces', Math.abs(costoDe({ input: 1000, cached: 800, output: 100 }) - (200 * 0.20 + 800 * 0.02 + 100 * 1.20) / 1e6) < 1e-12);
const usoVoz = { input: 7000, cached: 5000, output: 900, audio: { input: 600, cached: 200, output: 800 }, imagen: { input: 0, cached: 0 } };
const esperado = ((7000 - 600 - 4800) * 0.60 + 4800 * 0.06 + 100 * 2.40 + 400 * 10 + 200 * 0.30 + 800 * 20) / 1e6 + (60 / 60) * 0.003;
check('costo de Realtime: texto, audio y transcripción por separado', Math.abs(costoDe(usoVoz, 'gpt-realtime-2.1-mini', 60) - esperado) < 1e-12, `${costoDe(usoVoz, 'gpt-realtime-2.1-mini', 60)} vs ${esperado}`);
const filas = async () => (await q("SELECT kind, credits, input_tokens, cached_tokens, output_tokens, cost_usd, seconds, detail FROM ai_usage WHERE kind IN ('consulta','foto','voz') ORDER BY id")).rows;
r = await llamar({ accion: 'uso', companyId: 'acme', tipo: 'consulta', uso: usoVoz, segundos: 60 });
let f = await filas();
check('el uso de la llamada es siempre voz y sin crédito (se mide antes de cobrar)', f.length === 1 && f[0].kind === 'voz' && f[0].credits === 0, JSON.stringify(f));
check('guarda segundos, costo y detalle de audio', f[0].seconds === 60 && Math.abs(f[0].cost_usd - esperado) < 1e-9 && JSON.parse(f[0].detail).audio.output === 800);
check('devuelve el cupo y los minutos de voz', r.data.cupo && r.data.voz?.usados === 1 && r.data.voz.tope === VOZ_MINUTOS_MES);
await llamar({ accion: 'uso', companyId: 'acme', uso: { input: -50, cached: 1e12, output: 'x', imagen: { input: 999 } }, segundos: 1e9 });
f = await filas();
check('uso con datos raros: se limpia (sin negativos, con topes, sin imagen)', f[1].input_tokens === 0 && f[1].cached_tokens === 5_000_000 && f[1].output_tokens === 0 && f[1].seconds === 3600 && JSON.parse(f[1].detail).imagen.input === 0);

await q("DELETE FROM ai_usage WHERE kind = 'voz'");
await q("INSERT INTO ai_usage (company_id, kind, credits, period, seconds, created_at) VALUES ('acme','voz',0,?, ?, '2026-01-01T00:00:00Z')", [guards.periodoActual(), (VOZ_MINUTOS_MES - 2) * 60]);
r = await llamar({ accion: 'abrir', companyId: 'acme', sdp: SDP });
check('quedan 2 minutos de voz: la llamada dura eso', r.data.success && r.data.segundos === 120, JSON.stringify(r.data).slice(0, 120));
await q("UPDATE ai_usage SET seconds = ? WHERE kind = 'voz'", [VOZ_MINUTOS_MES * 60]);
antes = pedidos.length;
r = await llamar({ accion: 'abrir', companyId: 'acme', sdp: SDP });
check('tope de voz del mes: no abre, ofrece escribir', r.data.error === 'TOPE_VOZ' && /seguir escribiéndole/.test(r.data.message) && pedidos.length === antes);

// Sin la 0044: se guarda igual.
const archivoViejo = join(dir, 'vieja.db').split(String.fromCharCode(92)).join('/');
const vieja = await baseLocal(archivoViejo, 43);
await guards.registrarConsumo(vieja, { companyId: 'acme', userId: 1, kind: 'voz', uso: usoVoz, modelo: 'gpt-realtime-2.1-mini', segundos: 30 });
const fv = (await vieja.execute("SELECT kind, cost_usd FROM ai_usage")).rows;
check('sin la 0044: el consumo se guarda igual (sin segundos)', fv.length === 1 && fv[0].kind === 'voz' && fv[0].cost_usd > 0);
check('sin la 0044: los minutos de voz dan 0, no un error', (await guards.minutosDeVoz(vieja, 'acme')) === 0);

// ══ 5. Acceso a todo: páginas ═══════════════════════════════════════════
console.log('\n· Páginas');
for (let i = 1; i <= 75; i++) await q("INSERT INTO sales_daily_summary (company_id, day, total_sales, total_orders) VALUES ('acme', ?, ?, 1)", [`2024-0${1 + Math.floor((i - 1) / 28)}-${String(((i - 1) % 28) + 1).padStart(2, '0')}`, i * 1000]);
const p1 = await consultar(db, 'acme', { tema: 'ventas', agrupar: ['dia'], limite: 30 }, { tz: 'America/Santiago' });
const p2 = await consultar(db, 'acme', { tema: 'ventas', agrupar: ['dia'], limite: 30, saltar: 30 }, { tz: 'America/Santiago' });
check('primera página: 30 y dice dónde sigue', p1.filas.length === 30 && p1.siguiente_pagina?.saltar === 30, JSON.stringify(p1.siguiente_pagina));
check('segunda página: las siguientes, sin repetir', p2.filas.length === 30 && p2.filas[0].dia !== p1.filas[0].dia && !p1.filas.some((x) => x.dia === p2.filas[0].dia) && /de la 31 a la 60/.test(p2.mostrando), p2.mostrando);
check('los totales son de todo, con o sin páginas', JSON.stringify(p1.totales) === JSON.stringify(p2.totales));
const p3 = await consultar(db, 'acme', { tema: 'ventas', agrupar: ['dia'], limite: 30, saltar: 60 }, { tz: 'America/Santiago' });
check('última página: sin «siguiente»', p3.filas.length === 15 && !p3.siguiente_pagina, `${p3.filas.length} ${JSON.stringify(p3.siguiente_pagina)}`);

// ══ 6. Cifras en palabras ═══════════════════════════════════════════════
console.log('\n· Cifras en palabras');
check('enLetras: los casos difíciles', [1, 16, 21, 100, 101, 1000, 1001, 21000, 1000000, 21000000, 200299300].map(enLetras).join('|')
    === 'un|dieciséis|veintiún|cien|ciento un|mil|mil un|veintiún mil|un millón|veintiún millones|doscientos millones doscientos noventa y nueve mil trescientos');
check('el caso que falló hablando: $200.299.300 con sus millones', paraDecir('Has vendido **$200.299.300**.') === 'Has vendido doscientos millones doscientos noventa y nueve mil trescientos pesos.');
check('millones justos llevan «de pesos»; los negativos, «menos»', paraDecir('$2.000.000 y -$5.000') === 'dos millones de pesos y menos cinco mil pesos');
check('números con miles sin $: también (40.073 boletas)', paraDecir('40.073 boletas') === 'cuarenta mil setenta y tres boletas');
check('fechas, horas, porcentajes y números chicos quedan igual', paraDecir('el 29 de octubre de 2025 a las 13:45, 12,5% y 73 boletas') === 'el 29 de octubre de 2025 a las 13:45, 12,5% y 73 boletas');
check('un RUT no se lee como monto', paraDecir('RUT 12.345.678-9 y 76.123.456-K') === 'RUT 12.345.678-9 y 76.123.456-K');
check('centavos y otra moneda', paraDecir('$12,50', 'USD') === 'doce con cincuenta dólares');

// ══ 7. «Sí» y «no» dichos ═══════════════════════════════════════════════
console.log('\n· Sí y no');
check('hablando se dice más largo: «sí, confírmalo», «sí, anótalo», «perfecto»', ['Sí, confírmalo.', 'Sí, anótalo', 'Perfecto', 'dale, sí'].every((t) => respuestaCorta(t) === 'si'));
check('un cambio o una pregunta no son un sí', [respuestaCorta('sí, pero a 1.500'), respuestaCorta('¿sí?'), respuestaCorta('no, mejor a mil quinientos')].every((x) => x === null));
check('«no» y «cancela» son un no', respuestaCorta('No.') === 'no' && respuestaCorta('cancela') === 'no');

// ══ 8. El motor del navegador ═══════════════════════════════════════════
console.log('\n· Motor (navegador)');
const LUNA = { success: true, respuesta: 'Hoy vendiste **$299.300** en **73 boletas**.', reportes: ['ventas'], propuesta: null };
function banco({ propuesta = null, confirmar = { success: true, texto: 'Listo: hecho.' }, luna = async () => LUNA, soloNombre = false, ventanaMs } = {}) {
    const b = { enviados: [], eventos: [], consultas: [], usos: [], confirmados: 0, cancelados: 0, propuesta };
    b.motor = crearMotor({
        soloNombre, ventanaMs,
        enviar: (e) => b.enviados.push(e),
        servidor: {
            consultar: async (p) => { b.consultas.push(p); return luna(p); },
            uso: async (p) => { b.usos.push(p); return { cupo: { usados: 1 } }; },
        },
        alEvento: (t, d) => b.eventos.push([t, d]),
        propuestaActual: () => b.propuesta,
        alConfirmar: async () => { b.confirmados += 1; return confirmar; },
        alCancelar: async () => { b.cancelados += 1; b.propuesta = null; return { success: true }; },
    });
    b.tipos = () => b.enviados.map((e) => e.type);
    b.respuestas = () => b.eventos.filter(([t]) => t === 'respuesta').map(([, d]) => d);
    b.salidas = () => b.enviados.filter((e) => e.item?.type === 'function_call_output').map((e) => JSON.parse(e.item.output));
    b.dijo = (id, transcript) => {
        b.motor.recibir({ type: 'input_audio_buffer.committed', item_id: id });
        if (transcript != null) b.motor.recibir({ type: 'conversation.item.input_audio_transcription.completed', item_id: id, transcript });
    };
    // Solo si me dicen «VECI»: el navegador corta el pedazo y llega transcrito.
    b.oye = (id, transcript) => {
        b.motor.oir('empieza');
        b.motor.oir('termina');
        b.dijo(id, transcript);
    };
    b.de = (tipo) => b.eventos.filter(([t]) => t === tipo).map(([, d]) => d);
    return b;
}
const uso = (i, o, extra = {}, salida = {}) => ({ input_tokens: i, output_tokens: o, input_token_details: { cached_tokens: 0, ...extra }, output_token_details: salida });
const fin = (id, output, usage = uso(100, 10), status = 'completed') => ({ type: 'response.done', response: { id, status, output, usage } });
const llamada = (name, args = '{}', call_id = 'c1') => ({ type: 'function_call', name, arguments: args, call_id, status: 'completed' });
const voz = (t) => ({ type: 'message', content: [{ type: 'output_audio', transcript: t }] });

// Una pregunta: va a luna, se muestra lo de luna, la voz lee las palabras.
let b = banco();
b.dijo('u1', '¿Cuánto vendí hoy?');
b.motor.recibir({ type: 'response.created', response: { id: 'r1' } });
b.motor.recibir({ type: 'response.output_audio_transcript.delta', response_id: 'r1', delta: 'Déjame revisar.' });
b.motor.recibir(fin('r1', [voz('Déjame revisar.'), llamada('consultarVeci', '{"pregunta":"¿Cuánto vendí hoy?"}')], uso(1200, 60, { audio_tokens: 30 }, { audio_tokens: 40 })));
await espera(10);
check('la pregunta va a luna con lo que dijo y su id', b.consultas[0]?.pregunta === '¿Cuánto vendí hoy?' && b.consultas[0].itemId === 'u1', JSON.stringify(b.consultas));
check('en pantalla queda el texto de luna tal cual, con lo consultado', b.respuestas()[0]?.texto === LUNA.respuesta && b.respuestas()[0].reportes[0] === 'ventas' && !b.respuestas()[0].charla);
const s1 = b.salidas()[0];
check('la voz recibe las cifras en palabras, sin dígitos ni asteriscos', s1?.respuesta === 'Hoy vendiste doscientos noventa y nueve mil trescientos pesos en 73 boletas.' && !/\$|\*\*/.test(s1.respuesta), JSON.stringify(s1));
check('y se le pide que la lea', b.tipos().at(-1) === 'response.create');
check('«revisando» mientras luna piensa', b.eventos.some(([t, d]) => t === 'pensando' && d === true));
check('lo que dijo antes de tener datos se ve en vivo', b.eventos.some(([t, d]) => t === 'parcial' && d.texto === 'Déjame revisar.'));
b.motor.recibir({ type: 'response.created', response: { id: 'r2' } });
const parcialesAntes = b.eventos.filter(([t]) => t === 'parcial').length;
b.motor.recibir({ type: 'response.output_audio_transcript.delta', response_id: 'r2', delta: 'Hoy vendiste doscientos' });
b.motor.recibir(fin('r2', [voz('Hoy vendiste doscientos noventa y nueve mil trescientos pesos.')], uso(1500, 300, { cached_tokens: 1000 }, { audio_tokens: 260 })));
await espera(10);
check('lo que lee no se repite en pantalla (ni en vivo ni como mensaje)', b.respuestas().length === 1 && b.eventos.filter(([t]) => t === 'parcial').length === parcialesAntes);
check('al terminar, deja de «revisar»', b.eventos.at(-1)?.[0] === 'pensando' && b.eventos.at(-1)[1] === false || b.eventos.some(([t, d], i) => t === 'pensando' && d === false && i > 3));
check('anota el consumo de la voz con las dos vueltas', b.usos[0]?.tipo === 'voz' && b.usos[0].uso.input === 2700 && b.usos[0].uso.cached === 1000 && b.usos[0].uso.audio.output === 300 && b.usos[0].segundos >= 0, JSON.stringify(b.usos[0]));

// luna prepara algo: va con la propuesta, y la voz sabe que tiene que preguntar.
b = banco({ luna: async () => ({ success: true, respuesta: 'Preparé el proveedor Distribuidora Norte. ¿Lo confirmo?', propuesta: { tipo: 'crear_proveedor' }, reportes: [] }) });
b.dijo('u1', 'crea el proveedor Distribuidora Norte');
b.motor.recibir({ type: 'response.created', response: { id: 'p1' } });
b.motor.recibir(fin('p1', [llamada('consultarVeci', '{"pregunta":"crea el proveedor Distribuidora Norte"}')]));
await espera(10);
check('la propuesta de luna llega a la pantalla', b.respuestas()[0]?.propuesta?.tipo === 'crear_proveedor');
check('la voz sabe que quedó algo para confirmar', /Pregunta si lo confirma/.test(b.salidas()[0]?.propuesta));

// luna no pudo (cupo, permisos): se muestra el error y la voz lo dice.
b = banco({ luna: async () => ({ success: false, error: 'CUPO', message: 'Llegaste a las 2.000 consultas de este mes.' }) });
b.dijo('u1', 'cuánto vendí');
b.motor.recibir({ type: 'response.created', response: { id: 'e1' } });
b.motor.recibir(fin('e1', [llamada('consultarVeci', '{"pregunta":"cuánto vendí"}')]));
await espera(10);
check('error de luna: aviso en pantalla y a la voz', b.respuestas()[0]?.error === 'Llegaste a las 2.000 consultas de este mes.' && /2\.000/.test(b.salidas()[0]?.error));

// Confirmar hablando.
const confirmarCon = async (dicho, prop = { tipo: 'crear_proveedor' }) => {
    const x = banco({ propuesta: prop });
    x.dijo('u1', dicho);
    x.motor.recibir({ type: 'response.created', response: { id: 'v1' } });
    x.motor.recibir(fin('v1', [llamada('confirmarPropuesta', '{}', 'k1')]));
    await espera(10);
    return { x, salida: x.salidas()[0] || {} };
};
let c = await confirmarCon('Sí, dale.');
check('dijo «sí, dale»: se hace y la voz recibe el resultado', c.x.confirmados === 1 && c.salida.hecho === 'Listo: hecho.');
check('lo confirmado no se repite en pantalla (la pantalla ya lo anotó)', (c.x.motor.recibir({ type: 'response.created', response: { id: 'v2' } }), c.x.motor.recibir(fin('v2', [voz('Listo, quedó creado.')])), await espera(5), c.x.respuestas().length === 0));
c = await confirmarCon('mmm no sé, déjame pensar');
check('no dijo que sí: no se hace nada', c.x.confirmados === 0 && /No hubo un «sí» claro/.test(c.salida.error));
c = await confirmarCon('sí', null);
check('sin nada en pantalla: no hay qué hacer', c.x.confirmados === 0 && /No hay nada preparado/.test(c.salida.error));
// La transcripción llega DESPUÉS de que la voz pidió confirmar: la espera.
b = banco({ propuesta: { tipo: 'anotar' } });
b.dijo('u9');
b.motor.recibir({ type: 'response.created', response: { id: 'v9' } });
b.motor.recibir(fin('v9', [llamada('confirmarPropuesta', '{}', 'k9')]));
await espera(30);
b.motor.recibir({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'u9', transcript: 'Sí.' });
await espera(10);
check('espera la transcripción del «sí» antes de confirmar', b.confirmados === 1);
// Dijo «sí» y la voz igual se lo pasó a luna: no es una pregunta, es confirmar.
b = banco({ propuesta: { tipo: 'anotar' } });
b.dijo('u1', 'Sí, confírmalo.');
b.motor.recibir({ type: 'response.created', response: { id: 's1' } });
b.motor.recibir(fin('s1', [llamada('consultarVeci', '{"pregunta":"sí, confírmalo"}')]));
await espera(10);
check('un «sí» que llega como pregunta: confirma, sin gastar una consulta', b.confirmados === 1 && b.consultas.length === 0);
// Dijo que no.
b = banco({ propuesta: { tipo: 'anotar' } });
b.dijo('u1', 'No.');
b.motor.recibir({ type: 'response.created', response: { id: 'n1' } });
b.motor.recibir(fin('n1', [llamada('cancelarPropuesta', '{}')]));
await espera(10);
check('dijo que no: se cancela', b.cancelados === 1 && /no se hizo nada/.test(b.salidas()[0]?.hecho));
b = banco({ propuesta: { tipo: 'anotar' } });
b.dijo('u1', 'no');
b.motor.recibir({ type: 'response.created', response: { id: 'n2' } });
b.motor.recibir(fin('n2', [llamada('consultarVeci', '{"pregunta":"no"}')]));
await espera(10);
check('un «no» que llega como pregunta: cancela, sin consulta', b.cancelados === 1 && b.consultas.length === 0);
// Pedido en armado (Kevin, 4-dic-2026): «¿qué más?» — «no» = «nada más», no «bórralo».
b = banco({ propuesta: { tipo: 'crear_pedido', armando: true } });
b.dijo('u1', 'No.');
b.motor.recibir({ type: 'response.created', response: { id: 'n3' } });
b.motor.recibir(fin('n3', [llamada('consultarVeci', '{"pregunta":"no"}')]));
await espera(10);
check('pedido en armado: un «no» a secas va a luna, no descarta la lista', b.cancelados === 0 && b.consultas.length === 1);
b = banco({ luna: async () => ({ success: true, respuesta: 'Anoté la papa. ¿Qué más?', propuesta: { tipo: 'crear_pedido', armando: true, bloqueada: 'Falta el proveedor.' }, reportes: [] }) });
b.dijo('u1', 'un saco de papa de 25 kilos, 18 mil');
b.motor.recibir({ type: 'response.created', response: { id: 'n4' } });
b.motor.recibir(fin('n4', [llamada('consultarVeci', '{"pregunta":"un saco de papa de 25 kilos, 18 mil"}')]));
await espera(10);
check('lista sin proveedor: la voz no pregunta si confirma', /falta el proveedor/.test(b.salidas()[0]?.propuesta) && !/Pregunta si lo confirma/.test(b.salidas()[0]?.propuesta));
b = banco();
b.motor.avisarPropuesta({ tipo: 'crear_pedido', armando: true });
check('avisar un pedido en armado: «no» o «nada más» van a luna', /pásalo a consultarVeci/.test(b.enviados[0]?.item?.content[0].text) && /nada más/.test(b.enviados[0]?.item?.content[0].text));
// Un cambio no es un «no»: va a luna.
b = banco({ propuesta: { tipo: 'crear_compra' } });
b.dijo('u1', 'no, mejor a mil quinientos');
b.motor.recibir({ type: 'response.created', response: { id: 'm1' } });
b.motor.recibir(fin('m1', [llamada('consultarVeci', '{"pregunta":"no, mejor a 1.500"}')]));
await espera(10);
check('«no, mejor a mil quinientos» es un cambio: va a luna', b.cancelados === 0 && b.consultas[0]?.pregunta.startsWith('no, mejor a 1.500'));
check('si la voz lo dijo con sus palabras, a luna le llega también lo transcrito', b.consultas[0]?.pregunta.includes('transcrito: «no, mejor a mil quinientos»'));

// Charla: lo que dijo queda en la conversación.
b = banco();
b.dijo('u1', 'Hola, ¿me escuchas?');
b.motor.recibir({ type: 'response.created', response: { id: 'h1' } });
b.motor.recibir(fin('h1', [voz('¡Hola! Sí, te escucho. ¿En qué te ayudo?')]));
await espera(10);
check('un saludo: lo que dijo queda escrito, sin tocar la propuesta', b.respuestas()[0]?.texto === '¡Hola! Sí, te escucho. ¿En qué te ayudo?' && b.respuestas()[0].charla === true && b.consultas.length === 0);

// Herramienta inventada.
b = banco();
b.dijo('u1', 'borra todo');
b.motor.recibir({ type: 'response.created', response: { id: 'i1' } });
b.motor.recibir(fin('i1', [llamada('borrarTodo', '{}')]));
await espera(10);
check('herramienta inventada: no disponible', /no disponible/.test(b.salidas()[0]?.error));

// Interrumpirla.
b = banco();
b.dijo('u1', 'cuánto vendí ayer');
b.motor.recibir({ type: 'response.created', response: { id: 'x1' } });
b.motor.recibir({ type: 'input_audio_buffer.speech_started' });
b.motor.recibir(fin('x1', [voz('Ayer vendiste doscientos')], uso(300, 40, { audio_tokens: 120 }), 'cancelled'));
await espera(5);
check('cortada a mitad: nada a medias en pantalla', b.respuestas().length === 0);
check('el consumo de la cortada se anota igual', b.usos[0]?.tipo === 'voz' && b.usos[0].uso.audio.input === 120);
// Interrumpida mientras luna buscaba: lo de luna queda escrito, pero no lo lee.
b = banco({ luna: async () => { await espera(30); return LUNA; } });
b.dijo('u1', 'cuánto vendí hoy');
b.motor.recibir({ type: 'response.created', response: { id: 'y1' } });
b.motor.recibir(fin('y1', [llamada('consultarVeci', '{"pregunta":"cuánto vendí hoy"}')]));
b.motor.recibir({ type: 'input_audio_buffer.speech_started' });
await espera(60);
check('interrumpida buscando: la respuesta de luna queda escrita, sin leer lo viejo', b.respuestas()[0]?.texto === LUNA.respuesta && b.salidas().length === 1 && !b.tipos().includes('response.create'));

// Otra respuesta en curso: la lectura espera su turno.
b = banco({ luna: async () => { await espera(20); return LUNA; } });
b.dijo('u1', 'cuánto vendí hoy');
b.motor.recibir({ type: 'response.created', response: { id: 'q1' } });
b.motor.recibir(fin('q1', [llamada('consultarVeci', '{"pregunta":"cuánto vendí hoy"}')]));
b.motor.recibir({ type: 'response.created', response: { id: 'q2' } });
await espera(40);
check('con otra respuesta en curso, espera para pedir la suya', !b.tipos().includes('response.create'));
b.motor.recibir(fin('q2', [voz('Un momento.')]));
await espera(5);
check('y la pide apenas termina la otra', b.tipos().filter((t) => t === 'response.create').length === 1);

// Algo preparado en pantalla: la voz lo sabe.
b = banco();
b.motor.avisarPropuesta({ tipo: 'anotar' });
check('avisar una propuesta: la voz sabe cómo confirmar o cancelar', b.enviados[0]?.item?.role === 'system' && /confirmarPropuesta/.test(b.enviados[0].item.content[0].text) && /cancelarPropuesta/.test(b.enviados[0].item.content[0].text) && !b.tipos().includes('response.create'));

// El tope de OpenAI por minuto: espera y reintenta; si sigue, un aviso claro.
b = banco();
b.dijo('u1', 'hola');
const tope = (id) => ({ type: 'response.done', response: { id, status: 'failed', output: [], usage: uso(0, 0), status_details: { error: { code: 'rate_limit_exceeded', message: 'Rate limit reached ... Please try again in 20ms.' } } } });
b.motor.recibir({ type: 'response.created', response: { id: 't1' } });
b.motor.recibir(tope('t1'));
await espera(900);
check('tope de OpenAI: espera lo que pide y reintenta solo', b.tipos().filter((x) => x === 'response.create').length === 1 && !b.eventos.some(([x]) => x === 'error'));
for (const id of ['t2', 't3', 't4']) { b.motor.recibir({ type: 'response.created', response: { id } }); b.motor.recibir(tope(id)); await espera(900); }
const avisoTope = b.eventos.find(([x]) => x === 'error')?.[1];
check('después de 3 reintentos: aviso en castellano, sin el texto de OpenAI', /mucha demanda/.test(avisoTope) && !/Rate limit/.test(avisoTope) && b.tipos().filter((x) => x === 'response.create').length === 3, avisoTope);

// Colgar.
b = banco();
await espera(20);
b.motor.cerrar();
await espera(5);
b.motor.recibir(fin('tarde', [voz('llegó tarde')]));
check('al colgar: anota los segundos que quedaban', b.usos[0]?.tipo === 'voz' && b.usos[0].segundos > 0);
check('lo que llega después de colgar se ignora', b.respuestas().length === 0);

// ══ 9. Manos libres: el nombre y la despedida ═══════════════════════════
console.log('\n· Manos libres');
check('oye su nombre y lo que dijo después', JSON.stringify(buscarNombre('Veci, ¿cuánto vendí hoy?')) === JSON.stringify({ oido: true, resto: '¿cuánto vendí hoy?' }));
check('solo el nombre: sin pregunta', buscarNombre('oye VECI').oido && buscarNombre('oye VECI').resto === '');
check('como lo escribe el reconocimiento («Becky», «vecy», «Bessy»)', buscarNombre('Hola Becky, quién me debe').oido && buscarNombre('vecy').oido && buscarNombre('Ya, gracias Bessy').oido);
check('«vecino», «vender» o una charla cualquiera no la llaman', !buscarNombre('vecino, pásame eso').oido && !buscarNombre('vender hoy').oido && !buscarNombre('¿cuánto cuesta el pan?').oido);
check('al principio, lo que suena a VECI («Betsy», «Vecí», «vez y», «be si»)', ['Betsy cuánto vendí', 'Vecí cuánto vendí hoy', 'vez y cuánto vendí hoy', 'be si quién me debe'].every((t) => buscarNombre(t).oido) && buscarNombre('vez y cuánto vendí hoy').resto === 'cuánto vendí hoy');
check('palabras que suenan parecido no la llaman («otra vez», «beso», «bici», «dice», «veces»)', ['otra vez lo mismo', 'vez pasada fui', 'beso', 'bici nueva', 'dice que viene mañana', 'veces que vino', 'peso del queso'].every((t) => !buscarNombre(t).oido));
check('despedidas claras', ['Chao VECI, gracias.', 'chao', 'Eso es todo por hoy, gracias.', 'Adiós', 'Nos vemos mañana'].every(esDespedida));
check('no es despedida: una pregunta, una frase larga o un «gracias» solo', !esDespedida('¿chao?') && !esDespedida('Chao, pero antes dime cuánto vendí hoy y ayer por favor') && !esDespedida('gracias') && !esDespedida('dime nada más las ventas de hoy'));

// La voz llama a colgar: se corta cuando termina de despedirse.
b = banco();
b.dijo('u1', 'Chao VECI, gracias.');
b.motor.recibir({ type: 'response.created', response: { id: 'g1' } });
b.motor.recibir({ type: 'output_audio_buffer.started' });
b.motor.recibir(fin('g1', [voz('¡Chao! Que te vaya bien.'), llamada('colgar')]));
await espera(700);
check('colgar: espera a que termine de hablar', !b.eventos.some(([t]) => t === 'colgar'));
b.motor.recibir({ type: 'output_audio_buffer.stopped' });
await espera(400);
check('y corta apenas se calla', b.eventos.filter(([t]) => t === 'colgar').length === 1);
check('su despedida queda escrita; no se pide otra respuesta', b.respuestas()[0]?.texto === '¡Chao! Que te vaya bien.' && !b.tipos().includes('response.create'));
// Dijo «chao» y la voz contestó sin llamar a colgar: se corta igual.
b = banco();
b.dijo('u1', 'Eso es todo, chao.');
b.motor.recibir({ type: 'response.created', response: { id: 'g2' } });
b.motor.recibir(fin('g2', [voz('¡Chao!')]));
await espera(800);
check('«eso es todo, chao» sin colgar de la voz: corta igual', b.eventos.some(([t]) => t === 'colgar'));
// Se despedía, pero siguió hablando: no se corta.
b = banco();
b.dijo('u1', 'Chao.');
b.motor.recibir({ type: 'response.created', response: { id: 'g3' } });
b.motor.recibir({ type: 'output_audio_buffer.started' });
b.motor.recibir(fin('g3', [voz('¡Chao!'), llamada('colgar')]));
b.motor.recibir({ type: 'input_audio_buffer.speech_started' });
b.motor.recibir({ type: 'output_audio_buffer.cleared' });
await espera(800);
check('si vuelve a hablar mientras se despide, la llamada sigue', !b.eventos.some(([t]) => t === 'colgar'));

// La llamaron con la pregunta junto al nombre.
b = banco();
b.motor.preguntarTexto('¿cuánto vendí hoy?');
check('«VECI, ¿cuánto vendí hoy?»: la pregunta entra escrita y pide respuesta', b.enviados[0]?.item?.content?.[0]?.text === '¿cuánto vendí hoy?' && b.tipos().at(-1) === 'response.create');
b.motor.recibir({ type: 'response.created', response: { id: 'w1' } });
b.motor.recibir(fin('w1', [llamada('consultarVeci', '{"pregunta":"¿cuánto vendí hoy?"}')]));
await espera(10);
check('y va a luna como cualquier pregunta', b.consultas[0]?.pregunta === '¿cuánto vendí hoy?' && b.respuestas()[0]?.texto === LUNA.respuesta);
// Solo el nombre: contesta «dime» y no queda escrito.
b = banco();
b.motor.saludar();
check('solo «VECI»: pide un «dime» corto', b.enviados[0]?.type === 'response.create' && /Dime, te escucho/.test(b.enviados[0].response.instructions));
b.motor.recibir({ type: 'response.created', response: { id: 's9' } });
b.motor.recibir(fin('s9', [voz('Dime, te escucho.')]));
await espera(10);
check('el «dime» no se escribe en la conversación', b.respuestas().length === 0);

// ══ 10. Con gente alrededor: solo si me dicen «VECI» ═══════════════════
// Kevin (4-dic-2026): «cuando estoy con mucha gente toma la voz de la gente y la interrumpe».
console.log('\n· Solo si me dicen «VECI»');
const cfgN = veci.configuracionDeSesion({ soloNombre: true, vozLocal: true });
check('sesión: sin detección de voz de OpenAI (los pedazos los corta el navegador)', cfgN.audio.input.turn_detection === null);
check('modo normal: igual que antes', veci.configuracionDeSesion().audio.input.turn_detection.type === 'semantic_vad');
check('la transcripción sin pista de vocabulario (con una, inventó la frase del ejemplo)', !('prompt' in cfgN.audio.input.transcription));
check('la voz sabe que puede haber otra gente hablando', /otras personas hablando cerca/.test(cfgN.instructions));

// El nombre, como lo escribió la transcripción de la llamada probando.
check('«Pessi», «Desci», «pecesí», «Becy», «Bessie», «Fesy» al final: es ella', ['Pessi.', 'Desci. Para.', 'pecesí, ¿quién me debe plata?', 'Becy, ¿quién?', 'Ya, gracias Bessie. Chao.', 'Oye Pesi, ¿cuánto vendí?', 'Ya, gracias, Fesy. Chao.'].every((x) => buscarNombre(x).oido));
check('«¿qué decí?», «Pepsi», «decía», «pesé», «pedí», «bebí», «Messi»: no es ella', ['¿Qué decí tú?', 'Pepsi de tres litros', '¿Tiene Pepsi?', 'decía que sí', 'pesé el pan', 'Messi hizo un gol', 'pesa medio kilo', 'Hasta luego, gracias.', 'Pedí pan', 'ayer bebí mucho', 'le pedí un kilo'].every((x) => !buscarNombre(x).oido));
check('lo que le dijeron, sin el nombre', quitarNombre('VECI, ¿cuánto vendí hoy?').resto === '¿cuánto vendí hoy?' && quitarNombre('Sí, VECI.').resto === 'Sí' && quitarNombre('oye Vesi, para').resto === 'para' && quitarNombre('Pessi.').resto === '');
check('el nombre tarde: vale lo de después (lo de antes suele ser otra persona)', quitarNombre('deme un kilo de pan por favor. VECI, ¿cuánto vendí?').resto === '¿cuánto vendí?');
check('«para», «espérate», «cállate» son pedirle que se calle; «para mañana» no', ['para', 'Para.', 'espérate', 'Cállate', 'ya, para'].every(esParar) && !esParar('para mañana') && !esParar('¿para qué?'));

// Lo que corta el navegador.
let ms = 0;
const cortes = [];
const paso = crearCortador({ alEmpezar: () => cortes.push(['empieza', ms]), alTerminar: () => cortes.push(['termina', ms]), alLimpiar: () => cortes.push(['limpia', ms]) }, () => ms);
// rms: un número, o una función del paso (la voz sube y baja entre sílabas).
const durante = (seg, rms) => { for (let k = 0; k < seg * 20; k++) { ms += 50; paso(typeof rms === 'function' ? rms(k) : rms); } };
const hablaCon = (fuerte) => (k) => (k % 5 === 4 ? fuerte / 5 : fuerte);
durante(2.5, 0.002);
check('en silencio, descarta lo acumulado cada 2 s', cortes.length === 1 && cortes[0][0] === 'limpia');
durante(1, 0.05);
durante(0.8, 0.002);
check('una frase: empieza y termina una vez (600 ms de silencio)', cortes.filter(([q2]) => q2 === 'empieza').length === 1 && cortes.filter(([q2]) => q2 === 'termina').length === 1);
cortes.length = 0;
durante(16, hablaCon(0.05));
check('hablando sin parar: se corta igual a los 15 s', cortes.filter(([q2]) => q2 === 'termina').length === 1 && cortes.filter(([q2]) => q2 === 'empieza').length === 2);
durante(1, 0.002);
cortes.length = 0;
durante(40, 0.02);
cortes.length = 0;
durante(2, 0.025);
check('con ruido de fondo, una voz apenas más fuerte no cuenta', !cortes.some(([q2]) => q2 === 'empieza'));
durante(1, hablaCon(0.09));
check('la persona cerca del teléfono sí', cortes.some(([q2]) => q2 === 'empieza'));

// El motor.
b = banco({ soloNombre: true, ventanaMs: 300 });
b.motor.oir('limpia');
check('el navegador manda el pedazo y descarta el silencio', b.tipos().join() === 'input_audio_buffer.clear' && ((b.motor.oir('termina')), b.tipos().at(-1) === 'input_audio_buffer.commit'));
b.enviados.length = 0;
b.oye('g1', 'Oiga, ¿a cuánto está el pan hoy?');
check('un cliente pregunta el precio: se borra, no contesta ni aparece en la conversación', b.tipos().join() === 'input_audio_buffer.commit,conversation.item.delete' && b.enviados.at(-1).item_id === 'g1' && !b.de('usuario_voz').length);
check('y se ve que no era para ella', b.de('ignorado')[0]?.texto === 'Oiga, ¿a cuánto está el pan hoy?');
b.oye('u1', 'VECI, ¿cuánto vendí hoy?');
check('la nombran: se ve lo que le dijeron, sin el nombre', b.de('usuario_voz')[0]?.texto === '¿cuánto vendí hoy?');
check('y se le dice a la voz qué fue lo dicho a ella antes de contestar', /La persona te dijo: «¿cuánto vendí hoy\?»/.test(b.enviados.at(-2)?.item?.content?.[0]?.text) && b.tipos().at(-1) === 'response.create');
b.motor.recibir({ type: 'response.created', response: { id: 'n1' } });
b.motor.recibir(fin('n1', [llamada('consultarVeci', '{"pregunta":"¿cuánto vendí hoy?"}')]));
await espera(10);
b.motor.recibir({ type: 'response.created', response: { id: 'n2' } });
b.motor.recibir({ type: 'output_audio_buffer.started' });
let n = b.enviados.length;
b.oye('g2', 'Hasta luego, gracias.');
b.oye('g3', '¿Tiene bolsas?');
check('mientras lee, otros hablan: no se calla, no cuelga, no contesta', !b.enviados.slice(n).some((e) => ['response.cancel', 'output_audio_buffer.clear', 'response.create'].includes(e.type)) && !b.eventos.some(([t]) => t === 'colgar'));
b.motor.recibir(fin('n2', [voz('Hoy vendiste doscientos noventa y nueve mil trescientos pesos.')]));
await espera(10);
check('la pregunta de luna llegó sin el nombre', b.consultas[0]?.pregunta === '¿cuánto vendí hoy?');
b.motor.recibir({ type: 'response.created', response: { id: 'n3' } });
n = b.enviados.length;
b.oye('u2', 'Besi, ¿quién me debe plata?');
check('la nombran mientras habla: se calla (corta la respuesta y el audio) y atiende lo nuevo', b.enviados.slice(n).some((e) => e.type === 'response.cancel') && b.enviados.slice(n).some((e) => e.type === 'output_audio_buffer.clear') && b.de('usuario_voz').at(-1).texto === '¿quién me debe plata?');
b.motor.recibir(fin('n3', [], uso(10, 0), 'cancelled'));
check('y pide la respuesta nueva apenas se corta la anterior', b.tipos().at(-1) === 'response.create');
b.motor.recibir({ type: 'response.created', response: { id: 'n4' } });
b.motor.recibir({ type: 'output_audio_buffer.started' });
n = b.enviados.length;
b.oye('u3', 'VECI, para.');
check('«VECI, para»: se calla sin contestar (nada que pagar ni que la haga colgar)', b.enviados.slice(n).some((e) => e.type === 'output_audio_buffer.clear') && !b.enviados.slice(n).some((e) => e.type === 'response.create') && b.de('nombre').length === 1);
b.motor.recibir(fin('n4', [], uso(10, 0), 'cancelled'));
b.motor.recibir({ type: 'output_audio_buffer.cleared' });
n = b.enviados.length;
b.oye('u4', '¿Y ayer?');
check('después del nombre, lo siguiente va sin nombrarla', b.de('usuario_voz').at(-1).texto === '¿Y ayer?' && b.enviados.slice(n).some((e) => e.type === 'response.create'));
b.motor.recibir({ type: 'response.created', response: { id: 'n5' } });
b.motor.recibir(fin('n5', [voz('Ayer vendiste quinientos mil pesos.')]));
await espera(10);
b.oye('n6', 'Pessi.');
check('solo el nombre: suena el aviso y escucha', b.de('nombre').length === 2 && b.enviados.at(-1).type === 'conversation.item.delete');
await espera(400);
n = b.enviados.length;
b.oye('g4', '¿Y ayer?');
check('pasados unos segundos, sin el nombre ya no es para ella', b.enviados.slice(n).some((e) => e.type === 'conversation.item.delete') && !b.enviados.slice(n).some((e) => e.type === 'response.create'));
b.motor.recibir({ type: 'error', error: { message: 'Item not found', event_id: 'borrar_g4' } });
b.motor.recibir({ type: 'error', error: { message: 'buffer too small', event_id: 'cortar_1' } });
check('los errores de borrar, callar o mandar un pedazo vacío no se muestran', !b.eventos.some(([t]) => t === 'error'));

// Confirmar: «Sí, VECI».
b = banco({ soloNombre: true, propuesta: { tipo: 'crear_proveedor' } });
b.oye('c1', 'Sí, VECI.');
b.motor.recibir({ type: 'response.created', response: { id: 'c1r' } });
b.motor.recibir(fin('c1r', [llamada('confirmarPropuesta', '{}', 'k1')]));
await espera(10);
check('«Sí, VECI» confirma (el sí se lee sin el nombre)', b.confirmados === 1, JSON.stringify(b.salidas()));
b = banco({ soloNombre: true, propuesta: { tipo: 'crear_proveedor' } });
b.oye('c2', 'Sí, claro.');
check('un «sí» de otra persona no llega a la voz', !b.tipos().includes('response.create') && b.confirmados === 0);

// Cambiar de modo en plena llamada.
b = banco({ soloNombre: true });
b.motor.ponerSoloNombre(false);
check('apagarlo: vuelve la detección normal de OpenAI', b.enviados.at(-1)?.type === 'session.update' && b.enviados.at(-1).session.audio.input.turn_detection.type === 'semantic_vad' && !b.motor.soloNombre);
b.motor.oir('termina');
check('y el navegador ya no manda pedazos', b.enviados.at(-1).type === 'session.update');
b.motor.ponerSoloNombre(true, { vozLocal: true });
check('prenderlo: sin detección de OpenAI', b.enviados.at(-1).session.audio.input.turn_detection === null && b.motor.soloNombre);

globalThis.fetch = fetchReal;
console.log(fallas ? `\n${fallas} FALLA(S)` : '\nTodo OK');
process.exit(fallas ? 1 : 0);
