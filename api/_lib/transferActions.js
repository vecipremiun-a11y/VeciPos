// Traspasos de mercadería entre sucursales (migración 0047, Fase 1).
//
// Kevin (12-dic-2026): «que uno tenga el buscador de productos con filtros por
// empresa, categoría, donde pueda ir creando una lista de productos como una
// factura o un pedido … y eso se tiene que descontar del stock». Decidió:
//
//   · Entre sucursales de la MISMA cuenta (un solo RUT, varias sucursales), y
//     también a un destino externo (otra persona o negocio), que solo descuenta.
//   · Dos etapas: Enviado → Recibido. Al enviar se descuenta en origen y queda en
//     tránsito; al recibir se suma en destino lo que de verdad llegó.
//   · Si el producto no existe en la sucursal que recibe, se crea solo, copiando
//     la ficha del origen. Se busca por SKU, que en su catálogo es el código de
//     barras (4.219 de 4.379 productos, medido el 12-dic-2026).
//
// Reglas que copian a la venta, para que el stock no se descuadre:
//   · Se descuenta lo que sale (stock - n), nunca un stock fijo: si alguien
//     vende mientras se arma la lista, no se pisa nada.
//   · Lotes: salen primero los que vencen antes (los vencidos al final), igual
//     que en salesActions, y viajan con su vencimiento a la sucursal que recibe.
//   · Sin el modo «ajuste de inventario» no se manda más de lo que hay.
//   · Todo o nada: una transacción, un solo viaje (como la venta desde el
//     3-sep-2026). Si algo falla, no cambia ningún stock.
//   · `updated_at` en cada producto y lote tocado: las otras cajas bajan el
//     stock nuevo en su próxima sincronización liviana.
//
// No toca venta, caja, SII, tienda ni impresión. El aviso a la tienda lo hace
// el navegador con la función de siempre (`_moverStockLocal`).

import crypto from 'node:crypto';
import { tienePermiso } from './aiGuards.js';
import { filtroBusquedaProducto } from './busquedaProductos.js';
import { rutIsValid, normalizeRut } from './rut.js';
import { esFraccionable } from '../../src/lib/unidades.js';

export const MAX_RENGLONES = 300;
const ESTADOS_VIVOS = ['active', 'trial', 'past_due', 'blocked'];
const nowIso = () => new Date().toISOString();
const r3 = (x) => Math.round(Number(x) * 1000) / 1000;
const marcas = (n) => Array.from({ length: n }, () => '?').join(',');
const nombreEmpresa = (c) => String(c?.fantasy_name || '').trim() || c?.name || 'Sucursal';

async function nombreUsuario(turso, uid) {
    const r = await turso.execute({ sql: 'SELECT name, username FROM users WHERE id = ? LIMIT 1', args: [uid ?? null] });
    return r.rows[0]?.name || r.rows[0]?.username || null;
}

async function empresa(turso, id) {
    const r = await turso.execute({
        sql: 'SELECT id, name, fantasy_name, status, parent_company_id FROM companies WHERE id = ? LIMIT 1',
        args: [id],
    });
    return r.rows[0] || null;
}

// Las dos sucursales son de la misma cuenta: la principal y sus enlazadas
// comparten raíz (`parent_company_id`, migración 0005).
const raiz = (c) => c?.parent_company_id || c?.id;

// Orden de salida de los lotes: igual que la venta (salesActions, fefoSort).
function ordenLotes(hoy) {
    return (a, b) => {
        const aVencido = a.expiry_date && a.expiry_date < hoy;
        const bVencido = b.expiry_date && b.expiry_date < hoy;
        if (aVencido !== bVencido) return aVencido ? 1 : -1;
        if (!a.expiry_date) return 1;
        if (!b.expiry_date) return -1;
        return new Date(a.expiry_date) - new Date(b.expiry_date);
    };
}

const sinPermiso = (que) => ({ success: false, error: `No tienes permiso para ${que}.` });

// ── Lecturas para armar el traspaso ─────────────────────────────────────────

/**
 * Lo que necesita la pantalla para armar un traspaso, en un viaje: las
 * sucursales de la misma cuenta a las que se puede enviar (no la propia), y las
 * categorías y proveedores de esta sucursal para los filtros del buscador.
 */
async function inicio(turso, companyId, session) {
    if (!(await tienePermiso(turso, session?.uid, companyId, 'traspasos.create'))) return sinPermiso('enviar traspasos');
    const yo = await empresa(turso, companyId);
    if (!yo) return { success: false, error: 'Empresa no encontrada.' };
    const [dest, cats, provs] = await turso.batch([
        {
            sql: `SELECT id, name, fantasy_name, status FROM companies
                  WHERE (id = ? OR parent_company_id = ?) AND id <> ? AND status IN (${marcas(ESTADOS_VIVOS.length)})
                  ORDER BY (parent_company_id IS NOT NULL), created_at`,
            args: [raiz(yo), raiz(yo), companyId, ...ESTADOS_VIVOS],
        },
        { sql: 'SELECT id, name, parent_id FROM categories WHERE company_id = ?', args: [companyId] },
        {
            sql: `SELECT DISTINCT TRIM(supplier) AS nombre FROM products
                  WHERE company_id = ? AND supplier IS NOT NULL AND TRIM(supplier) <> '' ORDER BY nombre COLLATE NOCASE`,
            args: [companyId],
        },
    ], 'read');
    return {
        success: true,
        origen: { id: yo.id, nombre: nombreEmpresa(yo) },
        destinos: dest.rows.map((c) => ({ id: c.id, nombre: nombreEmpresa(c) })),
        categorias: cats.rows.map((c) => ({ id: Number(c.id), name: c.name, parent_id: c.parent_id == null ? null : Number(c.parent_id) })),
        proveedores: provs.rows.map((p) => p.nombre),
    };
}

/**
 * Productos de la sucursal que envía, para el buscador: texto (sin tildes y en
 * cualquier orden), categoría (con sus subcategorías), proveedor y «solo con
 * stock». Sin la foto. Un código de caja (presentación) trae su producto con la
 * caja elegida.
 */
async function buscar(turso, companyId, session, { texto = '', categoria = '', proveedor = '', conStock = false, limite = 60 } = {}) {
    if (!(await tienePermiso(turso, session?.uid, companyId, 'traspasos.create'))) return sinPermiso('enviar traspasos');
    const conds = ['p.company_id = ?'];
    const args = [companyId];

    // Un código de caja exacto (ej. el de la caja de 24) trae su producto, sin
    // mirar los demás filtros: lo que se escaneó es lo que se quiere.
    let porCaja = null;
    const codigo = String(texto || '').trim();
    if (codigo && !/\s/.test(codigo)) {
        const c = await turso.execute({
            sql: 'SELECT id, product_id FROM product_presentations WHERE company_id = ? AND barcode = ? AND COALESCE(is_active, 1) = 1 LIMIT 1',
            args: [companyId, codigo],
        }).catch(() => ({ rows: [] }));
        if (c.rows[0]) porCaja = { presentacionId: Number(c.rows[0].id), productId: Number(c.rows[0].product_id) };
    }
    if (porCaja) { conds.push('p.id = ?'); args.push(porCaja.productId); }

    const f = porCaja ? null : filtroBusquedaProducto(texto, ['p.name', 'p.sku']);
    if (f) { conds.push(`(${f.sql})`); args.push(...f.args); }
    const cat = porCaja ? '' : String(categoria || '').trim();
    if (cat) {
        // La rama entera: elegir «Bebidas» trae también «Bebidas › Gaseosas».
        conds.push(`p.category IN (
            WITH RECURSIVE rama(id, name) AS (
                SELECT id, name FROM categories WHERE company_id = ? AND name = ?
                UNION SELECT c.id, c.name FROM categories c JOIN rama r ON c.parent_id = r.id WHERE c.company_id = ?
            ) SELECT name FROM rama UNION SELECT ?)`);
        args.push(companyId, cat, companyId, cat);
    }
    const prov = porCaja ? '' : String(proveedor || '').trim();
    if (prov) { conds.push('lower(trim(COALESCE(p.supplier, \'\'))) = lower(trim(?))'); args.push(prov); }
    if (conStock && !porCaja) conds.push('p.stock > 0');
    const lim = Math.min(Math.max(parseInt(limite, 10) || 60, 1), 200);

    const r = await turso.execute({
        sql: `SELECT p.id, p.name, p.sku, p.unit, p.cost, p.price, p.stock, p.category, p.supplier,
                     CASE WHEN p.image IS NOT NULL AND p.image != '' THEN 1 ELSE 0 END AS has_image
              FROM products p WHERE ${conds.join(' AND ')}
              ORDER BY p.name COLLATE NOCASE LIMIT ?`,
        args: [...args, lim],
    });
    const productos = r.rows;
    const ids = productos.map((p) => Number(p.id));
    let cajas = [];
    if (ids.length) {
        cajas = (await turso.execute({
            sql: `SELECT id, product_id, name, units FROM product_presentations
                  WHERE company_id = ? AND product_id IN (${marcas(ids.length)}) AND COALESCE(is_active, 1) = 1 AND units > 0`,
            args: [companyId, ...ids],
        }).catch(() => ({ rows: [] }))).rows;
    }
    return {
        success: true,
        porCaja,
        productos: productos.map((p) => ({
            ...p,
            cajas: cajas.filter((c) => Number(c.product_id) === Number(p.id))
                .map((c) => ({ id: Number(c.id), nombre: c.name, unidades: Number(c.units) })),
        })),
    };
}

/** Stock que tiene la sucursal de destino de esos SKU, para decidir cuánto mandar. */
async function stockDestino(turso, companyId, session, { destCompanyId, skus = [] } = {}) {
    if (!(await tienePermiso(turso, session?.uid, companyId, 'traspasos.create'))) return sinPermiso('enviar traspasos');
    const [yo, dest] = await Promise.all([empresa(turso, companyId), empresa(turso, destCompanyId)]);
    if (!yo || !dest || raiz(yo) !== raiz(dest)) return { success: false, error: 'Esa sucursal no es de tu cuenta.' };
    const lista = [...new Set((Array.isArray(skus) ? skus : []).map((s) => String(s ?? '').trim()).filter(Boolean))].slice(0, MAX_RENGLONES);
    if (!lista.length) return { success: true, stock: {} };
    const r = await turso.execute({
        sql: `SELECT sku, stock, unit FROM products WHERE company_id = ? AND sku IN (${marcas(lista.length)})`,
        args: [destCompanyId, ...lista],
    });
    return { success: true, stock: Object.fromEntries(r.rows.map((p) => [p.sku, { stock: Number(p.stock), unit: p.unit }])) };
}

// ── Enviar ──────────────────────────────────────────────────────────────────

async function porClave(turso, companyId, clave) {
    const t = (await turso.execute({
        sql: 'SELECT * FROM stock_transfers WHERE company_id = ? AND client_key = ? LIMIT 1',
        args: [companyId, clave],
    })).rows[0];
    if (!t) return null;
    const items = (await turso.execute({
        sql: 'SELECT product_id, quantity FROM stock_transfer_items WHERE transfer_id = ?',
        args: [t.id],
    })).rows;
    return { t, changes: items.map((i) => ({ productId: Number(i.product_id), qty: Number(i.quantity) })) };
}

const resumen = (t) => ({
    id: Number(t.id), number: Number(t.number), status: t.status,
    destCompanyId: t.dest_company_id || null, destName: t.dest_name,
    itemsCount: Number(t.items_count), totalUnits: Number(t.total_units), totalCost: Number(t.total_cost),
});

/**
 * Envía un traspaso: descuenta en origen (con sus lotes) y lo deja en tránsito.
 *
 * body = {
 *   destCompanyId,                                   // sucursal de la cuenta, o
 *   destExterno: { nombre, rut, direccion },         // destino que no es sucursal
 *   items: [{ productId, cantidad, presentacionId }], // cantidad en cajas si hay presentacionId
 *   notas, clientKey,
 * }
 */
async function enviar(turso, companyId, session, body = {}) {
    if (!(await tienePermiso(turso, session?.uid, companyId, 'traspasos.create'))) return sinPermiso('enviar traspasos');
    const { destCompanyId = null, destExterno = null, items, notas = '', clientKey = '' } = body;

    // ── Doble clic o reintento: ya estaba enviado ──
    // Antes de validar nada: en el reintento el stock ya está descontado, y
    // revisarlo de nuevo diría «no alcanza» por el mismo envío.
    const clave = String(clientKey || '').trim().slice(0, 80) || crypto.randomUUID();
    const previo = await porClave(turso, companyId, clave);
    if (previo) return { success: true, duplicated: true, transfer: resumen(previo.t), changes: previo.changes };

    // ── Destino ──
    let destNombre;
    let destRut = null;
    let destDireccion = null;
    if (destCompanyId) {
        if (destCompanyId === companyId) return { success: false, error: 'No puedes traspasar a la misma sucursal.' };
        const [yo, dest] = await Promise.all([empresa(turso, companyId), empresa(turso, destCompanyId)]);
        if (!yo || !dest || raiz(yo) !== raiz(dest)) return { success: false, error: 'Esa sucursal no es de tu cuenta.' };
        if (!ESTADOS_VIVOS.includes(dest.status)) return { success: false, error: `La sucursal ${nombreEmpresa(dest)} no está activa.` };
        destNombre = nombreEmpresa(dest);
    } else {
        destNombre = String(destExterno?.nombre ?? '').trim().slice(0, 120);
        if (!destNombre) return { success: false, error: 'Falta a quién se envía: elige una sucursal o escribe el destino.' };
        const rut = String(destExterno?.rut ?? '').trim();
        if (rut) {
            if (!rutIsValid(rut)) return { success: false, error: `El RUT ${rut} no es válido.` };
            destRut = normalizeRut(rut);
        }
        destDireccion = String(destExterno?.direccion ?? '').trim().slice(0, 200) || null;
    }

    // ── Renglones ──
    const crudos = (Array.isArray(items) ? items : []).map((i) => ({
        productId: Number(i?.productId),
        cantidad: Number(i?.cantidad),
        presentacionId: i?.presentacionId != null && i.presentacionId !== '' ? Number(i.presentacionId) : null,
    }));
    if (!crudos.length) return { success: false, error: 'La lista está vacía.' };
    if (crudos.some((i) => !Number.isInteger(i.productId) || i.productId <= 0 || !Number.isFinite(i.cantidad) || i.cantidad <= 0 || i.cantidad > 1e6)) {
        return { success: false, error: 'Hay una cantidad que no es válida en la lista.' };
    }
    const ids = [...new Set(crudos.map((i) => i.productId))];
    if (ids.length > MAX_RENGLONES) return { success: false, error: `Un traspaso puede llevar hasta ${MAX_RENGLONES} productos.` };

    const idsCaja = [...new Set(crudos.map((i) => i.presentacionId).filter((x) => x != null))];
    const [prodRes, lotesRes, cajasRes, modoRes] = await turso.batch([
        {
            sql: `SELECT id, name, sku, unit, cost, stock FROM products WHERE company_id = ? AND id IN (${marcas(ids.length)})`,
            args: [companyId, ...ids],
        },
        {
            sql: `SELECT id, product_id, batch_number, expiry_date, quantity, cost, supplier_name FROM product_lots
                  WHERE company_id = ? AND quantity > 0 AND product_id IN (${marcas(ids.length)})`,
            args: [companyId, ...ids],
        },
        idsCaja.length
            ? { sql: `SELECT id, product_id, name, units FROM product_presentations WHERE company_id = ? AND id IN (${marcas(idsCaja.length)})`, args: [companyId, ...idsCaja] }
            : { sql: 'SELECT 1 WHERE 0', args: [] },
        { sql: 'SELECT inventory_adjustment_mode FROM companies WHERE id = ?', args: [companyId] },
    ], 'read');
    const productos = new Map(prodRes.rows.map((p) => [Number(p.id), p]));
    const cajas = new Map(cajasRes.rows.map((c) => [Number(c.id), c]));
    const permitirNegativo = Number(modoRes.rows[0]?.inventory_adjustment_mode) === 1;

    // Un mismo producto dos veces (por unidad y por caja) se junta en un renglón.
    const porProducto = new Map();
    for (const i of crudos) {
        const p = productos.get(i.productId);
        if (!p) return { success: false, error: 'Un producto de la lista ya no existe en esta sucursal. Sácalo y vuelve a intentar.' };
        let cantidad = i.cantidad;
        let caja = null;
        if (i.presentacionId != null) {
            const c = cajas.get(i.presentacionId);
            if (!c || Number(c.product_id) !== i.productId || !(Number(c.units) > 0)) {
                return { success: false, error: `La caja elegida para «${p.name}» ya no existe.` };
            }
            if (!Number.isInteger(i.cantidad)) return { success: false, error: `Las cajas de «${p.name}» van en números enteros.` };
            caja = { nombre: c.name, unidades: Number(c.units), cantidad: i.cantidad };
            cantidad = i.cantidad * Number(c.units);
        }
        const previo = porProducto.get(i.productId);
        if (previo) { previo.cantidad += cantidad; previo.caja = null; } else porProducto.set(i.productId, { p, cantidad, caja });
    }

    const renglones = [];
    const insuficientes = [];
    const hoy = nowIso().slice(0, 10);
    const lotesDe = new Map();
    for (const l of lotesRes.rows) {
        const k = Number(l.product_id);
        if (!lotesDe.has(k)) lotesDe.set(k, []);
        lotesDe.get(k).push(l);
    }
    for (const { p, cantidad: bruta, caja } of porProducto.values()) {
        const cantidad = r3(bruta);
        if (!esFraccionable(p.unit) && !Number.isInteger(cantidad)) {
            return { success: false, error: `«${p.name}» se vende por unidad: la cantidad va sin decimales.` };
        }
        if (destCompanyId && !String(p.sku ?? '').trim()) {
            return { success: false, error: `«${p.name}» no tiene código (SKU). Ponle uno en su ficha antes de traspasarlo: con él se encuentra en la otra sucursal.` };
        }
        if (!permitirNegativo && cantidad > Number(p.stock) + 0.0005) insuficientes.push(`${p.name} (hay ${r3(p.stock)}, mandas ${cantidad})`);
        // Lotes que salen, del que vence antes al que vence después.
        let falta = cantidad;
        const lotes = [];
        for (const l of (lotesDe.get(Number(p.id)) || []).sort(ordenLotes(hoy))) {
            if (falta <= 0.0005) break;
            const sale = r3(Math.min(Number(l.quantity), falta));
            if (sale <= 0) continue;
            lotes.push({ lotId: Number(l.id), lote: l.batch_number || null, vence: l.expiry_date || null, cantidad: sale, costo: Number(l.cost) || 0, proveedor: l.supplier_name || null });
            falta = r3(falta - sale);
        }
        renglones.push({ p, cantidad, caja, lotes });
    }
    if (insuficientes.length) {
        return {
            success: false,
            error: `No alcanza el stock: ${insuficientes.slice(0, 4).join('; ')}${insuficientes.length > 4 ? ` y ${insuficientes.length - 4} más` : ''}.`,
        };
    }

    const uid = session?.uid ?? null;
    const quien = await nombreUsuario(turso, uid);
    const now = nowIso();
    const totalUnidades = r3(renglones.reduce((s, x) => s + x.cantidad, 0));
    const totalCosto = Math.round(renglones.reduce((s, x) => s + x.cantidad * (Number(x.p.cost) || 0), 0));
    const notasLimpias = String(notas ?? '').trim().slice(0, 500) || null;

    const idTraspaso = '(SELECT id FROM stock_transfers WHERE company_id = ? AND client_key = ?)';
    const stmts = [{
        sql: `INSERT INTO stock_transfers (company_id, number, dest_company_id, dest_name, dest_rut, dest_address, status, notes,
                  items_count, total_units, total_cost, sent_by, sent_by_name, sent_at, client_key, created_at, updated_at)
              VALUES (?, (SELECT COALESCE(MAX(number), 0) + 1 FROM stock_transfers WHERE company_id = ?), ?, ?, ?, ?, 'sent', ?,
                  ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [companyId, companyId, destCompanyId || null, destNombre, destRut, destDireccion, notasLimpias,
            renglones.length, totalUnidades, totalCosto, uid, quien, now, clave, now, now],
    }];
    // Posiciones del batch cuyo rowsAffected tiene que ser 1 (sin el modo
    // «ajuste de inventario», la guarda `stock >= ?` es la que ataja una venta
    // que se adelantó entre la lectura y el envío).
    const guardas = [];
    renglones.forEach(({ p, cantidad, caja, lotes }, seq) => {
        const pid = Number(p.id);
        stmts.push({
            sql: `INSERT INTO stock_transfer_items (transfer_id, company_id, seq, product_id, product_name, sku, unit, quantity, cost,
                      presentation_name, presentation_units, presentation_qty, lots)
                  VALUES (${idTraspaso}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            args: [companyId, clave, companyId, seq, pid, p.name, p.sku ?? null, p.unit || 'Und', cantidad, Number(p.cost) || 0,
                caja?.nombre ?? null, caja?.unidades ?? null, caja?.cantidad ?? null, lotes.length ? JSON.stringify(lotes) : null],
        });
        // El ajuste antes de tocar el stock: lee el de antes.
        stmts.push({
            sql: `INSERT INTO stock_adjustments (company_id, product_id, user_id, user_name, old_stock, new_stock, difference, reason, created_at)
                  SELECT company_id, id, ?, ?, stock, ROUND(stock - ?, 3), ?, 'traspaso_salida', ? FROM products WHERE id = ? AND company_id = ?`,
            args: [uid, quien, cantidad, -cantidad, now, pid, companyId],
        });
        guardas.push({ indice: stmts.length, nombre: p.name });
        stmts.push(permitirNegativo
            ? { sql: 'UPDATE products SET stock = ROUND(stock - ?, 3), updated_at = ? WHERE id = ? AND company_id = ?', args: [cantidad, now, pid, companyId] }
            : { sql: 'UPDATE products SET stock = ROUND(stock - ?, 3), updated_at = ? WHERE id = ? AND company_id = ? AND stock >= ?', args: [cantidad, now, pid, companyId, cantidad] });
        for (const l of lotes) {
            if (permitirNegativo) {
                stmts.push({ sql: 'UPDATE product_lots SET quantity = MAX(0, ROUND(quantity - ?, 3)), updated_at = ? WHERE id = ? AND company_id = ?', args: [l.cantidad, now, l.lotId, companyId] });
            } else {
                guardas.push({ indice: stmts.length, nombre: p.name });
                stmts.push({ sql: 'UPDATE product_lots SET quantity = ROUND(quantity - ?, 3), updated_at = ? WHERE id = ? AND company_id = ? AND quantity >= ?', args: [l.cantidad, now, l.lotId, companyId, l.cantidad] });
            }
        }
    });
    stmts.push({
        sql: `INSERT INTO audit_logs (company_id, user_id, action, entity, details, created_at)
              SELECT company_id, ?, 'TRANSFER_SENT', 'STOCK_TRANSFER',
                     json_object('transferId', id, 'number', number, 'dest', dest_name, 'destCompanyId', dest_company_id,
                                 'items', items_count, 'units', total_units, 'cost', total_cost), ?
              FROM stock_transfers WHERE company_id = ? AND client_key = ?`,
        args: [uid, now, companyId, clave],
    });
    stmts.push({ sql: 'SELECT * FROM stock_transfers WHERE company_id = ? AND client_key = ?', args: [companyId, clave] });

    let tx = null;
    try {
        tx = await turso.transaction('write');
        const res = await tx.batch(stmts);
        const fallo = guardas.find((g) => Number(res[g.indice]?.rowsAffected ?? 0) !== 1);
        if (fallo) {
            await tx.rollback();
            return { success: false, error: `El stock de «${fallo.nombre}» cambió mientras armabas la lista (se vendió o se movió) y ya no alcanza. Revisa la cantidad y vuelve a enviar.` };
        }
        await tx.commit();
        const t = res[res.length - 1].rows[0];
        return {
            success: true,
            transfer: resumen(t),
            changes: renglones.map((x) => ({ productId: Number(x.p.id), qty: x.cantidad })),
        };
    } catch (e) {
        try { if (tx) await tx.rollback(); } catch { /* ya cerrada */ }
        // Dos envíos con la misma clave a la vez: el segundo choca contra el
        // índice único, y ese choque confirma que el primero quedó guardado.
        const ya = await porClave(turso, companyId, clave).catch(() => null);
        if (ya) return { success: true, duplicated: true, transfer: resumen(ya.t), changes: ya.changes };
        console.error('traspaso.enviar:', e);
        return { success: false, error: `No se pudo enviar el traspaso: ${e.message}` };
    }
}

// ── Recibir ─────────────────────────────────────────────────────────────────

/**
 * La sucursal que recibe confirma lo que llegó. `companyId` es la que recibe.
 * lineas = [{ itemId, recibido }]; un renglón que no viene se recibe completo.
 */
async function recibir(turso, companyId, session, { transferId, lineas = [], notas = '' } = {}) {
    if (!(await tienePermiso(turso, session?.uid, companyId, 'traspasos.receive'))) return sinPermiso('recibir traspasos');
    const t = (await turso.execute({
        sql: 'SELECT * FROM stock_transfers WHERE id = ? AND dest_company_id = ? LIMIT 1',
        args: [Number(transferId) || 0, companyId],
    })).rows[0];
    if (!t) return { success: false, error: 'Ese traspaso no es para esta sucursal.' };
    if (t.status === 'received') return { success: false, error: `El traspaso N° ${t.number} ya se recibió.` };
    if (t.status !== 'sent') return { success: false, error: `El traspaso N° ${t.number} fue anulado por la sucursal que lo envió.` };
    const origen = t.company_id;

    const items = (await turso.execute({
        sql: 'SELECT * FROM stock_transfer_items WHERE transfer_id = ? ORDER BY seq',
        args: [t.id],
    })).rows;
    const pedido = new Map((Array.isArray(lineas) ? lineas : []).map((l) => [Number(l?.itemId), l?.recibido]));
    const renglones = [];
    for (const it of items) {
        const enviado = Number(it.quantity);
        const crudo = pedido.has(Number(it.id)) ? pedido.get(Number(it.id)) : enviado;
        const recibido = r3(crudo);
        if (!Number.isFinite(recibido) || recibido < 0) return { success: false, error: `La cantidad recibida de «${it.product_name}» no es válida.` };
        if (recibido > enviado + 0.0005) return { success: false, error: `De «${it.product_name}» se enviaron ${enviado}: no se puede recibir más.` };
        if (!esFraccionable(it.unit) && !Number.isInteger(recibido)) return { success: false, error: `«${it.product_name}» va por unidad: la cantidad recibida va sin decimales.` };
        renglones.push({ it, enviado, recibido });
    }

    // Productos de esta sucursal con esos SKU, y los del origen para copiar la ficha.
    const skus = [...new Set(items.map((i) => String(i.sku ?? '')).filter(Boolean))];
    const idsOrigen = items.map((i) => Number(i.product_id));
    const [aca, alla] = await turso.batch([
        skus.length
            ? { sql: `SELECT id, sku, unit, name FROM products WHERE company_id = ? AND sku IN (${marcas(skus.length)})`, args: [companyId, ...skus] }
            : { sql: 'SELECT 1 WHERE 0', args: [] },
        { sql: `SELECT id, unit FROM products WHERE company_id = ? AND id IN (${marcas(idsOrigen.length)})`, args: [origen, ...idsOrigen] },
    ], 'read');
    const enDestino = new Map(aca.rows.map((p) => [String(p.sku), p]));
    const enOrigen = new Map(alla.rows.map((p) => [Number(p.id), p]));
    for (const { it } of renglones) {
        const d = enDestino.get(String(it.sku ?? ''));
        if (!it.sku) return { success: false, error: `«${it.product_name}» viene sin código (SKU) y no se puede ubicar acá.` };
        if (d && esFraccionable(d.unit) !== esFraccionable(it.unit)) {
            return { success: false, error: `«${it.product_name}» se maneja por ${it.unit} en la sucursal que envía y por ${d.unit} acá («${d.name}»). Corrige la unidad en una de las dos fichas y vuelve a recibir.` };
        }
        if (!d && !enOrigen.has(Number(it.product_id))) {
            return { success: false, error: `«${it.product_name}» no existe en esta sucursal y ya no está en la que lo envió, así que no hay ficha que copiar. Créalo con el código ${it.sku} y vuelve a recibir.` };
        }
    }

    const uid = session?.uid ?? null;
    const quien = await nombreUsuario(turso, uid);
    const now = nowIso();
    const hayDiferencias = renglones.some((x) => Math.abs(x.recibido - x.enviado) > 0.0005);
    const idAca = '(SELECT id FROM products WHERE company_id = ? AND sku = ?)';

    const stmts = [{
        // Primero: si otro ya lo recibió (o lo anularon) en el medio, esta
        // sentencia no toca nada y se deshace todo.
        sql: `UPDATE stock_transfers SET status = 'received', received_by = ?, received_by_name = ?, received_at = ?,
                  receive_notes = ?, has_differences = ?, updated_at = ?
              WHERE id = ? AND dest_company_id = ? AND status = 'sent'`,
        args: [uid, quien, now, String(notas ?? '').trim().slice(0, 500) || null, hayDiferencias ? 1 : 0, now, t.id, companyId],
    }];
    const creados = [];
    for (const { it } of renglones) {
        if (enDestino.has(String(it.sku))) continue;
        creados.push(it);
        // La categoría, si acá no existe, se crea con el mismo nombre y color.
        stmts.push({
            sql: `INSERT INTO categories (name, color, status, show_in_pos, show_in_preorders, company_id, updated_at)
                  SELECT c.name, c.color, 'active', COALESCE(c.show_in_pos, 1), COALESCE(c.show_in_preorders, 1), ?, ?
                  FROM categories c JOIN products o ON o.category = c.name AND o.company_id = c.company_id
                  WHERE o.id = ? AND o.company_id = ?
                    AND NOT EXISTS (SELECT 1 FROM categories d WHERE d.company_id = ? AND d.name = c.name)
                  LIMIT 1`,
            args: [companyId, now, Number(it.product_id), origen, companyId],
        });
        // La ficha, copiada del origen. Sin oferta (las reglas son de cada
        // sucursal) y con stock 0: lo que llega se suma abajo, como en el resto.
        stmts.push({
            sql: `INSERT INTO products (name, price, stock, category, sku, image, cost, tax_rate, unit, supplier,
                      is_offer, offer_price, price_ranges, company_id, sale_mode, allow_item_notes,
                      preorder_unit, preorder_billing_unit, preorder_price_per_kg, preorder_gram_per_unit,
                      preorder_use_base_price, units_per_box, created_at, updated_at, extra_taxes, category_id, is_active, pending_adjustment)
                  SELECT o.name, o.price, 0, o.category, o.sku, o.image, o.cost, o.tax_rate, o.unit, o.supplier,
                      0, 0, COALESCE(o.price_ranges, '[]'), ?, o.sale_mode, o.allow_item_notes,
                      o.preorder_unit, o.preorder_billing_unit, o.preorder_price_per_kg, o.preorder_gram_per_unit,
                      o.preorder_use_base_price, o.units_per_box, ?, ?, o.extra_taxes,
                      (SELECT id FROM categories WHERE company_id = ? AND name = o.category LIMIT 1), 1, 0
                  FROM products o
                  WHERE o.id = ? AND o.company_id = ?
                    AND NOT EXISTS (SELECT 1 FROM products d WHERE d.company_id = ? AND d.sku = o.sku)`,
            args: [companyId, now, now, companyId, Number(it.product_id), origen, companyId],
        });
    }
    const nuevos = new Set(creados.map((x) => String(x.sku)));
    for (const { it, recibido } of renglones) {
        const sku = String(it.sku);
        if (recibido > 0) {
            stmts.push({
                sql: `INSERT INTO stock_adjustments (company_id, product_id, user_id, user_name, old_stock, new_stock, difference, reason, created_at)
                      SELECT company_id, id, ?, ?, stock, ROUND(stock + ?, 3), ?, 'traspaso_entrada', ? FROM products WHERE company_id = ? AND sku = ?`,
                args: [uid, quien, recibido, recibido, now, companyId, sku],
            });
            // El costo de acá no se toca, salvo que esté en 0: ahí toma el del origen.
            stmts.push({
                sql: `UPDATE products SET stock = ROUND(stock + ?, 3), cost = CASE WHEN COALESCE(cost, 0) = 0 THEN ? ELSE cost END, updated_at = ?
                      WHERE company_id = ? AND sku = ?`,
                args: [recibido, Number(it.cost) || 0, now, companyId, sku],
            });
            // Los lotes llegan con su vencimiento, del que vence antes al que vence
            // después, hasta completar lo recibido. Lo que llegó sin lote queda
            // como stock suelto, igual que en el origen.
            let resta = recibido;
            let lotes = [];
            try { lotes = JSON.parse(it.lots || '[]'); } catch { lotes = []; }
            for (const l of lotes) {
                if (resta <= 0.0005) break;
                const q = r3(Math.min(Number(l.cantidad) || 0, resta));
                if (q <= 0) continue;
                stmts.push({
                    sql: `INSERT INTO product_lots (product_id, batch_number, expiry_date, quantity, cost, supplier_name, created_at, status, company_id, initial_quantity, updated_at)
                          SELECT id, ?, ?, ?, ?, ?, ?, 'active', company_id, ?, ? FROM products WHERE company_id = ? AND sku = ?`,
                    args: [l.lote ?? null, l.vence ?? null, q, Number(l.costo) || 0, l.proveedor ?? null, now, q, now, companyId, sku],
                });
                resta = r3(resta - q);
            }
        }
        stmts.push({
            sql: `UPDATE stock_transfer_items SET received_qty = ?, dest_product_id = ${idAca}, created_in_dest = ? WHERE id = ? AND transfer_id = ?`,
            args: [recibido, companyId, sku, nuevos.has(sku) ? 1 : 0, Number(it.id), t.id],
        });
    }
    stmts.push({
        sql: `INSERT INTO audit_logs (company_id, user_id, action, entity, details, created_at) VALUES (?, ?, 'TRANSFER_RECEIVED', 'STOCK_TRANSFER', ?, ?)`,
        args: [companyId, uid, JSON.stringify({ transferId: Number(t.id), number: Number(t.number), from: origen, differences: hayDiferencias, created: creados.length }), now],
    });
    stmts.push({
        sql: `SELECT id, sku FROM products WHERE company_id = ? AND sku IN (${marcas(skus.length)})`,
        args: [companyId, ...skus],
    });

    let tx = null;
    try {
        tx = await turso.transaction('write');
        const res = await tx.batch(stmts);
        if (Number(res[0]?.rowsAffected ?? 0) !== 1) {
            await tx.rollback();
            return { success: false, error: `El traspaso N° ${t.number} ya se recibió o lo anularon recién.` };
        }
        await tx.commit();
        const idPorSku = new Map(res[res.length - 1].rows.map((p) => [String(p.sku), Number(p.id)]));
        return {
            success: true,
            number: Number(t.number),
            creados: creados.length,
            conDiferencias: hayDiferencias,
            changes: renglones.filter((x) => x.recibido > 0).map((x) => ({ productId: idPorSku.get(String(x.it.sku)), qty: x.recibido, sku: x.it.sku })),
        };
    } catch (e) {
        try { if (tx) await tx.rollback(); } catch { /* ya cerrada */ }
        console.error('traspaso.recibir:', e);
        return { success: false, error: `No se pudo recibir el traspaso: ${e.message}` };
    }
}

// ── Anular ──────────────────────────────────────────────────────────────────

/** Solo lo que sigue en tránsito: el stock y los lotes vuelven a la sucursal que envió. */
async function anular(turso, companyId, session, { transferId, motivo = '' } = {}) {
    if (!(await tienePermiso(turso, session?.uid, companyId, 'traspasos.cancel'))) return sinPermiso('anular traspasos');
    const t = (await turso.execute({
        sql: 'SELECT * FROM stock_transfers WHERE id = ? AND company_id = ? LIMIT 1',
        args: [Number(transferId) || 0, companyId],
    })).rows[0];
    if (!t) return { success: false, error: 'Ese traspaso no es de esta sucursal.' };
    if (t.status === 'received') return { success: false, error: `El traspaso N° ${t.number} ya se recibió: para devolver la mercadería haz un traspaso de vuelta.` };
    if (t.status === 'cancelled') return { success: false, error: `El traspaso N° ${t.number} ya estaba anulado.` };
    const items = (await turso.execute({ sql: 'SELECT * FROM stock_transfer_items WHERE transfer_id = ? ORDER BY seq', args: [t.id] })).rows;

    const uid = session?.uid ?? null;
    const quien = await nombreUsuario(turso, uid);
    const now = nowIso();
    const stmts = [{
        sql: `UPDATE stock_transfers SET status = 'cancelled', cancelled_by = ?, cancelled_by_name = ?, cancelled_at = ?, cancel_reason = ?, updated_at = ?
              WHERE id = ? AND company_id = ? AND status = 'sent'`,
        args: [uid, quien, now, String(motivo ?? '').trim().slice(0, 300) || null, now, t.id, companyId],
    }];
    for (const it of items) {
        const pid = Number(it.product_id);
        const q = Number(it.quantity);
        stmts.push({
            sql: `INSERT INTO stock_adjustments (company_id, product_id, user_id, user_name, old_stock, new_stock, difference, reason, created_at)
                  SELECT company_id, id, ?, ?, stock, ROUND(stock + ?, 3), ?, 'traspaso_anulado', ? FROM products WHERE id = ? AND company_id = ?`,
            args: [uid, quien, q, q, now, pid, companyId],
        });
        stmts.push({ sql: 'UPDATE products SET stock = ROUND(stock + ?, 3), updated_at = ? WHERE id = ? AND company_id = ?', args: [q, now, pid, companyId] });
        let lotes = [];
        try { lotes = JSON.parse(it.lots || '[]'); } catch { lotes = []; }
        for (const l of lotes) {
            stmts.push({ sql: 'UPDATE product_lots SET quantity = ROUND(quantity + ?, 3), updated_at = ? WHERE id = ? AND company_id = ?', args: [Number(l.cantidad) || 0, now, Number(l.lotId), companyId] });
        }
    }
    stmts.push({
        sql: `INSERT INTO audit_logs (company_id, user_id, action, entity, details, created_at) VALUES (?, ?, 'TRANSFER_CANCELLED', 'STOCK_TRANSFER', ?, ?)`,
        args: [companyId, uid, JSON.stringify({ transferId: Number(t.id), number: Number(t.number), reason: motivo || null }), now],
    });

    let tx = null;
    try {
        tx = await turso.transaction('write');
        const res = await tx.batch(stmts);
        if (Number(res[0]?.rowsAffected ?? 0) !== 1) {
            await tx.rollback();
            return { success: false, error: `El traspaso N° ${t.number} se recibió o se anuló recién.` };
        }
        await tx.commit();
        return { success: true, number: Number(t.number), changes: items.map((i) => ({ productId: Number(i.product_id), qty: Number(i.quantity) })) };
    } catch (e) {
        try { if (tx) await tx.rollback(); } catch { /* ya cerrada */ }
        console.error('traspaso.anular:', e);
        return { success: false, error: `No se pudo anular el traspaso: ${e.message}` };
    }
}

// ── Listas y detalle ────────────────────────────────────────────────────────

const COLS_LISTA = `t.id, t.number, t.company_id, t.dest_company_id, t.dest_name, t.dest_rut, t.status, t.items_count, t.total_units,
    t.total_cost, t.sent_by_name, t.sent_at, t.received_by_name, t.received_at, t.has_differences, t.cancelled_at, t.notes,
    (SELECT COALESCE(NULLIF(TRIM(fantasy_name), ''), name) FROM companies WHERE id = t.company_id) AS origen_nombre`;

/**
 * bandeja: 'enviados' (los que salieron de acá), 'por_recibir' (vienen en
 * camino) o 'recibidos' (los que llegaron acá).
 */
async function listar(turso, companyId, session, { bandeja = 'enviados', limite = 50, antesDeId = null } = {}) {
    const puedeVer = await tienePermiso(turso, session?.uid, companyId, 'traspasos.view');
    const puedeRecibir = bandeja !== 'enviados' && await tienePermiso(turso, session?.uid, companyId, 'traspasos.receive');
    if (!puedeVer && !puedeRecibir) return sinPermiso('ver traspasos');
    const where = {
        enviados: 't.company_id = ?',
        por_recibir: "t.dest_company_id = ? AND t.status = 'sent'",
        recibidos: "t.dest_company_id = ? AND t.status = 'received'",
    }[bandeja];
    if (!where) return { success: false, error: 'Bandeja no válida.' };
    const lim = Math.min(Math.max(parseInt(limite, 10) || 50, 1), 200);
    const args = [companyId];
    let extra = '';
    if (Number(antesDeId) > 0) { extra = ' AND t.id < ?'; args.push(Number(antesDeId)); }
    const r = await turso.execute({
        sql: `SELECT ${COLS_LISTA} FROM stock_transfers t WHERE ${where}${extra} ORDER BY t.id DESC LIMIT ?`,
        args: [...args, lim],
    });
    return { success: true, traspasos: r.rows };
}

/** Cuántos vienen en camino a esta sucursal (el número del menú). */
async function porRecibir(turso, companyId, session) {
    if (!(await tienePermiso(turso, session?.uid, companyId, 'traspasos.receive'))) return { success: true, cantidad: 0 };
    const r = await turso.execute({
        sql: "SELECT COUNT(*) AS n FROM stock_transfers WHERE dest_company_id = ? AND status = 'sent'",
        args: [companyId],
    });
    return { success: true, cantidad: Number(r.rows[0]?.n || 0) };
}

/** Un traspaso con sus renglones. Lo ven la sucursal que envió y la que recibe. */
async function detalle(turso, companyId, session, { transferId } = {}) {
    const [ver, recibe] = await Promise.all([
        tienePermiso(turso, session?.uid, companyId, 'traspasos.view'),
        tienePermiso(turso, session?.uid, companyId, 'traspasos.receive'),
    ]);
    if (!ver && !recibe) return sinPermiso('ver traspasos');
    const t = (await turso.execute({
        sql: `SELECT t.*, (SELECT COALESCE(NULLIF(TRIM(fantasy_name), ''), name) FROM companies WHERE id = t.company_id) AS origen_nombre
              FROM stock_transfers t WHERE t.id = ? AND (t.company_id = ? OR t.dest_company_id = ?) LIMIT 1`,
        args: [Number(transferId) || 0, companyId, companyId],
    })).rows[0];
    if (!t) return { success: false, error: 'No se encontró ese traspaso.' };
    const items = (await turso.execute({
        sql: `SELECT id, seq, product_id, product_name, sku, unit, quantity, cost, presentation_name, presentation_units,
                     presentation_qty, lots, dest_product_id, received_qty, created_in_dest
              FROM stock_transfer_items WHERE transfer_id = ? ORDER BY seq`,
        args: [t.id],
    })).rows;
    // Datos de las dos empresas para el encabezado de la guía.
    const ficha = async (id) => {
        if (!id) return null;
        const c = (await turso.execute({
            sql: `SELECT name, fantasy_name, legal_name, tax_id_legal, receipt_tax_id, full_address, receipt_address, city
                  FROM companies WHERE id = ? LIMIT 1`,
            args: [id],
        })).rows[0];
        if (!c) return null;
        return {
            nombre: nombreEmpresa(c),
            razonSocial: c.legal_name || null,
            rut: c.tax_id_legal || c.receipt_tax_id || null,
            direccion: [c.full_address || c.receipt_address, c.city].filter(Boolean).join(', ') || null,
        };
    };
    const [empresaOrigen, empresaDestino] = await Promise.all([ficha(t.company_id), ficha(t.dest_company_id)]);

    // En la sucursal que recibe: cuáles ya existen acá (por SKU) y cuáles se van a crear.
    let existentes = null;
    if (t.dest_company_id === companyId && t.status === 'sent') {
        const skus = [...new Set(items.map((i) => String(i.sku ?? '')).filter(Boolean))];
        existentes = skus.length
            ? (await turso.execute({ sql: `SELECT sku, name, stock, unit FROM products WHERE company_id = ? AND sku IN (${marcas(skus.length)})`, args: [companyId, ...skus] })).rows
            : [];
    }
    return { success: true, traspaso: t, items, existentes, soyOrigen: t.company_id === companyId, empresaOrigen, empresaDestino };
}

export const transferActions = {
    inicio, buscar, stockDestino, enviar, recibir, anular, listar, porRecibir, detalle,
};
