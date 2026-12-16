// De quién es una factura, y la memoria de cómo escribe cada proveedor sus
// productos (migración 0049).
//
// Kevin, 15-dic-2026: que el lector de facturas aprenda cada proveedor y no
// confunda una factura con otra. Dos piezas:
//
//   · identificarProveedor: el RUT impreso dice de quién es la factura. Si no se
//     lee o el proveedor todavía no lo tiene guardado, se busca por el nombre,
//     con más cuidado que antes (antes era la primera palabra, y «TRESMONTES
//     LUCCHETTI SERVICIOS S.A.» no encontraba a «Lucchetti»).
//
//   · recordarAlias: guarda una equivalencia (código o texto → producto) en el
//     grupo de UN proveedor. Las tres formas de aprender pasan por acá: corregir
//     un renglón, escribir el código en la ficha y guardar la compra.
//
// Las dos funcionan sin la migración: sin la columna rut se reconoce solo por
// nombre, y con los índices viejos el código sigue siendo único por empresa.

import { rutIsValid, normalizeRut } from './rut.js';

// El nombre de un proveedor sin la forma legal: «FRIEX S.A.» y «Friex Spa» son
// el mismo, y «COCA COLA EMBONOR S.A.» contiene a «Coca Cola».
const FORMAS_LEGALES = new Set(['sa', 'spa', 'ltda', 'limitada', 'eirl', 'cia']);
function palabrasDelNombre(nombre) {
    let w = String(nombre || '').toLowerCase()
        .normalize('NFD').replace(/[̀-ͯ]/g, '')
        .replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
    if (w.slice(-2).join('') === 'sa') w = w.slice(0, -2);        // S.A.
    if (w.slice(-4).join('') === 'eirl') w = w.slice(0, -4);      // E.I.R.L.
    return w.filter((x) => !FORMAS_LEGALES.has(x));
}
const nucleo = (nombre) => palabrasDelNombre(nombre).join('');

// Palabras que comparten demasiados proveedores para decir cuál es: la primera
// palabra de «COMERCIAL SANTA ELENA S.A.» no puede bastar para llevarla a
// «Comercializadora Lopez Cabrera». Medido el 15-dic-2026 en la base real.
const GENERICAS = new Set([
    'comercial', 'comercializadora', 'comercializacion', 'comercio', 'distribuidora', 'distribuidor',
    'distribuciones', 'distribucion', 'distr', 'sociedad', 'empresas', 'empresa', 'inversiones',
    'importadora', 'importaciones', 'exportadora', 'industrial', 'industrias', 'agricola',
    'agroindustrial', 'embotelladora', 'compania', 'transportes', 'servicios', 'alimentos',
    'productos', 'grupo', 'corporacion', 'fabrica', 'panificadora', 'frigorifico', 'frigorificos',
    'supermercado', 'mayorista', 'inmobiliaria',
]);

const sinColumna = (e) => /no such column|has no column/i.test(String(e?.message || e));
const esUnico = (e) => /UNIQUE constraint/i.test(String(e?.message || e));

/**
 * Los RUT de un texto: uno o varios, separados por coma, punto y coma o
 * espacio. Devuelve los válidos ya normalizados (sin puntos, «96705990-0») y
 * los que no pasaron el dígito verificador, tal como venían.
 */
export function rutsDe(texto) {
    const validos = [];
    const invalidos = [];
    for (const parte of String(texto || '').split(/[,;\s]+/)) {
        const p = parte.trim();
        if (!p) continue;
        if (rutIsValid(p)) {
            const n = normalizeRut(p);
            if (!validos.includes(n)) validos.push(n);
        } else invalidos.push(p);
    }
    return { validos, invalidos };
}

/** «96705990-0» → «96.705.990-0», para los mensajes. */
export function formatoRut(rut) {
    const m = String(rut || '').match(/^(\d+)-([\dK])$/i);
    if (!m) return String(rut || '');
    return `${m[1].replace(/\B(?=(\d{3})+(?!\d))/g, '.')}-${m[2].toUpperCase()}`;
}

/**
 * Revisa los RUT que se quieren guardar en un proveedor.
 *
 * Devuelve { omitir } si no vino el campo o la base no tiene la columna, un
 * { error } si alguno no sirve, o { valor } listo para guardar
 * ('96705990-0,76123456-0', o null si se borró).
 */
export async function revisarRutsProveedor(turso, companyId, texto, supplierId = null) {
    if (texto === undefined) return { omitir: true };
    const { validos, invalidos } = rutsDe(texto);
    if (invalidos.length) return { error: `El RUT ${invalidos[0]} no es válido. Revisa el dígito verificador.` };
    if (!validos.length) return { valor: null };

    const propios = await rutsPropios(turso, companyId);
    const propio = validos.find((r) => propios.has(r));
    if (propio) return { error: `${formatoRut(propio)} es el RUT de tu empresa, no del proveedor.` };

    const { conRut, proveedores } = await proveedoresConRut(turso, companyId);
    if (!conRut) return { omitir: true };
    for (const r of validos) {
        const otro = proveedores.find((p) => p.id !== Number(supplierId) && p.ruts.includes(r));
        if (otro) return { error: `El RUT ${formatoRut(r)} ya está en el proveedor ${otro.name}.` };
    }
    return { valor: validos.join(',') };
}

/** Los RUT de la propia empresa: el lector a veces copia el del cliente. */
export async function rutsPropios(turso, companyId) {
    const propios = new Set();
    const sumar = (v) => { if (v && rutIsValid(v)) propios.add(normalizeRut(v)); };
    try {
        const r = await turso.execute({
            sql: 'SELECT receipt_tax_id, tax_id_legal FROM companies WHERE id = ?',
            args: [companyId],
        });
        sumar(r.rows[0]?.receipt_tax_id);
        sumar(r.rows[0]?.tax_id_legal);
    } catch { /* base sin esas columnas: se sigue sin ellas */ }
    try {
        const r = await turso.execute({
            sql: 'SELECT rut_emisor FROM sii_config WHERE company_id = ?',
            args: [companyId],
        });
        sumar(r.rows[0]?.rut_emisor);
    } catch { /* sin configuración del SII */ }
    return propios;
}

/** Los proveedores de la empresa, con sus RUT. `conRut` = la base ya tiene la columna. */
export async function proveedoresConRut(turso, companyId) {
    let filas;
    let conRut = true;
    try {
        filas = (await turso.execute({
            sql: 'SELECT id, name, rut FROM suppliers WHERE company_id = ?',
            args: [companyId],
        })).rows;
    } catch (e) {
        if (!sinColumna(e)) throw e;
        conRut = false;
        filas = (await turso.execute({
            sql: 'SELECT id, name FROM suppliers WHERE company_id = ?',
            args: [companyId],
        })).rows;
    }
    return {
        conRut,
        proveedores: filas.map((f) => ({
            id: Number(f.id),
            name: f.name,
            ruts: rutsDe(f.rut).validos,
            c: nucleo(f.name),
        })),
    };
}

/**
 * El proveedor por el nombre impreso, solo si hay UNO que calce.
 *
 *   1. el nombre igual («COCA COLA» = «Coca Cola»);
 *   2. el nombre del proveedor dentro del impreso: «TRESMONTES LUCCHETTI
 *      SERVICIOS S.A.» contiene «Lucchetti». Si calzan varios gana el más largo:
 *      «FRIGORIFICOS IDEAL» es «Frigoríficos Ideal», no «Ideal»;
 *   3. el impreso dentro del nombre del proveedor;
 *   4. la primera palabra con peso, como antes, pero ya no se queda con el
 *      primero que aparezca: se saltan las genéricas («Comercial»,
 *      «Distribuidora»…) y si la comparten dos proveedores, no es ninguno.
 *
 * Todo se compara sin la forma legal: «FRIEX S.A.» es «Friex Spa».
 */
export function proveedorPorNombre(proveedores, nombre) {
    const c = nucleo(nombre);
    if (!c) return null;
    const uno = (lista) => (lista.length === 1 ? lista[0] : null);

    const iguales = proveedores.filter((p) => p.c === c);
    if (iguales.length) return uno(iguales);

    const dentro = proveedores.filter((p) => p.c.length >= 4 && c.includes(p.c));
    if (dentro.length) {
        const largo = Math.max(...dentro.map((p) => p.c.length));
        return uno(dentro.filter((p) => p.c.length === largo));
    }

    if (c.length >= 4) {
        const contienen = proveedores.filter((p) => p.c.includes(c));
        if (contienen.length) return uno(contienen);
    }

    const primera = palabrasDelNombre(nombre).find((w) => w.length >= 4 && !GENERICAS.has(w));
    if (primera) return uno(proveedores.filter((p) => p.c.includes(primera)));
    return null;
}

/**
 * De quién es la factura.
 *
 * Devuelve { id, name, por: 'rut' | 'nombre' | null, rut, sugerido, conRut }:
 *   · por 'rut'    el RUT impreso es de un proveedor guardado. Seguro.
 *   · por 'nombre' calzó el nombre; si se leyó el RUT, la pantalla ofrece
 *                  guardarlo para que la próxima sea por RUT.
 *   · por null     no se sabe. Si se leyó el RUT, la pantalla pregunta de quién
 *                  es (con `sugerido` marcado si el nombre apuntaba a alguien).
 *
 * Si el nombre apunta a un proveedor que YA tiene RUT guardado y el de la
 * factura es otro, no se da por hecho: puede ser otra razón social del mismo
 * proveedor, o un proveedor distinto con nombre parecido. Se pregunta una vez.
 */
export async function identificarProveedor(turso, companyId, { rut, nombre } = {}) {
    const leido = rut && rutIsValid(rut) ? normalizeRut(rut) : null;
    const rutFactura = leido && !(await rutsPropios(turso, companyId)).has(leido) ? leido : null;

    const { conRut, proveedores } = await proveedoresConRut(turso, companyId);
    const nada = { id: null, name: null, por: null, rut: rutFactura, sugerido: null, conRut };

    if (rutFactura) {
        const s = proveedores.find((p) => p.ruts.includes(rutFactura));
        if (s) return { ...nada, id: s.id, name: s.name, por: 'rut' };
    }
    const s = proveedorPorNombre(proveedores, nombre);
    if (!s) return nada;
    if (rutFactura && s.ruts.length) return { ...nada, sugerido: { id: s.id, name: s.name } };
    return { ...nada, id: s.id, name: s.name, por: 'nombre' };
}

/**
 * Guarda que `valor` (un código, o un texto ya compactado) es `productId` para
 * ese proveedor.
 *
 * `siChoca` decide qué pasa si el valor ya apunta a OTRO producto de ese mismo
 * proveedor:
 *   · 'mover'    la persona acaba de corregir: se mueve, y se avisa de dónde vino;
 *   · 'respetar' se deja como estaba y se devuelve el conflicto (al guardar una
 *                compra no se pisa en silencio lo que alguien corrigió antes).
 *
 * Una equivalencia vieja sin proveedor (supplier_id NULL) con el mismo valor se
 * adopta —pasa al proveedor en vez de dejar dos copias— si apunta al mismo
 * producto o si la persona está corrigiendo. Si apunta a otro y es la compra la
 * que aprende, la del proveedor se guarda aparte y la vieja queda para los demás.
 *
 * Devuelve { ok, nuevo, mismo, movidoDe, conflicto, yaEsDe }.
 */
export async function recordarAlias(turso, companyId, session, {
    productId, supplierId = null, campo, valor, source = 'aprendido', siChoca = 'mover',
}) {
    if (campo !== 'alias_code' && campo !== 'alias_text') throw new Error('campo de alias inválido');
    if (!productId || !valor) return { ok: false };
    const prov = Number(supplierId) || null;
    const ahora = new Date().toISOString();
    const quien = session?.uid ?? null;

    const buscar = (condicion, args) => turso.execute({
        sql: `SELECT a.id, a.product_id, a.supplier_id, p.name
              FROM product_supplier_aliases a
              LEFT JOIN products p ON p.id = a.product_id AND p.company_id = a.company_id
              WHERE a.company_id = ? AND a.${campo} = ? AND ${condicion}
              LIMIT 1`,
        args: [companyId, valor, ...args],
    }).then((r) => r.rows[0] || null);

    // El mismo proveedor primero; si no está, la vieja sin proveedor.
    let fila = await buscar('COALESCE(a.supplier_id, 0) = ?', [prov || 0]);
    if (!fila && prov) fila = await buscar('a.supplier_id IS NULL', []);

    const reasignar = (id) => turso.execute({
        sql: `UPDATE product_supplier_aliases
              SET product_id = ?, supplier_id = COALESCE(?, supplier_id), source = ?, created_at = ?, created_by = ?
              WHERE id = ? AND company_id = ?`,
        args: [productId, prov, source, ahora, quien, id, companyId],
    });

    if (fila) {
        if (String(fila.product_id) === String(productId)) {
            if (prov && fila.supplier_id == null) {
                await turso.execute({
                    sql: 'UPDATE product_supplier_aliases SET supplier_id = ? WHERE id = ? AND company_id = ?',
                    args: [prov, fila.id, companyId],
                });
            }
            return { ok: true, mismo: true };
        }
        const vieja = prov && fila.supplier_id == null;
        if (siChoca === 'mover') {
            await reasignar(fila.id);
            return { ok: true, movidoDe: fila.name || null };
        }
        // Al guardar la compra: si choca con una del mismo proveedor, se respeta.
        // Si choca con una vieja sin proveedor, esa puede ser de otro proveedor:
        // la de este va aparte, en su grupo, y la vieja sigue para los demás.
        if (!vieja) return { ok: false, conflicto: true, yaEsDe: fila.name };
    }

    try {
        await turso.execute({
            sql: `INSERT INTO product_supplier_aliases
                    (company_id, product_id, supplier_id, ${campo}, source, created_at, created_by)
                  VALUES (?, ?, ?, ?, ?, ?, ?)`,
            args: [companyId, productId, prov, valor, source, ahora, quien],
        });
        return { ok: true, nuevo: true };
    } catch (e) {
        if (!esUnico(e)) throw e;
        // Base sin la 0049: el valor es único en toda la empresa y lo tiene otro
        // proveedor. Se hace lo de siempre: corregir lo mueve, la compra lo respeta.
        const otra = await buscar('1 = 1', []);
        if (!otra) throw e;
        if (String(otra.product_id) === String(productId)) return { ok: true, mismo: true };
        if (siChoca === 'respetar') return { ok: false, conflicto: true, yaEsDe: otra.name };
        await reasignar(otra.id);
        return { ok: true, movidoDe: otra.name || null };
    }
}
