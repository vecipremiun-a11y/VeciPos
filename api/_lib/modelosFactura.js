// Facturas por proveedor, Fase 2 (migración 0050): los modelos de factura.
//
// Kevin, 15-dic-2026: que el lector de facturas sepa qué factura está leyendo y
// no la confunda. Coca Cola factura de dos formas —con IVA, y de zona franca,
// sin impuesto— y las dos se cargan por foto.
//
// Un modelo es lo que la persona confirmó de UNA factura real del proveedor:
// cómo se reconoce ese tipo, qué trae cada columna, en qué viene la cantidad, si
// lleva IVA, qué renglones no son productos y unos renglones de ejemplo bien
// leídos. La IA recibe los modelos al leer y elige el que calza. Dos reglas las
// aplica el servidor, sin depender de que la IA las cumpla:
//   · tax_mode 'exenta'       → todos los renglones con IVA 0;
//   · quantity_unit 'cajas'   → la cantidad es de cajas y se pasa a unidades con
//                               la caja guardada del producto;
//     quantity_unit 'unidades'→ nunca se reparte por caja.
// Y el modelo solo vale si es del proveedor que el servidor reconoció (por RUT
// o por nombre): la IA no puede usar el de otro proveedor.
//
// Funciona sin la migración: sin la tabla no hay modelos y todo es como antes.
//
// Fase 2b (migración 0051), Kevin 17-dic-2026: en la factura de Coca Cola el
// costo real es Neto Total + Flete Total, y el lector lo cargaba sin el flete.
// El modelo ahora dice además:
//   · cost_parts      → qué columnas del renglón forman el costo (neto, flete,
//                       adicional). La IA las copia y la suma la hace el sistema;
//   · quantity_format → si la cantidad viene como cajas/sueltas («1/0», «2/3»);
//   · knowledge       → lo que la IA investigó del proveedor y sus facturas
//                       (con búsqueda en internet) y la persona revisó.

//
// Fase 3a (migración 0052), Kevin 18-dic-2026: «que Luna aprenda a comprender
// las facturas». `learning` guarda lo que se aprendió de la factura de ejemplo
// en la sesión con Luna (api/_lib/aprendizajeFactura.js). Al guardar, el
// servidor vuelve a validar con el motor de costos: si la factura no quedó
// comprendida y validada, el modelo queda «en revisión» y no se usa al leer,
// para que un error de una factura no contamine las siguientes.
//
// Fase 3b, 18-dic-2026: al leer, el modelo viaja con su `learning`. El costo
// de cada renglón lo arma el motor con la tasa aprendida de cada producto
// (src/lib/costoFactura.js, costosConAprendizaje) y la caja de cada producto
// sale de lo aprendido cuando el renglón no la trae escrita.

import { tienePermiso } from './aiGuards.js';
import { CAMPOS_RENGLON, ESQUEMA_TOTALES } from './esquemaColumnas.js';
import { rutsDe, formatoRut, rutsPropios, proveedoresConRut } from './proveedorFactura.js';
import { partesValidas, unidadesDelEmpaque, FORMATOS_CANTIDAD, PARTES_COSTO } from '../../src/lib/cuadreFactura.js';
import {
    validarFactura, textoParaLeer, columnasDeLaSesion, CLAVES_TOTAL, VACIO_DE_ANTES, VACIO_EN_EL_EJEMPLO,
} from '../../src/lib/costoFactura.js';
import {
    columnasDe, pieDe, claveDePie, conservarColumnas, aprenderDeLaFactura, reconstruirFactura, EN_COSTO,
} from '../../src/lib/columnasFactura.js';

export const CANTIDAD_EN = ['renglon', 'cajas', 'unidades'];
export const IVA_MODOS = ['renglon', 'exenta'];
export const TOPE_POR_PROVEEDOR = 6;
const TOPE_CONOCIMIENTO = 4000;
// Lo que entra en las instrucciones de cada lectura. Cada modelo son unos 600
// tokens como mucho: 30 dan para todos los proveedores de un local sin que la
// lectura se encarezca de forma que se note.
const TOPE_EN_LECTURA = 30;
const TOPE_EJEMPLO = 6;
// La miniatura es para reconocer el modelo en la lista, no para leerla: unos
// 30 KB. Una más grande no se guarda (el modelo sí).
const TOPE_MINIATURA = 120_000;

const sinTabla = (e) => /no such table|no such column|has no column/i.test(String(e?.message || e));
const ahora = () => new Date().toISOString();

/** Una línea de texto, sin espacios de más. */
const linea = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
/** Varias líneas: cada una limpia, sin vacías. */
const lineas = (v, max) => String(v ?? '').split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n').slice(0, max);
const numero = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : 0;
};
/** Un número impreso que puede no estar: null si la columna no existe. */
const numeroONulo = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : null;
};
const COLUMNAS_IMPRESAS = ['sueltas', 'precioLista', 'descuentoPct', 'neto', 'flete', 'ivaMonto', 'adicional'];
/** Para comparar nombres de modelo: «Zona Franca» = «zona franca». */
const claveNombre = (s) => linea(s, 60).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

/**
 * Un renglón leído, tal como se guarda de ejemplo. Los números impresos de la
 * Fase 2b (neto, flete…) van solo si el renglón los trae: los ejemplos de la
 * 0050 no los tienen y siguen valiendo.
 */
export function limpiarRenglon(f) {
    const r = {
        codigo: linea(f?.codigo, 40) || null,
        descripcion: linea(f?.descripcion, 120),
        cantidad: numero(f?.cantidad),
        costo: numero(f?.costo),
        totalLinea: numero(f?.totalLinea),
        empaque: linea(f?.empaque, 30),
    };
    for (const c of COLUMNAS_IMPRESAS) {
        const v = numeroONulo(f?.[c]);
        if (v !== null) r[c] = v;
    }
    return r;
}

/** Los renglones de ejemplo, tal como se guardan. */
export function limpiarEjemplo(filas) {
    if (!Array.isArray(filas)) return [];
    return filas.slice(0, TOPE_EJEMPLO).map(limpiarRenglon).filter((f) => f.descripcion);
}

const TOPE_APRENDIZAJE = 60_000;
/** Renglones de la factura de ejemplo que se guardan para la vista previa. */
const TOPE_VISTA = 12;
/** Cambios de la estructura que se muestran en el modelo (las copias enteras van en el historial). */
const TOPE_CAMBIOS = 20;
const lista = (v, max) => (Array.isArray(v) ? v.slice(0, max) : []);

/**
 * Lo aprendido en la sesión con Luna, tal como se guarda. Se valida de nuevo
 * acá con el motor de costos: el estado no lo decide la pantalla.
 *
 * `a`: { lectura, comprension, historial } de la sesión. null si no hay.
 */
export function limpiarAprendizaje(a) {
    if (!a || typeof a !== 'object' || !a.lectura || !a.comprension) return null;
    const lect = a.lectura, c = a.comprension;
    let v = null;
    try { v = validarFactura({ lectura: lect, comprension: c }); } catch { /* datos rotos: queda en revisión */ }
    const renglones = lista(lect.renglones, 150);
    // Fase 3e: TODAS las columnas con su función, también las que en esta factura
    // van vacías, y cuánto se sabe de cada una.
    const leyoBien = ['ok', 'redondeo'].includes(v?.documento?.estado);
    const evidencia = lect.documento?.numero ? { factura: linea(lect.documento.numero, 40), fecha: linea(lect.documento.fecha, 20) } : null;
    const columnas = columnasDeLaSesion({ lectura: lect, comprension: c }).map(({ conDatos, deducida: _d, ...x }) => ({
        ...x,
        estado: x.campo === 'desconocida' ? 'detectada'
            : x.campo === 'cargo' && x.enCosto === 'depende' ? 'pendiente'
                : conDatos && leyoBien ? 'verificada' : (x.fuente ? 'investigada' : 'interpretada'),
        ...(conDatos && evidencia ? { evidencia } : {}),
    }));
    const pieLuna = new Map(lista(c.pie, 24).map((x) => [claveNombre(x?.etiqueta), x]));
    const recuadro = (etiqueta, clave, vacio) => {
        const d = pieLuna.get(claveNombre(etiqueta));
        return {
            etiqueta: linea(etiqueta, 80),
            // De un recuadro sin monto se guarda qué sería si lo trajera.
            clave: vacio ? (CLAVES_TOTAL.includes(d?.clave) && d.clave !== 'informativo' ? d.clave : claveDePie(etiqueta)) : (CLAVES_TOTAL.includes(clave) ? clave : 'informativo'),
            ...(vacio ? { vacio: true } : {}),
            ...(linea(d?.explicacion, 300) ? { explicacion: linea(d.explicacion, 300) } : {}),
        };
    };
    const productos = lista(c.renglones, 150).map((r) => {
        const l = renglones[Number(r?.renglon) - 1] || {};
        return {
            codigo: linea(l.codigo, 40) || null,
            descripcion: linea(l.descripcion, 160),
            unidadMedida: linea(r?.unidadMedida, 20) || null,
            unidadesPorCaja: numeroONulo(r?.unidadesPorCaja),
            impuestos: lista(r?.impuestos, 6).map((x) => ({ clave: linea(x?.clave, 30), tasa: numeroONulo(x?.tasa), motivo: linea(x?.motivo, 300) }))
                .filter((x) => x.clave && x.tasa != null),
        };
    }).filter((p) => p.descripcion);
    const out = {
        version: 2,
        estado: v?.validado ? 'validado' : 'revision',
        documento: {
            tipo: linea(lect.documento?.tipo, 120), operacion: linea(lect.documento?.operacion, 200),
            moneda: linea(lect.documento?.moneda, 20), pais: linea(lect.documento?.pais, 40),
        },
        columnas,
        // Los datos generales del documento (nivel «encabezado»): qué trae, no los valores.
        encabezado: lista(lect.encabezado, 14).map((x) => ({ etiqueta: linea(x?.etiqueta, 60), contiene: linea(x?.contiene, 120) })).filter((x) => x.etiqueta),
        // La factura de ejemplo tal cual, para la vista previa del modelo.
        vista: reconstruirFactura({
            columnas, renglones: renglones.slice(0, TOPE_VISTA),
            pie: [
                ...lista(lect.totales, 24).filter((t) => !t?.apartado).map((t) => ({ etiqueta: linea(t?.etiqueta, 80), valor: numeroONulo(t?.valor), clave: t?.clave })),
                ...lista(lect.vacios, 12).map((e) => ({ etiqueta: linea(e, 80), texto: '', clave: claveDePie(e) })),
            ],
        }),
        // Fase 3b: cómo se llama cada total del pie («TOTAL ($)» es el neto). Sin
        // los montos: es el formato, no esta factura.
        // Fase 3c: los recuadros que van vacíos en este tipo de factura (y el que
        // se apartó porque no entraba en el total), para que el lector no les
        // copie el valor del recuadro vecino.
        pie: [
            ...lista(lect.totales, 16).map((t) => recuadro(t?.etiqueta, t?.clave, Boolean(t?.apartado))),
            ...lista(lect.vacios, 12).map((e) => recuadro(e, null, true)),
        ].filter((t) => t.etiqueta),
        operacion: c.operacion || null,
        conceptos: lista(c.conceptos, 30),
        impuestos: lista(c.impuestos, 10),
        costo: c.costo || null,
        productos,
        conocimiento: c.conocimiento || null,
        incognitas: lista(c.incognitas, 20),
        observaciones: lista(c.observaciones, 3),
        investigaciones: lista(c.investigaciones, 8),
        conversacion: lista(a.historial, 40).map((h) => ({ de: h?.de === 'persona' ? 'persona' : 'luna', texto: String(h?.texto || '').slice(0, 2500) })),
        fuentes: lista(c.fuentes, 20),
        validacion: {
            documento: v?.documento?.estado || 'sin_datos',
            economia: v?.economia?.estado || 'revision',
            pendientes: (v?.economia?.pendientes || []).map((p) => p.texto).slice(0, 12),
            validado: Boolean(v?.validado),
        },
    };
    // Que no crezca sin límite: primero se acorta la conversación.
    if (JSON.stringify(out).length > TOPE_APRENDIZAJE) out.conversacion = out.conversacion.slice(-6);
    if (JSON.stringify(out).length > TOPE_APRENDIZAJE) delete out.vista;
    if (JSON.stringify(out).length > TOPE_APRENDIZAJE) out.productos = out.productos.slice(0, 60);
    if (JSON.stringify(out).length > TOPE_APRENDIZAJE) return { ...out, conceptos: [], incognitas: [], conversacion: [] };
    return out;
}

/** ¿Es una sesión con Luna recién terminada ({ lectura, comprension, historial })? */
const esSesion = (a) => Boolean(a && typeof a === 'object' && a.lectura && a.comprension);

/**
 * Lo aprendido que ya estaba guardado, como lo manda la pantalla al editar o
 * probar un modelo. Solo para PROBAR (no se guarda): se queda con lo que usa
 * el motor de costos.
 */
export function aprendizajeParaProbar(a) {
    if (!a || typeof a !== 'object' || esSesion(a)) return null;
    const tasa = (x) => ({ clave: linea(x?.clave, 30), tasa: numeroONulo(x?.tasa), motivo: linea(x?.motivo, 300) });
    return {
        estado: a.estado === 'validado' ? 'validado' : 'revision',
        impuestos: lista(a.impuestos, 10).map((i) => ({
            clave: linea(i?.clave, 30), nombre: linea(i?.nombre, 120), esIva: Boolean(i?.esIva),
            porRenglonImpreso: Boolean(i?.porRenglonImpreso), base: i?.base === 'neto_flete' ? 'neto_flete' : 'neto',
            etiquetaTotal: linea(i?.etiquetaTotal, 80), recuperable: ['si', 'no', 'preguntar'].includes(i?.recuperable) ? i.recuperable : 'preguntar',
        })).filter((i) => i.clave),
        productos: lista(a.productos, 150).map((x) => ({
            codigo: linea(x?.codigo, 40) || null, descripcion: linea(x?.descripcion, 160),
            unidadMedida: linea(x?.unidadMedida, 20) || null, unidadesPorCaja: numeroONulo(x?.unidadesPorCaja),
            impuestos: lista(x?.impuestos, 6).map(tasa).filter((y) => y.clave && y.tasa != null),
        })).filter((x) => x.descripcion),
        costo: { incluyeFlete: a.costo?.incluyeFlete !== false },
        columnas: columnasDe(a),
        pie: pieDe(a),
    };
}

/** Lo que manda la pantalla, listo para guardar. */
export function limpiarModelo(m = {}) {
    // Solo una sesión nueva trae `learning` ({ lectura, comprension,
    // historial }). Editar un modelo no lo toca (undefined), aunque la pantalla
    // mande de vuelta lo que ya estaba guardado: eso no se vuelve a escribir.
    const learning = esSesion(m.learning) ? limpiarAprendizaje(m.learning) : undefined;
    return {
        name: linea(m.name, 40),
        howToRecognize: linea(m.howToRecognize, 300),
        quantityUnit: CANTIDAD_EN.includes(m.quantityUnit) ? m.quantityUnit : 'renglon',
        taxMode: IVA_MODOS.includes(m.taxMode) ? m.taxMode : 'renglon',
        pricesIncludeTax: Boolean(m.pricesIncludeTax),
        columns: lineas(m.columns, 900),
        skip: linea(m.skip, 300),
        notes: lineas(m.notes, 800),
        example: limpiarEjemplo(m.example),
        active: m.active === undefined ? true : Boolean(m.active),
        costParts: partesValidas(m.costParts),
        quantityFormat: FORMATOS_CANTIDAD.includes(m.quantityFormat) ? m.quantityFormat : 'numero',
        knowledge: lineas(m.knowledge || (learning ? textoParaLeer(learning) : ''), TOPE_CONOCIMIENTO),
        learning,
    };
}

function desdeFila(f) {
    let example = [];
    try { example = limpiarEjemplo(JSON.parse(f.example || '[]')); } catch { /* ejemplo roto: sin ejemplo */ }
    let costParts = [];
    try { costParts = partesValidas(JSON.parse(f.cost_parts || '[]')); } catch { /* sin partes: el costo como lo lee la IA */ }
    return {
        id: Number(f.id),
        supplierId: Number(f.supplier_id),
        name: f.name,
        howToRecognize: f.how_to_recognize || '',
        quantityUnit: CANTIDAD_EN.includes(f.quantity_unit) ? f.quantity_unit : 'renglon',
        taxMode: IVA_MODOS.includes(f.tax_mode) ? f.tax_mode : 'renglon',
        pricesIncludeTax: Number(f.prices_include_tax) === 1,
        columns: f.columns_text || '',
        skip: f.skip_text || '',
        notes: f.notes || '',
        example,
        active: Number(f.active) === 1,
        costParts,
        quantityFormat: FORMATOS_CANTIDAD.includes(f.quantity_format) ? f.quantity_format : 'numero',
        knowledge: f.knowledge || '',
        ...(f.learning !== undefined ? { learning: aprendizajeDeFila(f.learning) } : {}),
        ...(f.sample_image !== undefined ? { sampleImage: f.sample_image || null } : {}),
        ...(f.supplier_name !== undefined ? { supplierName: f.supplier_name, supplierRuts: rutsDe(f.supplier_rut).validos } : {}),
        updatedAt: f.updated_at || null,
    };
}

function aprendizajeDeFila(v) {
    if (!v) return null;
    try { return JSON.parse(v); } catch { return null; }
}

const miniaturaValida = (v) => typeof v === 'string' && v.startsWith('data:image/') && v.length <= TOPE_MINIATURA;

async function proveedorDeLaEmpresa(turso, companyId, supplierId) {
    const id = Number(supplierId);
    if (!Number.isFinite(id)) return null;
    const r = await turso.execute({
        sql: 'SELECT id, name FROM suppliers WHERE id = ? AND company_id = ?',
        args: [id, companyId],
    });
    return r.rows[0] ? { id: Number(r.rows[0].id), name: r.rows[0].name } : null;
}

const SIN_PERMISO = 'Tu usuario no puede editar proveedores. Pídeselo al dueño.';
const FALTA_MIGRACION = 'Falta actualizar la base para guardar modelos de factura (migraciones 0050, 0051 y 0052).';

// ── Acciones (facturaModelo.<clave>) ─────────────────────────────────────────

/** Los modelos de un proveedor, con su miniatura. */
async function list(turso, companyId, session, { supplierId }) {
    const prov = await proveedorDeLaEmpresa(turso, companyId, supplierId);
    if (!prov) return { success: false, error: 'Ese proveedor no es de esta empresa' };
    try {
        const r = await turso.execute({
            sql: `SELECT * FROM supplier_invoice_models
                  WHERE company_id = ? AND supplier_id = ? ORDER BY id`,
            args: [companyId, prov.id],
        });
        const modelos = r.rows.map(desdeFila);
        const vistas = await ultimasFacturas(turso, companyId, modelos.map((m) => m.id));
        for (const m of modelos) if (vistas.has(m.id)) m.ultimaFactura = vistas.get(m.id);
        return { success: true, disponible: true, modelos };
    } catch (e) {
        if (sinTabla(e)) return { success: true, disponible: false, modelos: [] };
        throw e;
    }
}

/** La última factura cargada con cada modelo, reconstruida (Fase 3e). Sin la 0053, ninguna. */
async function ultimasFacturas(turso, companyId, ids) {
    const out = new Map();
    if (!ids.length) return out;
    try {
        const r = await turso.execute({
            sql: `SELECT model_id, data FROM supplier_order_invoices WHERE order_id IN (
                    SELECT MAX(order_id) FROM supplier_order_invoices
                    WHERE company_id = ? AND model_id IN (${ids.map(() => '?').join(', ')}) GROUP BY model_id)`,
            args: [companyId, ...ids],
        });
        for (const f of r.rows) { try { out.set(Number(f.model_id), JSON.parse(f.data)); } catch { /* una rota no frena la lista */ } }
    } catch (e) { if (!sinTabla(e)) throw e; }
    return out;
}

/**
 * Guarda lo aprendido de un modelo con su copia anterior en el historial, todo
 * junto. Sin la tabla (falta la 0053), solo el cambio.
 */
async function escribirAprendizaje(turso, companyId, session, fila, learning, { cambio, columnas = undefined }) {
    const t = ahora();
    const previo = aprendizajeDeFila(fila.learning);
    const version = (Number(previo?.versionEstructura) || 1) + 1;
    const nuevo = {
        ...learning,
        versionEstructura: version,
        cambios: [...lista(previo?.cambios, TOPE_CAMBIOS).slice(-(TOPE_CAMBIOS - 1)), { version, fecha: t, texto: linea(cambio, 400) }],
    };
    const actualizar = {
        sql: `UPDATE supplier_invoice_models SET learning = ?, ${columnas !== undefined ? 'columns_text = ?, ' : ''}updated_at = ? WHERE id = ? AND company_id = ?`,
        args: [JSON.stringify(nuevo), ...(columnas !== undefined ? [columnas] : []), t, Number(fila.id), companyId],
    };
    try {
        await turso.batch([copiaDelModelo(companyId, session, fila, version - 1, cambio, t), actualizar], 'write');
    } catch (e) {
        if (!sinTabla(e)) throw e;
        await turso.execute(actualizar);
    }
    return nuevo;
}

/** Cómo estaba el modelo antes de un cambio, para el historial. */
const copiaDelModelo = (companyId, session, fila, version, cambio, t) => ({
    sql: `INSERT INTO supplier_invoice_model_history (company_id, model_id, version, change_text, learning, columns_text, created_by, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [companyId, Number(fila.id), version, linea(cambio, 400), fila.learning || null, fila.columns_text || null, session?.uid ?? null, t],
});

/** Las columnas en texto («Código: código del producto»): lo escrito a mano queda, se suman las nuevas. */
function textoDeColumnas(columnas, actual) {
    const lineasDe = new Map(String(actual || '').split('\n').filter(Boolean).map((l) => [claveNombre(l.split(':')[0]), l]));
    return lineas(columnas.map((c) => lineasDe.get(claveNombre(c.encabezado))
        || [c.encabezado, c.contiene || c.nombre || c.explicacion].filter(Boolean).join(': ')).join('\n'), 900);
}

/**
 * Una factura recién cargada le enseña su estructura al modelo: una columna que
 * no estaba, o una que se conocía vacía y ahora trae valor. Lo de antes se
 * mantiene y queda copia. Devuelve los cambios, o [] si no hubo nada nuevo.
 */
export async function aprenderEstructura(turso, companyId, session, modelo, { columnas, renglones, pie, factura, fecha, cuadra }) {
    if (!modelo?.id || !modelo.learning || !columnas?.length) return [];
    const fila = (await turso.execute({
        sql: 'SELECT id, learning, columns_text FROM supplier_invoice_models WHERE id = ? AND company_id = ?', args: [modelo.id, companyId],
    })).rows[0];
    const a = aprendizajeDeFila(fila?.learning);
    if (!a) return [];
    const r = aprenderDeLaFactura({ aprendidas: columnasDe(a, fila.columns_text), pieAprendido: pieDe(a), columnas, renglones, pie, factura, fecha, cuadra });
    if (!r.cambios.length && !r.comprobadas) return [];
    await escribirAprendizaje(turso, companyId, session, fila, { ...a, columnas: r.columnas, pie: r.pie }, {
        cambio: `Factura ${factura || 'sin número'}: ${r.cambios.join(' · ') || 'columnas comprobadas con sus totales'}`,
        columnas: textoDeColumnas(r.columnas, fila.columns_text),
    });
    return r.cambios;
}

/**
 * La persona confirma si lo que trae una columna (o un impuesto del resumen) es
 * parte del costo. `enCosto`: 'si' | 'no' | 'depende' (por confirmar). Vale para
 * las facturas que se carguen desde ahora.
 */
async function columna(turso, companyId, session, { id, encabezado, enCosto, resumen = false }) {
    if (!(await tienePermiso(turso, session?.uid, companyId, 'suppliers.edit'))) {
        return { success: false, error: SIN_PERMISO };
    }
    if (!EN_COSTO.includes(enCosto)) return { success: false, error: 'Falta decir si es parte del costo.' };
    try {
        const fila = (await turso.execute({
            sql: 'SELECT * FROM supplier_invoice_models WHERE id = ? AND company_id = ?', args: [Number(id), companyId],
        })).rows[0];
        const a = aprendizajeDeFila(fila?.learning);
        if (!a) return { success: false, error: 'Ese modelo ya no existe o no se estudió con Luna.' };
        const clave = claveNombre(encabezado);
        const recuperable = { si: 'no', no: 'si', depende: 'preguntar' }[enCosto];
        const columnas = columnasDe(a, fila.columns_text);
        let impuestos = lista(a.impuestos, 10);
        const otros = impuestos.filter((i) => !i.esIva);
        let nombre = linea(encabezado, 60);
        if (resumen) {
            const imp = otros.find((i) => claveNombre(i.etiquetaTotal) === clave) || (otros.length === 1 ? otros[0] : null);
            if (!imp) return { success: false, error: 'Ese impuesto no está en lo aprendido de este modelo.' };
            nombre = imp.nombre;
            impuestos = impuestos.map((i) => (i === imp ? { ...i, recuperable } : i));
        } else {
            const c = columnas.find((x) => claveNombre(x.encabezado) === clave);
            if (!c) return { success: false, error: 'Esa columna no está en el modelo.' };
            // De una columna que no se sabía qué era, ahora se sabe lo que importa.
            if (c.campo === 'desconocida' && enCosto !== 'depende') c.campo = enCosto === 'si' ? 'cargo' : 'informativo';
            Object.assign(c, { enCosto, estado: enCosto === 'depende' ? 'pendiente' : 'verificada' });
            if (c.campo === 'iva') impuestos = impuestos.map((i) => (i.esIva ? { ...i, recuperable } : i));
            if (c.campo === 'adicional') impuestos = impuestos.map((i) => (!i.esIva && (i.porRenglonImpreso || otros.length === 1) ? { ...i, recuperable } : i));
        }
        const QUE = { si: 'es parte del costo', no: 'no es parte del costo', depende: 'por confirmar si es costo' };
        const learning = await escribirAprendizaje(turso, companyId, session, fila,
            { ...a, columnas, impuestos, ...(!resumen && columnas.find((x) => claveNombre(x.encabezado) === clave)?.campo === 'flete' ? { costo: { ...(a.costo || {}), incluyeFlete: enCosto !== 'no' } } : {}) },
            { cambio: `Confirmado a mano: «${nombre}» ${QUE[enCosto]}` });
        return { success: true, learning };
    } catch (e) {
        if (sinTabla(e)) return { success: false, error: FALTA_MIGRACION };
        throw e;
    }
}

/** Los cambios de un modelo, del más nuevo al más viejo. */
async function historial(turso, companyId, session, { id }) {
    try {
        const r = await turso.execute({
            sql: 'SELECT version, change_text, created_at FROM supplier_invoice_model_history WHERE company_id = ? AND model_id = ? ORDER BY id DESC LIMIT 50',
            args: [companyId, Number(id)],
        });
        return { success: true, historial: r.rows.map((f) => ({ version: Number(f.version), cambio: f.change_text, fecha: f.created_at })) };
    } catch (e) {
        if (sinTabla(e)) return { success: true, historial: [] };
        throw e;
    }
}

/**
 * Crea o cambia un modelo. `modelo.id` = cambiar. La miniatura solo se toca si
 * viene: editar el texto no la borra.
 */
async function save(turso, companyId, session, { supplierId, modelo = {} }) {
    if (!(await tienePermiso(turso, session?.uid, companyId, 'suppliers.edit'))) {
        return { success: false, error: SIN_PERMISO };
    }
    const prov = await proveedorDeLaEmpresa(turso, companyId, supplierId);
    if (!prov) return { success: false, error: 'Ese proveedor no es de esta empresa' };
    const m = limpiarModelo(modelo);
    if (!m.name) return { success: false, error: 'Ponle un nombre al modelo.' };
    const id = modelo.id ? Number(modelo.id) : null;
    const miniatura = modelo.sampleImage === undefined ? undefined
        : (miniaturaValida(modelo.sampleImage) ? modelo.sampleImage : null);

    try {
        // Solo al volver a enseñar un modelo hace falta lo que ya sabía.
        const otros = (await turso.execute({
            sql: `SELECT id, name${id && m.learning ? ', learning, columns_text' : ''} FROM supplier_invoice_models WHERE company_id = ? AND supplier_id = ?`,
            args: [companyId, prov.id],
        })).rows;
        if (id && !otros.some((o) => Number(o.id) === id)) {
            return { success: false, error: 'Ese modelo no es de este proveedor' };
        }
        if (otros.some((o) => Number(o.id) !== id && claveNombre(o.name) === claveNombre(m.name))) {
            return { success: false, error: `${prov.name} ya tiene un modelo «${m.name}». Usa otro nombre.` };
        }
        if (!id && otros.length >= TOPE_POR_PROVEEDOR) {
            return { success: false, error: `Un proveedor puede tener hasta ${TOPE_POR_PROVEEDOR} modelos de factura.` };
        }

        // Volver a enseñarlo no borra lo que ya se conocía de su estructura: las
        // columnas y recuadros que esta factura no trae siguen, como opcionales, y
        // lo aprendido antes queda en el historial (Fase 3e).
        const previa = id && m.learning ? otros.find((o) => Number(o.id) === id) : null;
        const previo = previa ? aprendizajeDeFila(previa.learning) : null;
        if (previo) {
            m.learning.columnas = conservarColumnas(m.learning.columnas, columnasDe(previo, previa.columns_text));
            m.learning.pie = conservarPie(m.learning.pie, pieDe(previo));
            const version = (Number(previo.versionEstructura) || 1) + 1;
            const cambio = `Se volvió a enseñar${m.learning.columnas.find((c) => c.evidencia)?.evidencia ? ` con la factura ${m.learning.columnas.find((c) => c.evidencia).evidencia.factura}` : ''}`;
            Object.assign(m.learning, { versionEstructura: version, cambios: [...lista(previo.cambios, TOPE_CAMBIOS).slice(-(TOPE_CAMBIOS - 1)), { version, fecha: ahora(), texto: cambio }] });
            m.columns = textoDeColumnas(m.learning.columnas, m.columns);
            try { await turso.execute(copiaDelModelo(companyId, session, previa, version - 1, cambio, ahora())); }
            catch (e) { if (!sinTabla(e)) throw e; }
        }

        // Una factura que no quedó comprendida y validada no se usa al leer:
        // queda guardada «en revisión» hasta que se complete.
        const enRevision = m.learning !== undefined && m.learning?.estado !== 'validado';
        const activo = m.active && !enRevision;
        const campos = [m.name, m.howToRecognize || null, m.quantityUnit, m.taxMode, m.pricesIncludeTax ? 1 : 0,
            m.columns || null, m.skip || null, m.notes || null, JSON.stringify(m.example), activo ? 1 : 0,
            m.costParts.length ? JSON.stringify(m.costParts) : null, m.quantityFormat, m.knowledge || null];
        // `learning` solo se escribe si viene una sesión nueva: así, sin la 0052,
        // los modelos de antes se siguen guardando igual.
        const conAprendizaje = m.learning !== undefined;
        const aprendizaje = conAprendizaje ? [m.learning ? JSON.stringify(m.learning) : null] : [];
        const t = ahora();
        let fila;
        if (id) {
            fila = (await turso.execute({
                sql: `UPDATE supplier_invoice_models SET
                        name = ?, how_to_recognize = ?, quantity_unit = ?, tax_mode = ?, prices_include_tax = ?,
                        columns_text = ?, skip_text = ?, notes = ?, example = ?, active = ?,
                        cost_parts = ?, quantity_format = ?, knowledge = ?,
                        ${conAprendizaje ? 'learning = ?,' : ''}
                        ${miniatura !== undefined ? 'sample_image = ?,' : ''} updated_at = ?
                      WHERE id = ? AND company_id = ? RETURNING *`,
                args: [...campos, ...aprendizaje, ...(miniatura !== undefined ? [miniatura] : []), t, id, companyId],
            })).rows[0];
        } else {
            fila = (await turso.execute({
                sql: `INSERT INTO supplier_invoice_models (
                        company_id, supplier_id, name, how_to_recognize, quantity_unit, tax_mode, prices_include_tax,
                        columns_text, skip_text, notes, example, active, cost_parts, quantity_format, knowledge,
                        ${conAprendizaje ? 'learning,' : ''} sample_image, created_by, created_at, updated_at
                      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${conAprendizaje ? '?, ' : ''}?, ?, ?, ?) RETURNING *`,
                args: [companyId, prov.id, ...campos, ...aprendizaje, miniatura ?? null, session?.uid ?? null, t, t],
            })).rows[0];
        }
        try {
            await turso.execute({
                sql: 'INSERT INTO audit_logs (company_id, user_id, action, entity, details, created_at) VALUES (?, ?, ?, ?, ?, ?)',
                args: [companyId, session?.uid ?? null, id ? 'UPDATE' : 'CREATE', 'SUPPLIER_INVOICE_MODEL',
                    JSON.stringify({ id: Number(fila.id), supplierId: prov.id, name: m.name }), t],
            });
        } catch { /* la bitácora no frena el guardado */ }
        return { success: true, modelo: desdeFila(fila), enRevision };
    } catch (e) {
        if (sinTabla(e)) return { success: false, error: FALTA_MIGRACION };
        throw e;
    }
}

async function remove(turso, companyId, session, { id }) {
    if (!(await tienePermiso(turso, session?.uid, companyId, 'suppliers.edit'))) {
        return { success: false, error: SIN_PERMISO };
    }
    try {
        const r = await turso.execute({
            sql: 'DELETE FROM supplier_invoice_models WHERE id = ? AND company_id = ? RETURNING id, supplier_id, name',
            args: [Number(id), companyId],
        });
        const fila = r.rows[0];
        if (!fila) return { success: false, error: 'Ese modelo ya no existe' };
        try {
            await turso.execute({
                sql: 'INSERT INTO audit_logs (company_id, user_id, action, entity, details, created_at) VALUES (?, ?, ?, ?, ?, ?)',
                args: [companyId, session?.uid ?? null, 'DELETE', 'SUPPLIER_INVOICE_MODEL',
                    JSON.stringify({ id: Number(fila.id), supplierId: Number(fila.supplier_id), name: fila.name }), ahora()],
            });
        } catch { /* la bitácora no frena el borrado */ }
        return { success: true };
    } catch (e) {
        if (sinTabla(e)) return { success: false, error: FALTA_MIGRACION };
        throw e;
    }
}

export const modelosFacturaActions = { list, save, delete: remove, columna, historial };

/** Los recuadros del resumen que ya se conocían y la factura nueva no trae: siguen, como opcionales. */
function conservarPie(nuevo, anterior) {
    const hay = new Set(nuevo.map((x) => claveNombre(x.etiqueta)));
    return [...nuevo, ...anterior.filter((x) => !hay.has(claveNombre(x.etiqueta))).map((x) => ({ ...x, opcional: true }))].slice(0, 30);
}

// ── Al leer una factura ──────────────────────────────────────────────────────

/** Los modelos activos de la empresa, con el nombre y los RUT de su proveedor. Sin miniatura. */
export async function modelosParaLeer(turso, companyId) {
    // Con las columnas de la 0051 y, si la base todavía no las tiene, sin ellas:
    // los modelos de la 0050 se siguen usando igual.
    const consulta = (extra) => turso.execute({
        sql: `SELECT m.id, m.supplier_id, m.name, m.how_to_recognize, m.quantity_unit, m.tax_mode,
                     m.prices_include_tax, m.columns_text, m.skip_text, m.notes, m.example, m.active,
                     ${extra} m.updated_at, s.name AS supplier_name, s.rut AS supplier_rut
              FROM supplier_invoice_models m
              JOIN suppliers s ON s.id = m.supplier_id AND s.company_id = m.company_id
              WHERE m.company_id = ? AND m.active = 1
              ORDER BY m.supplier_id, m.id
              LIMIT ${TOPE_EN_LECTURA}`,
        args: [companyId],
    });
    // Con lo aprendido (0052); sin ella, con lo de la 0051; sin esa, lo de la 0050.
    for (const extra of ['m.cost_parts, m.quantity_format, m.knowledge, m.learning,', 'm.cost_parts, m.quantity_format, m.knowledge,']) {
        try {
            return (await consulta(extra)).rows.map(desdeFila);
        } catch (e) {
            if (!sinTabla(e)) throw e;
        }
    }
    try {
        return (await consulta('')).rows.map(desdeFila);
    } catch (e) {
        if (sinTabla(e)) return [];
        throw e;
    }
}

export const claveModelo = (m) => `M${m.id}`;

const num = (n) => (Number.isInteger(n) ? String(n) : String(n).replace('.', ','));

const NOMBRE_PARTE = { neto: 'el neto del renglón', flete: 'el flete del renglón', adicional: 'el impuesto adicional (ILA) del renglón' };

/** Un renglón de ejemplo en una línea, con los números impresos que tenga. */
function renglonDeEjemplo(e, columnas) {
    const p = [`código ${e.codigo || '—'}`, `"${e.descripcion}"`, `cantidad ${num(e.cantidad)}`];
    if (columnas) {
        if (e.sueltas != null) p.push(`sueltas ${num(e.sueltas)}`);
        if (e.precioLista != null) p.push(`precio ${num(e.precioLista)}`);
        if (e.descuentoPct != null) p.push(`descuento ${num(e.descuentoPct)} %`);
        if (e.neto != null) p.push(`neto ${num(e.neto)}`);
        if (e.flete != null) p.push(`flete ${num(e.flete)}`);
        if (e.ivaMonto != null) p.push(`IVA ${num(e.ivaMonto)}`);
        if (e.adicional != null) p.push(`adicional ${num(e.adicional)}`);
    }
    if (!columnas || e.neto == null) p.push(`costo ${num(e.costo)}`, `total ${num(e.totalLinea)}`);
    if (e.empaque) p.push(`empaque "${e.empaque}"`);
    return p.join(' | ');
}

/**
 * El texto que se suma a las instrucciones de la lectura. Vacío sin modelos.
 *
 * `columnas`: la lectura de la Fase 2b, donde la IA copia cada número impreso y
 * el costo lo suma el sistema. Sin ella (la lectura de las versiones viejas de
 * la app), la regla del costo se le explica para que la cuenta la haga ella.
 */
export function bloqueDeModelos(modelos, { columnas = false } = {}) {
    if (!modelos?.length) return '';
    const porProveedor = new Map();
    for (const m of modelos) {
        if (!porProveedor.has(m.supplierId)) porProveedor.set(m.supplierId, []);
        porProveedor.get(m.supplierId).push(m);
    }
    const t = [
        '',
        'MODELOS DE FACTURA GUARDADOS',
        'Este comercio guardó cómo vienen las facturas de algunos proveedores, revisadas con una factura real. Primero fijate el RUT y el nombre de quien EMITE esta factura.',
        'Si es uno de estos proveedores, elegí el modelo de ESE proveedor que calza con lo impreso y poné su clave en `modelo`. Seguí sus indicaciones: cuando no coinciden con las reglas generales de arriba, mandan las del modelo.',
        'Nunca uses el modelo de otro proveedor. Si quien emite no está en la lista, o ninguno de sus modelos calza, poné `modelo: ""` y leé con las reglas generales.',
    ];
    for (const [, suyos] of porProveedor) {
        const p = suyos[0];
        const ruts = (p.supplierRuts || []).map(formatoRut).join(', ');
        t.push('', `Proveedor «${p.supplierName}»${ruts ? ` · RUT ${ruts}` : ''}`);
        for (const m of suyos) {
            t.push(`  Modelo ${claveModelo(m)}: «${m.name}»`);
            if (m.howToRecognize) t.push(`    Se reconoce por: ${m.howToRecognize}`);
            if (m.columns) {
                t.push('    Columnas, de izquierda a derecha:');
                for (const c of m.columns.split('\n')) t.push(`      ${c}`);
            }
            if (m.quantityUnit === 'cajas') t.push('    La cantidad viene en CAJAS (bultos), no en unidades. Transcribila tal cual: el sistema la pasa a unidades.');
            if (m.quantityUnit === 'unidades') t.push('    La cantidad viene en UNIDADES sueltas.');
            if (m.quantityFormat === 'cajas_sueltas') {
                t.push(columnas
                    ? '    La cantidad viene como CAJAS/SUELTAS: "2/3" son 2 cajas y 3 unidades sueltas → `cantidad: 2`, `sueltas: 3`; "1/0" → `cantidad: 1`, `sueltas: 0`.'
                    : '    La cantidad viene como CAJAS/SUELTAS ("1/0" = 1 caja y 0 sueltas): en `cantidad` van las cajas.');
            }
            if (m.taxMode === 'exenta') t.push('    No lleva IVA: es exenta. `iva: 0` en todos los renglones.');
            t.push(m.pricesIncludeTax
                ? '    Los precios impresos vienen CON IVA: devolvé el neto (precio ÷ 1,19).'
                : '    Los precios impresos son netos, sin IVA.');
            if (m.costParts?.length) {
                const suma = m.costParts.map((p) => NOMBRE_PARTE[p]).join(' + ');
                t.push(columnas
                    ? `    El costo real de cada renglón es ${suma}. Copiá cada uno en su campo (${m.costParts.map((p) => `\`${p}\``).join(', ')}) tal cual está impreso: la suma la hace el sistema.`
                    : `    El costo real de cada renglón es ${suma}: en \`totalLinea\` devolvé esa suma y en \`costo\` esa suma dividida por la cantidad.`);
            }
            if (m.skip) t.push(`    No son productos, no los incluyas: ${m.skip}`);
            if (m.notes) {
                t.push('    Notas:');
                for (const n of m.notes.split('\n')) t.push(`      ${n}`);
            }
            if (m.knowledge) {
                t.push('    Lo que se sabe de estas facturas (investigado y revisado por el comercio):');
                // Fase 3e: los modelos guardados antes dicen que un recuadro «va SIN
                // monto en este tipo de factura». Iba sin monto en la de ejemplo.
                for (const n of m.knowledge.replaceAll(VACIO_DE_ANTES, VACIO_EN_EL_EJEMPLO).split('\n')) t.push(`      ${n}`);
                for (const c of columnasDe(m.learning, m.columns)) {
                    if (c.vacia && !m.knowledge.includes(`La columna «${c.encabezado}»`)) t.push(`      La columna «${c.encabezado}» iba vacía en la factura de ejemplo, pero puede traer un monto en otros productos: miralo en cada renglón.`);
                }
            }
            if (m.example.length) {
                t.push('    Así se leyeron renglones de una factura de este modelo:');
                for (const e of m.example) t.push(`      · ${renglonDeEjemplo(e, columnas)}`);
            }
        }
    }
    return t.join('\n');
}

/** El esquema de la lectura con el campo `modelo`: solo puede ser una de las claves, o "". */
export function esquemaConModelo(esquema, modelos) {
    if (!modelos?.length) return esquema;
    return {
        ...esquema,
        properties: {
            ...esquema.properties,
            modelo: {
                type: 'string',
                enum: ['', ...modelos.map(claveModelo)],
                description: 'La clave del modelo guardado que calza con esta factura (M12). "" si ninguno calza o el proveedor no está en la lista',
            },
        },
        required: [...esquema.required, 'modelo'],
    };
}

/**
 * El modelo que vale para esta factura, ya sabiendo de quién es.
 *
 *   · la IA eligió uno del mismo proveedor → ese;
 *   · eligió uno de otro proveedor, o no se sabe de quién es la factura → no se
 *     aplica (`descartado`), porque la IA no decide sola de quién es;
 *   · no eligió ninguno y el proveedor tiene UNO solo, sin «se reconoce por» →
 *     ese, porque vale para todas sus facturas.
 */
export function resolverModelo(modelos, clave, supplierId) {
    const lista = modelos || [];
    const elegido = clave ? lista.find((m) => claveModelo(m) === String(clave).trim().toUpperCase()) : null;
    const sid = Number(supplierId) || null;
    if (elegido) {
        if (sid && elegido.supplierId === sid) return { modelo: elegido, descartado: null };
        return {
            modelo: null,
            descartado: {
                nombre: elegido.name,
                proveedorId: elegido.supplierId,
                proveedor: elegido.supplierName || null,
                motivo: sid ? 'otro_proveedor' : 'sin_proveedor',
            },
        };
    }
    if (sid) {
        const suyos = lista.filter((m) => m.supplierId === sid);
        if (suyos.length === 1 && !suyos[0].howToRecognize) return { modelo: suyos[0], descartado: null };
    }
    return { modelo: null, descartado: null };
}

/**
 * ¿Viene por caja?, con lo que dice el modelo como pista.
 *
 * `bulto` es lo que dedujo detectarBulto sin el modelo (null, una sugerencia o
 * seguro). Con 'cajas', el modelo es la segunda pista que faltaba, y cuántas
 * trae la caja sale, en este orden, de:
 *   1. lo que ya era seguro;
 *   2. la caja guardada del producto, si da un costo por unidad creíble (entre
 *      la mitad y el doble del guardado). Va antes que el costo: los precios
 *      suben seguido y las cajas casi nunca cambian;
 *   3. el pack escrito en el renglón de forma explícita («X06» = 6), si da un
 *      costo por unidad creíble (Fase 2b: en Coca Cola viene en cada renglón);
 *   4. el factor exacto contra el costo guardado, o el armado que trae el
 *      renglón («X6»).
 * El número sacado solo del nombre del producto queda como sugerencia: «Fanta
 * 1.5L» no es una caja de 2. Si el costo es el de una unidad, no es una caja
 * aunque el modelo lo diga. Y sin nada con qué saber cuántas trae, vuelve
 * `sinDato` para avisarlo.
 *
 * `aprendido` (Fase 3b): cuántas trae la caja de ese producto según la factura
 * de ejemplo que se estudió con Luna («INCA KOLA PET 2.5 1X6» = 6). Va después
 * de la caja guardada y antes de lo que diga el renglón, y vale aunque el modelo
 * no diga «en cajas»: Luna lo vio en ese producto.
 */
export function bultoSegunModelo(bulto, producto, costoLinea, quantityUnit, empaqueLeido = '', descripcion = '', aprendido = null) {
    if (quantityUnit === 'unidades') return null;
    const deLuna = Number(aprendido) >= 2 ? Math.round(Number(aprendido)) : null;
    if (quantityUnit !== 'cajas' && !deLuna) return bulto;
    if (bulto?.seguro) return { ...bulto, porModelo: false };
    const base = Number(producto?.cost) || 0;
    if (base > 0 && costoLinea / base <= 1.1) return null;
    const creible = (u) => !(base > 0) || ((costoLinea / u) / base >= 0.5 && (costoLinea / u) / base <= 2);
    const conModelo = (u) => ({ unidades: u, seguro: true, porModelo: true });
    const guardado = Number(producto?.units_per_box) || 0;
    if (guardado >= 2 && creible(guardado)) return conModelo(guardado);
    if (deLuna && creible(deLuna)) return conModelo(deLuna);
    if (quantityUnit !== 'cajas') return bulto;
    const marcado = unidadesDelEmpaque(empaqueLeido) || unidadesDelEmpaque(descripcion);
    if (marcado && (!(guardado >= 2) || marcado === guardado) && creible(marcado)) return conModelo(marcado);
    // Con costo guardado, la sugerencia de detectarBulto es el factor exacto.
    if (bulto?.unidades >= 2 && (base > 0 || String(empaqueLeido || '').trim())) return conModelo(bulto.unidades);
    if (bulto) return bulto;
    if (guardado >= 2) return null;     // hay caja, pero el costo no cuadra con ella
    return { sinDato: true };
}

// ── La factura de ejemplo ────────────────────────────────────────────────────

const RENGLON_MUESTRA = {
    type: 'object',
    properties: {
        codigo: { type: ['string', 'null'], description: 'Código del producto tal cual. null si no hay columna de código' },
        descripcion: { type: 'string', description: 'La descripción tal cual' },
        cantidad: { type: 'number', description: 'La cantidad impresa. Si viene como cajas/sueltas ("2/3"), las cajas' },
        costo: { type: 'number', description: 'El neto del renglón dividido por la cantidad, sin IVA' },
        totalLinea: { type: 'number', description: 'El neto impreso del renglón, sin IVA. 0 si no aparece' },
        empaque: { type: 'string', description: 'El armado del bulto si el renglón lo dice ("X06", "12x5u"). "" si no' },
        ...CAMPOS_RENGLON,
    },
    required: ['codigo', 'descripcion', 'cantidad', 'costo', 'totalLinea', 'empaque', ...Object.keys(CAMPOS_RENGLON)],
    additionalProperties: false,
};

export const ESQUEMA_MUESTRA = {
    type: 'object',
    properties: {
        proveedor: { type: 'string', description: 'Razón social de quien emite la factura' },
        rutEmisor: { type: 'string', description: 'RUT de quien EMITE la factura, tal cual. "" si no se lee' },
        tipoDocumento: { type: 'string', description: 'El título del documento tal cual está impreso' },
        nombreSugerido: { type: 'string', description: 'Nombre corto para este tipo de factura, de 1 a 3 palabras' },
        comoReconocerla: { type: 'string', description: 'Lo impreso que distingue este tipo de documento de otros del mismo proveedor' },
        columnas: {
            type: 'array',
            description: 'Las columnas de la tabla de productos, de izquierda a derecha',
            items: {
                type: 'object',
                properties: {
                    encabezado: { type: 'string', description: 'El encabezado tal cual' },
                    contiene: { type: 'string', description: 'Qué trae esa columna, en pocas palabras' },
                },
                required: ['encabezado', 'contiene'],
                additionalProperties: false,
            },
        },
        cantidadEn: { type: 'string', enum: CANTIDAD_EN, description: 'En qué viene la cantidad' },
        formatoCantidad: { type: 'string', enum: FORMATOS_CANTIDAD, description: '"cajas_sueltas" si la cantidad se escribe como cajas/sueltas ("1/0"); si no, "numero"' },
        ivaModo: { type: 'string', enum: IVA_MODOS, description: '"exenta" si el documento no lleva IVA' },
        preciosConIva: { type: 'boolean', description: 'true solo si los precios unitarios impresos ya incluyen IVA' },
        costoSuma: {
            type: 'array',
            description: 'Las columnas del renglón que forman el costo real del producto para el inventario, sin IVA',
            items: { type: 'string', enum: PARTES_COSTO },
        },
        noCargar: { type: 'string', description: 'Renglones de la tabla que no son productos. "" si no hay' },
        notas: { type: 'string', description: 'Lo más importante para leer bien esta factura que no esté dicho en los otros campos' },
        conocimiento: { type: 'string', description: 'Lo que aprendiste de este proveedor y sus facturas, una idea por línea' },
        fuentes: {
            type: 'array',
            description: 'Las páginas de internet que usaste',
            items: {
                type: 'object',
                properties: { titulo: { type: 'string' }, url: { type: 'string' } },
                required: ['titulo', 'url'],
                additionalProperties: false,
            },
        },
        renglones: { type: 'array', description: 'TODOS los renglones de productos, en el orden impreso', items: RENGLON_MUESTRA },
        totales: ESQUEMA_TOTALES,
    },
    required: ['proveedor', 'rutEmisor', 'tipoDocumento', 'nombreSugerido', 'comoReconocerla', 'columnas',
        'cantidadEn', 'formatoCantidad', 'ivaModo', 'preciosConIva', 'costoSuma', 'noCargar', 'notas',
        'conocimiento', 'fuentes', 'renglones', 'totales'],
    additionalProperties: false,
};

export const INSTRUCCIONES_MUESTRA = [
    'Esta es una factura de EJEMPLO de un proveedor de un comercio chileno. No se carga como compra: sirve para aprender cómo vienen las facturas de ese proveedor, para que después se lean sin errores. Una persona va a revisar lo que digas.',
    'Tomate el tiempo que necesites: importa más que esté bien a que sea rápido. Con esto se calcula el costo de los productos del inventario.',
    '',
    'INVESTIGÁ. Tenés búsqueda en internet: usala para entender esta factura como lo haría un contador chileno. Quién es el emisor y cómo arma sus facturas; qué significa cada columna (flete, descuento, depósito de envases…); qué impuestos lleva (IVA, impuesto adicional o ILA a las bebidas, según el SII) y si se recuperan como crédito fiscal; y cómo se calcula el costo real de cada producto para el inventario.',
    'PRIVACIDAD: buscá solo sobre el EMISOR, el tipo de documento y las normas del SII. Nunca pongas en una búsqueda, ni en tu respuesta, los datos del CLIENTE de la factura (Señor(es), Cliente, Receptor): su nombre, RUT, dirección, nombre de fantasía ni código de cliente.',
    '',
    'Describí cómo está armada, con lo que se ve impreso. No inventes: si algo no se ve, dejalo vacío.',
    '`rutEmisor`: el RUT de QUIEN EMITE la factura, el proveedor. Está arriba, en el recuadro de "FACTURA ELECTRÓNICA N°" o junto a su razón social. NO es el del cliente (Señor(es), Cliente, Receptor). Con su dígito verificador; si no se lee entero, vacío.',
    '`tipoDocumento`: el título del documento tal cual ("FACTURA ELECTRÓNICA", "FACTURA NO AFECTA O EXENTA ELECTRÓNICA", "GUÍA DE DESPACHO").',
    '`nombreSugerido`: un nombre corto para este tipo de factura, de 1 a 3 palabras: "Con IVA", "Exenta", "Zona franca".',
    '`comoReconocerla`: lo impreso que distingue este tipo de documento de otros del mismo proveedor: el título, leyendas como "ZONA FRANCA" o "EXENTA", una columna propia. Una o dos frases.',
    '`columnas`: las columnas de la tabla de productos, de izquierda a derecha, con el encabezado tal cual y qué trae cada una ("código del producto", "cajas/unidades sueltas", "precio de lista por caja", "flete del renglón", "impuesto adicional").',
    '`cantidadEn`: "cajas" si la cantidad cuenta cajas, bultos, displays o packs; "unidades" si cuenta unidades sueltas; "renglon" si cambia según el renglón o no se puede saber.',
    '`formatoCantidad`: "cajas_sueltas" si la cantidad se escribe como cajas/sueltas ("1/0" es 1 caja y 0 sueltas; "2/3", 2 cajas y 3 sueltas); si no, "numero".',
    '`ivaModo`: "exenta" si el documento no lleva IVA (exento, no afecto, zona franca); "renglon" si lleva IVA o cambia por renglón.',
    '`preciosConIva`: true solo si los precios unitarios impresos ya incluyen el IVA.',
    '`costoSuma`: qué columnas del renglón forman el COSTO REAL del producto para el inventario, sin IVA. ["neto"] si el neto del renglón ya es todo; ["neto", "flete"] si cada renglón trae su flete aparte (el flete de la compra es parte del costo). Sumá "adicional" solo si ese impuesto no se recupera como crédito fiscal, y explicá por qué en `conocimiento`. El IVA nunca va: se recupera como crédito fiscal.',
    '`noCargar`: los renglones de la tabla que no son productos para vender: envases, garantías, fletes, descuentos. "" si no hay.',
    '`notas`: lo más importante para leer bien esta factura que no esté dicho en los otros campos, en una a tres frases.',
    '`conocimiento`: lo que aprendiste —mirando la factura e investigando— y sirve para leer bien todas las facturas de este tipo. Frases cortas, una por línea: qué es cada columna, cómo se calcula el costo, qué impuestos y cargos trae y si son costo, en qué viene la cantidad, cómo se escriben los números. Si un dato sale de internet, decilo. Nada de datos del cliente.',
    '`fuentes`: las páginas de internet que usaste, con título y dirección. [] si no usaste ninguna.',
    '`renglones`: TODOS los renglones de productos, en el orden impreso. Código y descripción tal cual, sin expandir abreviaturas; `cantidad` (si viene como "2/3", las cajas, y las sueltas en `sueltas`); `costo` = el neto del renglón ÷ la cantidad; `totalLinea` = el neto del renglón; el armado del bulto si el renglón lo dice ("X06", "12x5u"); y cada número impreso en su campo, tal cual: `precioLista`, `descuentoPct`, `neto`, `flete`, `ivaMonto`, `adicional` (null si la factura no tiene esa columna).',
    '`totales`: los totales del pie, tal cual; null los que no aparecen.',
    'Números chilenos: en los montos el punto separa los miles ("3.785" = 3785). En los porcentajes puede ser decimal ("26.64" = 26,64 %). Fijate en la columna.',
    'Antes de responder, revisá: en cada renglón, precio × cantidad − descuento tiene que dar el neto, y la suma de los netos y de los fletes tiene que dar los totales del pie. Si algo no da, volvé a mirar la foto: casi siempre es un número mal leído.',
].join('\n');

const CLAVES_TOTALES = ['lista', 'descuentos', 'fletes', 'neto', 'iva', 'adicional', 'total'];

/** De la lectura de la factura de ejemplo, lo que la pantalla muestra para confirmar. */
export function propuestaDesdeMuestra(leido) {
    // Las fuentes que no estén ya citadas en el texto van al final, si hay lugar.
    const texto = lineas(leido?.conocimiento, TOPE_CONOCIMIENTO);
    const fuentes = (leido?.fuentes || [])
        .filter((f) => f?.url && !texto.includes(linea(f.url, 300)))
        .map((f) => [linea(f?.titulo, 120), linea(f?.url, 300)].filter(Boolean).join(' — '))
        .filter(Boolean);
    const conocimiento = [texto, ...(fuentes.length ? ['Fuentes:', ...fuentes.map((f) => `· ${f}`)] : [])]
        .filter(Boolean).join('\n');
    return limpiarModelo({
        name: leido?.nombreSugerido,
        howToRecognize: leido?.comoReconocerla,
        quantityUnit: leido?.cantidadEn,
        taxMode: leido?.ivaModo,
        pricesIncludeTax: leido?.preciosConIva === true,
        columns: (leido?.columnas || [])
            .map((c) => [linea(c?.encabezado, 40), linea(c?.contiene, 80)].filter(Boolean).join(': '))
            .filter(Boolean).join('\n'),
        skip: leido?.noCargar,
        notes: leido?.notas,
        // De ejemplo quedan los primeros renglones (limpiarEjemplo corta).
        example: leido?.renglones || leido?.ejemplo,
        costParts: leido?.costoSuma,
        quantityFormat: leido?.formatoCantidad,
        knowledge: conocimiento,
    });
}

/** La factura de ejemplo entera —todos sus renglones y los totales—, para la cuenta de la pantalla. */
export function muestraDesdeLectura(leido) {
    const totales = {};
    for (const k of CLAVES_TOTALES) totales[k] = numeroONulo(leido?.totales?.[k]);
    return {
        renglones: (leido?.renglones || []).slice(0, 80).map(limpiarRenglon).filter((r) => r.descripcion),
        totales,
    };
}

/**
 * El RUT que trae la factura de ejemplo, comparado con lo guardado: si ya es de
 * este proveedor, si es de otro (¿se subió la factura equivocada?) o si es el de
 * la propia empresa (el lector copió el del cliente).
 */
export async function rutDeLaMuestra(turso, companyId, supplierId, rutImpreso) {
    const { validos } = rutsDe(rutImpreso);
    const rut = validos[0] || null;
    if (!rut) return { leido: null };
    if ((await rutsPropios(turso, companyId)).has(rut)) return { leido: null };
    const { conRut, proveedores } = await proveedoresConRut(turso, companyId);
    if (!conRut) return { leido: rut, guardable: false };
    const suyo = proveedores.find((p) => p.id === Number(supplierId));
    if (suyo?.ruts.includes(rut)) return { leido: rut, yaGuardado: true };
    const otro = proveedores.find((p) => p.id !== Number(supplierId) && p.ruts.includes(rut));
    if (otro) return { leido: rut, deOtro: { id: otro.id, name: otro.name } };
    return { leido: rut, guardable: true };
}
