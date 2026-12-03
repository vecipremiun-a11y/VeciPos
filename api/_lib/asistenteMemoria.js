// Fase 2 del súper asistente (Kevin, 2-dic-2026): que se acuerde de las cosas.
//
// Tres partes, todas en la migración 0043:
//   · Memoria del negocio (assistant_notes): lo que el dueño o un administrador le
//     pide recordar. Es de la SUCURSAL y va en las instrucciones de cada consulta.
//   · Recordatorios (assistant_reminders): con fecha, de la PERSONA que los pidió.
//   · Conversaciones (assistant_chats): para que no se borren al salir de la pantalla.
//     Son de la persona; nadie más las ve.
//
// Igual que en asistenteAcciones.js, la IA no guarda nada: PREPARA una propuesta y
// la persona la confirma. Después la pantalla llama a memoriaActions.
//
// Sin la 0043 nada de esto se rompe: la memoria queda vacía y la pantalla esconde
// lo que no puede guardar (error SIN_TABLA).

import { esDuenoOAdmin, puedeUsarIA, tieneAppIA } from './aiGuards.js';
import { datosDeEmpresa, sumarDias } from './asistenteDiario.js';
import { sinTildes } from './busquedaProductos.js';

export const MAX_NOTAS = 50;          // todas viajan en cada consulta: más es plata y ruido
export const LARGO_NOTA = 280;
const LARGO_RECORDATORIO = 200;
const MAX_PENDIENTES = 100;
const MAX_CHATS = 30;
const MAX_MENSAJES = 100;
const LARGO_MENSAJE = 6000;
const MAX_JSON_CHAT = 300_000;
const REPITE = ['diario', 'semanal', 'mensual'];

const sinTabla = (e) => /no such table/i.test(String(e?.message || ''));
const limpio = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const idValido = (v) => Number.isInteger(Number(v)) && Number(v) > 0;

// ── Fechas ───────────────────────────────────────────────────────────────

/** AAAA-MM-DD y que exista (el 30 de febrero no). */
export function esDia(v) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v))) return false;
    const f = new Date(`${v}T12:00:00Z`);
    return !Number.isNaN(f.getTime()) && f.toISOString().slice(0, 10) === v;
}
const esHora = (v) => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v));
const dos = (n) => String(n).padStart(2, '0');

const fmt = (opciones) => new Intl.DateTimeFormat('es-CL', { timeZone: 'UTC', ...opciones });
/** "viernes, 4 de diciembre de 2026" */
export const fechaLarga = (dia) => fmt({ weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(`${dia}T12:00:00Z`));
const diaSemana = (dia) => fmt({ weekday: 'long' }).format(new Date(`${dia}T12:00:00Z`));

/** Cómo se lee la repetición: "Cada viernes", "Cada mes, el día 5". */
export function textoRepite(repite, dia) {
    if (repite === 'diario') return 'Todos los días';
    if (repite === 'semanal') return `Cada ${diaSemana(dia)}`;
    if (repite === 'mensual') return `Cada mes, el día ${Number(dia.slice(8))}`;
    return 'No';
}

/**
 * La próxima vez de un recordatorio que se repite, posterior a `despuesDe`.
 *
 * Se cuenta desde el PRIMER día (`desde`), no desde el último: así, uno de los lunes
 * que se pospuso al martes vuelve el lunes siguiente, y uno del 31 vuelve el 31 aunque
 * febrero lo haya corrido al 28.
 */
export function proximaVez(desde, repite, despuesDe) {
    if (repite === 'diario') return sumarDias(despuesDe, 1);
    if (repite === 'semanal') {
        const dif = Math.round((Date.parse(`${despuesDe}T12:00:00Z`) - Date.parse(`${desde}T12:00:00Z`)) / 86400000);
        return dif < 0 ? desde : sumarDias(desde, 7 * (Math.floor(dif / 7) + 1));
    }
    if (repite === 'mensual') {
        const diaDelMes = Number(desde.slice(8));
        let [a, m] = despuesDe.split('-').map(Number);
        for (let i = 0; i < 3; i++) {
            const ultimo = new Date(Date.UTC(a, m, 0)).getUTCDate();
            const d = `${a}-${dos(m)}-${dos(Math.min(diaDelMes, ultimo))}`;
            if (d > despuesDe && d >= desde) return d;
            if (++m > 12) { m = 1; a++; }
        }
    }
    return null;
}

/** Para un recordatorio guardado: la próxima vez después de hoy (o de su día, si es más adelante). */
const siguienteDe = (r, hoy) => proximaVez(r.repeat_from || r.due_day, r.repeat, r.due_day > hoy ? r.due_day : hoy);

// ── Memoria del negocio ──────────────────────────────────────────────────

const notasDe = async (turso, companyId) => (await turso.execute({
    sql: `SELECT n.id, n.text, n.created_at, u.name AS autor FROM assistant_notes n
          LEFT JOIN users u ON u.id = n.created_by
          WHERE n.company_id = ? ORDER BY n.id LIMIT ?`,
    args: [companyId, MAX_NOTAS],
})).rows.map((n) => ({ id: Number(n.id), texto: n.text, autor: n.autor || null, creada: n.created_at }));

/** Lo que va en las instrucciones de cada consulta. Sin la tabla, nada. */
export async function leerNotas(turso, companyId) {
    try {
        return await notasDe(turso, companyId);
    } catch (e) {
        if (sinTabla(e)) return [];
        throw e;
    }
}

/** Valida una nota nueva, venga de la IA o de la pantalla. */
async function revisarNota(turso, companyId, session, valor) {
    if (!(await esDuenoOAdmin(turso, session.uid, companyId))) {
        return { error: 'Solo el dueño o un administrador puede pedirle al asistente que recuerde algo del negocio.' };
    }
    const texto = limpio(valor);
    if (!texto) return { error: 'Falta qué recordar.' };
    if (texto.length > LARGO_NOTA) return { error: `Es muy largo: máximo ${LARGO_NOTA} caracteres. Resúmelo.` };
    const notas = await notasDe(turso, companyId);
    if (notas.length >= MAX_NOTAS) return { error: `Ya hay ${MAX_NOTAS} cosas anotadas, que es el máximo. Borra alguna en Memoria.` };
    const igual = notas.find((n) => sinTildes(n.texto) === sinTildes(texto));
    if (igual) return { error: `Eso ya está anotado (nota_id ${igual.id}).` };
    return { texto };
}

// ── Recordatorios ────────────────────────────────────────────────────────

const pendientesDe = async (turso, companyId, userId, hasta = null) => (await turso.execute({
    sql: `SELECT id, text, due_day, due_time, repeat, repeat_from FROM assistant_reminders
          WHERE company_id = ? AND user_id = ? AND done_at IS NULL ${hasta ? 'AND due_day <= ?' : ''}
          ORDER BY due_day, COALESCE(due_time, '99:99'), id LIMIT ?`,
    args: [companyId, userId, ...(hasta ? [hasta] : []), MAX_PENDIENTES],
})).rows.map((r) => ({ id: Number(r.id), texto: r.text, dia: r.due_day, hora: r.due_time || null, repite: r.repeat || null, desde: r.repeat_from || r.due_day }));

const recordatorioDe = async (turso, companyId, userId, id) => (await turso.execute({
    sql: 'SELECT id, text, due_day, due_time, repeat, repeat_from, done_at FROM assistant_reminders WHERE id = ? AND company_id = ? AND user_id = ?',
    args: [Number(id), companyId, userId],
})).rows[0];

/** Valida un recordatorio nuevo. `faltan` = lo que hay que preguntar. */
export function revisarRecordatorio(p, hoy) {
    const texto = limpio(p.texto);
    const faltan = [];
    if (!texto) faltan.push('qué hay que recordar');
    if (!p.dia) faltan.push('qué día');
    if (faltan.length) return { faltan };
    if (texto.length > LARGO_RECORDATORIO) return { error: `Es muy largo: máximo ${LARGO_RECORDATORIO} caracteres.` };
    if (!esDia(p.dia)) return { error: 'La fecha tiene que ser AAAA-MM-DD y existir.' };
    if (p.dia < hoy) return { error: `El ${fechaLarga(p.dia)} ya pasó: hoy es ${fechaLarga(hoy)}.` };
    if (p.dia > sumarDias(hoy, 731)) return { error: 'Como máximo, dos años hacia adelante.' };
    if (p.hora && !esHora(p.hora)) return { error: 'La hora tiene que ser HH:mm, de 00:00 a 23:59.' };
    return { texto, dia: p.dia, hora: p.hora || null, repite: REPITE.includes(p.repite) ? p.repite : null };
}

const comoSeVe = (r) => ({
    recordatorio_id: r.id, texto: r.texto, dia: r.dia, cuando: `${fechaLarga(r.dia)}${r.hora ? `, ${r.hora}` : ''}`,
    ...(r.repite ? { se_repite: textoRepite(r.repite, r.desde) } : {}),
});

// ── Herramientas de la IA ────────────────────────────────────────────────
//
// Las que preparan devuelven { propuesta } como las de asistenteAcciones.js. La
// tarjeta muestra los datos y la persona confirma.

const propuesta = (p) => ({
    propuesta: p,
    instruccion: 'Propuesta lista, todavía NO se guardó nada. Dile en una frase qué vas a guardar (con el día de la semana si es un recordatorio) y pregúntale si está bien. Lo confirma con el botón o respondiendo que sí.',
});
const sinActivar = { error: 'La memoria del asistente todavía no está activada en esta sucursal. Díselo: se activa con la próxima actualización del sistema.' };
const conTablaIA = async (fn) => {
    try { return await fn(); } catch (e) { if (sinTabla(e)) return sinActivar; throw e; }
};

const nulo = (tipo) => [tipo, 'null'];

export const MEMORIA = {
    anotar: {
        que: 'PREPARA anotar algo del negocio para tenerlo presente SIEMPRE, en todas las conversaciones y con todos los que usan el asistente («acuérdate de que…», «anota que…»). Para algo con fecha usa recordar. '
            + 'Escribe una frase corta y completa que se entienda sola, con los nombres, días y montos tal cual los dijo la persona.',
        params: { texto: { type: 'string' } },
        preparar: (ctx, p) => conTablaIA(async () => {
            const r = await revisarNota(ctx.turso, ctx.companyId, ctx.session, p.texto);
            if (r.error) return r;
            return propuesta({
                tipo: 'anotar', titulo: 'Recordar esto del negocio', boton: 'Sí, recuérdalo',
                filas: [['Voy a recordar', r.texto]],
                avisos: ['Lo uso en las respuestas de todos los que usan el asistente en esta sucursal.'],
                datos: { texto: r.texto },
            });
        }),
    },
    olvidarNota: {
        que: 'PREPARA borrar algo de la memoria del negocio. El nota_id sale de MEMORIA DEL NEGOCIO, más abajo.',
        params: { notaId: { type: 'number' } },
        preparar: (ctx, p) => conTablaIA(async () => {
            if (!(await esDuenoOAdmin(ctx.turso, ctx.session.uid, ctx.companyId))) return { error: 'Solo el dueño o un administrador puede borrar la memoria del negocio.' };
            const n = (await notasDe(ctx.turso, ctx.companyId)).find((x) => x.id === Number(p.notaId));
            if (!n) return { error: 'No hay una nota con ese nota_id.' };
            return propuesta({
                tipo: 'olvidar_nota', titulo: 'Olvidar esto', boton: 'Sí, olvídalo', peligro: true,
                filas: [['Voy a olvidar', n.texto]], avisos: [], datos: { id: n.id },
            });
        }),
    },
    recordar: {
        que: 'PREPARA un recordatorio con fecha para la persona que te habla («recuérdame el viernes pagar la luz», «todos los lunes hacer el pedido»). '
            + 'El día lo calculas tú desde la fecha de hoy; si no dijo cuándo, pregúntale. Le aparece ese día en el Dashboard y en el Asistente.',
        params: {
            texto: { type: nulo('string'), description: 'Qué hay que hacer, corto: "Pagar la luz"' },
            dia: { type: nulo('string'), description: 'AAAA-MM-DD. Si se repite, la primera vez.' },
            hora: { type: nulo('string'), description: 'HH:mm o null' },
            repite: { type: 'string', enum: ['nunca', ...REPITE] },
        },
        preparar: (ctx, p) => conTablaIA(async () => {
            const r = revisarRecordatorio(p, ctx.hoy);
            if (r.faltan) return { faltan: r.faltan, instruccion: 'Todavía no hay propuesta. Pregúntale lo que falta y vuelve a llamar con todo.' };
            if (r.error) return r;
            const n = (await pendientesDe(ctx.turso, ctx.companyId, ctx.session.uid)).length;
            if (n >= MAX_PENDIENTES) return { error: `Ya tiene ${MAX_PENDIENTES} recordatorios pendientes. Que marque o borre alguno.` };
            return propuesta({
                tipo: 'crear_recordatorio', titulo: 'Crear recordatorio', boton: 'Crear el recordatorio',
                filas: [['Recordar', r.texto], ['Cuándo', `${fechaLarga(r.dia)}${r.hora ? `, ${r.hora}` : ''}`], ['Se repite', textoRepite(r.repite, r.dia)]],
                avisos: [], datos: r,
            });
        }),
    },
    quitarRecordatorio: {
        que: 'PREPARA marcar como hecho (hecho: true) o borrar (hecho: false) un recordatorio de la persona que te habla. El recordatorio_id sale de misRecordatorios.',
        params: { recordatorioId: { type: 'number' }, hecho: { type: 'boolean' } },
        preparar: (ctx, p) => conTablaIA(async () => {
            const r = idValido(p.recordatorioId) && await recordatorioDe(ctx.turso, ctx.companyId, ctx.session.uid, p.recordatorioId);
            if (!r || r.done_at) return { error: 'No hay un recordatorio pendiente con ese id. Búscalo con misRecordatorios.' };
            const sigue = p.hecho && r.repeat ? siguienteDe(r, ctx.hoy) : null;
            return propuesta({
                tipo: 'cerrar_recordatorio', titulo: p.hecho ? 'Marcar como hecho' : 'Borrar recordatorio', boton: p.hecho ? 'Sí, ya está hecho' : 'Sí, borrarlo', peligro: !p.hecho,
                filas: [['Recordatorio', r.text], ['Era para', fechaLarga(r.due_day)], ...(r.repeat ? [['Se repite', textoRepite(r.repeat, r.repeat_from || r.due_day)]] : [])],
                avisos: sigue ? [`Vuelve a aparecer el ${fechaLarga(sigue)}.`] : (r.repeat && !p.hecho ? ['Se borra con todas sus repeticiones.'] : []),
                datos: { id: Number(r.id), hecho: Boolean(p.hecho) },
            });
        }),
    },
};

/** Lectura: los recordatorios pendientes de quien pregunta. */
export async function misRecordatorios(turso, companyId, { session, hoy }) {
    try {
        const filas = await pendientesDe(turso, companyId, session.uid);
        return {
            hoy, total: filas.length,
            vencidos: filas.filter((r) => r.dia < hoy).map(comoSeVe),
            de_hoy: filas.filter((r) => r.dia === hoy).map(comoSeVe),
            proximos: filas.filter((r) => r.dia > hoy).map(comoSeVe),
        };
    } catch (e) {
        if (sinTabla(e)) return sinActivar;
        throw e;
    }
}

// ── Conversaciones ───────────────────────────────────────────────────────

const ID_CHAT = /^[A-Za-z0-9-]{8,64}$/;

/** Lo que se guarda de cada mensaje: lo que se ve, sin la foto (pesa megas). */
export function limpiarMensajes(mensajes) {
    if (!Array.isArray(mensajes)) return null;
    const fuera = mensajes
        .filter((m) => m && ['user', 'ia', 'error'].includes(m.rol) && typeof m.texto === 'string')
        .slice(-MAX_MENSAJES)
        .map((m) => {
            const en = typeof m.en === 'string' && !Number.isNaN(Date.parse(m.en)) ? new Date(m.en).toISOString() : null;
            const reportes = Array.isArray(m.reportes) ? m.reportes.filter((x) => typeof x === 'string').slice(0, 20).map((x) => x.slice(0, 60)) : [];
            return {
                rol: m.rol, texto: m.texto.slice(0, LARGO_MENSAJE),
                ...(en ? { en } : {}), ...(m.imagen ? { imagen: true } : {}), ...(reportes.length ? { reportes } : {}),
            };
        });
    while (fuera.length > 1 && JSON.stringify(fuera).length > MAX_JSON_CHAT) fuera.shift();
    return fuera;
}

export const tituloDe = (mensajes) => {
    const t = limpio(mensajes.find((m) => m.rol === 'user')?.texto) || 'Conversación';
    return t.length > 70 ? `${t.slice(0, 69)}…` : t;
};

// ── Lo que llama la pantalla ('asistente.<clave>') ───────────────────────

async function acceso(turso, session, companyId) {
    if (!(await puedeUsarIA(turso, session.uid, companyId))) return { success: false, error: 'SIN_ROL' };
    if (!(await tieneAppIA(turso, companyId))) return { success: false, error: 'SIN_APP' };
    return null;
}

/** Envuelve cada acción: permisos primero y, sin la 0043, SIN_TABLA en vez de un 500. */
const accion = (fn) => async (turso, companyId, session, body = {}) => {
    const corte = await acceso(turso, session, companyId);
    if (corte) return corte;
    try {
        return await fn(turso, companyId, session, body);
    } catch (e) {
        if (sinTabla(e)) return { success: false, error: 'SIN_TABLA' };
        throw e;
    }
};

const hoyDe = async (turso, companyId) => (await datosDeEmpresa(turso, companyId)).hoy;

export const memoriaActions = {
    // Memoria
    notas: accion(async (turso, companyId, session) => ({
        success: true, notas: await notasDe(turso, companyId), puedeEditar: await esDuenoOAdmin(turso, session.uid, companyId), maximo: MAX_NOTAS,
    })),
    anotar: accion(async (turso, companyId, session, { texto }) => {
        const r = await revisarNota(turso, companyId, session, texto);
        if (r.error) return { success: false, error: r.error };
        const ins = await turso.execute({
            sql: 'INSERT INTO assistant_notes (company_id, text, created_by, created_at) VALUES (?, ?, ?, ?)',
            args: [companyId, r.texto, session.uid, new Date().toISOString()],
        });
        return { success: true, id: Number(ins.lastInsertRowid) };
    }),
    olvidarNota: accion(async (turso, companyId, session, { id }) => {
        if (!(await esDuenoOAdmin(turso, session.uid, companyId))) return { success: false, error: 'Solo el dueño o un administrador puede borrar la memoria del negocio.' };
        const r = await turso.execute({ sql: 'DELETE FROM assistant_notes WHERE id = ? AND company_id = ?', args: [Number(id), companyId] });
        return r.rowsAffected ? { success: true } : { success: false, error: 'Esa nota ya no existe.' };
    }),

    // Recordatorios
    recordatorios: accion(async (turso, companyId, session, { soloHastaHoy = false }) => {
        const hoy = await hoyDe(turso, companyId);
        return { success: true, hoy, recordatorios: await pendientesDe(turso, companyId, session.uid, soloHastaHoy ? hoy : null) };
    }),
    crearRecordatorio: accion(async (turso, companyId, session, body) => {
        const r = revisarRecordatorio(body, await hoyDe(turso, companyId));
        if (r.faltan) return { success: false, error: `Falta ${r.faltan.join(' y ')}.` };
        if (r.error) return { success: false, error: r.error };
        if ((await pendientesDe(turso, companyId, session.uid)).length >= MAX_PENDIENTES) {
            return { success: false, error: `Ya tienes ${MAX_PENDIENTES} recordatorios pendientes. Marca o borra alguno.` };
        }
        const ins = await turso.execute({
            sql: 'INSERT INTO assistant_reminders (company_id, user_id, text, due_day, due_time, repeat, repeat_from, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            args: [companyId, session.uid, r.texto, r.dia, r.hora, r.repite, r.repite ? r.dia : null, new Date().toISOString()],
        });
        return { success: true, id: Number(ins.lastInsertRowid) };
    }),
    // Hecho: el que se repite pasa a la próxima vez; el resto se cierra.
    recordatorioHecho: accion(async (turso, companyId, session, { id }) => {
        const r = idValido(id) && await recordatorioDe(turso, companyId, session.uid, id);
        if (!r || r.done_at) return { success: false, error: 'Ese recordatorio ya no está pendiente.' };
        const sigue = r.repeat ? siguienteDe(r, await hoyDe(turso, companyId)) : null;
        await turso.execute(sigue
            ? { sql: 'UPDATE assistant_reminders SET due_day = ? WHERE id = ? AND company_id = ? AND user_id = ?', args: [sigue, r.id, companyId, session.uid] }
            : { sql: 'UPDATE assistant_reminders SET done_at = ? WHERE id = ? AND company_id = ? AND user_id = ?', args: [new Date().toISOString(), r.id, companyId, session.uid] });
        return { success: true, proxima: sigue };
    }),
    // Para otro día (por defecto, mañana). Si se repite, solo se corre esta vez.
    posponerRecordatorio: accion(async (turso, companyId, session, { id, dia = null }) => {
        const r = idValido(id) && await recordatorioDe(turso, companyId, session.uid, id);
        if (!r || r.done_at) return { success: false, error: 'Ese recordatorio ya no está pendiente.' };
        const hoy = await hoyDe(turso, companyId);
        const nuevo = dia ?? sumarDias(hoy, 1);
        if (!esDia(nuevo) || nuevo <= hoy) return { success: false, error: 'La nueva fecha tiene que ser después de hoy.' };
        await turso.execute({ sql: 'UPDATE assistant_reminders SET due_day = ? WHERE id = ? AND company_id = ? AND user_id = ?', args: [nuevo, r.id, companyId, session.uid] });
        return { success: true, dia: nuevo };
    }),
    borrarRecordatorio: accion(async (turso, companyId, session, { id }) => {
        const r = await turso.execute({ sql: 'DELETE FROM assistant_reminders WHERE id = ? AND company_id = ? AND user_id = ?', args: [Number(id), companyId, session.uid] });
        return r.rowsAffected ? { success: true } : { success: false, error: 'Ese recordatorio ya no existe.' };
    }),

    // Conversaciones
    chats: accion(async (turso, companyId, session) => ({
        success: true,
        chats: (await turso.execute({
            sql: 'SELECT id, title, updated_at FROM assistant_chats WHERE company_id = ? AND user_id = ? ORDER BY updated_at DESC LIMIT ?',
            args: [companyId, session.uid, MAX_CHATS],
        })).rows.map((c) => ({ id: c.id, titulo: c.title, actualizada: c.updated_at })),
    })),
    chat: accion(async (turso, companyId, session, { id }) => {
        const c = (await turso.execute({
            sql: 'SELECT id, title, messages, updated_at FROM assistant_chats WHERE id = ? AND company_id = ? AND user_id = ?',
            args: [String(id), companyId, session.uid],
        })).rows[0];
        if (!c) return { success: false, error: 'Esa conversación ya no existe.' };
        let mensajes = [];
        try { mensajes = JSON.parse(c.messages) || []; } catch { /* conversación ilegible: vacía */ }
        return { success: true, id: c.id, titulo: c.title, actualizada: c.updated_at, mensajes };
    }),
    // Se guarda entera cada vez: si una se pierde sin conexión, la siguiente la repone.
    guardarChat: accion(async (turso, companyId, session, { id, mensajes }) => {
        if (!ID_CHAT.test(String(id))) return { success: false, error: 'Conversación inválida.' };
        const lista = limpiarMensajes(mensajes);
        if (!lista?.length) return { success: false, error: 'No hay nada que guardar.' };
        const ahora = new Date().toISOString();
        const [r] = await turso.batch([
            {
                // De otra persona (o de otra sucursal) no se pisa: el WHERE lo deja igual.
                sql: `INSERT INTO assistant_chats (id, company_id, user_id, title, messages, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
                      ON CONFLICT(id) DO UPDATE SET title = excluded.title, messages = excluded.messages, updated_at = excluded.updated_at
                      WHERE assistant_chats.company_id = excluded.company_id AND assistant_chats.user_id = excluded.user_id`,
                args: [String(id), companyId, session.uid, tituloDe(lista), JSON.stringify(lista), ahora, ahora],
            },
            {
                sql: `DELETE FROM assistant_chats WHERE company_id = ? AND user_id = ? AND id NOT IN (
                        SELECT id FROM assistant_chats WHERE company_id = ? AND user_id = ? ORDER BY updated_at DESC LIMIT ?)`,
                args: [companyId, session.uid, companyId, session.uid, MAX_CHATS],
            },
        ], 'write');
        return r.rowsAffected ? { success: true, actualizada: ahora } : { success: false, error: 'Esa conversación no es tuya.' };
    }),
    borrarChat: accion(async (turso, companyId, session, { id }) => {
        const r = await turso.execute({ sql: 'DELETE FROM assistant_chats WHERE id = ? AND company_id = ? AND user_id = ?', args: [String(id), companyId, session.uid] });
        return r.rowsAffected ? { success: true } : { success: false, error: 'Esa conversación ya no existe.' };
    }),
};
