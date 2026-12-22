// Foto de factura → pedido a proveedor, de una sola vez.
//
// Es el mismo trabajo que ya hace el Asistente conversando, pero sin
// conversación: un botón en Pedidos Realizados, una foto, y el pedido queda
// creado. Va aparte del chat porque acá NO hay ida y vuelta — el prompt es
// fijo, se llama al modelo una sola vez y se ejecuta lo que devuelve.
//
// Qué NO hace: adivinar lo que no pudo emparejar. Los renglones que no
// encuentran producto en el catálogo vuelven en `sinEmparejar` con el motivo, y
// la pantalla los muestra. Con la factura de Vastus de prueba, 7 de 12 quedaron
// afuera —5 por ambigüedad real del catálogo (Maruchan Carne vs Carne Asada) y
// 2 por productos no cargados—. Crear el pedido y callarse eso dejaría al
// usuario con menos de la mitad de la factura sin enterarse.
//
// Fase 2b (17-dic-2026). Kevin: «dale tiempo libre al modelo de pensar; es
// mejor un buen resultado que un mal resultado barato». La lectura ahora:
//   · copia cada número impreso del renglón y los totales del pie, y el costo
//     lo calcula el sistema con el modelo del proveedor (src/lib/cuadreFactura.js);
//   · revisa que la lectura cuadre con los totales y lo devuelve en `cuadre`;
//   · piensa sin apuro, en SEGUNDO PLANO: Vercel corta cada llamada a los 60 s,
//     así que la lectura se encarga a OpenAI y la pantalla pregunta cada pocos
//     segundos cómo va (`modo: 'estado'`). La tabla ai_invoice_jobs (mig. 0051)
//     guarda el resultado: si la pantalla pregunta dos veces, no se crea un
//     segundo pedido.
// Las versiones de la app que no mandan `espera` siguen con la lectura de la
// v4.1, dentro de los 60 s.
//
// Modos: 'leer' (por defecto), 'modelo' (factura de ejemplo de un proveedor:
// investiga y propone el modelo), 'corregir' (rehace el modelo con lo que
// explica la persona), 'probar' (lee la factura con un modelo sin guardar y
// muestra cómo quedaría, sin crear nada) y 'estado'.
//
// Fase 3a (18-dic-2026): 'aprender' y 'conversar'. La factura de ejemplo se
// estudia por etapas —leerla entera con Python, volver a mirar lo que no
// cuadra, comprenderla investigando, revisar el reparto de los impuestos— y
// después se conversa con Luna sobre ella (api/_lib/aprendizajeFactura.js).
// Cada etapa es una respuesta de OpenAI en segundo plano; al terminar una, la
// consulta de estado encarga la siguiente.
//
// Fase 3b (18-dic-2026): al cargar una factura con un modelo aprendido, el
// costo de cada renglón sale de lo aprendido (la tasa de cada producto) y se
// comprueba contra el pie; lo que no cierra vuelve como duda. Una sesión que se
// dejó a medias (se cerró la ventana) sigue cuando la pantalla vuelve a
// preguntar: el tope es por etapa, no por sesión.
//
// Fase 3d (19-dic-2026). Kevin, al cargar la 9181274 en Pedidos: entró 1
// producto de 10, el costo salió «en duda» y tardó 277 s. «Usa lo aprendido en
// proveedor; acá se centra en encontrar los productos y sacar bien el costo.»
//   · la lectura tiene tope de Python (lectorFactura.js, PRESUPUESTO_CARGA);
//   · el emparejador entiende marca y tamaño (marcaTamano.js);
//   · lo que el catálogo no resuelve solo va a Luna, sin la foto, en una etapa
//     más ('emparejar', emparejarConLuna.js);
//   · el costo es el de compra, el mismo de la sesión con Luna.

import { createClient } from '@libsql/client';
import { randomUUID } from 'node:crypto';
import OpenAI, { toFile } from 'openai';
import { getSession, isCompanyMember } from '../_lib/guard.js';
import {
    ritmoExcedido, tieneAppIA, puedeUsarIA, estadoCupo, registrarConsumo, tienePermiso, CUPO_MENSUAL, TOPE_POR_MIN,
} from '../_lib/aiGuards.js';
import { supplierOrderFromInvoice, candidatosParaLuna, guardarFacturaDelPedido } from '../_lib/purchaseActions.js';
import { columnasPorEstudiar, pedidoColumnas, columnasEstudiadas } from '../_lib/estudiarColumnas.js';
import { pedidoEmparejar, eleccionesDe, TOPE_RENGLONES } from '../_lib/emparejarConLuna.js';
import {
    modelosParaLeer, limpiarModelo, claveModelo, propuestaDesdeMuestra, muestraDesdeLectura, rutDeLaMuestra, modelosFacturaActions,
    aprendizajeParaProbar, aprenderEstructura,
} from '../_lib/modelosFactura.js';
import {
    pedidoLectura, pedidoMuestra, usoDe, busquedasDe, queVolverAMirar, pedidoSegundaMirada, prepararLectura,
} from '../_lib/lectorFactura.js';
import { primerPaso, avanzar, conocidoDe, ARCHIVO } from '../_lib/aprendizajeFactura.js';
import { apartarFueraDelTotal } from '../../src/lib/costoFactura.js';
import { rutsDe } from '../_lib/proveedorFactura.js';
import { cuadrarFactura, corregirCantidades } from '../../src/lib/cuadreFactura.js';
import { controlesDelAdicional, cargosDelPie } from '../../src/lib/columnasFactura.js';

const MODOS = new Set(['leer', 'modelo', 'corregir', 'probar', 'aprender', 'conversar']);
// Los modos que van por etapas.
const SESIONES = new Set(['aprender', 'conversar']);
// Una lectura que no termina en 15 minutos se da por perdida. En una sesión de
// aprendizaje el tope es por etapa (la de comprender investiga): así una sesión
// que se retoma horas después no se corta por lo que tardó antes.
const TOPE_ESPERA_MS = 15 * 60_000;
const TOPE_ETAPA_MS = 15 * 60_000;
// La foto de una sesión se borra al terminar; si la sesión se abandona, OpenAI
// la borra sola al día siguiente.
const VIDA_FOTO_S = 24 * 3600;
// Si el servidor se cortó a mitad de procesar, la fila queda trabada.
const TRABADA_MS = 3 * 60_000;
const VIDA_TRABAJOS_MS = 7 * 24 * 3600_000;

let _turso = null;
function getTurso() {
    if (_turso) return _turso;
    const url = process.env.VITE_TURSO_DATABASE_URL;
    const authToken = process.env.VITE_TURSO_AUTH_TOKEN;
    if (!url || !authToken) throw new Error('Faltan variables Turso');
    _turso = createClient({ url, authToken });
    return _turso;
}

let _openai = null;
function getOpenAI() {
    if (_openai) return _openai;
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) throw new Error('Falta OPENAI_API_KEY');
    _openai = new OpenAI({ apiKey });
    return _openai;
}

const sinTabla = (e) => /no such table|no such column|has no column/i.test(String(e?.message || e));
const ahora = () => new Date().toISOString();

export default async function handler(req, res) {
    if (req.method !== 'POST') {
        return res.status(405).json({ success: false, error: 'Method not allowed' });
    }

    const session = getSession(req);
    if (!session) return res.status(401).json({ success: false, error: 'No autenticado' });

    try {
        const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
        const { companyId, imagen, supplierId, espera, trabajo, explicacion } = body;
        const modo = body.modo || 'leer';
        if (!companyId) return res.status(400).json({ success: false, error: 'Falta companyId' });

        const turso = getTurso();
        if (!(await isCompanyMember(turso, session.uid, companyId))) {
            return res.status(403).json({ success: false, error: 'Sin acceso a esta empresa' });
        }

        // ¿Cómo va una lectura en segundo plano? Los candados ya se pasaron al
        // encargarla.
        if (modo === 'estado') {
            return res.status(200).json(await estadoDelTrabajo(turso, session, companyId, trabajo));
        }

        if (!MODOS.has(modo)) return res.status(400).json({ success: false, error: 'Modo desconocido' });
        if (!imagen) return res.status(400).json({ success: false, error: 'Falta la imagen de la factura' });

        // Los mismos candados que el chat, y en el mismo orden: cuesta plata
        // igual, así que se protege igual.
        if (await ritmoExcedido(turso, companyId)) {
            return res.status(429).json({ success: false, error: 'RITMO', message: 'Muchas cargas seguidas. Esperá un momento.' });
        }
        if (!(await puedeUsarIA(turso, session.uid, companyId))) {
            return res.status(403).json({
                success: false, error: 'SIN_ROL',
                message: 'No tenés habilitada la carga de facturas con IA. El dueño puede activarla desde Roles.',
            });
        }
        if (!(await tieneAppIA(turso, companyId))) {
            return res.status(403).json({
                success: false, error: 'SIN_APP',
                message: 'Leer facturas por foto es parte del Asistente IA. Activalo desde el Marketplace.',
            });
        }
        const cupo = await estadoCupo(turso, companyId);
        if (cupo.agotado) {
            return res.status(200).json({
                success: false, error: 'CUPO',
                message: `Llegaste a las ${CUPO_MENSUAL.toLocaleString('es-CL')} consultas del mes. Se renueva el 1º.`,
            });
        }

        // Armar, corregir o probar el modelo de un proveedor: solo quien puede
        // editar proveedores, y solo con proveedores de esta empresa.
        let prov = null;
        if (modo !== 'leer') {
            if (!(await tienePermiso(turso, session.uid, companyId, 'suppliers.edit'))) {
                return res.status(403).json({ success: false, error: 'Tu usuario no puede editar proveedores. Pídeselo al dueño.' });
            }
            prov = (await turso.execute({
                sql: 'SELECT id, name, rut FROM suppliers WHERE id = ? AND company_id = ?',
                args: [Number(supplierId), companyId],
            })).rows[0];
            if (!prov) return res.status(400).json({ success: false, error: 'Ese proveedor no es de esta empresa' });
            prov = { id: Number(prov.id), name: prov.name, rut: prov.rut || null };
        }
        if (modo === 'corregir' && !String(explicacion || '').trim()) {
            return res.status(400).json({ success: false, error: 'Escribe qué hay que corregir.' });
        }
        if (modo === 'conversar' && (!String(body.mensaje || '').trim() || !body.lectura?.renglones?.length)) {
            return res.status(400).json({ success: false, error: 'Escribe tu mensaje para Luna.' });
        }

        // Las versiones de la app que no saben esperar: lo de la v4.1.
        if (!espera) {
            if (modo === 'leer') return res.status(200).json(await lecturaAlInstante(turso, session, companyId, imagen));
            if (modo === 'modelo') return res.status(200).json(await muestraAlInstante(turso, session, companyId, prov, imagen));
            return res.status(200).json({ success: false, error: 'Actualiza la app para usar esta opción.' });
        }

        const pedido = await armarPedido(turso, companyId, modo, {
            imagen, prov, modelo: body.modelo, explicacion,
            sesion: SESIONES.has(modo) ? body : null,
        });
        const encargado = await encargar(turso, session, companyId, modo, prov?.id ?? null, pedido);
        if (encargado) return res.status(200).json(encargado);

        // Sin la tabla de trabajos (falta la 0051): la lectura de siempre.
        if (modo === 'leer') return res.status(200).json(await lecturaAlInstante(turso, session, companyId, imagen));
        if (modo === 'modelo') return res.status(200).json(await muestraAlInstante(turso, session, companyId, prov, imagen));
        return res.status(200).json({ success: false, error: 'Falta actualizar la base para esta opción (migración 0051).' });
    } catch (e) {
        console.error('[ai/factura-pedido]', e);
        return res.status(500).json({ success: false, error: 'Error leyendo la factura: ' + e.message });
    }
}

// ── Qué se le pide a la IA en cada modo ─────────────────────────────────────

export async function armarPedido(turso, companyId, modo, { imagen, prov, modelo, explicacion, sesion }) {
    if (SESIONES.has(modo)) {
        // Lo que ya se sabe del proveedor por sus otros modelos.
        let conocido = '';
        try {
            const r = await modelosFacturaActions.list(turso, companyId, null, { supplierId: prov.id });
            conocido = conocidoDe(r?.modelos || [], modelo?.id || null, await respuestasDeLaEmpresa(turso, companyId));
        } catch (e) { console.error('[ai/factura-pedido] conocido', e.message); }
        const base = { proveedor: { id: prov.id, name: prov.name }, conocido, historial: historialLimpio(sesion?.historial) };
        const params = modo === 'aprender'
            ? { ...base, etapa: 'lectura' }
            : {
                ...base,
                etapa: 'comprension',
                // Fase 3c: una sesión que venía con un recuadro que no entra en el
                // total (el IVA de $16.116 de la 9181274) se sigue sin él.
                lectura: sesion.lectura ? apartarFueraDelTotal(sesion.lectura).lectura : sesion.lectura,
                analisisAnterior: sesion.analisis || null,
                mensaje: String(sesion.mensaje).trim().slice(0, 2000),
                tipoMensaje: sesion.tipoMensaje === 'correccion' ? 'correccion' : 'respuesta',
            };
        // La foto se sube como archivo, para que Python la pueda abrir.
        return {
            subir: imagen,
            armar: (archivo) => {
                const guardar = { ...params, archivo };
                return { openai: primerPaso(guardar), guardar };
            },
        };
    }
    if (modo === 'leer') {
        // Los modelos de factura guardados: la IA elige el que calza y el
        // servidor verifica que sea del proveedor de la factura.
        let modelos = [];
        try { modelos = await modelosParaLeer(turso, companyId); }
        catch (e) { console.error('[ai/factura-pedido] modelos', e.message); }
        // Fase 3b: la foto se sube para que la IA la pueda girar y agrandar con
        // Python. Si no se puede subir, se lee como antes (`openai`).
        return conPython(pedidoLectura({ imagen, modelos, columnas: true }), {},
            (archivo) => pedidoLectura({ imagen, archivo, modelos, columnas: true }), imagen);
    }
    if (modo === 'modelo') return { openai: pedidoMuestra({ imagen, proveedor: prov.name }), guardar: {} };
    if (modo === 'corregir') {
        const anterior = limpiarModelo(modelo || {});
        return {
            openai: pedidoMuestra({ imagen, proveedor: prov.name, anterior, explicacion: String(explicacion).trim().slice(0, 1500) }),
            guardar: {},
        };
    }
    // probar: el modelo como está en la pantalla, todavía sin guardar.
    const temporal = modeloDePrueba(modelo, prov);
    return conPython(pedidoLectura({ imagen, modelos: [temporal], columnas: true }), { modelo: temporal },
        (archivo) => pedidoLectura({ imagen, archivo, modelos: [temporal], columnas: true }), imagen);
}

/** Un pedido que sube la foto para Python y, si no se puede, va sin ella. */
function conPython(openai, guardar, conArchivo, imagen) {
    return { openai, guardar, subir: imagen, armar: (archivo) => ({ openai: conArchivo(archivo), guardar: { ...guardar, archivo } }) };
}

/**
 * Lo que la empresa ya le contestó a Luna con cualquier proveedor (si recupera
 * un impuesto, cómo trabaja): no se le vuelve a preguntar. Sin la 0052, nada.
 */
async function respuestasDeLaEmpresa(turso, companyId) {
    try {
        const r = await turso.execute({
            sql: 'SELECT learning FROM supplier_invoice_models WHERE company_id = ? AND learning IS NOT NULL ORDER BY updated_at DESC LIMIT 30',
            args: [companyId],
        });
        const out = [];
        for (const f of r.rows) {
            try { out.push(...(JSON.parse(f.learning)?.conocimiento?.empresa || [])); } catch { /* uno roto no frena */ }
        }
        return out;
    } catch (e) {
        if (sinTabla(e)) return [];
        throw e;
    }
}

/** La conversación que manda la pantalla: solo texto, y no más de 40 mensajes. */
function historialLimpio(h) {
    if (!Array.isArray(h)) return [];
    return h.slice(-40)
        .map((m) => ({ de: m?.de === 'persona' ? 'persona' : 'luna', texto: String(m?.texto || '').trim().slice(0, 2500), ...(m?.tipo ? { tipo: String(m.tipo).slice(0, 20) } : {}) }))
        .filter((m) => m.texto);
}

/** La foto de la pantalla (data URL) como archivo para OpenAI. */
async function subirFoto(cliente, imagen) {
    const m = /^data:(image\/[a-z+]+);base64,(.+)$/i.exec(String(imagen || ''));
    if (!m) throw new Error('La imagen no tiene un formato válido');
    const f = await cliente.files.create({
        file: await toFile(Buffer.from(m[2], 'base64'), ARCHIVO, { type: m[1] }),
        purpose: 'user_data',
        expires_after: { anchor: 'created_at', seconds: VIDA_FOTO_S },
    });
    return f.id;
}

/** Borra la foto de OpenAI al terminar la sesión. Si no se puede, OpenAI la guarda igual sin usarla. */
async function borrarFoto(cliente, archivo) {
    if (!archivo) return;
    try { await cliente.files.delete(archivo); } catch (e) { console.error('[ai/factura-pedido] borrar foto', e.message); }
}

function modeloDePrueba(modelo, prov) {
    const limpio = limpiarModelo(modelo || {});
    return {
        ...limpio,
        // Lo aprendido: el de la sesión en curso, o el que ya estaba guardado.
        learning: limpio.learning || aprendizajeParaProbar(modelo?.learning) || null,
        id: Number(modelo?.id) || 0,
        supplierId: prov.id,
        supplierName: prov.name,
        supplierRuts: rutsDe(prov.rut).validos,
    };
}

// ── En segundo plano ─────────────────────────────────────────────────────────

/**
 * Encarga la lectura a OpenAI. null si la base no tiene la tabla de trabajos.
 * `cliente`: el de OpenAI (las pruebas pasan uno de mentira).
 */
export async function encargar(turso, session, companyId, modo, supplierId, pedido, cliente = null) {
    let { openai: params, guardar } = pedido;
    const id = randomUUID();
    const t = ahora();
    try {
        // El tope por minuto también para los encargos: uno que nadie viene a
        // buscar no llega a anotarse en ai_usage.
        const n = await turso.execute({
            sql: 'SELECT COUNT(*) AS n FROM ai_invoice_jobs WHERE company_id = ? AND created_at >= ?',
            args: [companyId, new Date(Date.now() - 60_000).toISOString()],
        });
        if (Number(n.rows[0]?.n || 0) >= TOPE_POR_MIN) {
            return { success: false, error: 'RITMO', message: 'Muchas cargas seguidas. Espera un momento.' };
        }
        await turso.execute({
            sql: `INSERT INTO ai_invoice_jobs (id, company_id, user_id, mode, supplier_id, params, status, created_at, updated_at)
                  VALUES (?, ?, ?, ?, ?, ?, 'creando', ?, ?)`,
            args: [id, companyId, session.uid ?? null, modo, supplierId, JSON.stringify(guardar || {}), t, t],
        });
    } catch (e) {
        if (sinTabla(e)) return null;
        throw e;
    }
    try {
        await turso.execute({
            sql: 'DELETE FROM ai_invoice_jobs WHERE company_id = ? AND created_at < ?',
            args: [companyId, new Date(Date.now() - VIDA_TRABAJOS_MS).toISOString()],
        });
    } catch { /* la limpieza no frena la lectura */ }

    const ai = cliente || getOpenAI();
    let r;
    try {
        if (pedido.subir) {
            // Primero la foto, después el pedido que la usa. Una lectura que la
            // puede hacer sin Python (`openai`) sigue sin ella si no se pudo subir;
            // una sesión de aprendizaje, no.
            let archivo = null;
            try { archivo = await subirFoto(ai, pedido.subir); }
            catch (e) {
                if (!params) throw e;
                console.error('[ai/factura-pedido] subir foto', e.message);
            }
            if (archivo) ({ openai: params, guardar } = pedido.armar(archivo));
        }
        r = await ai.responses.create({ ...params, background: true });
    } catch (e) {
        await borrarFoto(ai, guardar?.archivo);
        await marcarError(turso, id, 'No se pudo encargar la lectura. Vuelve a intentarlo.');
        throw e;
    }
    await turso.execute({
        sql: "UPDATE ai_invoice_jobs SET response_id = ?, params = ?, status = 'pendiente', updated_at = ? WHERE id = ?",
        args: [r.id, JSON.stringify(guardar || {}), ahora(), id],
    });
    return { success: true, pendiente: true, trabajo: id, segundos: 0, ...(guardar?.etapa ? { etapa: guardar.etapa } : {}) };
}

async function marcarError(turso, id, mensaje) {
    try {
        await turso.execute({
            sql: "UPDATE ai_invoice_jobs SET status = 'error', result = ?, updated_at = ? WHERE id = ?",
            args: [mensaje, ahora(), id],
        });
    } catch { /* ya se está informando el error */ }
}

const PERDIDA = 'Esa lectura ya no está. Vuelve a subir la foto.';

/**
 * Cómo va una lectura. Cuando terminó, la procesa UNA vez —cobra, crea el
 * pedido o arma la propuesta— y guarda el resultado: las consultas siguientes
 * reciben lo mismo.
 */
export async function estadoDelTrabajo(turso, session, companyId, trabajo, cliente = null) {
    if (!trabajo) return { success: false, error: PERDIDA };
    let job;
    try {
        job = (await turso.execute({
            sql: 'SELECT * FROM ai_invoice_jobs WHERE id = ? AND company_id = ? AND user_id = ?',
            args: [String(trabajo), companyId, session.uid ?? null],
        })).rows[0];
    } catch (e) {
        if (sinTabla(e)) return { success: false, error: PERDIDA };
        throw e;
    }
    if (!job) return { success: false, error: PERDIDA };

    if (job.status === 'listo') return JSON.parse(job.result);
    if (job.status === 'error') return { success: false, error: job.result || 'No se pudo leer la factura.' };

    let params = {};
    try { params = JSON.parse(job.params || '{}'); } catch { /* sin parámetros */ }
    const sesion = SESIONES.has(job.mode);
    const segundos = Math.round((Date.now() - Date.parse(job.created_at)) / 1000);
    const pendiente = { success: true, pendiente: true, trabajo: job.id, segundos, ...(sesion ? { etapa: params.etapa } : {}) };
    const openai = cliente || getOpenAI();
    if (job.status !== 'pendiente') {
        if (Date.now() - Date.parse(job.updated_at) > TRABADA_MS) {
            const error = 'La lectura se cortó. Vuelve a intentarlo.';
            await marcarError(turso, job.id, error);
            await borrarFoto(openai, params.archivo);
            return { success: false, error };
        }
        return pendiente;
    }

    const r = await openai.responses.retrieve(job.response_id);
    if (r.status === 'queued' || r.status === 'in_progress') {
        // En una sesión, desde que se encargó ESTA etapa (updated_at).
        const desde = Date.parse(sesion ? job.updated_at : job.created_at);
        if (Date.now() - desde > (sesion ? TOPE_ETAPA_MS : TOPE_ESPERA_MS)) {
            try { await openai.responses.cancel(job.response_id); } catch { /* ya no importa */ }
            const error = 'La lectura tardó demasiado. Vuelve a intentarlo con una foto más nítida.';
            await marcarError(turso, job.id, error);
            await borrarFoto(openai, params.archivo);
            return { success: false, error };
        }
        return pendiente;
    }

    // Terminó. La toma quien llegue primero; el resto sigue esperando. Con
    // etapas, solo vale para la respuesta de ESTA etapa: una consulta que llega
    // tarde con la etapa anterior no la vuelve a procesar.
    const tomada = await turso.execute({
        sql: "UPDATE ai_invoice_jobs SET status = 'procesando', updated_at = ? WHERE id = ? AND status = 'pendiente' AND response_id = ?",
        args: [ahora(), job.id, job.response_id],
    });
    if (!tomada.rowsAffected) return pendiente;

    // Fase 3d: los renglones que el catálogo no resolvió solo, a Luna. Si no hace
    // falta o no se puede encargar, se carga la factura (no la frena).
    const seguirConLosProductos = async (texto) => {
        let busqueda = null, nr = null;
        try {
            busqueda = await paraEmparejar(turso, session, companyId, job, texto);
            if (busqueda) nr = await openai.responses.create({ ...busqueda.pedido, background: true });
        } catch (e) { console.error('[ai/factura-pedido] emparejar', e.message); }
        if (!nr) return { salida: await procesar(turso, session, companyId, job, { ...r, output_text: texto }) };
        await turso.execute({
            sql: "UPDATE ai_invoice_jobs SET response_id = ?, params = ?, status = 'pendiente', updated_at = ? WHERE id = ?",
            args: [nr.id, JSON.stringify({ ...params, estudiando: false, cobrada: true, emparejando: true, lectura: texto, renglonesLuna: busqueda.renglones }), ahora(), job.id],
        });
        return { pendiente: { ...pendiente, etapa: 'emparejar' } };
    };

    let salida;
    try {
        // Se cobra apenas la lectura vuelve, antes de mirar qué trajo (como siempre).
        // Una sesión descuenta los créditos de una foto en su primera etapa; las
        // siguientes anotan lo que costaron, sin créditos (como «sigue» en VECI).
        // Lo mismo la segunda mirada de una lectura.
        const primera = !params.cobrada;
        if (r.usage) {
            await registrarConsumo(turso, { companyId, userId: session.uid, kind: primera ? 'foto' : 'sigue', uso: usoDe(r) });
        }
        if (params.emparejando) {
            // Fase 3d: volvió Luna con los productos. Si no terminó, se carga
            // como antes: lo que no se emparejó queda para la persona.
            const elecciones = r.status === 'completed' ? eleccionesDe(r.output_text, params.renglonesLuna) : null;
            salida = await procesar(turso, session, companyId, job, { output_text: params.lectura }, elecciones);
        } else if (params.estudiando) {
            // Fase 3e: volvió Luna con las columnas que no estaban en el modelo. Si
            // no terminó, quedan por confirmar: la factura se carga igual.
            const texto = r.status === 'completed' ? conColumnasEstudiadas(params.lectura, r.output_text, params.columnasNuevas) : params.lectura;
            const sigue = await seguirConLosProductos(texto);
            if (sigue.pendiente) return sigue.pendiente;
            salida = sigue.salida;
        } else if (r.status !== 'completed' && params.primera) {
            // La segunda mirada no terminó: vale la primera lectura.
            salida = await procesar(turso, session, companyId, job, { output_text: params.primera });
        } else if (r.status !== 'completed') {
            salida = {
                success: false,
                error: r.status === 'incomplete'
                    ? 'La lectura quedó a medias. Prueba con una foto más nítida.'
                    : 'No se pudo leer la factura. Vuelve a intentarlo.',
            };
        } else if (sesion) {
            const paso = avanzar(params, r);
            if (paso.siguiente) {
                const nueva = { ...paso.params, cobrada: true, busquedas: [...(params.busquedas || []), ...busquedasDe(r)] };
                const nr = await openai.responses.create({ ...paso.siguiente.openai, background: true });
                await turso.execute({
                    sql: "UPDATE ai_invoice_jobs SET response_id = ?, params = ?, status = 'pendiente', updated_at = ? WHERE id = ?",
                    args: [nr.id, JSON.stringify(nueva), ahora(), job.id],
                });
                return { ...pendiente, etapa: paso.siguiente.etapa };
            }
            salida = paso.final;
            if (salida.success) {
                salida.busquedas = [...(params.busquedas || []), ...busquedasDe(r)];
                if (job.mode === 'aprender') {
                    salida.rut = await rutDeLaMuestra(turso, companyId, Number(job.supplier_id), salida.aprendizaje.lectura?.documento?.rutEmisor);
                }
            }
        } else {
            // Fase 3b: si las cuentas delatan un número mal leído, una segunda mirada.
            const mirada = await segundaMirada(turso, companyId, job, r, params);
            if (mirada) {
                const nr = await openai.responses.create({ ...mirada, background: true });
                await turso.execute({
                    sql: "UPDATE ai_invoice_jobs SET response_id = ?, params = ?, status = 'pendiente', updated_at = ? WHERE id = ?",
                    args: [nr.id, JSON.stringify({ ...params, revisada: true, cobrada: true, primera: r.output_text }), ahora(), job.id],
                });
                return { ...pendiente, etapa: 'revision' };
            }
            // Fase 3e: una columna que el modelo no conocía y que no se explica
            // sola, a Luna. Si no se puede encargar, queda por confirmar.
            let estudio = null, nr = null;
            try {
                estudio = await paraEstudiar(turso, companyId, job, r.output_text);
                if (estudio) nr = await openai.responses.create({ ...estudio.pedido, background: true });
            } catch (e) { console.error('[ai/factura-pedido] columnas', e.message); }
            if (nr) {
                await turso.execute({
                    sql: "UPDATE ai_invoice_jobs SET response_id = ?, params = ?, status = 'pendiente', updated_at = ? WHERE id = ?",
                    args: [nr.id, JSON.stringify({ ...params, cobrada: true, estudiando: true, lectura: r.output_text, columnasNuevas: estudio.nuevas }), ahora(), job.id],
                });
                return { ...pendiente, etapa: 'columnas' };
            }
            const sigue = await seguirConLosProductos(r.output_text);
            if (sigue.pendiente) return sigue.pendiente;
            salida = sigue.salida;
        }
    } catch (e) {
        console.error('[ai/factura-pedido] procesar', e);
        salida = { success: false, error: 'Error leyendo la factura: ' + e.message };
    }
    await borrarFoto(openai, params.archivo);
    salida.segundos = segundos;
    await turso.execute({
        sql: "UPDATE ai_invoice_jobs SET status = 'listo', result = ?, updated_at = ? WHERE id = ?",
        args: [JSON.stringify(salida), ahora(), job.id],
    });
    return salida;
}

/**
 * ¿Hay que volver a mirar la factura antes de cargarla? Una sola vez, y solo si
 * la IA tiene la foto para Python. Devuelve el pedido a OpenAI, o null.
 */
async function segundaMirada(turso, companyId, job, r, params) {
    if (params.revisada || !params.archivo || !['leer', 'probar'].includes(job.mode)) return null;
    let leido;
    try { leido = JSON.parse(r.output_text); } catch { return null; }
    let modelos = [];
    if (job.mode === 'probar') modelos = params.modelo ? [params.modelo] : [];
    else {
        try { modelos = await modelosParaLeer(turso, companyId); }
        catch (e) { console.error('[ai/factura-pedido] modelos', e.message); }
    }
    const observaciones = queVolverAMirar(leido, modelos);
    if (!observaciones.length) return null;
    return pedidoSegundaMirada({
        base: pedidoLectura({ archivo: params.archivo, modelos, columnas: true }),
        previo: r.id,
        observaciones,
    });
}

/**
 * ¿La factura trae una columna que el modelo no conoce y que no se explica con su
 * nombre ni con los totales? (Fase 3e). Devuelve el pedido para Luna, o null.
 */
export async function paraEstudiar(turso, companyId, job, texto) {
    if (!['leer', 'probar'].includes(job.mode)) return null;
    let leido;
    try { leido = JSON.parse(texto); } catch { return null; }
    if (!leido?.columnas?.length || !leido.lineas?.length) return null;
    const modelos = job.mode === 'probar' ? [JSON.parse(job.params || '{}').modelo].filter(Boolean) : await modelosParaLeer(turso, companyId);
    const lista = prepararLectura(leido, modelos);
    const nuevas = columnasPorEstudiar(lista);
    if (!nuevas.length) return null;
    return { pedido: pedidoColumnas({ proveedor: leido.proveedor, leido: lista, nuevas }), nuevas: nuevas.map((c) => c.encabezado) };
}

/** La lectura, con lo que Luna averiguó de las columnas nuevas. */
function conColumnasEstudiadas(texto, respuesta, nuevas) {
    const estudiadas = columnasEstudiadas(respuesta, nuevas);
    if (!estudiadas.length) return texto;
    try { return JSON.stringify({ ...JSON.parse(texto), columnasEstudiadas: estudiadas }); } catch { return texto; }
}

/**
 * ¿Quedaron renglones sin producto que Luna pueda buscar? (Fase 3d). Empareja
 * sin crear nada y, si quedan renglones con candidatos en el catálogo, devuelve
 * el pedido para Luna y lo que se le pasó (para validar lo que elija). null si
 * no hay nada que buscar.
 */
export async function paraEmparejar(turso, session, companyId, job, texto) {
    if (job.mode !== 'leer') return null;
    let leido;
    try { leido = JSON.parse(texto); } catch { return null; }
    if (!leido?.lineas?.length) return null;
    let modelos = [];
    try { modelos = await modelosParaLeer(turso, companyId); }
    catch (e) { console.error('[ai/factura-pedido] modelos', e.message); }
    leido = prepararLectura(leido, modelos);
    const sim = await supplierOrderFromInvoice(turso, companyId, session, {
        proveedor: leido.proveedor, rut: leido.rutEmisor || null, lineas: leido.lineas, numeroFactura: leido.numeroFactura,
        modelos, modeloElegido: leido.modelo || null, totales: leido.totales || null, impuestosPie: leido.impuestosPie || [], impresa: impresaDe(leido), simular: true,
    });
    const afuera = (sim.sinEmparejar || []).filter((s) => Number(s.cantidad) > 0 && Number(s.costo) > 0).slice(0, TOPE_RENGLONES);
    const renglones = [];
    for (const s of afuera) {
        const candidatos = await candidatosParaLuna(turso, companyId, s.descripcion, s.candidatos || []);
        if (!candidatos.length) continue;
        renglones.push({
            renglon: s.renglon, descripcion: s.descripcion, codigo: s.codigo || null, unidadesPorCaja: s.unidadesPorCaja || null,
            costoUnidad: s.costoUnidad,
            sabido: s.sabido || '', duda: s.motivo || '', candidatos,
        });
    }
    if (!renglones.length) return null;
    return {
        pedido: pedidoEmparejar({ proveedor: sim.proveedor, renglones }),
        renglones: renglones.map((x) => ({ renglon: x.renglon, ids: x.candidatos.map((c) => c.id) })),
    };
}

async function procesar(turso, session, companyId, job, r, elecciones = null) {
    let leido;
    try { leido = JSON.parse(r.output_text); }
    catch { return { success: false, error: 'No pude leer la factura. Prueba con una foto más nítida.' }; }
    let params = {};
    try { params = JSON.parse(job.params || '{}'); } catch { /* sin parámetros */ }

    if (job.mode === 'leer') {
        let modelos = [];
        try { modelos = await modelosParaLeer(turso, companyId); }
        catch (e) { console.error('[ai/factura-pedido] modelos', e.message); }
        return procesarLectura(turso, session, companyId, leido, modelos, elecciones);
    }
    if (job.mode === 'probar') return procesarPrueba(turso, session, companyId, leido, params.modelo);
    return procesarMuestra(turso, companyId, Number(job.supplier_id), leido, busquedasDe(r));
}

// ── Lo que se hace con cada lectura ──────────────────────────────────────────

/**
 * El cuadre de la lectura, con las reglas del modelo que se aplicó. Sobre las
 * cantidades ya revisadas con el precio impreso (las mismas que entran al
 * pedido): una cantidad mal leída que el sistema corrigió se avisa aparte, en
 * `corregidas`.
 */
function cuadreDe(leido, { exenta = false, partes = [] } = {}) {
    if (!leido?.totales) return null;
    const lineas = corregirCantidades(leido.lineas).lineas;
    const cuadre = cuadrarFactura({
        lineas, totales: leido.totales, exenta, partes, otros: cargosDelPie(leido.pieFactura, lineas).reduce((s, x) => s + x.valor, 0),
    });
    // Fase 3e: el impuesto adicional entre los productos y el resumen (la columna,
    // su base y su tasa), justo antes del total.
    const adicional = controlesDelAdicional(lineas, leido.pieFactura);
    if (!adicional.length) return cuadre;
    const k = cuadre.controles.findIndex((c) => c.clave === 'total');
    const controles = [...cuadre.controles];
    controles.splice(k < 0 ? controles.length : k, 0, ...adicional);
    return { ...cuadre, controles, estado: cuadre.estado === 'diferencias' || adicional.some((c) => !c.ok) ? 'diferencias' : 'ok' };
}

/** La factura tal cual, como la necesita el pedido. */
const impresaDe = (leido) => (leido?.columnasFactura
    ? { columnas: leido.columnasFactura, pie: leido.pieFactura, sinIdentificar: leido.sinIdentificar, fecha: leido.fecha || null } : null);

/**
 * Con lo aprendido, el costo que se carga lleva los impuestos de cada producto
 * y se comprueba contra el pie en costoAprendido: el control «Costo que se carga
 * (sin IVA)» del cuadre (solo neto y flete) diría otro número. Fase 3d.
 */
function sinControlDeCosto(cuadre, conAprendizaje) {
    if (!cuadre || !conAprendizaje) return cuadre;
    const controles = (cuadre.controles || []).filter((c) => c.clave !== 'costo');
    const estado = !controles.length && !cuadre.renglones?.length
        ? 'sin_datos'
        : (controles.every((c) => c.ok) && !cuadre.renglones?.length ? 'ok' : 'diferencias');
    return { ...cuadre, controles, estado };
}

async function procesarLectura(turso, session, companyId, leidoTalCual, modelos, elecciones = null) {
    if (!leidoTalCual?.lineas?.length) {
        return { success: false, error: 'No encontré productos en esa imagen. ¿Es una factura de compra?' };
    }
    // Fase 3e: cada columna con la función que se aprendió de ella.
    const leido = prepararLectura(leidoTalCual, modelos);

    // ── ¿Esta factura ya se cargó? ───────────────────────────────────────
    //
    // Se avisa en vez de bloquear: puede haber dos documentos con el mismo
    // número de proveedores distintos, y el dueño sabrá.
    let yaCargada = null;
    if (leido.numeroFactura) {
        const dup = await turso.execute({
            sql: `SELECT id, created_at FROM supplier_orders
                  WHERE company_id = ? AND invoice_number = ? LIMIT 1`,
            args: [companyId, String(leido.numeroFactura)],
        });
        if (dup.rows[0]) yaCargada = { pedidoId: Number(dup.rows[0].id), fecha: dup.rows[0].created_at };
    }

    // ── Emparejar y crear ────────────────────────────────────────────────
    const resultado = await supplierOrderFromInvoice(turso, companyId, session, {
        proveedor: leido.proveedor,
        rut: leido.rutEmisor || null,
        lineas: leido.lineas,
        numeroFactura: leido.numeroFactura,
        modelos,
        modeloElegido: leido.modelo || null,
        totales: leido.totales || null,
        impuestosPie: leido.impuestosPie || [],
        elecciones,
        impresa: impresaDe(leido),
    });
    const cuadre = sinControlDeCosto(cuadreDe(leido, {
        exenta: resultado.modeloFactura?.iva === 'exenta',
        partes: resultado.modeloFactura?.costo || [],
    }), resultado.modeloFactura?.conAprendizaje);

    if (!resultado.success) {
        return {
            success: false,
            error: resultado.error,
            leido: { proveedor: leido.proveedor, numeroFactura: leido.numeroFactura, renglones: leido.lineas.length },
            sinEmparejar: resultado.sinEmparejar || [],
            cuadre,
            costoAprendido: resultado.costoAprendido || null,
            facturaImpresa: resultado.facturaImpresa || null,
        };
    }

    // Fase 3e: la factura queda guardada con su pedido, y lo que trajo de nuevo
    // (una columna que no estaba, una que se conocía vacía) se suma al modelo. Nada
    // de esto frena el pedido, que ya está creado.
    let novedades = [];
    try {
        await guardarFacturaDelPedido(turso, companyId, { pedidoId: resultado.pedidoId, modeloId: resultado.modeloFactura?.id || null, factura: resultado.facturaImpresa });
        const modelo = resultado.modeloFactura ? modelos.find((m) => m.id === resultado.modeloFactura.id) : null;
        if (modelo && leido.columnasFactura) {
            novedades = await aprenderEstructura(turso, companyId, session, modelo, {
                columnas: leido.columnasFactura, renglones: leido.lineas, pie: leido.pieFactura,
                factura: leido.numeroFactura, fecha: leido.fecha, cuadra: cuadre?.estado === 'ok',
            });
        }
    } catch (e) { console.error('[ai/factura-pedido] estructura', e.message); }
    // Los cargos que no se sabe si son costo: se preguntan una vez, con lo que
    // averiguó Luna. Se contestan en la pantalla de la carga.
    const preguntas = (leido.columnasFactura || [])
        .filter((c) => c.campo === 'cargo' && c.enCosto === 'depende')
        .map((c) => ({
            columna: c.encabezado, nombre: c.nombre || c.encabezado, explicacion: c.explicacion || '', modeloId: resultado.modeloFactura?.id || null,
            monto: leido.lineas.reduce((s, l) => s + (l.cargos || []).filter((x) => x.columna === c.encabezado).reduce((t, x) => t + x.monto, 0), 0),
        })).filter((p) => p.monto > 0);

    // El neto impreso contra el neto de lo que entró: si no coinciden, algo
    // quedó afuera y conviene decirlo con números, no solo con una lista.
    // Se compara neto contra neto — el total del pedido va con IVA.
    // Los impuestos que entraron al costo (Fase 3b) no son parte del neto impreso.
    // Un cargo que falta confirmar tampoco falta: está en el pedido, aparte. Y unos
    // pesos de redondeo (hasta uno por renglón) no son un producto que quedó afuera.
    const porConfirmar = (resultado.items || []).reduce((s, i) => s + (i.aparte || []).filter((x) => x.columna).reduce((t, x) => t + x.monto, 0), 0);
    const resta = leido.totalNeto > 0 ? Math.round(leido.totalNeto - (resultado.totalNeto - (resultado.impuestosEnCosto || 0) + porConfirmar)) : null;
    const diferencia = resta != null && !resultado.sinEmparejar?.length && Math.abs(resta) <= leido.lineas.length ? 0 : resta;

    return {
        success: true,
        ...resultado,
        factura: {
            numero: leido.numeroFactura || null,
            fecha: leido.fecha || null,
            proveedor: leido.proveedor,
            renglones: leido.lineas.length,
            totalImpreso: leido.totalNeto || null,
            diferencia,
        },
        yaCargada,
        cuadre,
        novedades,
        preguntas,
    };
}

/** «Probar el modelo»: cómo quedaría la factura, sin crear nada. */
async function procesarPrueba(turso, session, companyId, leidoTalCual, modelo) {
    if (!modelo) return { success: false, error: 'Falta el modelo que se está probando.' };
    if (!leidoTalCual?.lineas?.length) {
        return { success: false, error: 'No encontré productos en esa imagen. ¿Es una factura de compra?' };
    }
    const leido = prepararLectura({ ...leidoTalCual, modelo: claveModelo(modelo) }, [modelo]);
    const resultado = await supplierOrderFromInvoice(turso, companyId, session, {
        proveedor: leido.proveedor,
        rut: leido.rutEmisor || null,
        lineas: leido.lineas,
        numeroFactura: leido.numeroFactura,
        modelos: [modelo],
        modeloElegido: claveModelo(modelo),
        simular: true,
        supplierIdForzado: modelo.supplierId,
        totales: leido.totales || null,
        impuestosPie: leido.impuestosPie || [],
        impresa: impresaDe(leido),
    });
    return {
        success: true,
        prueba: {
            emparejados: resultado.emparejados || 0,
            renglones: leido.lineas.length,
            items: resultado.items || [],
            sinEmparejar: resultado.sinEmparejar || [],
            porCaja: resultado.porCaja || [],
            cajasSinDato: resultado.cajasSinDato || [],
            corregidas: resultado.corregidas || [],
            totalNeto: resultado.totalNeto || 0,
            costoAprendido: resultado.costoAprendido || null,
            facturaImpresa: resultado.facturaImpresa || null,
            error: resultado.success ? null : resultado.error,
        },
        // ¿La IA lo reconoció sola? Si no, «Cómo se reconoce» no alcanza.
        reconocido: leidoTalCual.modelo === claveModelo(modelo),
        cuadre: cuadreDe(leido, { exenta: modelo.taxMode === 'exenta', partes: modelo.costParts }),
    };
}

/** Factura de ejemplo → propuesta de modelo, con la factura entera para la cuenta. */
async function procesarMuestra(turso, companyId, supplierId, leido, busquedas) {
    if (!leido?.columnas?.length && !leido?.renglones?.length) {
        return { success: false, error: 'No encontré una tabla de productos en esa imagen. ¿Es una factura?' };
    }
    return {
        success: true,
        propuesta: propuestaDesdeMuestra(leido),
        muestra: muestraDesdeLectura(leido),
        tipoDocumento: leido.tipoDocumento || null,
        proveedorImpreso: leido.proveedor || null,
        rut: await rutDeLaMuestra(turso, companyId, supplierId, leido.rutEmisor),
        busquedas,
    };
}

// ── Dentro de los 60 segundos (versiones viejas de la app, o sin la 0051) ────

async function lecturaAlInstante(turso, session, companyId, imagen) {
    let modelos = [];
    try { modelos = await modelosParaLeer(turso, companyId); }
    catch (e) { console.error('[ai/factura-pedido] modelos', e.message); }

    const r = await getOpenAI().responses.create(pedidoLectura({ imagen, modelos, columnas: false }));
    // Se cobra apenas la lectura vuelve, antes de mirar qué trajo. Una foto
    // que no era factura igual se pagó en OpenAI; si solo se descontara
    // cuando sale bien, mandar fotos cualquiera saldría gratis y además no
    // contaría para el tope por minuto, que se calcula sobre esta misma tabla.
    await registrarConsumo(turso, { companyId, userId: session.uid, kind: 'foto', uso: usoDe(r) });

    let leido;
    try { leido = JSON.parse(r.output_text); }
    catch { return { success: false, error: 'No pude leer la factura. Probá con una foto más nítida.' }; }
    return procesarLectura(turso, session, companyId, leido, modelos);
}

async function muestraAlInstante(turso, session, companyId, prov, imagen) {
    const r = await getOpenAI().responses.create(pedidoMuestra({ imagen, proveedor: prov.name, rapido: true }));
    // Se cobra igual que una factura: es una lectura de foto.
    await registrarConsumo(turso, { companyId, userId: session.uid, kind: 'foto', uso: usoDe(r) });

    let leido;
    try { leido = JSON.parse(r.output_text); }
    catch { return { success: false, error: 'No pude leer la factura. Prueba con una foto más nítida.' }; }
    return procesarMuestra(turso, companyId, prov.id, leido, []);
}
