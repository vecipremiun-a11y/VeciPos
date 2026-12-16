// Cajas de compra (migración 0048): en qué bulto le llega cada producto al
// negocio. Coca Cola 1Lt viene en caja de 10; Sprite 1.5Lt, en display de 6.
//
// Kevin (13-dic-2026): el pedido al proveedor sale en unidades y al proveedor se
// le pide en cajas. Esto guarda la caja de cada producto; los pedidos en cajas
// (Fase 2) se apoyan en lo que quede guardado acá.
//
//   products.units_per_box       unidades por empaque. Ya existía: lo llenaban
//                                el lector de facturas por foto y la primera
//                                unidad de medida que se crea.
//   products.purchase_pack       'Caja', 'Display', 'Pack'… (NULL = Caja).
//   products.purchase_min_packs  pedido mínimo, en empaques (0 = sin mínimo).
//
// Las sugerencias salen de purchase_items (las compras de verdad) y nunca se
// guardan solas: ver src/lib/cajasCompra.js.
//
// Funciona sin la migración: sin las dos columnas nuevas se lee y se guarda solo
// units_per_box, y la pantalla esconde el empaque y el mínimo.

import { tienePermiso } from './aiGuards.js';
import { deducirCaja, EMPAQUES } from '../../src/lib/cajasCompra.js';
import { esFraccionable } from '../../src/lib/unidades.js';

const sinColumna = (e) => /no such column|has no column/i.test(String(e?.message || e));

/** Un empaque de la lista, o null (se muestra como Caja). */
const limpiarEmpaque = (v) => (EMPAQUES.includes(v) ? v : null);
/** Unidades por empaque: entero de 2 a 10.000; lo demás es "sin caja" (0). */
const limpiarUnidades = (v) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) && n >= 2 && n <= 10000 ? n : 0;
};
const limpiarMinimo = (v) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) && n >= 0 && n <= 10000 ? n : 0;
};

/** Cantidades compradas por producto, de la compra más nueva a la más vieja. */
function agruparCantidades(filas) {
    const por = new Map();
    for (const f of filas) {
        const id = Number(f.product_id);
        if (!por.has(id)) por.set(id, []);
        por.get(id).push(Number(f.quantity));
    }
    return por;
}

/** La ficha del producto: lo guardado y lo que dicen sus compras. */
async function ficha(turso, companyId, session, { productId }) {
    const id = Number(productId);
    if (!Number.isFinite(id)) return { success: false, error: 'Falta el producto' };

    let fila;
    let disponible = true;
    try {
        fila = (await turso.execute({
            sql: 'SELECT unit, units_per_box, purchase_pack, purchase_min_packs FROM products WHERE id = ? AND company_id = ?',
            args: [id, companyId],
        })).rows[0];
    } catch (e) {
        if (!sinColumna(e)) throw e;
        disponible = false;
        fila = (await turso.execute({
            sql: 'SELECT unit, units_per_box FROM products WHERE id = ? AND company_id = ?',
            args: [id, companyId],
        })).rows[0];
    }
    if (!fila) return { success: false, error: 'Producto no encontrado' };

    // idx_purchase_items_company_product_date: solo las últimas compras de este producto.
    const compras = await turso.execute({
        sql: `SELECT quantity FROM purchase_items
              WHERE company_id = ? AND product_id = ?
              ORDER BY purchase_date DESC, id DESC LIMIT 20`,
        args: [companyId, id],
    });
    return {
        success: true,
        disponible,
        compra: {
            unidades: Number(fila.units_per_box) || 0,
            empaque: fila.purchase_pack || null,
            minimo: Number(fila.purchase_min_packs) || 0,
        },
        sugerida: esFraccionable(fila.unit) ? null : deducirCaja(compras.rows.map((r) => Number(r.quantity))),
    };
}

/**
 * Los productos de un proveedor con la caja guardada y la que sugieren sus
 * compras. Medido contra la base real (14-dic-2026), Coca Cola: 161 productos
 * en ~150 ms y sus 1.927 renglones de compra en ~200 ms.
 */
async function sugeridas(turso, companyId, session, { supplierName }) {
    const proveedor = String(supplierName || '').trim();
    if (!proveedor) return { success: false, error: 'Elige un proveedor' };

    // idx_products_company_supplier_stock. Sin la foto: pesa ~94 KB por producto.
    let productos;
    let disponible = true;
    try {
        productos = (await turso.execute({
            sql: `SELECT id, name, sku, unit, stock, units_per_box, purchase_pack
                  FROM products WHERE company_id = ? AND supplier = ?`,
            args: [companyId, proveedor],
        })).rows;
    } catch (e) {
        if (!sinColumna(e)) throw e;
        disponible = false;
        productos = (await turso.execute({
            sql: `SELECT id, name, sku, unit, stock, units_per_box
                  FROM products WHERE company_id = ? AND supplier = ?`,
            args: [companyId, proveedor],
        })).rows;
    }

    // Lo comprado de esos productos (a cualquier proveedor: la caja es del producto).
    const compras = await turso.execute({
        sql: `SELECT product_id, quantity FROM purchase_items
              WHERE company_id = ? AND product_id IN (
                  SELECT id FROM products WHERE company_id = ? AND supplier = ?)
              ORDER BY product_id, purchase_date DESC, id DESC`,
        args: [companyId, companyId, proveedor],
    });
    const cantidades = agruparCantidades(compras.rows);

    const filas = productos.map((p) => {
        const historial = cantidades.get(Number(p.id)) || [];
        return {
            id: Number(p.id),
            name: p.name,
            sku: p.sku,
            unit: p.unit || 'Und',
            stock: Number(p.stock) || 0,
            unidades: Number(p.units_per_box) || 0,
            empaque: p.purchase_pack || null,
            compras: historial.length,
            sugerida: esFraccionable(p.unit) ? null : deducirCaja(historial),
        };
    }).sort((a, b) => String(a.name).localeCompare(String(b.name), 'es', { sensitivity: 'base' }));

    return { success: true, disponible, productos: filas };
}

/**
 * Guarda la caja de varios productos de una vez (la pantalla «Cajas de compra»).
 * items: [{ id, unidades, empaque }]. unidades 0 = el producto no tiene caja.
 */
async function guardar(turso, companyId, session, { items }) {
    if (!(await tienePermiso(turso, session?.uid, companyId, 'products.edit'))) {
        return { success: false, error: 'No tienes permiso para editar productos.' };
    }
    const lista = (Array.isArray(items) ? items : [])
        .map((i) => ({ id: Number(i?.id), unidades: limpiarUnidades(i?.unidades), empaque: limpiarEmpaque(i?.empaque) }))
        .filter((i) => Number.isFinite(i.id))
        .slice(0, 2000);
    if (!lista.length) return { success: false, error: 'No hay cajas para guardar.' };

    // updated_at: las otras cajas bajan la caja nueva en su próxima sincronización.
    const ahora = new Date().toISOString();
    const armar = (conEmpaque) => lista.map((i) => (conEmpaque
        ? {
            sql: `UPDATE products SET units_per_box = ?, purchase_pack = ?, updated_at = ?
                  WHERE id = ? AND company_id = ?`,
            args: [i.unidades, i.unidades ? i.empaque : null, ahora, i.id, companyId],
        }
        : {
            sql: 'UPDATE products SET units_per_box = ?, updated_at = ? WHERE id = ? AND company_id = ?',
            args: [i.unidades, ahora, i.id, companyId],
        }));

    let resultado;
    try {
        resultado = await turso.batch(armar(true), 'write');
    } catch (e) {
        if (!sinColumna(e)) throw e;
        resultado = await turso.batch(armar(false), 'write');
    }
    const guardados = resultado.reduce((n, r) => n + (Number(r.rowsAffected) || 0), 0);

    await turso.execute({
        sql: 'INSERT INTO audit_logs (company_id, user_id, action, entity, details, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        args: [companyId, session?.uid ?? null, 'UPDATE', 'PRODUCT', JSON.stringify({
            cajas: lista.slice(0, 50).map((i) => [i.id, i.unidades, i.empaque]),
            productos: lista.length,
        }), ahora],
    });
    return { success: true, guardados };
}

/**
 * Empaque y pedido mínimo desde la ficha del producto (al crearlo o editarlo).
 * Las unidades viajan con el resto de la ficha (units_per_box). Sin la
 * migración 0048 no hace nada: el producto se guarda igual.
 */
export async function guardarCompraFicha(turso, companyId, productId, datos) {
    const sets = [];
    const args = [];
    if (datos?.purchase_pack !== undefined) { sets.push('purchase_pack = ?'); args.push(limpiarEmpaque(datos.purchase_pack)); }
    if (datos?.purchase_min_packs !== undefined) { sets.push('purchase_min_packs = ?'); args.push(limpiarMinimo(datos.purchase_min_packs)); }
    if (!sets.length || !productId) return;
    try {
        await turso.execute({
            sql: `UPDATE products SET ${sets.join(', ')} WHERE id = ? AND company_id = ?`,
            args: [...args, productId, companyId],
        });
    } catch (e) {
        if (!sinColumna(e)) throw e;
    }
}

export const cajasCompraActions = { ficha, sugeridas, guardar };
