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

import { tienePermiso } from './aiGuards.js';
import { rutsDe, formatoRut, rutsPropios, proveedoresConRut } from './proveedorFactura.js';

export const CANTIDAD_EN = ['renglon', 'cajas', 'unidades'];
export const IVA_MODOS = ['renglon', 'exenta'];
export const TOPE_POR_PROVEEDOR = 6;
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
/** Para comparar nombres de modelo: «Zona Franca» = «zona franca». */
const claveNombre = (s) => linea(s, 60).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

/** Los renglones de ejemplo, tal como se guardan. */
export function limpiarEjemplo(filas) {
    if (!Array.isArray(filas)) return [];
    return filas.slice(0, TOPE_EJEMPLO).map((f) => ({
        codigo: linea(f?.codigo, 40) || null,
        descripcion: linea(f?.descripcion, 120),
        cantidad: numero(f?.cantidad),
        costo: numero(f?.costo),
        totalLinea: numero(f?.totalLinea),
        empaque: linea(f?.empaque, 30),
    })).filter((f) => f.descripcion);
}

/** Lo que manda la pantalla, listo para guardar. */
export function limpiarModelo(m = {}) {
    return {
        name: linea(m.name, 40),
        howToRecognize: linea(m.howToRecognize, 300),
        quantityUnit: CANTIDAD_EN.includes(m.quantityUnit) ? m.quantityUnit : 'renglon',
        taxMode: IVA_MODOS.includes(m.taxMode) ? m.taxMode : 'renglon',
        pricesIncludeTax: Boolean(m.pricesIncludeTax),
        columns: lineas(m.columns, 600),
        skip: linea(m.skip, 300),
        notes: lineas(m.notes, 800),
        example: limpiarEjemplo(m.example),
        active: m.active === undefined ? true : Boolean(m.active),
    };
}

function desdeFila(f) {
    let example = [];
    try { example = limpiarEjemplo(JSON.parse(f.example || '[]')); } catch { /* ejemplo roto: sin ejemplo */ }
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
        ...(f.sample_image !== undefined ? { sampleImage: f.sample_image || null } : {}),
        ...(f.supplier_name !== undefined ? { supplierName: f.supplier_name, supplierRuts: rutsDe(f.supplier_rut).validos } : {}),
        updatedAt: f.updated_at || null,
    };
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
const FALTA_MIGRACION = 'Falta actualizar la base para guardar modelos de factura (migración 0050).';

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
        return { success: true, disponible: true, modelos: r.rows.map(desdeFila) };
    } catch (e) {
        if (sinTabla(e)) return { success: true, disponible: false, modelos: [] };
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
        const otros = (await turso.execute({
            sql: 'SELECT id, name FROM supplier_invoice_models WHERE company_id = ? AND supplier_id = ?',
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

        const campos = [m.name, m.howToRecognize || null, m.quantityUnit, m.taxMode, m.pricesIncludeTax ? 1 : 0,
            m.columns || null, m.skip || null, m.notes || null, JSON.stringify(m.example), m.active ? 1 : 0];
        const t = ahora();
        let fila;
        if (id) {
            fila = (await turso.execute({
                sql: `UPDATE supplier_invoice_models SET
                        name = ?, how_to_recognize = ?, quantity_unit = ?, tax_mode = ?, prices_include_tax = ?,
                        columns_text = ?, skip_text = ?, notes = ?, example = ?, active = ?,
                        ${miniatura !== undefined ? 'sample_image = ?,' : ''} updated_at = ?
                      WHERE id = ? AND company_id = ? RETURNING *`,
                args: [...campos, ...(miniatura !== undefined ? [miniatura] : []), t, id, companyId],
            })).rows[0];
        } else {
            fila = (await turso.execute({
                sql: `INSERT INTO supplier_invoice_models (
                        company_id, supplier_id, name, how_to_recognize, quantity_unit, tax_mode, prices_include_tax,
                        columns_text, skip_text, notes, example, active, sample_image, created_by, created_at, updated_at
                      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
                args: [companyId, prov.id, ...campos, miniatura ?? null, session?.uid ?? null, t, t],
            })).rows[0];
        }
        try {
            await turso.execute({
                sql: 'INSERT INTO audit_logs (company_id, user_id, action, entity, details, created_at) VALUES (?, ?, ?, ?, ?, ?)',
                args: [companyId, session?.uid ?? null, id ? 'UPDATE' : 'CREATE', 'SUPPLIER_INVOICE_MODEL',
                    JSON.stringify({ id: Number(fila.id), supplierId: prov.id, name: m.name }), t],
            });
        } catch { /* la bitácora no frena el guardado */ }
        return { success: true, modelo: desdeFila(fila) };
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

export const modelosFacturaActions = { list, save, delete: remove };

// ── Al leer una factura ──────────────────────────────────────────────────────

/** Los modelos activos de la empresa, con el nombre y los RUT de su proveedor. Sin miniatura. */
export async function modelosParaLeer(turso, companyId) {
    try {
        const r = await turso.execute({
            sql: `SELECT m.id, m.supplier_id, m.name, m.how_to_recognize, m.quantity_unit, m.tax_mode,
                         m.prices_include_tax, m.columns_text, m.skip_text, m.notes, m.example, m.active,
                         m.updated_at, s.name AS supplier_name, s.rut AS supplier_rut
                  FROM supplier_invoice_models m
                  JOIN suppliers s ON s.id = m.supplier_id AND s.company_id = m.company_id
                  WHERE m.company_id = ? AND m.active = 1
                  ORDER BY m.supplier_id, m.id
                  LIMIT ${TOPE_EN_LECTURA}`,
            args: [companyId],
        });
        return r.rows.map(desdeFila);
    } catch (e) {
        if (sinTabla(e)) return [];
        throw e;
    }
}

export const claveModelo = (m) => `M${m.id}`;

const num = (n) => (Number.isInteger(n) ? String(n) : String(n).replace('.', ','));

/** El texto que se suma a las instrucciones de la lectura. Vacío sin modelos. */
export function bloqueDeModelos(modelos) {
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
            if (m.taxMode === 'exenta') t.push('    No lleva IVA: es exenta. `iva: 0` en todos los renglones.');
            t.push(m.pricesIncludeTax
                ? '    Los precios impresos vienen CON IVA: devolvé el neto (precio ÷ 1,19).'
                : '    Los precios impresos son netos, sin IVA.');
            if (m.skip) t.push(`    No son productos, no los incluyas: ${m.skip}`);
            if (m.notes) {
                t.push('    Notas:');
                for (const n of m.notes.split('\n')) t.push(`      ${n}`);
            }
            if (m.example.length) {
                t.push('    Así se leyeron renglones de una factura de este modelo:');
                for (const e of m.example) {
                    t.push(`      · código ${e.codigo || '—'} | "${e.descripcion}" | cantidad ${num(e.cantidad)} | costo ${num(e.costo)} | total ${num(e.totalLinea)}${e.empaque ? ` | empaque "${e.empaque}"` : ''}`);
                }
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
 *   3. el factor exacto contra el costo guardado, o el armado que trae el
 *      renglón («X6»).
 * El número sacado solo del nombre del producto queda como sugerencia: «Fanta
 * 1.5L» no es una caja de 2. Si el costo es el de una unidad, no es una caja
 * aunque el modelo lo diga. Y sin nada con qué saber cuántas trae, vuelve
 * `sinDato` para avisarlo.
 */
export function bultoSegunModelo(bulto, producto, costoLinea, quantityUnit, empaqueLeido = '') {
    if (quantityUnit === 'unidades') return null;
    if (quantityUnit !== 'cajas') return bulto;
    if (bulto?.seguro) return { ...bulto, porModelo: false };
    const base = Number(producto?.cost) || 0;
    if (base > 0 && costoLinea / base <= 1.1) return null;
    const creible = (u) => !(base > 0) || ((costoLinea / u) / base >= 0.5 && (costoLinea / u) / base <= 2);
    const conModelo = (u) => ({ unidades: u, seguro: true, porModelo: true });
    const guardado = Number(producto?.units_per_box) || 0;
    if (guardado >= 2 && creible(guardado)) return conModelo(guardado);
    // Con costo guardado, la sugerencia de detectarBulto es el factor exacto.
    if (bulto?.unidades >= 2 && (base > 0 || String(empaqueLeido || '').trim())) return conModelo(bulto.unidades);
    if (bulto) return bulto;
    if (guardado >= 2) return null;     // hay caja, pero el costo no cuadra con ella
    return { sinDato: true };
}

// ── La factura de ejemplo ────────────────────────────────────────────────────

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
        ivaModo: { type: 'string', enum: IVA_MODOS, description: '"exenta" si el documento no lleva IVA' },
        preciosConIva: { type: 'boolean', description: 'true solo si los precios unitarios impresos ya incluyen IVA' },
        noCargar: { type: 'string', description: 'Renglones de la tabla que no son productos. "" si no hay' },
        notas: { type: 'string', description: 'Lo más importante para leer bien esta factura que no esté dicho en los otros campos' },
        ejemplo: {
            type: 'array',
            description: 'Los primeros renglones de productos, como mucho 5',
            items: {
                type: 'object',
                properties: {
                    codigo: { type: ['string', 'null'], description: 'Código del producto tal cual. null si no hay columna de código' },
                    descripcion: { type: 'string', description: 'La descripción tal cual' },
                    cantidad: { type: 'number', description: 'La cantidad que, multiplicada por el costo, da el total del renglón' },
                    costo: { type: 'number', description: 'Costo unitario sin IVA' },
                    totalLinea: { type: 'number', description: 'Total impreso del renglón, sin IVA. 0 si no aparece' },
                    empaque: { type: 'string', description: 'El armado del bulto si el renglón lo dice ("12x5u"). "" si no' },
                },
                required: ['codigo', 'descripcion', 'cantidad', 'costo', 'totalLinea', 'empaque'],
                additionalProperties: false,
            },
        },
    },
    required: ['proveedor', 'rutEmisor', 'tipoDocumento', 'nombreSugerido', 'comoReconocerla', 'columnas',
        'cantidadEn', 'ivaModo', 'preciosConIva', 'noCargar', 'notas', 'ejemplo'],
    additionalProperties: false,
};

export const INSTRUCCIONES_MUESTRA = [
    'Esta es una factura de EJEMPLO de un proveedor de un comercio chileno. No se carga como compra: sirve para aprender cómo vienen las facturas de ese proveedor, y una persona va a revisar lo que digas.',
    'Describí cómo está armada, con lo que se ve impreso. No inventes: si algo no se ve, dejalo vacío.',
    '',
    '`rutEmisor`: el RUT de QUIEN EMITE la factura, el proveedor. Está arriba, en el recuadro de "FACTURA ELECTRÓNICA N°" o junto a su razón social. NO es el del cliente (Señor(es), Cliente, Receptor). Con su dígito verificador; si no se lee entero, vacío.',
    '`tipoDocumento`: el título del documento tal cual ("FACTURA ELECTRÓNICA", "FACTURA NO AFECTA O EXENTA ELECTRÓNICA", "GUÍA DE DESPACHO").',
    '`nombreSugerido`: un nombre corto para este tipo de factura, de 1 a 3 palabras: "Con IVA", "Exenta", "Zona franca".',
    '`comoReconocerla`: lo impreso que distingue este tipo de documento de otros del mismo proveedor: el título, leyendas como "ZONA FRANCA" o "EXENTA", una columna propia. Una o dos frases.',
    '`columnas`: las columnas de la tabla de productos, de izquierda a derecha, con el encabezado tal cual y qué trae cada una ("código del producto", "cantidad de cajas", "precio neto por caja", "impuesto adicional").',
    '`cantidadEn`: "cajas" si la cantidad cuenta cajas, bultos, displays o packs; "unidades" si cuenta unidades sueltas; "renglon" si cambia según el renglón o no se puede saber.',
    '`ivaModo`: "exenta" si el documento no lleva IVA (exento, no afecto, zona franca); "renglon" si lleva IVA o cambia por renglón.',
    '`preciosConIva`: true solo si los precios unitarios impresos ya incluyen el IVA.',
    '`noCargar`: los renglones de la tabla que no son productos para vender: envases, garantías, fletes, descuentos. "" si no hay.',
    '`notas`: lo más importante para leer bien esta factura que no esté dicho en los otros campos, en una a tres frases: dónde está el total de cada renglón, impuestos adicionales (ILA) en otra columna, cómo escribe los formatos.',
    '`ejemplo`: los primeros 5 renglones de productos. Código y descripción tal cual, sin expandir abreviaturas; la cantidad que, multiplicada por el costo, da el total impreso del renglón; el costo unitario neto, sin IVA; el total impreso del renglón; y el armado del bulto si el renglón lo dice.',
].join('\n');

/** De la lectura de la factura de ejemplo, lo que la pantalla muestra para confirmar. */
export function propuestaDesdeMuestra(leido) {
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
        example: leido?.ejemplo,
    });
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
