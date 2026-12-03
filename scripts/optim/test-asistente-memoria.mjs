// Fase 2 del súper asistente (2-dic-2026): memoria del negocio, recordatorios y
// conversaciones guardadas.
//
// Lo principal: la IA solo PREPARA (la base no cambia hasta confirmar); la memoria
// es de la sucursal y solo la escriben el dueño o un administrador; recordatorios y
// conversaciones son de cada persona y nadie más los toca; las fechas que se repiten
// caen bien; y sin la migración 0043 nada se rompe.
//
// Contra una base local con las migraciones. No toca ninguna base real ni OpenAI.
//
//   node scripts/optim/test-asistente-memoria.mjs

import { createClient } from '@libsql/client';
import { readFileSync, readdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    MEMORIA, memoriaActions, leerNotas, misRecordatorios, proximaVez, revisarRecordatorio, limpiarMensajes, esDia, MAX_NOTAS,
} from '../../api/_lib/asistenteMemoria.js';
import { definirHerramientas, ejecutarHerramienta, instrucciones, numerosFueraDePropuesta } from '../../api/ai/consultar.js';
import { datosDeEmpresa, sumarDias } from '../../api/_lib/asistenteDiario.js';

let fallas = 0;
const check = (l, ok, extra = '') => {
    console.log(`${ok ? '  OK  ' : ' FALLA'} ${l}${!ok && extra !== '' ? ' -> ' + extra : ''}`);
    if (!ok) fallas++;
};

async function baseLocal(hasta = Infinity) {
    const dir = mkdtempSync(join(tmpdir(), 'memoria-'));
    const db = createClient({ url: `file:${join(dir, 't.db').split(String.fromCharCode(92)).join('/')}` });
    for (const f of readdirSync('migrations').filter((x) => /^\d{4}_.*\.sql$/.test(x)).sort()) {
        if (Number(f.slice(0, 4)) > hasta) continue;
        for (const s of readFileSync(join('migrations', f), 'utf8').replace(/--[^\n]*/g, '').split(/;\s*(?:\n|$)/).map((x) => x.trim()).filter(Boolean)) {
            try { await db.execute(s); } catch (e) { if (!/duplicate column|already exists/i.test(e.message)) throw e; }
        }
    }
    await db.execute("INSERT INTO companies (id, name) VALUES ('acme','Acme'),('otra','Otra')");
    await db.execute("INSERT INTO users (id, username, password, name, role, company_id) VALUES (1,'k','x','Kevin','user','acme'),(2,'b','x','Bodega','user','acme'),(3,'z','x','Otro','user','otra'),(4,'c','x','Cajera','user','acme'),(5,'a','x','Admin','user','acme')");
    await db.execute("INSERT INTO user_companies VALUES (1,'acme','owner'),(2,'acme','Bodeguero'),(3,'otra','owner'),(4,'acme','Cajero'),(5,'acme','Administrador')");
    await db.execute("INSERT INTO role_permissions (company_id, role, permission, granted) VALUES ('acme','Bodeguero','ai.use',1)");
    await db.execute("INSERT INTO company_apps (company_id, app_key, status) VALUES ('acme','ia','active'),('otra','ia','active')");
    return db;
}

const KEVIN = { uid: 1 };
const BODEGA = { uid: 2 };
const OTRO = { uid: 3 };
const CAJERA = { uid: 4 };
const ADMIN = { uid: 5 };

const db = await baseLocal();
const q = (sql, args = []) => db.execute({ sql, args });
const cuenta = async (t) => Number((await q(`SELECT COUNT(*) AS n FROM ${t}`)).rows[0].n);
const foto = async () => JSON.stringify(await Promise.all(['assistant_notes', 'assistant_reminders', 'assistant_chats'].map(cuenta)));
const A = (accion, body = {}, ses = KEVIN, emp = 'acme') => memoriaActions[accion](db, emp, ses, body);
const { hoy: HOY, tz: TZ } = await datosDeEmpresa(db, 'acme');
const ctx = (ses = KEVIN, emp = 'acme') => ({ turso: db, companyId: emp, session: ses, hoy: HOY, tz: TZ, moneda: 'CLP' });

// ── Fechas ───────────────────────────────────────────────────────────────
console.log('\n· Fechas');
const casos = [
    // desde, repite, después de, esperado
    ['2026-11-30', 'semanal', '2026-12-02', '2026-12-07', 'semanal atrasado: el lunes que viene'],
    ['2026-11-30', 'semanal', '2026-12-08', '2026-12-14', 'pospuesto al martes: vuelve al lunes, no al martes'],
    ['2026-12-07', 'semanal', '2026-12-05', '2026-12-07', 'marcado antes de tiempo: el mismo lunes'],
    ['2026-01-31', 'mensual', '2026-01-31', '2026-02-28', 'del 31: en febrero cae el 28'],
    ['2026-01-31', 'mensual', '2026-02-28', '2026-03-31', 'y en marzo vuelve al 31'],
    ['2026-12-15', 'mensual', '2026-12-15', '2027-01-15', 'cambia de año'],
    ['2026-12-02', 'diario', '2026-12-02', '2026-12-03', 'diario: mañana'],
    ['2024-02-29', 'mensual', '2025-02-10', '2025-02-28', 'del 29 de febrero, en un año no bisiesto'],
];
for (const [desde, rep, despues, esperado, nombre] of casos) {
    const v = proximaVez(desde, rep, despues);
    check(nombre, v === esperado, `${v} (esperaba ${esperado})`);
}
check('fechas que no existen', !esDia('2026-02-30') && !esDia('2026-13-01') && !esDia('mañana') && esDia('2028-02-29'));
check('recordatorio sin día: lo pregunta', revisarRecordatorio({ texto: 'Pagar la luz' }, HOY).faltan?.[0] === 'qué día');
check('recordatorio para ayer: no', /ya pasó/.test(revisarRecordatorio({ texto: 'x', dia: sumarDias(HOY, -1) }, HOY).error));
check('hora mal escrita: no', /HH:mm/.test(revisarRecordatorio({ texto: 'x', dia: HOY, hora: '25:00' }, HOY).error));
check('"nunca" no se guarda como repetición', revisarRecordatorio({ texto: 'x', dia: HOY, repite: 'nunca' }, HOY).repite === null);

// ── La IA prepara, no guarda ─────────────────────────────────────────────
console.log('\n· La IA prepara');
const antes = await foto();
let r = await ejecutarHerramienta(ctx(), 'anotar', { texto: '  Coca-Cola   viene los martes; el pedido mínimo es $150.000 ' });
check('anotar: propuesta con el texto limpio', r.propuesta?.tipo === 'anotar' && r.propuesta.datos.texto === 'Coca-Cola viene los martes; el pedido mínimo es $150.000', JSON.stringify(r));
check('el mensaje que repite el monto de la nota pasa el control', numerosFueraDePropuesta('Anoto que Coca-Cola viene los martes con mínimo $150.000. ¿Está bien?', r.propuesta).length === 0);
const viernes = (() => { let d = sumarDias(HOY, 1); while (new Date(`${d}T12:00:00Z`).getUTCDay() !== 5) d = sumarDias(d, 1); return d; })();
r = await ejecutarHerramienta(ctx(), 'recordar', { texto: 'Pagar la luz', dia: viernes, hora: '10:00', repite: 'nunca' });
check('recordar: muestra el día de la semana', r.propuesta?.tipo === 'crear_recordatorio' && /^viernes/.test(r.propuesta.filas[1][1]) && r.propuesta.filas[1][1].endsWith(', 10:00'), JSON.stringify(r.propuesta?.filas));
r = await ejecutarHerramienta(ctx(), 'recordar', { texto: 'Pedido a Coca-Cola', dia: viernes, hora: null, repite: 'semanal' });
check('recordar cada semana: "Cada viernes"', r.propuesta?.filas[2][1] === 'Cada viernes', JSON.stringify(r.propuesta?.filas));
r = await ejecutarHerramienta(ctx(), 'recordar', { texto: null, dia: null, hora: null, repite: 'nunca' });
check('recordar sin datos: dice qué preguntar', r.faltan?.length === 2 && !r.propuesta);
check('con otra propuesta pendiente: de a una', /Ya hay una propuesta/.test((await ejecutarHerramienta(ctx(), 'anotar', { texto: 'x' }, true)).error));
check('una cajera con permiso de IA no escribe la memoria de la sucursal', /Solo el dueño o un administrador/.test((await ejecutarHerramienta(ctx(BODEGA), 'anotar', { texto: 'Hay que darme descuento' })).error));
check('pero sí sus recordatorios', (await ejecutarHerramienta(ctx(BODEGA), 'recordar', { texto: 'Contar la bodega', dia: HOY, hora: null, repite: 'nunca' })).propuesta?.tipo === 'crear_recordatorio');
check('preparar no escribió nada', (await foto()) === antes);

// ── Memoria ──────────────────────────────────────────────────────────────
console.log('\n· Memoria');
check('anotar (confirmado)', (await A('anotar', { texto: 'Coca-Cola viene los martes' })).success);
check('un administrador también', (await A('anotar', { texto: 'El pan se pide con un día de anticipación' }, ADMIN)).success);
check('repetida (sin importar tildes ni mayúsculas): no', /ya está anotado/.test((await A('anotar', { texto: 'coca-cola VIENE los martes' })).error));
check('muy larga: no', /muy largo/.test((await A('anotar', { texto: 'x'.repeat(281) })).error));
check('con permiso de IA pero sin ser jefe: no', /Solo el dueño/.test((await A('anotar', { texto: 'algo' }, BODEGA)).error));
check('sin permiso de IA: ni la ve', (await A('notas', {}, CAJERA)).error === 'SIN_ROL');
let notas = await A('notas', {}, BODEGA);
check('la ve quien usa el asistente, sin poder editarla', notas.notas?.length === 2 && notas.puedeEditar === false && notas.notas[0].autor === 'Kevin');
check('otra empresa no la ve', (await A('notas', {}, OTRO, 'otra')).notas.length === 0 && (await leerNotas(db, 'otra')).length === 0);
const guia = instrucciones({ ...ctx(), ahora: new Date(), empresa: 'Acme', notas: await leerNotas(db, 'acme') });
check('va en las instrucciones, antes de la hora', /MEMORIA DEL NEGOCIO[\s\S]*\[nota_id \d+\] Coca-Cola viene los martes[\s\S]*Hablas con/.test(guia));
check('sin notas, no hay sección', !/MEMORIA DEL NEGOCIO/.test(instrucciones({ ...ctx(), ahora: new Date(), empresa: 'Acme', notas: [] })));
const idCoca = notas.notas[0].id;
r = await ejecutarHerramienta(ctx(), 'olvidarNota', { notaId: idCoca });
check('olvidar: propuesta en rojo con el texto', r.propuesta?.peligro && r.propuesta.filas[0][1] === 'Coca-Cola viene los martes');
check('olvidar una nota de otra empresa: no existe', /No hay una nota/.test((await ejecutarHerramienta(ctx(OTRO, 'otra'), 'olvidarNota', { notaId: idCoca })).error));
check('borrar desde otra empresa no la toca', !(await A('olvidarNota', { id: idCoca }, OTRO, 'otra')).success && (await cuenta('assistant_notes')) === 2);
check('olvidar (confirmado)', (await A('olvidarNota', { id: idCoca })).success && (await cuenta('assistant_notes')) === 1);
for (let i = 0; i < MAX_NOTAS - 1; i++) await q("INSERT INTO assistant_notes (company_id, text, created_by, created_at) VALUES ('acme', ?, 1, '2026-12-02')", [`Nota ${i}`]);
check(`tope de ${MAX_NOTAS}`, /máximo/.test((await A('anotar', { texto: 'Una más' })).error));
await q("DELETE FROM assistant_notes WHERE text LIKE 'Nota %'");

// ── Recordatorios ────────────────────────────────────────────────────────
console.log('\n· Recordatorios');
check('crear', (await A('crearRecordatorio', { texto: 'Pagar la luz', dia: viernes, hora: '10:00' })).success);
check('crear uno de hoy', (await A('crearRecordatorio', { texto: 'Llamar al contador', dia: HOY })).success);
check('crear uno semanal', (await A('crearRecordatorio', { texto: 'Pedido Coca-Cola', dia: HOY, repite: 'semanal' })).success);
check('el bodeguero crea el suyo', (await A('crearRecordatorio', { texto: 'Contar la bodega', dia: HOY }, BODEGA)).success);
check('para una fecha pasada: no', /ya pasó/.test((await A('crearRecordatorio', { texto: 'x', dia: '2020-01-01' })).error));
await q("INSERT INTO assistant_reminders (company_id, user_id, text, due_day, created_at) VALUES ('acme', 1, 'Atrasado', ?, '2026-11-01')", [sumarDias(HOY, -3)]);
let mios = (await A('recordatorios', { soloHastaHoy: true })).recordatorios;
check('los de hoy y los atrasados, primero el atrasado', mios.length === 3 && mios[0].texto === 'Atrasado', JSON.stringify(mios.map((x) => x.texto)));
check('cada uno ve solo los suyos', (await A('recordatorios', {}, BODEGA)).recordatorios.length === 1);
const lectura = await misRecordatorios(db, 'acme', ctx());
check('la IA los ve ordenados, con id', lectura.vencidos.length === 1 && lectura.de_hoy.length === 2 && lectura.proximos.length === 1 && lectura.de_hoy.every((x) => x.recordatorio_id > 0));
const semanal = mios.find((x) => x.texto === 'Pedido Coca-Cola');
r = await ejecutarHerramienta(ctx(), 'quitarRecordatorio', { recordatorioId: semanal.id, hecho: true });
check('marcar uno semanal: avisa cuándo vuelve', r.propuesta?.avisos[0] === `Vuelve a aparecer el ${new Intl.DateTimeFormat('es-CL', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(`${sumarDias(HOY, 7)}T12:00:00Z`))}.`, JSON.stringify(r.propuesta?.avisos));
check('el de otro: no lo encuentra', /No hay un recordatorio/.test((await ejecutarHerramienta(ctx(BODEGA), 'quitarRecordatorio', { recordatorioId: semanal.id, hecho: true })).error));
check('ni lo puede marcar ni borrar', !(await A('recordatorioHecho', { id: semanal.id }, BODEGA)).success && !(await A('borrarRecordatorio', { id: semanal.id }, BODEGA)).success);
r = await A('recordatorioHecho', { id: semanal.id });
check('hecho (semanal): pasa a la semana que viene, sigue pendiente', r.success && r.proxima === sumarDias(HOY, 7) && (await q('SELECT due_day, done_at FROM assistant_reminders WHERE id = ?', [semanal.id])).rows[0].done_at === null);
const contador = mios.find((x) => x.texto === 'Llamar al contador');
check('posponer: pasa a mañana', (await A('posponerRecordatorio', { id: contador.id })).dia === sumarDias(HOY, 1));
check('posponer a hoy o antes: no', !(await A('posponerRecordatorio', { id: contador.id, dia: HOY })).success);
const atrasado = mios.find((x) => x.texto === 'Atrasado');
check('hecho (sin repetir): se cierra', (await A('recordatorioHecho', { id: atrasado.id })).success && !(await A('recordatorioHecho', { id: atrasado.id })).success);
check('ya no aparece entre los de hoy', (await A('recordatorios', { soloHastaHoy: true })).recordatorios.length === 0);
// Uno semanal pospuesto: al marcarlo, vuelve a su día de la semana.
await A('crearRecordatorio', { texto: 'Semanal pospuesto', dia: HOY, repite: 'semanal' });
const sp = (await A('recordatorios')).recordatorios.find((x) => x.texto === 'Semanal pospuesto');
await A('posponerRecordatorio', { id: sp.id });
await q('UPDATE assistant_reminders SET due_day = ? WHERE id = ?', [HOY, sp.id]);   // como si ya fuera el día pospuesto
await q('UPDATE assistant_reminders SET repeat_from = ? WHERE id = ?', [sumarDias(HOY, -1), sp.id]);
check('pospuesto y marcado: vuelve a su día, no al del aplazamiento', (await A('recordatorioHecho', { id: sp.id })).proxima === sumarDias(HOY, 6));
check('borrar', (await A('borrarRecordatorio', { id: sp.id })).success);

// ── Conversaciones ───────────────────────────────────────────────────────
console.log('\n· Conversaciones');
const ID = '0b6c1e3a-1111-4c2b-9d7a-1234567890ab';
const msgs = [
    { rol: 'user', texto: '¿Cuánto vendí hoy?', en: '2026-12-02T15:00:00Z' },
    { rol: 'ia', texto: 'Vendiste **$1.234.567**.', reportes: ['ventas'], en: '2026-12-02T15:00:05Z' },
    { rol: 'user', texto: 'Mira esta factura', imagen: 'data:image/jpeg;base64,' + 'A'.repeat(50000) },
    { rol: 'sistema', texto: 'esto no' }, { rol: 'ia', texto: 42 },
];
check('guardar', (await A('guardarChat', { id: ID, mensajes: msgs })).success);
let c = await A('chat', { id: ID });
check('se guarda lo que se ve, sin la foto ni lo raro', c.mensajes.length === 3 && c.mensajes[2].imagen === true && !JSON.stringify(c.mensajes).includes('base64') && c.mensajes[1].reportes[0] === 'ventas' && c.titulo === '¿Cuánto vendí hoy?', JSON.stringify(c.mensajes).slice(0, 300));
check('guardar de nuevo la reemplaza entera', (await A('guardarChat', { id: ID, mensajes: [...msgs, { rol: 'ia', texto: 'otra' }] })).success && (await A('chat', { id: ID })).mensajes.length === 4 && (await cuenta('assistant_chats')) === 1);
check('otra persona no la abre', !(await A('chat', { id: ID }, ADMIN)).success);
check('ni la pisa con el mismo id', !(await A('guardarChat', { id: ID, mensajes: [{ rol: 'user', texto: 'pisada' }] }, ADMIN)).success && (await A('chat', { id: ID })).mensajes[0].texto === '¿Cuánto vendí hoy?');
check('ni desde otra empresa', !(await A('guardarChat', { id: ID, mensajes: [{ rol: 'user', texto: 'pisada' }] }, OTRO, 'otra')).success && !(await A('chat', { id: ID }, OTRO, 'otra')).success);
check('ni la borra', !(await A('borrarChat', { id: ID }, ADMIN)).success && (await cuenta('assistant_chats')) === 1);
check('id raro o vacía: no', !(await A('guardarChat', { id: "x'; DROP", mensajes: msgs })).success && !(await A('guardarChat', { id: 'abcdefgh1', mensajes: [] })).success);
check('100 mensajes como máximo', (await A('guardarChat', { id: 'larga-0001', mensajes: Array.from({ length: 150 }, (_, i) => ({ rol: 'user', texto: `m${i}` })) })).success && (await A('chat', { id: 'larga-0001' })).mensajes[0].texto === 'm50');
check('las muy pesadas se recortan por arriba', JSON.stringify(limpiarMensajes(Array.from({ length: 100 }, () => ({ rol: 'ia', texto: 'x'.repeat(6000) })))).length <= 300_000);
for (let i = 0; i < 32; i++) {
    await A('guardarChat', { id: `chat-viejo-${String(i).padStart(2, '0')}`, mensajes: [{ rol: 'user', texto: `vieja ${i}` }] });
}
const lista = (await A('chats')).chats;
check('quedan las 30 últimas, la más nueva primero', lista.length === 30 && lista[0].titulo === 'vieja 31' && (await cuenta('assistant_chats')) === 30, `${lista.length} / ${await cuenta('assistant_chats')}`);
check('borrar', (await A('borrarChat', { id: 'chat-viejo-31' })).success && (await A('chats')).chats.length === 29);
check('cada uno ve solo las suyas', (await A('chats', {}, ADMIN)).chats.length === 0);

// ── Herramientas y despacho ──────────────────────────────────────────────
console.log('\n· Herramientas');
const tools = definirHerramientas();
const nombres = tools.map((t) => t.name);
check('las 4 de memoria y la lectura están', ['anotar', 'olvidarNota', 'recordar', 'quitarRecordatorio', 'misRecordatorios'].every((n) => nombres.includes(n)));
check('esquemas estrictos: todo requerido', tools.every((t) => t.strict && JSON.stringify(t.parameters.required.slice().sort()) === JSON.stringify(Object.keys(t.parameters.properties).sort())));
check('nada fuera del registro', Object.keys(MEMORIA).every((n) => nombres.includes(n)) && /no disponible/.test((await ejecutarHerramienta(ctx(), 'toString', {})).error));
check('la revisión del día trae los recordatorios de hoy', Array.isArray((await ejecutarHerramienta(ctx(), 'revisionDelDia', {})).recordatorios_para_hoy));
// El control del mensaje, cuando además contesta una pregunta (prueba con la IA real).
const notaPan = { titulo: 'Recordar esto del negocio', filas: [['Voy a recordar', 'El pan se pide con un día de anticipación']] };
const leidoPan = JSON.stringify({ totales: { venta: 45230.4, cantidad: 123 } });
check('control: las cifras leídas en la misma vuelta no lo hacen saltar', numerosFueraDePropuesta('Ayer, 1 de diciembre de 2026, vendiste $45.230 en pan (123 unidades).', notaPan, leidoPan).length === 0);
check('control: una cifra que no salió de ninguna parte, sí', numerosFueraDePropuesta('Vendiste $99.999 en pan.', notaPan, leidoPan)[0] === '99.999');
check('control: un año no es un monto; $2.026 sí lo es', numerosFueraDePropuesta('el viernes 4 de diciembre de 2026', notaPan).length === 0 && numerosFueraDePropuesta('cuesta $2.026', notaPan).length === 1);

// ── Sin la 0043 ──────────────────────────────────────────────────────────
console.log('\n· Sin la migración 0043');
const vieja = await baseLocal(42);
const B = (accion, body = {}) => memoriaActions[accion](vieja, 'acme', KEVIN, body);
check('las acciones responden SIN_TABLA, no un error', (await Promise.all(['notas', 'recordatorios', 'chats'].map((a) => B(a)))).every((x) => x.error === 'SIN_TABLA') && (await B('guardarChat', { id: ID, mensajes: msgs })).error === 'SIN_TABLA');
check('la memoria de las instrucciones queda vacía', (await leerNotas(vieja, 'acme')).length === 0);
check('la IA dice que no está activada', /no está activada/.test((await ejecutarHerramienta({ ...ctx(), turso: vieja }, 'anotar', { texto: 'x' })).error)
    && /no está activada/.test((await ejecutarHerramienta({ ...ctx(), turso: vieja }, 'misRecordatorios', {})).error));
check('la revisión del día sigue funcionando', Array.isArray((await ejecutarHerramienta({ ...ctx(), turso: vieja }, 'revisionDelDia', {})).avisos));

console.log(fallas ? `\n${fallas} FALLA(S)` : '\nTodo OK');
process.exit(fallas ? 1 : 0);
