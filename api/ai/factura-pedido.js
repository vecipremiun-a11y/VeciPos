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

import { createClient } from '@libsql/client';
import { randomUUID } from 'node:crypto';
import OpenAI from 'openai';
import { getSession, isCompanyMember } from '../_lib/guard.js';
import {
    ritmoExcedido, tieneAppIA, puedeUsarIA, estadoCupo, registrarConsumo, tienePermiso, CUPO_MENSUAL, TOPE_POR_MIN,
} from '../_lib/aiGuards.js';
import { supplierOrderFromInvoice } from '../_lib/purchaseActions.js';
import {
    modelosParaLeer, limpiarModelo, claveModelo, propuestaDesdeMuestra, muestraDesdeLectura, rutDeLaMuestra,
} from '../_lib/modelosFactura.js';
import { pedidoLectura, pedidoMuestra, usoDe, busquedasDe } from '../_lib/lectorFactura.js';
import { rutsDe } from '../_lib/proveedorFactura.js';
import { cuadrarFactura, corregirCantidades } from '../../src/lib/cuadreFactura.js';

const MODOS = new Set(['leer', 'modelo', 'corregir', 'probar']);
// Una lectura que no termina en 15 minutos se da por perdida.
const TOPE_ESPERA_MS = 15 * 60_000;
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

        // Las versiones de la app que no saben esperar: lo de la v4.1.
        if (!espera) {
            if (modo === 'leer') return res.status(200).json(await lecturaAlInstante(turso, session, companyId, imagen));
            if (modo === 'modelo') return res.status(200).json(await muestraAlInstante(turso, session, companyId, prov, imagen));
            return res.status(200).json({ success: false, error: 'Actualiza la app para usar esta opción.' });
        }

        const pedido = await armarPedido(turso, companyId, modo, { imagen, prov, modelo: body.modelo, explicacion });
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

export async function armarPedido(turso, companyId, modo, { imagen, prov, modelo, explicacion }) {
    if (modo === 'leer') {
        // Los modelos de factura guardados: la IA elige el que calza y el
        // servidor verifica que sea del proveedor de la factura.
        let modelos = [];
        try { modelos = await modelosParaLeer(turso, companyId); }
        catch (e) { console.error('[ai/factura-pedido] modelos', e.message); }
        return { openai: pedidoLectura({ imagen, modelos, columnas: true }), guardar: {} };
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
    return { openai: pedidoLectura({ imagen, modelos: [temporal], columnas: true }), guardar: { modelo: temporal } };
}

function modeloDePrueba(modelo, prov) {
    return {
        ...limpiarModelo(modelo || {}),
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
export async function encargar(turso, session, companyId, modo, supplierId, { openai: params, guardar }, cliente = null) {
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

    let r;
    try {
        r = await (cliente || getOpenAI()).responses.create({ ...params, background: true });
    } catch (e) {
        await marcarError(turso, id, 'No se pudo encargar la lectura. Vuelve a intentarlo.');
        throw e;
    }
    await turso.execute({
        sql: "UPDATE ai_invoice_jobs SET response_id = ?, status = 'pendiente', updated_at = ? WHERE id = ?",
        args: [r.id, ahora(), id],
    });
    return { success: true, pendiente: true, trabajo: id, segundos: 0 };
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

    const segundos = Math.round((Date.now() - Date.parse(job.created_at)) / 1000);
    const pendiente = { success: true, pendiente: true, trabajo: job.id, segundos };
    if (job.status !== 'pendiente') {
        if (Date.now() - Date.parse(job.updated_at) > TRABADA_MS) {
            const error = 'La lectura se cortó. Vuelve a intentarlo.';
            await marcarError(turso, job.id, error);
            return { success: false, error };
        }
        return pendiente;
    }

    const openai = cliente || getOpenAI();
    const r = await openai.responses.retrieve(job.response_id);
    if (r.status === 'queued' || r.status === 'in_progress') {
        if (Date.now() - Date.parse(job.created_at) > TOPE_ESPERA_MS) {
            try { await openai.responses.cancel(job.response_id); } catch { /* ya no importa */ }
            const error = 'La lectura tardó demasiado. Vuelve a intentarlo con una foto más nítida.';
            await marcarError(turso, job.id, error);
            return { success: false, error };
        }
        return pendiente;
    }

    // Terminó. La toma quien llegue primero; el resto sigue esperando.
    const tomada = await turso.execute({
        sql: "UPDATE ai_invoice_jobs SET status = 'procesando', updated_at = ? WHERE id = ? AND status = 'pendiente'",
        args: [ahora(), job.id],
    });
    if (!tomada.rowsAffected) return pendiente;

    let salida;
    try {
        // Se cobra apenas la lectura vuelve, antes de mirar qué trajo (como siempre).
        if (r.usage) await registrarConsumo(turso, { companyId, userId: session.uid, kind: 'foto', uso: usoDe(r) });
        if (r.status !== 'completed') {
            salida = {
                success: false,
                error: r.status === 'incomplete'
                    ? 'La lectura quedó a medias. Prueba con una foto más nítida.'
                    : 'No se pudo leer la factura. Vuelve a intentarlo.',
            };
        } else {
            salida = await procesar(turso, session, companyId, job, r);
        }
    } catch (e) {
        console.error('[ai/factura-pedido] procesar', e);
        salida = { success: false, error: 'Error leyendo la factura: ' + e.message };
    }
    salida.segundos = segundos;
    await turso.execute({
        sql: "UPDATE ai_invoice_jobs SET status = 'listo', result = ?, updated_at = ? WHERE id = ?",
        args: [JSON.stringify(salida), ahora(), job.id],
    });
    return salida;
}

async function procesar(turso, session, companyId, job, r) {
    let leido;
    try { leido = JSON.parse(r.output_text); }
    catch { return { success: false, error: 'No pude leer la factura. Prueba con una foto más nítida.' }; }
    let params = {};
    try { params = JSON.parse(job.params || '{}'); } catch { /* sin parámetros */ }

    if (job.mode === 'leer') {
        let modelos = [];
        try { modelos = await modelosParaLeer(turso, companyId); }
        catch (e) { console.error('[ai/factura-pedido] modelos', e.message); }
        return procesarLectura(turso, session, companyId, leido, modelos);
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
    return cuadrarFactura({
        lineas: corregirCantidades(leido.lineas).lineas,
        totales: leido.totales,
        exenta,
        partes,
    });
}

async function procesarLectura(turso, session, companyId, leido, modelos) {
    if (!leido?.lineas?.length) {
        return { success: false, error: 'No encontré productos en esa imagen. ¿Es una factura de compra?' };
    }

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
    });
    const cuadre = cuadreDe(leido, {
        exenta: resultado.modeloFactura?.iva === 'exenta',
        partes: resultado.modeloFactura?.costo || [],
    });

    if (!resultado.success) {
        return {
            success: false,
            error: resultado.error,
            leido: { proveedor: leido.proveedor, numeroFactura: leido.numeroFactura, renglones: leido.lineas.length },
            sinEmparejar: resultado.sinEmparejar || [],
            cuadre,
        };
    }

    // El neto impreso contra el neto de lo que entró: si no coinciden, algo
    // quedó afuera y conviene decirlo con números, no solo con una lista.
    // Se compara neto contra neto — el total del pedido va con IVA.
    const diferencia = leido.totalNeto > 0 ? Math.round(leido.totalNeto - resultado.totalNeto) : null;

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
    };
}

/** «Probar el modelo»: cómo quedaría la factura, sin crear nada. */
async function procesarPrueba(turso, session, companyId, leido, modelo) {
    if (!modelo) return { success: false, error: 'Falta el modelo que se está probando.' };
    if (!leido?.lineas?.length) {
        return { success: false, error: 'No encontré productos en esa imagen. ¿Es una factura de compra?' };
    }
    const resultado = await supplierOrderFromInvoice(turso, companyId, session, {
        proveedor: leido.proveedor,
        rut: leido.rutEmisor || null,
        lineas: leido.lineas,
        numeroFactura: leido.numeroFactura,
        modelos: [modelo],
        modeloElegido: claveModelo(modelo),
        simular: true,
        supplierIdForzado: modelo.supplierId,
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
            error: resultado.success ? null : resultado.error,
        },
        // ¿La IA lo reconoció sola? Si no, «Cómo se reconoce» no alcanza.
        reconocido: leido.modelo === claveModelo(modelo),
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
