// Compras y proveedores server-side (Fase 1 · Paso 14).
// Lógica portada tal cual de useStore: compra = INSERT + stock/lotes + audit
// + espejo purchase_items (mismo módulo compartido) + resumen por proveedor.

import { mirrorPurchaseItems } from '../../src/lib/itemNormalization.js';
import { presentationActions } from './presentationActions.js';
import { guardarReglasOferta, estabaEnOferta } from './offerActions.js';
import { syncPresentationsToStoreSinEsperar } from '../integration/client.js';
import { prepararSalida, revisarSaldo, consultasDeSalida, borrarSalidasLigadas, nuevoGrupoSalida } from './saleDeFondos.js';
import { identificarProveedor, recordarAlias, rutsDe, proveedoresConRut, revisarRutsProveedor } from './proveedorFactura.js';
import { tienePermiso } from './aiGuards.js';
import { resolverModelo, bultoSegunModelo } from './modelosFactura.js';
import { costoDelRenglon, unidadesDelEmpaque, corregirCantidades } from '../../src/lib/cuadreFactura.js';
import { costosConAprendizaje, dudasPorRenglon } from '../../src/lib/costoFactura.js';
import { reconstruirFactura, cargosDelPie } from '../../src/lib/columnasFactura.js';
import { porMarcaYTamano, palabrasClave, tamanosDeFactura, tamanoDeCatalogo } from './marcaTamano.js';
import { tasaExtra } from '../../src/lib/impuestosProducto.js';

const nowIso = () => new Date().toISOString();
const textoFactura = (numero, proveedor, que = 'Pago factura') => `${que} #${String(numero || '').trim() || 'S/N'}${proveedor ? ` · ${proveedor}` : ''}`;

async function auditLog(turso, companyId, session, action, entity, details) {
    await turso.execute({
        sql: 'INSERT INTO audit_logs (company_id, user_id, action, entity, details, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        args: [companyId, session?.uid ?? null, action, entity, JSON.stringify(details), nowIso()],
    });
}

// ── Proveedores ──────────────────────────────────────────────────

// El RUT (migración 0049) es lo que permite saber de quién es una factura. Se
// guarda solo si vino en el pedido y la base ya tiene la columna; si no, el
// proveedor se guarda igual que antes.
async function supplierCreate(turso, companyId, session, { supplier }) {
    if (!supplier?.name) return { success: false, error: 'Falta el nombre del proveedor' };
    const rut = await revisarRutsProveedor(turso, companyId, supplier.rut);
    if (rut.error) return { success: false, error: rut.error };
    const conRut = !rut.omitir;
    const result = await turso.execute({
        sql: `INSERT INTO suppliers (name, phone, email, seller_name, order_days, delivery_days, status, company_id, created_at${conRut ? ', rut' : ''})
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?${conRut ? ', ?' : ''}) RETURNING *`,
        args: [supplier.name, supplier.phone || '', supplier.email || '', supplier.seller_name || '',
            supplier.order_days || '', supplier.delivery_days || '', supplier.status || 'active',
            companyId, nowIso(), ...(conRut ? [rut.valor] : [])],
    });
    await auditLog(turso, companyId, session, 'CREATE', 'SUPPLIER', { name: supplier.name });
    return { success: true, supplier: result.rows[0] };
}

async function supplierUpdate(turso, companyId, session, { id, supplier }) {
    if (!id || !supplier) return { success: false, error: 'Faltan datos' };

    const prev = await turso.execute({
        sql: 'SELECT name FROM suppliers WHERE id = ? AND company_id = ?',
        args: [id, companyId],
    });
    if (prev.rows.length === 0) return { success: false, error: 'Supplier not found' };
    const oldName = prev.rows[0].name;
    const nameChanged = oldName !== supplier.name;

    const rut = await revisarRutsProveedor(turso, companyId, supplier.rut, id);
    if (rut.error) return { success: false, error: rut.error };
    const conRut = !rut.omitir;

    const queries = [{
        sql: `UPDATE suppliers SET name = ?, phone = ?, email = ?, seller_name = ?, order_days = ?, delivery_days = ?, status = ?${conRut ? ', rut = ?' : ''} WHERE id = ? AND company_id = ?`,
        args: [supplier.name, supplier.phone || '', supplier.email || '', supplier.seller_name || '',
            supplier.order_days || '', supplier.delivery_days || '', supplier.status || 'active',
            ...(conRut ? [rut.valor] : []), id, companyId],
    }];
    if (nameChanged) {
        queries.push({
            sql: 'UPDATE products SET supplier = ? WHERE supplier = ? AND company_id = ?',
            args: [supplier.name, oldName, companyId],
        });
    }
    queries.push({
        sql: 'INSERT INTO audit_logs (company_id, user_id, action, entity, details, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        args: [companyId, session?.uid ?? null, 'UPDATE', 'SUPPLIER', JSON.stringify({ id, name: supplier.name }), nowIso()],
    });
    await turso.batch(queries);
    return { success: true, nameChanged, oldName };
}

async function supplierDelete(turso, companyId, session, { id }) {
    if (!id) return { success: false, error: 'Falta id' };
    await turso.execute({
        sql: 'DELETE FROM suppliers WHERE id = ? AND company_id = ?',
        args: [id, companyId],
    });
    await auditLog(turso, companyId, session, 'DELETE', 'SUPPLIER', { id });
    return { success: true };
}

/**
 * «Esta factura es de Coca Cola»: guarda el RUT leído en el proveedor y, si se
 * manda el pedido recién creado desde la foto, lo vincula a él.
 *
 * El RUT se SUMA a los que ya tenga: un proveedor puede facturar con dos razones
 * sociales, y la segunda aparece justo así, en una factura que no se reconoció.
 * Desde ahí, las facturas con ese RUT se reconocen solas.
 */
async function supplierRutAgregar(turso, companyId, session, { supplierId, rut, pedidoId = null }) {
    if (!(await tienePermiso(turso, session?.uid, companyId, 'suppliers.edit'))) {
        return { success: false, error: 'Tu usuario no puede editar proveedores. Pídeselo al dueño.' };
    }
    const { validos } = rutsDe(rut);
    if (validos.length !== 1) return { success: false, error: 'El RUT no es válido' };
    const nuevo = validos[0];

    const { conRut, proveedores } = await proveedoresConRut(turso, companyId);
    if (!conRut) return { success: false, error: 'Falta actualizar la base para guardar el RUT del proveedor (migración 0049).' };
    const prov = proveedores.find((p) => p.id === Number(supplierId));
    if (!prov) return { success: false, error: 'Ese proveedor no es de esta empresa' };

    const revision = await revisarRutsProveedor(turso, companyId, [...prov.ruts, nuevo].join(','), prov.id);
    if (revision.error) return { success: false, error: revision.error };

    const queries = [{
        sql: 'UPDATE suppliers SET rut = ? WHERE id = ? AND company_id = ?',
        args: [revision.valor, prov.id, companyId],
    }];
    // Solo un pedido que sigue pendiente: uno ya recibido es historia.
    if (pedidoId) {
        queries.push({
            sql: `UPDATE supplier_orders SET supplier_id = ?, supplier_name = ?
                  WHERE id = ? AND company_id = ? AND status = 'pending'`,
            args: [prov.id, prov.name, pedidoId, companyId],
        });
    }
    queries.push({
        sql: 'INSERT INTO audit_logs (company_id, user_id, action, entity, details, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        args: [companyId, session?.uid ?? null, 'UPDATE', 'SUPPLIER',
            JSON.stringify({ id: prov.id, rutAgregado: nuevo, pedidoId: pedidoId || null }), nowIso()],
    });
    const r = await turso.batch(queries, 'write');
    return {
        success: true,
        supplier: { id: prov.id, name: prov.name, rut: revision.valor },
        pedidoVinculado: pedidoId ? Number(r[1]?.rowsAffected || 0) > 0 : false,
    };
}

// ── Órdenes a proveedor ──────────────────────────────────────────

async function supplierOrdersFetch(turso, companyId, session, { filters = {} }) {
    let sql = 'SELECT * FROM supplier_orders WHERE company_id = ?';
    const args = [companyId];
    if (filters.supplier_id) { sql += ' AND supplier_id = ?'; args.push(filters.supplier_id); }
    if (filters.status) { sql += ' AND status = ?'; args.push(filters.status); }
    sql += ' ORDER BY created_at DESC';
    const result = await turso.execute({ sql, args });
    return { success: true, rows: result.rows };
}

async function supplierOrderCreate(turso, companyId, session, { orderData }) {
    const result = await turso.execute({
        sql: `INSERT INTO supplier_orders (
                company_id, user_id, supplier_id, supplier_name, seller_name,
                total_amount, items, status, created_at, expected_delivery_date
              ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?) RETURNING *`,
        args: [companyId, session?.uid ?? null, orderData.supplier_id, orderData.supplier_name,
            orderData.seller_name || null, orderData.total_amount, JSON.stringify(orderData.items),
            nowIso(), orderData.expected_delivery_date || null],
    });
    return { success: true, order: result.rows[0] };
}

// Cambia el estado de un pedido a proveedor. Lo usa "Pasar a Compra": una vez
// guardada la compra, el pedido queda 'received' y deja de figurar como
// pendiente —si no, seguía apareciendo por cobrar y se corría el riesgo de
// cargarlo dos veces—.
async function supplierOrderSetStatus(turso, companyId, session, { id, status }) {
    if (!id || !status) return { success: false, error: 'Faltan datos' };
    if (!['pending', 'received', 'cancelled'].includes(status)) {
        return { success: false, error: 'Estado inválido' };
    }
    const r = await turso.execute({
        sql: 'UPDATE supplier_orders SET status = ? WHERE id = ? AND company_id = ?',
        args: [status, id, companyId],
    });
    if (!r.rowsAffected) return { success: false, error: 'Pedido no encontrado' };
    return { success: true };
}

// Agrega productos a un pedido YA creado (se olvidó alguno al armarlo).
//
// La fusión se hace acá y no en el navegador: los items viven en una columna
// JSON, así que leer-modificar-escribir desde el cliente pisaría lo que otro
// haya agregado mientras tanto. El total se recalcula del lado del servidor por
// lo mismo.
/**
 * "Este renglón no era 1 caja, eran 12 paquetes": convierte una línea del pedido.
 *
 * La plata del renglón NO cambia —se reparte—: la cantidad se multiplica y el
 * costo se divide por la misma cantidad de unidades. Lo confirma la persona
 * desde el resumen de la factura cuando el sistema no pudo estar seguro solo
 * (ver detectarBulto), y queda guardado en la ficha del producto para que la
 * próxima factura del mismo proveedor entre sola.
 */
async function supplierOrderSetItemPack(turso, companyId, session, { id, productId, unidades }) {
    const porCaja = Math.round(Number(unidades) || 0);
    if (!id || !productId || porCaja < 2) return { success: false, error: 'Faltan datos' };

    const r = await turso.execute({
        sql: 'SELECT items, status FROM supplier_orders WHERE id = ? AND company_id = ?',
        args: [id, companyId],
    });
    const row = r.rows[0];
    if (!row) return { success: false, error: 'Pedido no encontrado' };
    if (row.status === 'received') return { success: false, error: 'El pedido ya fue recibido' };

    let actuales = [];
    try { actuales = JSON.parse(row.items) || []; } catch { actuales = []; }
    const idx = actuales.findIndex(i => String(i.id) === String(productId));
    if (idx < 0) return { success: false, error: 'Ese producto no está en el pedido' };

    const linea = actuales[idx];
    const cantidad = Math.round((Number(linea.quantity) || 0) * porCaja * 1000) / 1000;
    const costo = Math.round(((Number(linea.cost) || 0) / porCaja) * 100) / 100;
    const tasa = Number(linea.taxRate) || 0;
    const costoConIva = Math.round(costo * (1 + tasa / 100));
    // La plata no cambia. Con impuestos dentro del costo (factura con columna
    // «Adicional») el total ya viene calculado: el IVA no se cobra sobre ellos.
    const conImpuestos = linea.impuestosEnCosto?.length || linea.aparte?.length;
    actuales[idx] = {
        ...linea, quantity: cantidad, cost: costo,
        costWithTax: conImpuestos ? Math.round((Number(linea.total) || 0) / cantidad) : costoConIva,
        total: conImpuestos ? Number(linea.total) || 0 : costoConIva * cantidad,
    };

    const total = actuales.reduce((s, i) => s + (Number(i.total) || 0), 0);
    await turso.execute({
        sql: 'UPDATE supplier_orders SET items = ?, total_amount = ? WHERE id = ? AND company_id = ?',
        args: [JSON.stringify(actuales), total, id, companyId],
    });
    try {
        await turso.execute({
            sql: 'UPDATE products SET units_per_box = ? WHERE id = ? AND company_id = ?',
            args: [porCaja, productId, companyId],
        });
    } catch { /* el pedido ya quedó bien; la memoria es un extra */ }

    return { success: true, items: actuales, total, cantidad, costo };
}

async function supplierOrderAddItems(turso, companyId, session, { id, items }) {
    if (!id || !Array.isArray(items) || !items.length) return { success: false, error: 'Faltan datos' };

    const r = await turso.execute({
        sql: 'SELECT items, status FROM supplier_orders WHERE id = ? AND company_id = ?',
        args: [id, companyId],
    });
    const row = r.rows[0];
    if (!row) return { success: false, error: 'Pedido no encontrado' };
    // Un pedido recibido ya tiene su compra cargada: sumarle productos ahora
    // dejaría el pedido y la compra diciendo cosas distintas.
    if (row.status === 'received') return { success: false, error: 'El pedido ya fue recibido' };

    let actuales = [];
    try { actuales = JSON.parse(row.items) || []; } catch { actuales = []; }
    if (!Array.isArray(actuales)) actuales = [];

    const fusionados = [...actuales];
    for (const nuevo of items) {
        const bruto = Number(nuevo.costWithTax) || Number(nuevo.cost) || 0;
        const linea = {
            id: nuevo.id,
            name: nuevo.name,
            sku: nuevo.sku || '',
            cost: Number(nuevo.cost) || 0,
            costWithTax: bruto,
            quantity: Number(nuevo.quantity) || 0,
            taxRate: Number(nuevo.taxRate) || 0,
        };
        // Un renglón de factura enganchado a mano trae su número de renglón y
        // cómo venía escrito: con eso vuelve a su lugar y se ve de dónde salió.
        if (Number(nuevo.renglon) > 0) linea.renglon = Number(nuevo.renglon);
        if (nuevo.desdeFactura) linea.desdeFactura = String(nuevo.desdeFactura);
        if (nuevo.codigoProveedor) linea.codigoProveedor = String(nuevo.codigoProveedor).trim();
        // Fase 3b: el costo de ese renglón tenía una duda; se revisa al pasar a compra.
        if (nuevo.dudaCosto) linea.dudaCosto = String(nuevo.dudaCosto).slice(0, 1000);
        // Fase 3e: lo que la factura trae por separado en ese renglón.
        const conceptos = (v) => (Array.isArray(v) ? v.slice(0, 8) : []).map((x) => ({
            nombre: String(x?.nombre || '').slice(0, 120), monto: Number(x?.monto) || 0,
            ...(Number(x?.tasa) > 0 ? { tasa: Number(x.tasa) } : {}), ...(x?.columna ? { columna: String(x.columna).slice(0, 60) } : {}),
            ...(x?.porConfirmar ? { porConfirmar: true } : {}),
        })).filter((x) => x.nombre && x.monto > 0);
        const impuestos = conceptos(nuevo.impuestosEnCosto), aparte = conceptos(nuevo.aparte);
        if (impuestos.length) linea.impuestosEnCosto = impuestos;
        if (aparte.length) linea.aparte = aparte;
        // El total exacto de la factura, si viene y es ese renglón (el costo por
        // unidad está redondeado: por 24 unidades se corre unos pesos).
        const exacto = Number(nuevo.total) || 0;
        linea.total = bruto * linea.quantity;
        if (exacto > 0 && Math.abs(exacto - linea.total) <= Math.max(2, linea.quantity) + aparte.reduce((s, x) => s + x.monto * 1.2, 0)) {
            linea.total = exacto;
            linea.totalExacto = true;
        }

        // Si el producto ya estaba en el pedido se suma la cantidad, en vez de
        // dejar dos líneas del mismo producto. Se conserva lo que ya tenía (de
        // qué renglón de la factura vino, su código): antes se pisaba.
        const idx = fusionados.findIndex(i => String(i.id) === String(linea.id));
        if (idx >= 0) {
            const previa = fusionados[idx];
            const cantidad = (Number(previa.quantity) || 0) + linea.quantity;
            const renglones = [previa.renglon, linea.renglon].filter(n => Number(n) > 0);
            // El costo queda el del renglón nuevo para toda la cantidad: los
            // impuestos de adentro del costo, en la misma proporción.
            const parte = linea.quantity > 0 ? cantidad / linea.quantity : 1;
            const escalar = (v) => v?.map((x) => ({ ...x, monto: Math.round(x.monto * parte * 100) / 100 }));
            const { impuestosEnCosto: _i, aparte: _a, desglose: _d, totalExacto: _t, ...sinConceptos } = previa;
            fusionados[idx] = {
                ...sinConceptos, ...linea,
                ...(linea.impuestosEnCosto ? { impuestosEnCosto: escalar(linea.impuestosEnCosto) } : {}),
                ...(linea.aparte ? { aparte: escalar(linea.aparte) } : {}),
                desdeFactura: previa.desdeFactura || linea.desdeFactura,
                codigoProveedor: previa.codigoProveedor || linea.codigoProveedor,
                ...(renglones.length ? { renglon: Math.min(...renglones) } : {}),
                quantity: cantidad, total: linea.impuestosEnCosto || linea.aparte ? Math.round(linea.total * parte) : bruto * cantidad,
            };
            delete fusionados[idx].totalExacto;
        } else {
            fusionados.push(linea);
        }
    }

    // Mismo orden que la factura. Lo que no viene de un renglón (agregado con
    // "Agregar productos") queda al final, en el orden en que se agregó.
    // Pedidos que no nacieron de una factura no tienen renglón: quedan igual.
    if (fusionados.some(i => Number(i.renglon) > 0)) {
        fusionados.sort((a, b) => (Number(a.renglon) || Infinity) - (Number(b.renglon) || Infinity));
    }

    const total = fusionados.reduce((s, i) => s + (Number(i.total) || 0), 0);
    await turso.execute({
        sql: 'UPDATE supplier_orders SET items = ?, total_amount = ? WHERE id = ? AND company_id = ?',
        args: [JSON.stringify(fusionados), total, id, companyId],
    });
    return { success: true, items: fusionados, total_amount: total };
}

async function supplierOrderDelete(turso, companyId, session, { id }) {
    if (!id) return { success: false, error: 'Falta id' };
    await turso.execute({
        sql: 'DELETE FROM supplier_orders WHERE id = ? AND company_id = ?',
        args: [id, companyId],
    });
    // La factura reconstruida de ese pedido (0053). Sin la tabla, no hay nada que borrar.
    try { await turso.execute({ sql: 'DELETE FROM supplier_order_invoices WHERE order_id = ? AND company_id = ?', args: [id, companyId] }); }
    catch (e) { if (!/no such table/i.test(String(e?.message || e))) throw e; }
    await auditLog(turso, companyId, session, 'DELETE', 'SUPPLIER_ORDER', { id });
    return { success: true };
}

/**
 * La factura de un pedido, tal como venía en el papel (Fase 3e): columnas del
 * proveedor, celdas y resumen. `factura: null` si el pedido no nació de una foto
 * o es de antes de la 0053.
 */
async function supplierOrderFactura(turso, companyId, session, { id }) {
    if (!id) return { success: false, error: 'Falta id' };
    try {
        const f = (await turso.execute({
            sql: 'SELECT data FROM supplier_order_invoices WHERE order_id = ? AND company_id = ?', args: [Number(id), companyId],
        })).rows[0];
        return { success: true, factura: f ? JSON.parse(f.data) : null };
    } catch (e) {
        if (/no such table/i.test(String(e?.message || e))) return { success: true, factura: null };
        throw e;
    }
}

/** Guarda la factura reconstruida de un pedido recién creado. Si no se puede, el pedido queda igual. */
export async function guardarFacturaDelPedido(turso, companyId, { pedidoId, modeloId = null, factura }) {
    if (!pedidoId || !factura?.filas?.length) return false;
    try {
        await turso.execute({
            sql: 'INSERT OR REPLACE INTO supplier_order_invoices (order_id, company_id, model_id, data, created_at) VALUES (?, ?, ?, ?, ?)',
            args: [Number(pedidoId), companyId, modeloId, JSON.stringify(factura), nowIso()],
        });
        return true;
    } catch (e) {
        if (!/no such table/i.test(String(e?.message || e))) console.error('[factura del pedido]', e.message);
        return false;
    }
}

/** Lo que se dice de un cargo que falta confirmar: con el mismo texto se saca la duda al confirmarlo. */
const dudaDelCargo = (nombre) => `Falta confirmar si «${nombre}» es parte del costo.`;

/**
 * La persona confirma si un cargo de la factura («Cargo logístico») es costo.
 * La plata del pedido no cambia —ya se estaba pagando—: cambia el costo de los
 * productos que lo traían. En el modelo se confirma aparte (facturaModelo.columna).
 */
async function supplierOrderCargo(turso, companyId, session, { id, columna, esCosto }) {
    if (!id || !columna) return { success: false, error: 'Faltan datos' };
    const row = (await turso.execute({
        sql: 'SELECT items, status, total_amount FROM supplier_orders WHERE id = ? AND company_id = ?', args: [id, companyId],
    })).rows[0];
    if (!row) return { success: false, error: 'Pedido no encontrado' };
    if (row.status === 'received') return { success: false, error: 'El pedido ya fue recibido' };
    let items = [];
    try { items = JSON.parse(row.items) || []; } catch { items = []; }
    items = items.map((i) => {
        const suyo = (i.aparte || []).filter((x) => x.porConfirmar && x.columna === columna);
        if (!suyo.length) return i;
        const q = Number(i.quantity) || 0;
        const resto = i.aparte.filter((x) => !suyo.includes(x));
        const quedan = esCosto ? resto : [...resto, ...suyo.map(({ porConfirmar: _p, ...x }) => x)];
        const { aparte: _a, dudaCosto, ...limpio } = i;
        const duda = suyo.reduce((t, x) => t.replace(dudaDelCargo(x.nombre), ''), String(dudaCosto || '')).replace(/\s+/g, ' ').trim();
        const monto = suyo.reduce((s, x) => s + (Number(x.monto) || 0), 0);
        return {
            ...limpio,
            ...(esCosto && q > 0 ? { cost: Math.round(((Number(i.cost) * q + monto) / q) * 100) / 100 } : {}),
            ...(quedan.length ? { aparte: quedan } : {}),
            ...(duda ? { dudaCosto: duda } : {}),
        };
    });
    await turso.execute({
        sql: 'UPDATE supplier_orders SET items = ? WHERE id = ? AND company_id = ?', args: [JSON.stringify(items), id, companyId],
    });
    return { success: true, items, total_amount: Number(row.total_amount) || 0 };
}

// ── Compras ──────────────────────────────────────────────────────

// ¿Ya hay una compra guardada con esta clave? (ver migración 0031). Sin la
// columna —migración aún no aplicada— contesta null y la compra sigue como antes.
async function compraConClave(turso, companyId, clave) {
    if (!clave) return null;
    try {
        const r = await turso.execute({
            sql: 'SELECT id FROM purchases WHERE company_id = ? AND client_key = ? LIMIT 1',
            args: [companyId, clave],
        });
        return r.rows[0] ? Number(r.rows[0].id) : null;
    } catch {
        return null;
    }
}

async function purchaseCreate(turso, companyId, session, { purchase }) {
    if (!purchase?.items?.length) return { success: false, error: 'Compra sin items' };

    // ── Reintento de una compra que ya entró ────────────────────────────
    //
    // El 5-oct-2026 la misma compra quedó guardada dos veces (#1701 y #1702) y
    // el stock se sumó doble: la pantalla dejó de esperar a los 12 s, dijo "Sin
    // respuesta del servidor", y al volver a apretar Guardar entró otra. El
    // servidor no se había caído, estaba lento, y terminó la primera.
    //
    // El navegador manda la misma `claveCliente` en cada reintento de una
    // compra. Si ya hay una con esa clave, se contesta con ella: no se crea
    // otra ni se vuelve a sumar stock.
    const clave = purchase.claveCliente ? String(purchase.claveCliente).slice(0, 80) : null;
    const yaGuardada = await compraConClave(turso, companyId, clave);
    if (yaGuardada) {
        return {
            success: true, purchaseId: yaGuardada, repetida: true,
            itemsSinAplicar: [], preciosNoAplicados: [], codigosAprendidos: [], codigosEnConflicto: [], presentacionesCreadas: [],
        };
    }

    // ── Antes de tocar nada: ¿qué productos de la factura existen? ───
    //
    // El `UPDATE products … WHERE id = ? AND company_id = ?` no afecta ninguna
    // fila si ese producto no existe, y nadie miraba el resultado. La compra
    // contestaba "listo", creaba un lote colgado de un producto inexistente, y
    // esa mercadería no llegaba a ningún inventario. Sin un solo aviso.
    //
    // Es por donde se pierde mercadería en silencio: alcanza con que el
    // emparejamiento de un renglón de la factura falle.
    //
    // Se comprueba ANTES para no dejar el lote huérfano —después del batch ya
    // estaría creado— y para poder decir exactamente qué renglón quedó afuera.
    const idsPedidos = [...new Set(
        purchase.items.map(i => i?.id).filter(v => v !== undefined && v !== null && v !== '')
    )];
    const existentes = new Set();
    if (idsPedidos.length) {
        const q = await turso.execute({
            sql: `SELECT id FROM products WHERE company_id = ? AND id IN (${idsPedidos.map(() => '?').join(',')})`,
            args: [companyId, ...idsPedidos],
        });
        for (const f of q.rows) existentes.add(String(f.id));
    }
    const seAplican = purchase.items.filter(i => existentes.has(String(i?.id)));
    const sinAplicar = purchase.items
        .filter(i => !existentes.has(String(i?.id)))
        .map(i => ({
            id: i?.id ?? null,
            name: i?.name || i?.description || 'Producto sin nombre',
            sku: i?.sku || null,
            quantity: i?.quantity ?? null,
            motivo: (i?.id === undefined || i?.id === null || i?.id === '')
                ? 'El renglón no quedó asociado a ningún producto'
                : 'Ese producto ya no existe en el inventario',
        }));

    // ── De dónde sale la plata (Fondos, Fase 2) ─────────────────────────
    // Al contado sale el total; a crédito, el abono inicial (si hay). Se revisa
    // ANTES de guardar: una cuenta que no sirve no deja una compra a medias.
    const abonoInicial = purchase.isCredit ? Math.max(0, Math.min(Number(purchase.deposit) || 0, Number(purchase.total) || 0)) : 0;
    const pagadoAhora = purchase.isCredit ? abonoInicial : Math.max(0, Number(purchase.total) || 0);
    const planPago = pagadoAhora > 0 ? await prepararSalida(turso, companyId, session, purchase.saleDe) : { tipo: 'fuera' };
    if (planPago.error) return { success: false, error: planPago.error };
    const faltaPago = await revisarSaldo(turso, companyId, planPago, pagadoAhora);
    if (faltaPago) return { success: false, error: faltaPago };

    // 1. Insert compra (primero, para enlazar lotes por purchase_id)
    const columnas = `supplier_id, supplier_name, invoice_number, date, total, items, status, user_id,
                is_credit, credit_days, expiry_date, deposit, payment_method, company_id, payment_observation, payment_document, amount_paid`;
    const valores = [
        purchase.supplierId, purchase.supplierName, purchase.invoiceNumber || '', purchase.date,
        purchase.total, JSON.stringify(purchase.items), session?.uid ?? null,
        purchase.isCredit ? 1 : 0, purchase.creditDays || null, purchase.expiryDate || null,
        purchase.deposit || 0, purchase.paymentMethod || 'Efectivo', companyId,
        purchase.observation || null, purchase.document || null,
        // El abono inicial de una compra a crédito ya está pagado: sin esto, Facturas
        // mostraba el saldo como si no se hubiera abonado nada (y se volvía a pagar).
        abonoInicial,
    ];
    let purchaseResult;
    try {
        purchaseResult = clave
            ? await turso.execute({
                sql: `INSERT INTO purchases (${columnas}, client_key)
                      VALUES (?, ?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
                args: [...valores, clave],
            })
            : null;
    } catch (err) {
        const msg = String(err?.message || '');
        // Dos intentos al mismo tiempo: el índice único dejó entrar uno solo.
        if (/UNIQUE/i.test(msg)) {
            const otra = await compraConClave(turso, companyId, clave);
            if (otra) {
                return {
                    success: true, purchaseId: otra, repetida: true,
                    itemsSinAplicar: [], preciosNoAplicados: [], codigosAprendidos: [], codigosEnConflicto: [], presentacionesCreadas: [],
                };
            }
        }
        // Sin la columna (migración 0031 aún no aplicada): se guarda como antes.
        if (!/no such column|no column named/i.test(msg)) throw err;
    }
    if (!purchaseResult) {
        purchaseResult = await turso.execute({
            sql: `INSERT INTO purchases (${columnas})
                  VALUES (?, ?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
            args: valores,
        });
    }
    const rawId = purchaseResult.rows[0]?.id || purchaseResult.lastInsertRowid;
    const purchaseId = typeof rawId === 'bigint' ? Number(rawId) : rawId;

    // El pago sale de la cuenta elegida apenas existe la compra (queda ligado a
    // ella: si se borra la compra, se borra también de Fondos).
    const salida = consultasDeSalida(planPago, {
        companyId, session, monto: pagadoAhora, fecha: String(purchase.date || '').slice(0, 10) || null,
        subtipo: 'purchase',
        texto: textoFactura(purchase.invoiceNumber, purchase.supplierName, purchase.isCredit ? 'Abono inicial factura' : 'Compra factura'),
        detalle: { compra: Number(purchaseId) }, grupo: nuevoGrupoSalida('p'),
    });
    if (salida.length) await turso.batch(salida, 'write');

    // ── Precios revisados en la compra (escala de mayoreo y cajas) ──────
    //
    // Al cambiar el costo, la escala de mayoreo y el precio de las cajas quedan
    // descuadrados. Antes había que ir producto por producto a corregirlos
    // después de guardar. Ahora se revisan en la misma pantalla de Compras y
    // viajan con la compra: se aplican ACÁ, en el mismo batch, así que no cambia
    // nada hasta que la compra se guarda — y si la compra falla, tampoco.
    //
    // El precio de una caja tiene que dividirse exacto por sus unidades (ver
    // presentationActions): lo que no cumple no se aplica y vuelve avisado.
    const presentacionesPorId = new Map();
    const idsPresentaciones = seAplican.flatMap(i => (i?.cambiosPrecios?.presentaciones || []).map(p => Number(p.id)))
        .filter(Number.isFinite);
    if (idsPresentaciones.length) {
        try {
            const pr = await turso.execute({
                sql: `SELECT id, product_id, name, units FROM product_presentations
                      WHERE company_id = ? AND id IN (${idsPresentaciones.map(() => '?').join(',')})`,
                args: [companyId, ...idsPresentaciones],
            });
            for (const f of pr.rows) presentacionesPorId.set(Number(f.id), f);
        } catch { /* sin la tabla (migración 0030) no hay cajas que actualizar */ }
    }
    const preciosNoAplicados = [];

    // 2. Batch: stock/costo/precio + lote por item + audit.
    //    Solo los renglones que sí tienen su producto: los otros ya se
    //    apartaron arriba y viajan de vuelta al navegador para que avise.
    const queries = [];
    seAplican.forEach(item => {
        queries.push({
            sql: 'UPDATE products SET stock = ROUND(stock + ?, 3), cost = ?, price = ?, sku = ?, tax_rate = ?, supplier = ? WHERE id = ? AND company_id = ?',
            args: [item.quantity, item.cost, item.price, item.sku, item.tax || 0, purchase.supplierName, item.id, companyId],
        });
        const cambios = item.cambiosPrecios;
        if (cambios && Array.isArray(cambios.priceRanges)) {
            const escala = cambios.priceRanges
                .map(r => ({
                    min: Number(r.min) || 0,
                    // "Hasta" vacío o 0 = sin tope. Un 0 la tienda lo rechaza (exige >= 1) y
                    // rechazaría el producto entero, stock incluido.
                    max: Number(r.max) > 0 ? Number(r.max) : '',
                    margin: Number(r.margin) || 0,
                    price: Math.round(Number(r.price) || 0),
                }))
                .filter(r => r.min > 0 && r.price > 0);
            queries.push({
                sql: 'UPDATE products SET price_ranges = ?, updated_at = ? WHERE id = ? AND company_id = ?',
                args: [JSON.stringify(escala), nowIso(), item.id, companyId],
            });
        }
        // Oferta puesta o sacada desde la compra. Una oferta sin precio no se
        // prende: quedaría vendiendo a $0.
        if (cambios?.oferta && typeof cambios.oferta === 'object') {
            const precioOferta = Math.round(Number(cambios.oferta.precio) || 0);
            const activa = !!cambios.oferta.activa && precioOferta > 0;
            queries.push({
                sql: 'UPDATE products SET is_offer = ?, offer_price = ?, updated_at = ? WHERE id = ? AND company_id = ?',
                args: [activa ? 1 : 0, activa ? precioOferta : 0, nowIso(), item.id, companyId],
            });
        }
        for (const cp of (cambios?.presentaciones || [])) {
            const pres = presentacionesPorId.get(Number(cp.id));
            const precio = Math.round(Number(cp.price) || 0);
            if (!pres || String(pres.product_id) !== String(item.id)) continue;
            // Ya no tiene que dividirse exacto por sus unidades: la boleta lleva
            // el precio unitario con decimales (api/sii/_sii.js → precioSii).
            if (!(precio > 0)) {
                preciosNoAplicados.push({ producto: item.name, presentacion: pres.name, precio, motivo: 'falta el precio' });
                continue;
            }
            queries.push({
                sql: `UPDATE product_presentations SET price = ?, updated_at = datetime('now')
                      WHERE id = ? AND company_id = ? AND product_id = ?`,
                args: [precio, pres.id, companyId, item.id],
            });
        }
        queries.push({
            sql: `INSERT INTO product_lots (product_id, batch_number, expiry_date, quantity, initial_quantity, cost,
                    supplier_name, created_at, status, company_id, purchase_id)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
            args: [item.id, item.batchNumber || '', item.expiryDate || null, item.quantity, item.quantity,
                item.cost, purchase.supplierName, nowIso(), companyId, purchaseId],
        });
    });
    queries.push({
        sql: 'INSERT INTO audit_logs (company_id, user_id, action, entity, details, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        args: [companyId, session?.uid ?? null, 'CREATE', 'PURCHASE', JSON.stringify({ total: purchase.total }), nowIso()],
    });
    // Si la oferta ya estaba prendida antes de esta compra (para saber si la
    // cuenta de unidades de la oferta empieza de cero). Se lee ANTES del batch.
    const conOferta = seAplican.filter(i => i?.cambiosPrecios?.oferta && typeof i.cambiosPrecios.oferta === 'object');
    const ofertaPrevia = new Map();
    for (const i of conOferta) ofertaPrevia.set(String(i.id), await estabaEnOferta(turso, companyId, i.id));
    try {
        await turso.batch(queries);
    } catch (err) {
        // El batch es todo o nada, pero la fila de la compra ya se insertó antes
        // (paso 1). Si quedara, un reintento con la misma clave contestaría "ya
        // estaba guardada" con una compra que no sumó stock. Se borra.
        try {
            await turso.execute({ sql: 'DELETE FROM purchases WHERE id = ? AND company_id = ?', args: [purchaseId, companyId] });
        } catch { /* lo importante es avisar del error de abajo */ }
        throw err;
    }

    // Reglas de la oferta puesta en la compra (hasta cuándo, cuántas unidades).
    for (const i of conOferta) {
        const o = i.cambiosPrecios.oferta;
        try {
            await guardarReglasOferta(turso, companyId, i.id, {
                is_offer: !!o.activa, offer_price: Math.round(Number(o.precio) || 0),
                offer_until: o.hasta ?? null, offer_units_limit: o.unidades ?? null,
            }, ofertaPrevia.get(String(i.id)));
        } catch (err) {
            console.warn('[compra] reglas de oferta', i.id, err?.message);
        }
    }

    // ── Aprender el código del proveedor de cada renglón ────────────────
    //
    // Quien guarda la compra revisó los renglones con la factura en la mano:
    // que "1012990" de Agrosuper es la Pechuga Deshuesada queda confirmado. Se
    // guarda como equivalencia, y la próxima factura con ese código se
    // empareja sola. Medido el 3-oct-2026: el pedido #51 tenía 6 productos
    // emparejados de una foto y ninguno con su código guardado.
    //
    // Solo se agregan códigos NUEVOS. Si ese código ya apunta a OTRO producto
    // del mismo proveedor no se pisa: puede ser un error de tipeo, y moverlo en
    // silencio rompería la próxima factura. Para corregirlo está la ficha del
    // producto. Van al grupo del proveedor de la compra (migración 0049).
    // Best-effort: la compra ya quedó guardada pase lo que pase acá.
    const codigosAprendidos = [];
    const codigosEnConflicto = [];
    let provCompra = null;
    try { provCompra = await proveedorDeLaEmpresa(turso, companyId, purchase.supplierId); } catch { /* sin proveedor */ }
    for (const item of seAplican) {
        const codigo = item?.codigoProveedor ? String(item.codigoProveedor).trim().slice(0, 64) : '';
        if (!codigo) continue;
        try {
            const r = await recordarAlias(turso, companyId, session, {
                productId: item.id, supplierId: provCompra, campo: 'alias_code', valor: codigo,
                source: 'aprendido', siChoca: 'respetar',
            });
            if (r.conflicto) codigosEnConflicto.push({ codigo, producto: item.name, yaEsDe: r.yaEsDe });
            else if (r.nuevo) codigosAprendidos.push({ codigo, producto: item.name });
        } catch (err) {
            console.warn('[compra] no se pudo aprender el código', codigo, err?.message);
        }
    }

    // ── Cajas/bandejas creadas desde la compra ──────────────────────────
    //
    // Un producto que se vendía solo por unidad puede estrenar su caja acá
    // mismo, sin ir a la ficha. Se crean con presentationSave para que valgan
    // exactamente las mismas reglas (unidades enteras, código de barras que
    // no choque con nada). Lo que no pasa vuelve avisado.
    // Best-effort: la compra ya quedó guardada pase lo que pase acá.
    const presentacionesCreadas = [];
    for (const item of seAplican) {
        for (const n of (item?.cambiosPrecios?.nuevas || [])) {
            try {
                const res = await presentationActions.presentationSave(turso, companyId, session, {
                    presentation: { product_id: item.id, name: n.name, units: n.units, barcode: n.barcode, price: n.price },
                    sinTienda: true,
                });
                if (res.success) presentacionesCreadas.push(res.presentation);
                else preciosNoAplicados.push({ producto: item.name, presentacion: n.name || 'Caja', precio: Number(n.price) || 0, motivo: res.error });
            } catch (err) {
                console.warn('[compra] no se pudo crear la caja', n?.name, err?.message);
                preciosNoAplicados.push({ producto: item.name, presentacion: n?.name || 'Caja', precio: Number(n?.price) || 0, motivo: 'no se pudo crear' });
            }
        }
    }

    // ── La tienda online: cajas con precio nuevo o recién creadas ────────
    //
    // Una vez por producto, con su lista completa ya actualizada. En paralelo y
    // con tope de espera (6 s): la compra ya quedó guardada y no espera más que eso.
    const conCajasTocadas = seAplican
        .filter(i => (i?.cambiosPrecios?.presentaciones || []).length || (i?.cambiosPrecios?.nuevas || []).length)
        .map(i => i.id);
    if (conCajasTocadas.length) {
        await Promise.allSettled([...new Set(conCajasTocadas.map(String))]
            .map(productId => syncPresentationsToStoreSinEsperar({ companyId, productId })));
    }

    // 3. Espejo purchase_items (post-commit; nunca hace fallar la compra).
    //    Va con TODOS los renglones a propósito, incluidos los que no llegaron
    //    al inventario: esto es el espejo de la FACTURA, no del efecto en el
    //    stock. La factura dice lo que dice, y el aviso de lo que no se aplicó
    //    viaja aparte en `itemsSinAplicar`.
    try {
        await mirrorPurchaseItems(turso, {
            purchaseId, companyId, purchaseDate: purchase.date, items: purchase.items, source: 'live',
        });
    } catch (err) {
        console.error('[fase4] mirrorPurchaseItems:', err?.message || err);
    }

    // 4. Resumen por proveedor (portado de updateSupplierPurchaseSummary)
    try {
        const purchaseDate = new Date(purchase.date || nowIso());
        const dateStr = purchaseDate.toLocaleDateString('en-CA');
        const supplierId = purchase.supplierId;
        const summaryId = `supp_buy_${companyId}_${supplierId}_${dateStr}`;
        const totalItems = purchase.items.reduce((sum, item) => sum + Number(item.quantity), 0);

        const existing = await turso.execute({
            sql: 'SELECT * FROM supplier_purchase_summary WHERE company_id = ? AND supplier_id = ? AND date = ?',
            args: [companyId, supplierId, dateStr],
        });
        if (existing.rows.length === 0) {
            await turso.execute({
                sql: `INSERT INTO supplier_purchase_summary
                      (id, company_id, supplier_id, supplier_name, date, total_purchases, total_amount, total_items, created_at, updated_at)
                      VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
                args: [summaryId, companyId, supplierId, purchase.supplierName, dateStr, purchase.total, totalItems, nowIso(), nowIso()],
            });
        } else {
            await turso.execute({
                sql: `UPDATE supplier_purchase_summary SET
                        total_purchases = total_purchases + 1,
                        total_amount = total_amount + ?,
                        total_items = total_items + ?,
                        updated_at = ?
                      WHERE id = ?`,
                args: [purchase.total, totalItems, nowIso(), summaryId],
            });
        }
    } catch (e) {
        console.error('Error updating supplier summary:', e);
    }

    if (sinAplicar.length) {
        console.warn(`[compras] Compra #${purchaseId}: ${sinAplicar.length} renglón(es) no llegaron al inventario:`,
            sinAplicar.map(i => `${i.name} (${i.motivo})`).join(' · '));
    }

    // `itemsSinAplicar` viaja siempre, aunque venga vacío: así la pantalla
    // puede confiar en el campo en vez de adivinar.
    return { success: true, purchaseId, itemsSinAplicar: sinAplicar, preciosNoAplicados, codigosAprendidos, codigosEnConflicto, presentacionesCreadas };
}

async function purchasesFetch(turso, companyId, session, { offset = 0, limit = 50 }) {
    const result = await turso.execute({
        sql: 'SELECT * FROM purchases WHERE company_id = ? ORDER BY date DESC LIMIT ? OFFSET ?',
        args: [companyId, limit, offset],
    });
    return { success: true, rows: result.rows };
}

async function purchaseDetails(turso, companyId, session, { id }) {
    const result = await turso.execute({
        sql: 'SELECT * FROM purchases WHERE id = ? AND company_id = ?',
        args: [id, companyId],
    });
    return { success: true, purchase: result.rows[0] || null };
}

// Eliminar una compra la deshace: descuenta del stock lo que entró con ella.
//
// Antes solo borraba la fila de la compra: el stock, los lotes, el detalle de
// renglones y el resumen por proveedor quedaban como si la compra existiera.
// Con la compra duplicada del 5-oct-2026 (#1701/#1702) eso significaba que
// borrar la repetida no arreglaba nada: el stock seguía sumado dos veces.
//
// Lo que se descuenta sale de los LOTES que creó esa compra (uno por renglón
// que llegó al inventario, con su cantidad inicial), no de la lista de
// renglones: un renglón que no entró al inventario (producto inexistente) no
// sumó stock y no tiene que restar. Una compra vieja sin lotes enlazados no
// toca el stock, y la respuesta lo dice.
//
// El costo y el precio de venta que la compra actualizó no se vuelven atrás:
// no se guarda cuál era el anterior.
async function purchaseDelete(turso, companyId, session, { id }) {
    if (!id) return { success: false, error: 'Falta id' };
    const compra = (await turso.execute({
        sql: 'SELECT id, supplier_id, date, total, items FROM purchases WHERE id = ? AND company_id = ?',
        args: [id, companyId],
    })).rows[0];
    if (!compra) return { success: false, error: 'Esa compra no existe' };

    const lotes = (await turso.execute({
        sql: `SELECT l.product_id, SUM(COALESCE(l.initial_quantity, l.quantity, 0)) AS cantidad, p.name, p.sku
              FROM product_lots l
              LEFT JOIN products p ON p.id = l.product_id AND p.company_id = l.company_id
              WHERE l.purchase_id = ? AND l.company_id = ?
              GROUP BY l.product_id`,
        args: [id, companyId],
    })).rows;

    const queries = [];
    for (const l of lotes) {
        if (!(Number(l.cantidad) > 0) || !l.name) continue; // producto ya borrado: nada que descontar
        queries.push({
            sql: 'UPDATE products SET stock = ROUND(stock - ?, 3), updated_at = ? WHERE id = ? AND company_id = ?',
            args: [Number(l.cantidad), nowIso(), l.product_id, companyId],
        });
    }
    queries.push({ sql: 'DELETE FROM product_lots WHERE purchase_id = ? AND company_id = ?', args: [id, companyId] });
    queries.push({ sql: 'DELETE FROM purchase_items WHERE purchase_id = ? AND company_id = ?', args: [id, companyId] });

    // Resumen por proveedor: misma llave que arma purchaseCreate.
    let renglones = [];
    try { renglones = JSON.parse(compra.items || '[]'); } catch { renglones = []; }
    const dia = new Date(compra.date || nowIso()).toLocaleDateString('en-CA');
    queries.push({
        sql: `UPDATE supplier_purchase_summary SET
                total_purchases = MAX(total_purchases - 1, 0),
                total_amount = total_amount - ?,
                total_items = total_items - ?,
                updated_at = ?
              WHERE id = ?`,
        args: [Number(compra.total) || 0, renglones.reduce((s, i) => s + (Number(i?.quantity) || 0), 0), nowIso(),
            `supp_buy_${companyId}_${compra.supplier_id}_${dia}`],
    });
    queries.push({ sql: 'DELETE FROM purchases WHERE id = ? AND company_id = ?', args: [id, companyId] });
    await turso.batch(queries);
    // Lo que se pagó desde Fondos por esta compra deja de descontarse. (Lo que
    // salió de una caja sí salió del cajón: eso queda en la caja.)
    await borrarSalidasLigadas(turso, companyId, 'purchase', 'compra', id);

    const stockDescontado = lotes
        .filter(l => Number(l.cantidad) > 0 && l.name)
        .map(l => ({ productId: l.product_id, nombre: l.name, sku: l.sku, cantidad: Number(l.cantidad) }));
    await auditLog(turso, companyId, session, 'DELETE', 'PURCHASE', { id, total: compra.total, stockDescontado });
    return { success: true, stockDescontado, sinLotes: lotes.length === 0 };
}

async function supplierPurchaseSummaryGet(turso, companyId, session, { startDate, endDate }) {
    const result = await turso.execute({
        sql: `SELECT supplier_id, supplier_name,
                SUM(total_purchases) as total_purchases,
                SUM(total_amount) as total_amount,
                SUM(total_items) as total_items
              FROM supplier_purchase_summary
              WHERE company_id = ? AND date BETWEEN ? AND ?
              GROUP BY supplier_id, supplier_name
              ORDER BY total_amount DESC`,
        args: [companyId, startDate, endDate],
    });
    return { success: true, suppliers: result.rows };
}

// Pagos de facturas de compra (Paso 21) — FIX cross-tenant: antes el UPDATE
// iba solo por id; ahora siempre filtra por company_id.
//
// saleDe (Fondos, Fase 2): de dónde sale la plata del pago —una cuenta de Fondos,
// la caja abierta de quien paga, o «fuera de los fondos» (lo de antes)—. El pago y
// su salida van en el mismo batch: quedan los dos o ninguno.
async function invoicePayFull(turso, companyId, session, { ids, paymentDate, saleDe = null }) {
    const list = (Array.isArray(ids) ? ids : []).map(Number).filter(Number.isFinite);
    if (!list.length) return { success: false, error: 'Sin facturas' };
    const plan = await prepararSalida(turso, companyId, session, saleDe);
    if (plan.error) return { success: false, error: plan.error };
    const ph = list.map(() => '?').join(',');
    // Lo que faltaba pagar de cada una: eso es lo que sale ahora.
    const facturas = plan.tipo === 'fuera' ? [] : (await turso.execute({
        sql: `SELECT id, total, COALESCE(amount_paid, 0) AS pagado, invoice_number, supplier_name
              FROM purchases WHERE id IN (${ph}) AND company_id = ? AND status != 'paid'`,
        args: [...list, companyId],
    })).rows;
    const falta = await revisarSaldo(turso, companyId, plan,
        facturas.reduce((s, f) => s + (Number(f.total) || 0) - (Number(f.pagado) || 0), 0));
    if (falta) return { success: false, error: falta };
    const grupo = nuevoGrupoSalida('p');
    await turso.batch([
        {
            sql: `UPDATE purchases SET amount_paid = total, status = 'paid', payment_date = ? WHERE id IN (${ph}) AND company_id = ?`,
            args: [paymentDate, ...list, companyId],
        },
        ...facturas.flatMap((f) => consultasDeSalida(plan, {
            companyId, session, monto: (Number(f.total) || 0) - (Number(f.pagado) || 0), fecha: paymentDate,
            subtipo: 'purchase', texto: textoFactura(f.invoice_number, f.supplier_name),
            detalle: { compra: Number(f.id) }, grupo,
        })),
    ], 'write');
    await auditLog(turso, companyId, session, 'UPDATE', 'INVOICE_PAY', { ids: list, full: true, saleDe: plan.tipo });
    return { success: true };
}

// amount: lo que se paga ahora. Si no viene (pantalla anterior), se deduce de
// newPaid contra lo que ya estaba pagado.
async function invoicePayPartial(turso, companyId, session, { id, newPaid, isPaidFull, paymentDate, amount = null, saleDe = null }) {
    if (!id) return { success: false, error: 'Falta id' };
    const plan = await prepararSalida(turso, companyId, session, saleDe);
    if (plan.error) return { success: false, error: plan.error };
    let salida = [];
    if (plan.tipo !== 'fuera') {
        const f = (await turso.execute({
            sql: 'SELECT id, COALESCE(amount_paid, 0) AS pagado, invoice_number, supplier_name FROM purchases WHERE id = ? AND company_id = ?',
            args: [id, companyId],
        })).rows[0];
        if (!f) return { success: false, error: 'Esa factura no existe' };
        const monto = Number(amount) > 0 ? Number(amount) : (Number(newPaid) || 0) - (Number(f.pagado) || 0);
        const falta = await revisarSaldo(turso, companyId, plan, monto);
        if (falta) return { success: false, error: falta };
        salida = consultasDeSalida(plan, {
            companyId, session, monto, fecha: paymentDate, subtipo: 'purchase',
            texto: textoFactura(f.invoice_number, f.supplier_name), detalle: { compra: Number(f.id) },
            grupo: nuevoGrupoSalida('p'),
        });
    }
    await turso.batch([
        {
            sql: 'UPDATE purchases SET amount_paid = ?, status = ?, payment_date = ? WHERE id = ? AND company_id = ?',
            args: [newPaid, isPaidFull ? 'paid' : 'partial', paymentDate, id, companyId],
        },
        ...salida,
    ], 'write');
    await auditLog(turso, companyId, session, 'UPDATE', 'INVOICE_PAY', { id, newPaid, saleDe: plan.tipo });
    return { success: true };
}

// ── Pedido armado desde una factura leída por el Asistente ───────────────
//
// Es la ÚNICA escritura que puede hacer la IA, y el objeto se eligió a
// propósito: un pedido a proveedor no mueve stock, no mueve plata y se borra
// con un clic. Lo que sí mueve —la compra— sigue necesitando que una persona
// la revise y apriete Guardar, con el mismo flujo de "Pasar a Compra" de
// siempre.
//
// El emparejamiento de productos es la parte delicada. La factura dice "TOALLA
// FEM KOTEX COM&PROT NOCT C/A 24X8" y en el catálogo puede estar como "Kotex
// Nocturna 8und": nunca coinciden literal. Se busca por palabras y se puntúa,
// igual que en costoHistorico.
//
// Lo que NO se pudo emparejar no se inventa ni se descarta en silencio: vuelve
// en `sinEmparejar` para que el asistente lo diga y la persona decida.
// Palabras de envase que las facturas escriben y el catálogo no. Fase 3d: con
// «PET» en el puntaje, «SPRITE PET 1.5 LT» proponía «Pet Nature Shampoo» (y
// LIKE '%pet%' calza también con «Carpeta» o «Pétalos»).
const RUIDO = new Set(['pet', 'pzas', 'pza', 'pzs', 'piezas', 'unid', 'unds', 'und', 'uni']);

function palabrasDe(texto) {
    return String(texto || '')
        .toLowerCase()
        // «1.500 CC» es 1500, no «1» y «500» (que calzaba con «Shampoo 500ml»).
        .replace(/(\d)\.(\d{3})(?!\d)/g, '$1$2')
        .replace(/[^a-z0-9áéíóúñ\s]/gi, ' ')
        .split(/\s+/)
        .filter(p => p.length >= 3 && !RUIDO.has(p))
        .slice(0, 8);
}

// El texto reducido a lo que de verdad identifica: minúsculas, sin tildes, sin
// espacios ni signos. "DETODITO II 64G" y "Detodito II 64g" dan lo mismo, y
// "LAYS ORE 45G" da lo mismo que "LAYSORE45G" —que es como venía en la factura
// antes de que el lector le metiera un espacio—.
//
// Es lo que permite resolver el caso más frecuente sin preguntar nada: el
// proveedor escribe el mismo nombre en mayúscula y el emparejador por palabras
// lo daba por empatado, porque descarta los tokens de menos de tres letras y
// justo ahí estaba la diferencia ("II" contra "I").
const compacto = (s) => String(s || '')
    .toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]/g, '');

// Los nombres del catálogo llevan tildes y los de las facturas no. Sin esta
// normalización, "instantanea" no encontraba "Instantánea" — y ese punto perdido
// alcanzó para que "SOPA BOWL POLLO" terminara emparejado con el producto de
// CARNE. Se normaliza la columna en la consulta, porque SQLite compara LIKE sin
// distinguir mayúsculas pero sí distinguiendo tildes.
//
// Van las MAYÚSCULAS acentuadas y la ñ/ü, y hace falta: `LOWER()` de SQLite
// solo baja el alfabeto inglés. Comprobado contra la base real el 8-sep-2026,
// `lower('PIÑA')` devuelve `'piÑa'`. Y una factura viene JUSTAMENTE EN
// MAYÚSCULAS, que es el caso peor: "PIÑA EN CONSERVA" no emparejaba con "Piña
// en Conserva" del catálogo.
const SIN_TILDES = (col) => {
    let e = `LOWER(${col})`;
    const pares = [
        ['á', 'a'], ['Á', 'a'], ['à', 'a'], ['À', 'a'],
        ['é', 'e'], ['É', 'e'], ['è', 'e'], ['È', 'e'],
        ['í', 'i'], ['Í', 'i'], ['ì', 'i'], ['Ì', 'i'],
        ['ó', 'o'], ['Ó', 'o'], ['ò', 'o'], ['Ò', 'o'],
        ['ú', 'u'], ['Ú', 'u'], ['ù', 'u'], ['Ù', 'u'],
        ['ü', 'u'], ['Ü', 'u'],
        ['ñ', 'n'], ['Ñ', 'n'],
    ];
    for (const [de, a] of pares) e = `REPLACE(${e},'${de}','${a}')`;
    return e;
};

const quitarTildes = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '');

// Busca el producto de un renglón de factura, de lo más confiable a lo más
// difuso. Cada escalón que resuelve evita una pregunta a la persona.
//
//   1. El código que el proveedor imprime, si ya se aprendió. Es la llave
//      fuerte: no cambia aunque cambien el nombre o la abreviatura.
//   2. El texto de la factura, si ya se aprendió. Acá viven las abreviaturas
//      que ninguna comparación podría adivinar ("DINAMITA FH 100").
//   3. El nombre igual, ignorando mayúsculas, tildes y espacios.
//   4. Puntaje por palabras (lo de siempre).
//
// Lo aprendido es POR PROVEEDOR (migración 0049). Con el proveedor de la factura
// sabido se mira lo suyo y lo viejo sin proveedor, nunca lo de otro: así un
// código de Coca Cola no puede caer en un producto de CCU. Sin proveedor se mira
// todo, pero si el mismo código apunta a productos distintos según quién lo
// enseñó, no se elige: se pregunta.
async function buscarProducto(turso, companyId, descripcion, codigo = null, supplierId = null) {
    // ── 1 y 2: lo aprendido ──────────────────────────────────────────────
    const codigoLimpio = codigo ? String(codigo).trim() : null;
    const textoCompacto = compacto(descripcion);
    const prov = Number(supplierId) || null;
    if (codigoLimpio || textoCompacto) {
        const a = await turso.execute({
            sql: `SELECT p.id, p.name, p.sku, p.cost, p.tax_rate, p.units_per_box,
                         a.id AS alias_id, a.supplier_id AS alias_proveedor,
                         a.alias_code IS NOT NULL AND a.alias_code = ? AS por_codigo
                  FROM product_supplier_aliases a
                  JOIN products p ON p.id = a.product_id AND p.company_id = a.company_id
                  WHERE a.company_id = ?
                    AND ((? IS NOT NULL AND a.alias_code = ?) OR (? <> '' AND a.alias_text = ?))
                    AND (? IS NULL OR a.supplier_id IS NULL OR a.supplier_id = ?)
                  ORDER BY ${prov ? '(a.supplier_id IS NOT NULL) DESC, ' : ''}por_codigo DESC
                  LIMIT 10`,
            args: [codigoLimpio, companyId, codigoLimpio, codigoLimpio, textoCompacto, textoCompacto, prov, prov],
        });
        let filas = a.rows;
        if (filas.length && !prov) {
            const porCodigo = filas.filter((f) => Number(f.por_codigo) === 1);
            const fuertes = porCodigo.length ? porCodigo : filas;
            const distintos = [...new Map(fuertes.map((f) => [String(f.id), f])).values()];
            if (distintos.length > 1) {
                return {
                    ambiguo: true,
                    motivo: 'ese código lo usan dos proveedores para productos distintos; elige cuál es',
                    candidatos: distintos.slice(0, 6).map((x) => ({
                        id: Number(x.id), name: x.name, sku: x.sku || '', taxRate: Number(x.tax_rate) || 0,
                    })),
                };
            }
            filas = distintos;
        }
        const f = filas[0];
        if (f) {
            return {
                ...f,
                aprendido: Number(f.por_codigo) === 1 ? 'código' : 'nombre',
                // Una equivalencia vieja, sin proveedor, que sirvió para una
                // factura de proveedor sabido: quien llama puede pasarla a él.
                aliasSinProveedor: prov && f.alias_proveedor == null ? Number(f.alias_id) : null,
                alternativas: [],
            };
        }
    }

    const palabras = palabrasDe(quitarTildes(descripcion));
    const campo = SIN_TILDES('name');
    let r = { rows: [] };
    if (palabras.length) {
        const puntaje = palabras.map(() => `(CASE WHEN ${campo} LIKE ? THEN 1 ELSE 0 END)`).join(' + ');
        const alguna = palabras.map(() => `${campo} LIKE ?`).join(' OR ');
        const comodines = palabras.map(p => `%${p}%`);
        r = await turso.execute({
            // Se traen más filas que las 4 que se muestran: el nombre exacto puede
            // no quedar primero por puntaje —le pasó a "Detodito II 64g", que
            // empataba con "Detodito I 64g"— y hay que poder encontrarlo abajo.
            sql: `SELECT id, name, sku, cost, tax_rate, units_per_box, ${puntaje} AS coincidencias
                  FROM products
                  WHERE company_id = ? AND (${alguna})
                  ORDER BY coincidencias DESC, LENGTH(name) ASC LIMIT 10`,
            args: [...comodines, companyId, ...comodines],
        });
    }

    // ── 3: el nombre igual, sin importar cómo esté escrito ───────────────
    //
    // Antes esto no se miraba y era el error más molesto: la factura decía
    // exactamente el nombre del producto, en mayúscula, y el sistema pedía
    // elegir entre dos porque los tokens cortos que los diferencian ("II"
    // contra "I") se descartan por ser de menos de tres letras.
    const iguales = r.rows.filter(x => compacto(x.name) === textoCompacto);
    if (iguales.length === 1) {
        return { ...iguales[0], exacto: true, alternativas: [] };
    }

    // ── 3b: el nombre completo más el formato de la caja ─────────────────
    //
    // "DORITOS QUESO 240GX14" es el producto "Doritos Queso 240g" vendido en
    // caja de 14. El nombre entero está ahí, con una cola corta pegada atrás.
    // Sin esto quedaba empatado con los Doritos Queso de 54, 72, 100 y 172
    // gramos, que comparten todas las palabras salvo el gramaje.
    //
    // Las tres condiciones son el freno: el nombre del catálogo tiene que estar
    // completo desde el principio, medir al menos ocho caracteres (para que un
    // producto de nombre corto no prefije media factura) y lo que sobra tiene
    // que ser una cola de formato, no otro producto. Y tiene que calzar UNO
    // solo: si calzan dos, sigue siendo una pregunta para la persona.
    const conFormato = r.rows.filter(x => {
        const c = compacto(x.name);
        return c.length >= 8 && textoCompacto.startsWith(c) && textoCompacto.length - c.length <= 6;
    });
    if (conFormato.length === 1) {
        return { ...conFormato[0], exacto: true, alternativas: [] };
    }

    // ── 3c: la marca y el tamaño (Fase 3d) ───────────────────────────────
    //
    // «FANTA PET 591 FSUG (6X591)» es «Fanta 591ml»: la misma marca, el mismo
    // tamaño, y el nombre del catálogo entero dentro del renglón. Ver
    // marcaTamano.js. Si dos del mismo tamaño se distinguen por algo que la
    // factura no dice (desechable o no), se pregunta con esos dos.
    const mt = await porMarcaYTamanoEnCatalogo(turso, companyId, descripcion);
    if (mt) return mt;

    const mejor = r.rows[0];
    if (!mejor) return null;

    // Con una sola palabra en común el riesgo de emparejar mal es alto ("huevo"
    // matchea con el chocolate). Se exige la mitad de las palabras, y al menos
    // dos cuando la descripción da para eso.
    const minimo = Math.max(palabras.length >= 4 ? 2 : 1, Math.ceil(palabras.length / 2));
    if (Number(mejor.coincidencias) < minimo) return null;

    // EMPATE = NO EMPAREJAR. Si dos productos puntúan igual, la diferencia entre
    // ellos está justo en la palabra que importa —el sabor, el tamaño, la
    // variante— y elegir uno "porque el nombre es más corto" es exactamente cómo
    // el pollo terminó cargado como carne. Un renglón sin emparejar se ve y se
    // corrige; uno emparejado mal se guarda y desajusta el stock en silencio.
    const segundo = r.rows[1];
    if (segundo && Number(segundo.coincidencias) === Number(mejor.coincidencias)) {
        return {
            ambiguo: true,
            // Van con id y con su impuesto, no solo el nombre: la pantalla los
            // muestra como botones para que la persona elija cuál era, y con el
            // nombre suelto habría que volver a buscarlo para engancharlo.
            candidatos: r.rows
                .filter(x => Number(x.coincidencias) === Number(mejor.coincidencias))
                // Seis botones ya es una pantalla incómoda; más que eso no ayuda
                // a decidir, marea. Los que sobran se resuelven por el catálogo,
                // no por esta lista.
                .slice(0, 6)
                .map(x => ({
                    id: Number(x.id),
                    name: x.name,
                    sku: x.sku || '',
                    taxRate: Number(x.tax_rate) || 0,
                })),
        };
    }

    return { ...mejor, alternativas: r.rows.slice(1).map(x => x.name) };
}

// Los productos de la marca del renglón: los que tienen alguna de sus tres
// primeras palabras, primero los que tienen más. Solo id y nombre: el resto de
// las columnas va después de la foto y leerlas en 200 filas tarda (ver
// reference_products_foto_lenta); se piden aparte para los pocos que sirven.
async function productosDeLaMarca(turso, companyId, descripcion) {
    const marca = palabrasClave(descripcion).filter((w) => w.length >= 3).slice(0, 3);
    if (!marca.length) return [];
    const campo = SIN_TILDES('name');
    const cond = marca.map(() => `${campo} LIKE ?`);
    const comodines = marca.map((w) => `%${w}%`);
    const r = await turso.execute({
        sql: `SELECT id, name FROM products
              WHERE company_id = ? AND (${cond.join(' OR ')})
              ORDER BY ${cond.map((c) => `(CASE WHEN ${c} THEN 1 ELSE 0 END)`).join(' + ')} DESC, LENGTH(name) ASC
              LIMIT 200`,
        args: [companyId, ...comodines, ...comodines],
    });
    return r.rows.map((f) => ({ id: Number(f.id), name: f.name }));
}

async function fichasDe(turso, companyId, ids) {
    if (!ids.length) return [];
    const r = await turso.execute({
        sql: `SELECT id, name, sku, cost, tax_rate, units_per_box FROM products WHERE company_id = ? AND id IN (${ids.map(() => '?').join(', ')})`,
        args: [companyId, ...ids],
    });
    const por = new Map(r.rows.map((f) => [Number(f.id), f]));
    return ids.map((id) => por.get(Number(id))).filter(Boolean);
}

/** De esos productos, los que ya suman sus impuestos en la ficha («Otros impuestos», 0037). */
async function sumanImpuestoEnFicha(turso, companyId, ids) {
    if (!ids.length) return new Set();
    try {
        const r = await turso.execute({
            sql: `SELECT id, extra_taxes FROM products WHERE company_id = ? AND id IN (${ids.map(() => '?').join(', ')})`,
            args: [companyId, ...ids],
        });
        return new Set(r.rows.filter((f) => tasaExtra(f.extra_taxes) > 0).map((f) => Number(f.id)));
    } catch { return new Set(); }   // sin la columna, nadie los suma en la ficha
}

const comoCandidato = (x) => ({ id: Number(x.id), name: x.name, sku: x.sku || '', taxRate: Number(x.tax_rate) || 0, cost: Number(x.cost) || 0 });

/** El paso «marca y tamaño» de buscarProducto, contra el catálogo. null si no decide nada. */
async function porMarcaYTamanoEnCatalogo(turso, companyId, descripcion) {
    if (!tamanosDeFactura(descripcion).size) return null;
    const filas = await productosDeLaMarca(turso, companyId, descripcion);
    const mt = porMarcaYTamano(descripcion, filas);
    if (!mt) return null;
    if (mt.producto) {
        const [f] = await fichasDe(turso, companyId, [mt.producto.id]);
        return f ? { ...f, porTamano: true, alternativas: [] } : null;
    }
    const fichas = await fichasDe(turso, companyId, mt.candidatos.map((c) => c.id));
    // Lo que los separa, para decirlo: «Desechable».
    const dePalabras = fichas.map((f) => new Set(palabrasClave(f.name)));
    const distintas = [...new Set(dePalabras.flatMap((s) => [...s]))].filter((w) => !dePalabras.every((s) => s.has(w)));
    return {
        ambiguo: true,
        motivo: distintas.length
            ? `hay ${fichas.length} del mismo tamaño y la factura no dice si es «${distintas.join('» o «')}»; elige cuál`
            : `hay ${fichas.length} productos iguales en el catálogo; elige cuál`,
        candidatos: fichas.map(comoCandidato),
    };
}

/**
 * Los productos del catálogo que Luna puede mirar para un renglón que quedó
 * afuera (Fase 3d): los de la marca, primero los del mismo tamaño. Hasta 12.
 */
export async function candidatosParaLuna(turso, companyId, descripcion, ya = []) {
    const filas = await productosDeLaMarca(turso, companyId, descripcion);
    const tamanos = tamanosDeFactura(descripcion);
    const enFactura = new Set(palabrasClave(descripcion));
    const nota = (f) => {
        const t = tamanoDeCatalogo(f.name);
        const comunes = palabrasClave(f.name).filter((w) => enFactura.has(w)).length;
        return (t != null && tamanos.has(t) ? 100 : 0) + comunes;
    };
    const ordenados = filas.filter((f) => nota(f) > 0).sort((a, b) => nota(b) - nota(a));
    const ids = [...new Set([...ya.map((c) => Number(c.id)), ...ordenados.map((f) => f.id)])].slice(0, 12);
    return (await fichasDe(turso, companyId, ids)).map(comoCandidato);
}

/**
 * Cuántas unidades vendibles trae un bulto, según cómo está escrito el renglón.
 *
 * "Salchicha Sureña Refrigerado Vacio 12x5u" → {12, 5, 60}: puede ser una caja
 * de 12 paquetes, de 5, o de 60 salchichas sueltas. Cuál de las tres es depende
 * de qué vende el local, y eso lo dice el costo guardado del producto, no el
 * papel. Acá solo se juntan los candidatos.
 */
function candidatosDeEmpaque(texto) {
    if (!texto) return [];
    // 12x5u · 20x3 · 1*6*5 · 10 UND · x56
    const numeros = String(texto).match(/\d+(?:[.,]\d+)?/g) || [];
    const factores = numeros.map(n => Math.round(Number(String(n).replace(',', '.')))).filter(n => n >= 2 && n <= 1000);
    const candidatos = new Set(factores);
    for (let i = 0; i < factores.length; i++) {
        for (let j = i + 1; j < factores.length; j++) candidatos.add(factores[i] * factores[j]);
    }
    return [...candidatos].filter(n => n >= 2 && n <= 10000);
}

/**
 * ¿Este renglón viene por caja?
 *
 * La factura de Agrosuper trae "Salchicha Sureña ... 12x5u · UNI 1 · VALOR
 * 7.710". Entró como 1 unidad de $7.710, pero lo que llegó son 12 paquetes de
 * $642,5 — que es EXACTAMENTE el costo que ese producto tiene en el catálogo.
 *
 * Dos pistas independientes, y se exige que coincidan para tocar la cantidad:
 *   · el costo guardado del producto: 7.710 ÷ 642,5 = 12 justo;
 *   · el armado escrito en el renglón o lo que el producto ya tenga en
 *     `units_per_box`.
 * Si solo una de las dos aparece, no se cambia nada: se sugiere y decide la
 * persona, que es la que tiene el papel en la mano.
 */
function detectarBulto({ costoLinea, costoCatalogo, unitsPerBox, empaque }) {
    const candidatos = candidatosDeEmpaque(empaque);
    const guardado = Number(unitsPerBox) || 0;
    const base = Number(costoCatalogo) || 0;
    if (!(costoLinea > 0)) return null;

    let porCosto = null;
    if (base > 0) {
        const razon = costoLinea / base;
        // El costo del renglón es el que ya tiene el producto: viene por unidad y
        // no hay nada que repartir. Sin esto, un renglón que dice "(56 unid)" en
        // el nombre se proponía como caja de 56 estando perfecto.
        if (razon <= 1.1) return null;
        const entero = Math.round(razon);
        // 2% de tolerancia: el costo del catálogo puede venir de una compra con
        // otro redondeo, no tiene que dar exacto al peso.
        if (entero >= 2 && Math.abs(razon - entero) <= entero * 0.02) porCosto = entero;
    }

    const porNombre = porCosto && (candidatos.includes(porCosto) || guardado === porCosto)
        ? porCosto
        : (guardado >= 2 ? guardado : null);

    if (porCosto && porNombre === porCosto) return { unidades: porCosto, seguro: true };
    if (porCosto) return { unidades: porCosto, seguro: false, motivo: 'el costo guardado del producto da ese factor, pero el renglón no lo dice' };
    // Por el nombre solo se sugiere cuando NO hay costo guardado con qué
    // comparar: si lo hay y no dio factor, el renglón no es una caja.
    if (base <= 0 && candidatos.length === 1 && candidatos[0] >= 2) {
        return { unidades: candidatos[0], seguro: false, motivo: 'lo dice el nombre del renglón, pero el producto no tiene costo guardado para confirmarlo' };
    }
    return null;
}

async function supplierOrderFromInvoice(turso, companyId, session, {
    proveedor, rut = null, lineas = [], numeroFactura = null,
    // Facturas Fase 2 (migración 0050): los modelos que la IA tuvo a la vista y
    // la clave del que dijo usar. Sin modelos, todo es como antes.
    modelos = [], modeloElegido = null,
    // Fase 2b, «Probar el modelo»: se lee la factura entera con un modelo que
    // todavía no se guardó, y se muestra cómo quedaría. No crea el pedido ni
    // toca fichas ni memoria. El proveedor es el del modelo que se prueba.
    simular = false, supplierIdForzado = null,
    // Fase 3b: los totales del pie, para repartir y comprobar los impuestos con
    // lo que el modelo aprendió con Luna.
    totales = null, impuestosPie = [],
    // Fase 3d: lo que eligió Luna para los renglones que el catálogo no
    // resolvió solo (Map renglón → { productId, seguro, motivo }; ver
    // emparejarConLuna.js). Sin esto, todo como antes.
    elecciones = null,
    // Fase 3e: la factura tal cual, ya preparada (prepararLectura): sus columnas
    // con la función de cada una y el resumen recuadro por recuadro.
    impresa = null,
}) {
    if (!Array.isArray(lineas) || lineas.length === 0) {
        return { success: false, error: 'La factura no trae renglones' };
    }

    // Proveedor: por el RUT impreso, y si no, por el nombre (ver
    // identificarProveedor). Si no se sabe, el pedido se crea igual sin
    // vincularlo, porque perder la factura entera por eso sería peor; la
    // pantalla pregunta de quién es y lo vincula después.
    let quien = null;
    if (supplierIdForzado) {
        const s = (await turso.execute({
            sql: 'SELECT id, name FROM suppliers WHERE id = ? AND company_id = ?',
            args: [Number(supplierIdForzado), companyId],
        })).rows[0];
        if (!s) return { success: false, error: 'Ese proveedor no es de esta empresa' };
        quien = { id: Number(s.id), name: s.name, por: 'elegido', rut: null, sugerido: null, conRut: false };
    } else {
        quien = await identificarProveedor(turso, companyId, { rut, nombre: proveedor });
    }
    const supplierId = quien.id || null;
    const supplierName = quien.name || proveedor || 'Sin proveedor';
    // El modelo solo vale si es del proveedor que se reconoció acá: la IA no
    // decide sola de quién es la factura (ver resolverModelo).
    const { modelo, descartado: modeloDescartado } = resolverModelo(modelos, modeloElegido, supplierId);
    const exenta = modelo?.taxMode === 'exenta';
    let ivaEnCero = 0;
    // Renglones cuyo costo armó el sistema con las columnas del modelo (Fase 2b).
    let costosPorModelo = 0;
    // Vinieron en cajas según el modelo, pero el producto no tiene guardado cuántas trae.
    const cajasSinDato = [];
    // Lo viejo sin proveedor se pasa a este solo cuando el RUT lo confirma: un
    // nombre parecido no alcanza para mudar la memoria de lugar.
    const adoptar = new Set();

    const items = [];
    const sinEmparejar = [];
    // Fase 2b: con los números impresos de cada renglón (precio, descuento,
    // neto), la cantidad se revisa antes de todo: precio × cantidad −
    // descuento tiene que dar el neto. Sin esos números no cambia nada.
    const revisadas = corregirCantidades(lineas);
    const corregidas = [...revisadas.corregidas];
    lineas = revisadas.lineas;
    // Fase 3b: con lo aprendido, el costo de cada renglón lo arma el motor —neto,
    // flete y los impuestos que no se recuperan, con la tasa de cada producto— y
    // el reparto se compara con el pie. Lo que no cierra queda como duda en el
    // renglón, para revisarlo antes de pasar a compra.
    const conAprendizaje = Boolean(modelo?.learning?.productos?.length || modelo?.learning?.impuestos?.length);
    const aprendido = conAprendizaje
        ? costosConAprendizaje({ lineas, totales, impuestosPie, aprendizaje: modelo.learning, exenta, columnas: impresa?.columnas || null })
        : null;
    const dudaDe = aprendido ? dudasPorRenglon(aprendido) : () => '';
    const avisosDeLaFactura = avisosDeColumnas({ lineas, impresa, conAprendizaje, partes: modelo?.costParts || [] });
    // Lo que cada renglón lleva de impuestos dentro del costo, para no contarlos
    // dos veces si el producto ya los suma en su ficha.
    const impuestoDelRenglon = new Map();
    // Renglones que vinieron por caja: convertidos (porCaja) o a confirmar (sugerencias).
    const porCaja = [];
    const sugerencias = [];
    for (const [k, l] of lineas.entries()) {
        // Número de renglón en la factura (1, 2, 3…). Con él, el pedido se lee en
        // el mismo orden que el papel, y un renglón que se engancha a mano después
        // vuelve a su lugar en vez de irse al final (ver supplierOrderAddItems).
        const renglon = k + 1;
        let costo = Number(l.costo) || 0;
        // Fase 2b: con un modelo que dice de qué columnas sale el costo (en Coca
        // Cola, neto + flete), el costo lo arma el sistema con los números
        // impresos; la IA solo los copió. Y si la cantidad viene como
        // cajas/sueltas («1/3»), las sueltas se suman al pasar a unidades.
        const fila = aprendido?.filas[k];
        // Fase 3d: el costo de compra, el mismo que mostró la sesión con Luna:
        // lleva también el impuesto que falta saber si la empresa recupera.
        const totalModelo = fila?.costo != null
            ? (fila.costoCompra ?? fila.costo)
            : (modelo?.costParts?.length ? costoDelRenglon(l, modelo.costParts) : null);
        const impuestoEnCosto = fila?.costo != null
            ? Math.round(((fila.noRecuperables || 0) + (fila.pendientes || 0)) * 100) / 100
            : (totalModelo != null && modelo.costParts.includes('adicional') ? Math.max(0, Number(l.adicional) || 0) : 0);
        const dudaCosto = dudaDe(renglon);
        // Fase 3e: lo que se paga por este renglón y no va en su costo (un
        // depósito, un impuesto que se recupera, un cargo por confirmar), y el IVA
        // tal como viene impreso. Con eso el pedido da el total de la factura.
        const aparte = !fila ? [] : [
            ...fila.cargos.filter((c) => !c.esCosto).map((c) => {
                const suyo = (l.cargos || []).find((x) => x.nombre === c.nombre);
                return { nombre: c.nombre, monto: c.monto, ...(c.columna ? { columna: suyo?.columna || c.nombre } : {}), ...(suyo?.enCosto === 'depende' ? { porConfirmar: true } : {}) };
            }),
            ...fila.impuestos.filter((x) => x.recuperable === 'si' && !esElIva(modelo, x.clave)).map((x) => ({ nombre: x.nombre, monto: x.monto })),
        ];
        const cajaAprendida = aprendido?.renglones[k]?.conocido ? aprendido.renglones[k].unidadesPorCaja : null;
        const sueltas = modelo?.quantityFormat === 'cajas_sueltas' ? Math.max(0, Number(l.sueltas) || 0) : 0;
        const soloSueltas = sueltas > 0 && !(Number(l.cantidad) > 0);
        // La cantidad se verifica contra el TOTAL impreso del renglón, que es el
        // único dato que no depende de interpretar columnas.
        //
        // Por qué: hay facturas con dos columnas de cantidad —unidades y kilos— y
        // el precio puede ser por kilo o por unidad en el mismo documento. En la
        // factura de Agrosuper del 2-oct-2026, "Pechuga de pollo deshuesada" venía
        // como UNI 2 · KILOS 20,290 · PRECIO 3.451 · VALOR 70.021: se leyó
        // cantidad 2 y el renglón entró por $6.902 en vez de $70.021, porque ahí
        // el precio es por kilo. Dos líneas más abajo, en cambio, el mismo
        // formato se cobra por unidad.
        //
        // Con el total impreso la duda se resuelve sola: la cantidad correcta es
        // la que, multiplicada por el costo, da ese total.
        let cantidad = Number(l.cantidad) || 0;
        let totalImpreso = Number(l.totalLinea) || 0;
        if (totalModelo != null) {
            costosPorModelo++;
            // La cantidad ya viene revisada con el precio impreso (ver
            // corregirCantidades, al principio).
            if (soloSueltas) cantidad = sueltas;    // «0/3»: ya son unidades
            costo = cantidad > 0 ? totalModelo / cantidad : 0;
            totalImpreso = 0;                        // el costo sale del total: no hay nada que revisar abajo
        }
        if (totalImpreso > 0 && costo > 0) {
            const calculado = cantidad * costo;
            // 2% de tolerancia: los redondeos del papel (centavos por kilo) no
            // son un error de lectura.
            if (Math.abs(calculado - totalImpreso) > totalImpreso * 0.02) {
                const corregida = Math.round((totalImpreso / costo) * 1000) / 1000;
                if (corregida > 0) {
                    corregidas.push({ descripcion: l.descripcion, leida: cantidad, usada: corregida, totalImpreso });
                    cantidad = corregida;
                }
            }
        }
        if (cantidad <= 0 || costo <= 0) {
            sinEmparejar.push({ renglon, descripcion: l.descripcion, motivo: 'sin cantidad o sin costo' });
            continue;
        }
        let p = await buscarProducto(turso, companyId, l.descripcion, l.codigo, supplierId);
        if (p?.aliasSinProveedor && quien.por === 'rut') adoptar.add(p.aliasSinProveedor);
        // Fase 3d: lo que Luna identificó para un renglón que el catálogo no
        // resolvió solo. Si está segura, entra marcado «Luna»; si no, queda
        // afuera con su sugerencia primero.
        const luna = (!p || p.ambiguo) && elecciones?.get ? elecciones.get(renglon) : null;
        if (luna?.seguro) {
            const [f] = await fichasDe(turso, companyId, [luna.productId]);
            if (f) p = { ...f, luna: true, motivoLuna: luna.motivo, alternativas: [] };
        }
        // ¿Cuántas unidades trae el bulto si el renglón es ESTE producto? La misma
        // regla para lo que se empareja solo y para lo que se elige a mano.
        const bultoDe = (x) => (sueltas > 0 ? null : bultoSegunModelo(detectarBulto({
            costoLinea: costo,
            costoCatalogo: x.cost,
            unitsPerBox: x.units_per_box,
            empaque: l.empaque || l.descripcion,
        }), x, costo, modelo?.quantityUnit, l.empaque, l.descripcion, cajaAprendida));
        const cajaConSueltas = (x) => (Number(x.units_per_box) >= 2 ? Number(x.units_per_box)
            : (unidadesDelEmpaque(l.empaque) || unidadesDelEmpaque(l.descripcion)));
        const totalRenglon = totalModelo ?? costo * cantidad;
        // Lo que se paga por el renglón, con su IVA: el impreso si es el de esta
        // base; si no, la tasa. Los otros impuestos no llevan IVA.
        const totalConIva = (tasa) => {
            const cargos = aparte.filter((x) => x.columna || x.nombre === 'Flete').reduce((s, x) => s + x.monto, 0);
            const otros = aparte.reduce((s, x) => s + x.monto, 0) - cargos;
            const base = totalRenglon - impuestoEnCosto + cargos;
            const calculado = Math.round(base * tasa / 100);
            const impreso = Number(l.ivaMonto) || 0;
            return Math.round(base + impuestoEnCosto + otros + (tasa > 0 && impreso > 0 && Math.abs(impreso - calculado) <= 2 ? impreso : calculado));
        };
        const conceptosDe = (yaLoSuma) => {
            const imps = (fila?.impuestos || []).filter((x) => x.recuperable === 'no' || x.recuperable === 'preguntar')
                .map((x) => ({
                    nombre: x.nombre, tasa: x.tasa, monto: x.monto,
                    ...(/^deducida/.test(x.motivo) ? { deducida: true } : {}),
                    ...(x.recuperable === 'preguntar' ? { porConfirmar: true } : {}),
                }));
            // Si la ficha del producto ya suma ese impuesto, se paga igual pero no va en el costo.
            const fuera = [...aparte, ...(yaLoSuma ? imps.map(({ nombre, monto }) => ({ nombre, monto })) : [])];
            return { ...(imps.length && !yaLoSuma ? { impuestosEnCosto: imps } : {}), ...(fuera.length ? { aparte: fuera } : {}) };
        };
        // Cómo entraría ese producto si la persona lo elige: «1/3» son 9 unidades,
        // «0/3» son 3 (ya vienen en unidades), un pack de 6 son 6. Y sin el
        // impuesto si su ficha ya lo suma (`yaLoSuma`), para no contarlo dos veces.
        const comoEntra = (x, yaLoSuma) => {
            const n = sueltas > 0
                ? (soloSueltas ? null : cajaConSueltas(x))
                : (() => { const b = bultoDe(x); return b?.seguro ? b.unidades : null; })();
            const q = n ? Math.round((cantidad * n + sueltas) * 1000) / 1000 : cantidad;
            const impuesto = yaLoSuma ? 0 : impuestoEnCosto;
            const total = totalRenglon - (yaLoSuma ? impuestoEnCosto : 0);
            const tasa = exenta ? 0 : (l.iva != null ? Number(l.iva) : Number(x.tax_rate) || 0);
            return {
                cantidad: q, costo: Math.round((total / q) * 100) / 100, impuestoEnCosto: impuesto,
                ...(fila ? { total: totalConIva(tasa), ...conceptosDe(yaLoSuma) } : {}),
            };
        };
        // La caja aprendida, solo si este renglón cuenta cajas.
        const cajaDelRenglon = cajaAprendida >= 2 && modelo?.quantityUnit !== 'unidades' && !soloSueltas ? cajaAprendida : null;
        // Lo que necesita la pantalla para engancharlo a mano: cómo entraría cada
        // candidato y lo que sugiere Luna.
        const paraEnganchar = async (candidatos = []) => {
            let lista = candidatos;
            if (luna && !lista.some((c) => Number(c.id) === luna.productId)) {
                const [f] = await fichasDe(turso, companyId, [luna.productId]);
                if (f) lista = [comoCandidato(f), ...lista];
            }
            if (luna) lista = [...lista].sort((a, b) => (Number(b.id) === luna.productId) - (Number(a.id) === luna.productId));
            const idsLista = lista.map((c) => Number(c.id));
            const fichas = new Map((await fichasDe(turso, companyId, idsLista)).map((f) => [Number(f.id), f]));
            const suman = impuestoEnCosto > 0 ? await sumanImpuestoEnFicha(turso, companyId, idsLista) : new Set();
            return {
                ...(lista.length ? {
                    candidatos: lista.map((c) => {
                        const f = fichas.get(Number(c.id));
                        return {
                            ...c,
                            ...(f ? { entra: comoEntra(f, suman.has(Number(c.id))) } : {}),
                            ...(luna && Number(c.id) === luna.productId ? { sugerido: true } : {}),
                        };
                    }),
                } : {}),
                ...(luna ? { motivoLuna: luna.motivo } : {}),
                ...(cajaDelRenglon ? { unidadesPorCaja: cajaDelRenglon } : {}),
                costoUnidad: Math.round((totalRenglon / (cajaDelRenglon ? cantidad * cajaDelRenglon + sueltas : cantidad)) * 100) / 100,
                ...(aprendido?.renglones[k]?.sabido ? { sabido: aprendido.renglones[k].sabido } : {}),
            };
        };
        if (!p) {
            sinEmparejar.push({
                renglon, descripcion: l.descripcion, cantidad, costo,
                codigo: l.codigo || null,
                iva: exenta ? 0 : (l.iva != null ? Number(l.iva) : null),
                motivo: luna ? 'Luna cree que es este, pero no está segura; confírmalo' : 'no está en el catálogo',
                ...(await paraEnganchar([])),
                ...(dudaCosto ? { dudaCosto } : {}),
                ...(impuestoEnCosto > 0 ? { impuestoEnCosto } : {}),
            });
            continue;
        }
        if (p.ambiguo) {
            sinEmparejar.push({
                renglon, descripcion: l.descripcion, cantidad, costo,
                codigo: l.codigo || null,
                // El IVA del renglón viaja con él: si después se engancha a mano
                // desde la pantalla, el costo con impuesto tiene que salir del
                // que traía la factura, no del que el producto tenga en su ficha.
                iva: exenta ? 0 : (l.iva != null ? Number(l.iva) : null),
                motivo: p.motivo || 'hay varios productos que le calzan igual; elige cuál',
                ...(await paraEnganchar(p.candidatos)),
                ...(dudaCosto ? { dudaCosto } : {}),
                ...(impuestoEnCosto > 0 ? { impuestoEnCosto } : {}),
            });
            continue;
        }
        // ── ¿Vino por caja? ──────────────────────────────────────────────
        // La factura cuenta bultos y el local vende paquetes. Ver detectarBulto.
        let cantidadFinal = cantidad;
        let costoFinal = costo;
        let unidadesPorCaja = null;
        // El modelo de la factura, si dice en qué viene la cantidad, es una
        // pista más (ver bultoSegunModelo).
        const bulto = bultoDe(p);
        if (sueltas > 0 && !soloSueltas) {
            // «1/3»: una caja y tres sueltas. Todo pasa a unidades con la caja
            // guardada del producto, o con la que dice el renglón («X06»).
            const n = cajaConSueltas(p);
            if (n) {
                unidadesPorCaja = n;
                cantidadFinal = Math.round((cantidad * n + sueltas) * 1000) / 1000;
                costoFinal = Math.round((totalRenglon / cantidadFinal) * 100) / 100;
                porCaja.push({
                    descripcion: l.descripcion, producto: p.name,
                    unidades: n, sueltas, cantidad: cantidadFinal, costo: costoFinal, porModelo: true,
                });
            } else {
                cajasSinDato.push({ productId: p.id, producto: p.name, descripcion: l.descripcion, sueltas });
            }
        } else if (bulto?.sinDato) {
            cajasSinDato.push({ productId: p.id, producto: p.name, descripcion: l.descripcion });
        } else if (bulto?.seguro) {
            unidadesPorCaja = bulto.unidades;
            cantidadFinal = Math.round(cantidad * bulto.unidades * 1000) / 1000;
            costoFinal = Math.round((costo / bulto.unidades) * 100) / 100;
            porCaja.push({
                descripcion: l.descripcion, producto: p.name,
                unidades: bulto.unidades, cantidad: cantidadFinal, costo: costoFinal,
                ...(bulto.porModelo ? { porModelo: true } : {}),
            });
            // Se guarda en la ficha para que la próxima factura entre sola. No
            // cuando lo decidió el modelo: la caja guardada a mano no se pisa
            // con una deducción. Ni cuando solo se está probando un modelo.
            if (!simular && !bulto.porModelo && Number(p.units_per_box) !== bulto.unidades) {
                try {
                    await turso.execute({
                        sql: 'UPDATE products SET units_per_box = ? WHERE id = ? AND company_id = ?',
                        args: [bulto.unidades, p.id, companyId],
                    });
                } catch { /* que no se caiga la carga de la factura por esto */ }
            }
        } else if (bulto) {
            sugerencias.push({
                productId: p.id, producto: p.name, descripcion: l.descripcion,
                unidades: bulto.unidades, motivo: bulto.motivo,
                cantidadActual: cantidad, costoActual: costo,
                cantidadPropuesta: Math.round(cantidad * bulto.unidades * 1000) / 1000,
                costoPropuesto: Math.round((costo / bulto.unidades) * 100) / 100,
            });
        }

        const cantidad2 = cantidadFinal;
        const costo2 = costoFinal;
        // Factura exenta según su modelo: IVA 0 aunque la IA haya puesto otro.
        if (exenta && Number(l.iva) > 0) ivaEnCero++;
        const tasa = exenta ? 0 : (l.iva != null ? Number(l.iva) : Number(p.tax_rate) || 0);
        // El IVA no se cobra sobre los otros impuestos: van aparte.
        const impuestoUnidad = cantidad2 > 0 ? impuestoEnCosto / cantidad2 : 0;
        const costoConIva = Math.round((costo2 - impuestoUnidad) * (1 + tasa / 100) + impuestoUnidad);
        if (impuestoEnCosto > 0) impuestoDelRenglon.set(items.length, impuestoEnCosto);
        items.push({
            id: p.id,
            name: p.name,
            sku: p.sku || '',
            renglon,
            // Lo que decía la factura antes de pasar a unidades (para «Probar el
            // modelo» y el resumen): cajas y cuántas trae cada una.
            cajas: soloSueltas ? 0 : cantidad,
            unidadesPorCaja,
            cost: costo2,
            costWithTax: costoConIva,
            quantity: cantidad2,
            taxRate: tasa,
            // Con IVA, igual que en "Realizar Pedido" (Orders.jsx). Antes acá se
            // guardaba el neto y el pedido nacido de una foto mostraba un total
            // 19% más bajo que el mismo pedido cargado a mano — y ese número es
            // el que después viaja a Compras.
            // Con lo aprendido, el total exacto del renglón en la factura.
            total: fila ? totalConIva(tasa) : costoConIva * cantidad2,
            // Se guarda cómo venía en la factura: al revisar en Compras, es lo
            // único que permite darse cuenta de un emparejamiento equivocado.
            desdeFactura: l.descripcion,
            // El código que el proveedor imprime en el renglón. Viaja hasta la
            // compra, que lo muestra y lo aprende al guardarse: así la próxima
            // factura de ese proveedor se empareja por código, sin adivinar.
            codigoProveedor: l.codigo ? String(l.codigo).trim() : null,
            alternativas: p.alternativas,
            // Cómo se resolvió: por lo aprendido, por nombre igual, o por
            // puntaje. Se muestra en el resumen para que se note cuándo la
            // memoria empezó a trabajar sola.
            comoSeEmparejo: p.luna ? 'Luna' : p.aprendido ? `aprendido por ${p.aprendido}` : (p.exacto ? 'nombre igual' : (p.porTamano ? 'marca y tamaño' : 'parecido')),
            ...(p.motivoLuna ? { motivoLuna: p.motivoLuna } : {}),
            // Fase 3b: los impuestos que entraron al costo, con su tasa, y lo que
            // hay que revisar antes de pasarlo a compra.
            // Fase 3e: y lo que se paga aparte del costo.
            ...conceptosDe(false),
            // Cada concepto del renglón por separado, como en el papel.
            ...(fila ? {
                desglose: {
                    neto: fila.neto, descuento: fila.descuento || 0, flete: Math.max(0, Number(l.flete) || 0), iva: Number(l.ivaMonto) || 0,
                    adicional: Math.max(0, Number(l.adicional) || 0), costo: fila.costoCompra ?? fila.costo,
                },
            } : {}),
            ...(dudaCosto ? { dudaCosto } : {}),
        });
    }

    // Un producto que ya suma sus impuestos en la ficha («Otros impuestos»,
    // migración 0037) no los lleva también en el costo: se contarían dos veces.
    const enFicha = [];
    if (impuestoDelRenglon.size) {
        const ids = [...new Set([...impuestoDelRenglon.keys()].map((i) => Number(items[i].id)))];
        let extras = new Map();
        try {
            const r = await turso.execute({
                sql: `SELECT id, extra_taxes FROM products WHERE company_id = ? AND id IN (${ids.map(() => '?').join(', ')})`,
                args: [companyId, ...ids],
            });
            extras = new Map(r.rows.map((f) => [Number(f.id), f.extra_taxes]));
        } catch { /* sin la columna (antes de la 0037), nadie los suma en la ficha */ }
        for (const [i, impuesto] of impuestoDelRenglon) {
            const it = items[i];
            if (!(tasaExtra(extras.get(Number(it.id))) > 0)) continue;
            const q = Number(it.quantity) || 0;
            if (!(q > 0)) continue;
            it.cost = Math.round(((it.cost * q - impuesto) / q) * 100) / 100;
            it.costWithTax = Math.round(it.cost * (1 + (Number(it.taxRate) || 0) / 100));
            if (it.impuestosEnCosto?.length) {
                // Se paga igual: sigue en el total del pedido, aparte del costo.
                it.aparte = [...(it.aparte || []), ...it.impuestosEnCosto.map(({ nombre, monto }) => ({ nombre, monto }))];
            } else it.total = it.costWithTax * q;
            delete it.impuestosEnCosto;
            impuestoDelRenglon.delete(i);
            enFicha.push({ producto: it.name, impuesto });
        }
    }
    const impuestosEnCosto = [...impuestoDelRenglon.values()].reduce((s, v) => s + v, 0);
    // Lo que se le muestra a la persona del costo armado con lo aprendido.
    const costoAprendido = aprendido ? {
        estado: aprendido.estado,
        impuestos: aprendido.impuestos,
        nuevos: aprendido.nuevos,
        dudas: aprendido.dudas.map((d) => ({ ...d, descripcion: d.renglon ? lineas[d.renglon - 1]?.descripcion || '' : null })),
        avisos: [...aprendido.avisos, ...avisosDeLaFactura],
        enFicha,
    } : (enFicha.length || avisosDeLaFactura.length ? { estado: 'ok', impuestos: [], nuevos: [], dudas: [], avisos: avisosDeLaFactura, enFicha } : null);
    // La factura tal como está en el papel, con las columnas de este proveedor.
    const facturaImpresa = impresa?.columnas ? {
        ...reconstruirFactura({ columnas: impresa.columnas, renglones: lineas, pie: impresa.pie, totales }),
        numero: numeroFactura ? String(numeroFactura).trim() : null, fecha: impresa.fecha || null, modelo: modelo?.name || null,
    } : null;

    // Lo que la pantalla necesita para decir de quién es la factura y, si hace
    // falta, preguntarlo una vez y guardar el RUT.
    const proveedorFactura = {
        por: quien.por,
        rut: quien.rut,
        // El RUT se ofrece para guardar cuando se leyó y todavía no es de nadie.
        preguntar: Boolean(quien.rut) && quien.por !== 'rut' && quien.conRut,
        // Si no se supo de quién es pero la IA usó el modelo de un proveedor,
        // ese queda sugerido: no se aplica, pero se pregunta con él marcado.
        sugerido: quien.sugerido || (quien.id ? { id: quien.id, name: quien.name } : null)
            || (modeloDescartado?.motivo === 'sin_proveedor' && modeloDescartado.proveedor
                ? { id: modeloDescartado.proveedorId, name: modeloDescartado.proveedor } : null),
        impreso: proveedor || null,
    };
    const modeloFactura = modelo ? {
        id: modelo.id, nombre: modelo.name, proveedor: modelo.supplierName || supplierName,
        cantidadEn: modelo.quantityUnit, iva: modelo.taxMode, ivaEnCero,
        // Fase 2b: de qué columnas salió el costo y en cuántos renglones.
        costo: modelo.costParts || [], costosPorModelo,
        formatoCantidad: modelo.quantityFormat || 'numero',
        conAprendizaje,
    } : null;

    if (items.length === 0) {
        return { success: false, error: 'Ningún renglón se pudo emparejar con el catálogo', sinEmparejar, proveedorFactura, modeloFactura, costoAprendido, facturaImpresa };
    }

    const resumenItems = items.map(i => ({
        renglon: i.renglon, producto: i.name, desdeFactura: i.desdeFactura,
        cantidad: i.quantity, costo: i.cost, comoSeEmparejo: i.comoSeEmparejo,
        cajas: i.cajas, unidadesPorCaja: i.unidadesPorCaja,
        ...(i.impuestosEnCosto ? { impuestos: i.impuestosEnCosto } : {}),
        ...(i.dudaCosto ? { dudaCosto: i.dudaCosto } : {}),
        ...(i.motivoLuna ? { motivoLuna: i.motivoLuna } : {}),
        ...(i.aparte ? { aparte: i.aparte } : {}),
    }));
    // Con todo cargado y solo pesos de redondeo de diferencia, el total es el impreso.
    const suma = items.reduce((s, i) => s + i.total, 0);
    const totalImpreso = Number(totales?.total) || 0;
    const total = aprendido && !sinEmparejar.length && totalImpreso > 0 && Math.abs(totalImpreso - suma) <= items.length + 1 ? totalImpreso : suma;
    // Esos pesos quedan en el renglón más grande: los renglones suman el total, y
    // la compra que nazca de este pedido también.
    if (total !== suma) {
        const mayor = items.reduce((a, b) => (b.total > a.total ? b : a));
        mayor.total = Math.round((mayor.total + total - suma) * 100) / 100;
    }
    // El neto se calcula aparte solo para poder compararlo contra el neto
    // impreso en la factura: es el control de si entró todo o quedó algo afuera.
    const totalNeto = items.reduce((s, i) => s + i.cost * i.quantity, 0);

    // «Probar el modelo»: cómo quedaría, sin crear nada.
    if (simular) {
        return {
            success: true, simulado: true, pedidoId: null,
            proveedor: supplierName, supplierId: supplierId || null, proveedorFactura,
            numeroFactura: numeroFactura ? String(numeroFactura).trim() : null,
            emparejados: items.length, total, totalNeto, items: resumenItems,
            corregidas, porCaja, sugerencias, sinEmparejar, modeloFactura, modeloDescartado, cajasSinDato,
            costoAprendido, impuestosEnCosto, facturaImpresa,
        };
    }

    for (const aliasId of adoptar) {
        try {
            await turso.execute({
                sql: 'UPDATE product_supplier_aliases SET supplier_id = ? WHERE id = ? AND company_id = ? AND supplier_id IS NULL',
                args: [supplierId, aliasId, companyId],
            });
        } catch { /* que no se caiga la carga de la factura por esto */ }
    }

    // El número de factura queda guardado para poder detectar la misma foto
    // cargada dos veces, y para volver del pedido al papel cuando algo no cuadra.
    const folio = numeroFactura ? String(numeroFactura).trim() : null;
    const result = await turso.execute({
        sql: `INSERT INTO supplier_orders (
                company_id, user_id, supplier_id, supplier_name, seller_name,
                total_amount, items, status, created_at, expected_delivery_date,
                invoice_number
              ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?) RETURNING id`,
        args: [companyId, session?.uid ?? null, supplierId, supplierName, null,
            total, JSON.stringify(items), nowIso(), null, folio || null],
    });

    return {
        success: true,
        pedidoId: Number(result.rows[0].id),
        proveedor: supplierName,
        // Se devuelve para poder anotar de qué proveedor viene cada equivalencia
        // que la persona corrija en la pantalla.
        supplierId: supplierId || null,
        proveedorFactura,
        numeroFactura: folio,
        emparejados: items.length,
        total,
        totalNeto,
        items: resumenItems,
        // Renglones donde la cantidad leída no daba el total impreso y se usó la
        // que sí lo da. Se devuelven para poder mostrarlos: es un renglón que
        // conviene mirar en el papel.
        corregidas,
        porCaja,
        sugerencias,
        sinEmparejar,
        // Facturas Fase 2: con qué modelo se leyó, el que se descartó y lo que
        // vino en cajas sin saber cuántas trae.
        modeloFactura,
        modeloDescartado,
        cajasSinDato,
        // Fase 3b: el costo armado con lo aprendido (impuestos repartidos, productos
        // nuevos, dudas) y cuánto de lo cargado son impuestos, para comparar
        // con el neto impreso.
        costoAprendido,
        impuestosEnCosto,
        facturaImpresa,
    };
}

/** ¿Esa clave es la del IVA en lo aprendido? El IVA va en su propia línea. */
const esElIva = (modelo, clave) => (modelo?.learning?.impuestos || []).some((i) => i.esIva && i.clave === clave);

/**
 * Lo que la factura trae y no entra en el costo sin que nadie lo haya decidido
 * (Fase 3e): una columna con montos que no se sabe qué es y, sin un modelo
 * estudiado, el impuesto adicional impreso en los renglones. Ningún valor se
 * descarta callado.
 */
function avisosDeColumnas({ lineas, impresa, conAprendizaje, partes }) {
    const plata = (v) => '$' + new Intl.NumberFormat('es-CL', { maximumFractionDigits: 2 }).format(v);
    const out = [];
    for (const e of impresa?.sinIdentificar || []) {
        out.push(`La columna «${e}» trae valores y todavía no se sabe qué función cumple: no se sumó al costo. Está en la factura reconstruida; confírmala en Proveedores → Modelos.`);
    }
    for (const x of cargosDelPie(impresa?.pie, lineas)) {
        out.push(`El resumen cobra ${plata(x.valor)} de «${x.etiqueta}»: va aparte, no en el costo de los productos.`);
    }
    if (!conAprendizaje && !partes.includes('adicional')) {
        const suma = lineas.reduce((s, l) => s + Math.max(0, Number(l?.adicional) || 0), 0);
        if (suma > 0) out.push(`La factura trae ${plata(suma)} de impuesto adicional en sus productos y no está en el costo: enséñale esta factura a Luna en Proveedores → Modelos.`);
    }
    return out;
}

// Se acuerda de cómo escribe el proveedor un producto.
//
// Se llama cuando la persona corrige un renglón que quedó ambiguo: ella ya
// resolvió la duda, y esa respuesta es información que no se puede deducir de
// ningún lado. Guardarla es la diferencia entre volver a preguntar lo mismo
// todos los meses y que la próxima factura entre sola.
//
// Se guardan las dos llaves cuando están: el código del proveedor (la fuerte,
// no cambia aunque cambien el nombre) y el texto compactado. Van al grupo de
// ese proveedor (migración 0049). Si la equivalencia ya existía apuntando a
// otro producto, se pisa — corregir de nuevo tiene que poder arreglar una
// corrección equivocada.
async function productAliasLearn(turso, companyId, session, { productId, codigo, texto, supplierId }) {
    if (!productId) return { success: false, error: 'Falta el producto' };

    const codigoLimpio = codigo ? String(codigo).trim().slice(0, 64) : null;
    const textoCompacto = compacto(texto).slice(0, 120) || null;
    if (!codigoLimpio && !textoCompacto) {
        return { success: false, error: 'No hay nada que recordar de ese renglón' };
    }

    const p = await turso.execute({
        sql: 'SELECT id FROM products WHERE id = ? AND company_id = ?',
        args: [productId, companyId],
    });
    if (!p.rows[0]) return { success: false, error: 'Ese producto no es de esta empresa' };

    const prov = await proveedorDeLaEmpresa(turso, companyId, supplierId);
    const datos = { productId, supplierId: prov, source: 'aprendido', siChoca: 'mover' };
    if (codigoLimpio) await recordarAlias(turso, companyId, session, { ...datos, campo: 'alias_code', valor: codigoLimpio });
    if (textoCompacto) await recordarAlias(turso, companyId, session, { ...datos, campo: 'alias_text', valor: textoCompacto });

    return { success: true, recordado: { codigo: codigoLimpio, texto: textoCompacto } };
}

// El proveedor que manda la pantalla, solo si es de esta empresa.
async function proveedorDeLaEmpresa(turso, companyId, supplierId) {
    const id = Number(supplierId) || null;
    if (!id) return null;
    const r = await turso.execute({
        sql: 'SELECT id FROM suppliers WHERE id = ? AND company_id = ?',
        args: [id, companyId],
    });
    return r.rows[0] ? id : null;
}

// ─────────────────────────────────────────────────────────────────
// Códigos de proveedor escritos A MANO desde la ficha del producto.
//
// Van a la misma tabla que los que el sistema aprende solo al corregir una
// factura, y por eso funcionan igual de bien: escribir acá el código que el
// proveedor imprime hace que la próxima factura de ese proveedor entre sola.
// La tabla ya tenía previsto este caso con `source = 'manual'`; lo único que
// faltaba era la pantalla.
// ─────────────────────────────────────────────────────────────────

/** Los códigos y textos que tiene atados un producto. */
async function productAliasesList(turso, companyId, session, { productId }) {
    if (!productId) return { success: false, error: 'Falta el producto' };
    const r = await turso.execute({
        sql: `SELECT a.id, a.alias_code, a.alias_text, a.source, a.supplier_id, a.created_at,
                     s.name AS supplier_name
              FROM product_supplier_aliases a
              LEFT JOIN suppliers s ON s.id = a.supplier_id AND s.company_id = a.company_id
              WHERE a.company_id = ? AND a.product_id = ?
              ORDER BY a.alias_code IS NULL, a.created_at DESC`,
        args: [companyId, productId],
    });
    return { success: true, rows: r.rows };
}

/**
 * Agrega un código a mano.
 *
 * Dentro de un proveedor, un código es UN producto —si la factura de Carozzi
 * dice 390065281, es uno solo—. Si ese código de ese proveedor ya estaba en
 * otro producto, se MUEVE (igual que cuando alguien corrige dos veces un renglón
 * mal emparejado) pero se avisa de dónde vino, para que nadie se entere por
 * casualidad de que se lo sacó a otro producto. El mismo número en OTRO
 * proveedor es otra cosa y no se toca (migración 0049).
 */
async function productAliasAdd(turso, companyId, session, { productId, codigo, supplierId }) {
    if (!productId) return { success: false, error: 'Falta el producto' };

    const limpio = codigo ? String(codigo).trim().slice(0, 64) : '';
    if (!limpio) return { success: false, error: 'Escribí el código del proveedor' };

    const p = await turso.execute({
        sql: 'SELECT id FROM products WHERE id = ? AND company_id = ?',
        args: [productId, companyId],
    });
    if (!p.rows[0]) return { success: false, error: 'Ese producto no es de esta empresa' };

    const prov = await proveedorDeLaEmpresa(turso, companyId, supplierId);
    const r = await recordarAlias(turso, companyId, session, {
        productId, supplierId: prov, campo: 'alias_code', valor: limpio, source: 'manual', siChoca: 'mover',
    });
    if (r.mismo) return { success: false, error: 'Ese producto ya tiene ese código' };

    return { success: true, codigo: limpio, movidoDe: r.movidoDe || null };
}

/** Saca un código (o un texto aprendido) de un producto. */
async function productAliasDelete(turso, companyId, session, { id }) {
    if (!id) return { success: false, error: 'Falta el código a borrar' };
    await turso.execute({
        sql: 'DELETE FROM product_supplier_aliases WHERE id = ? AND company_id = ?',
        args: [id, companyId],
    });
    return { success: true };
}

// `buscarProducto` se exporta para poder medirlo contra el catálogo real sin
// crear pedidos de prueba: es la pieza que decide si un renglón entra solo, si
// hay que preguntar o si no está, y equivocarse ahí desajusta el stock.
export { supplierOrderFromInvoice, buscarProducto };

export const purchaseActions = {
    invoicePayFull,
    invoicePayPartial,
    supplierCreate,
    supplierUpdate,
    supplierDelete,
    supplierRutAgregar,
    supplierOrdersFetch,
    supplierOrderCreate,
    supplierOrderSetStatus,
    supplierOrderAddItems,
    supplierOrderSetItemPack,
    supplierOrderDelete,
    supplierOrderFactura,
    supplierOrderCargo,
    purchaseCreate,
    purchasesFetch,
    purchaseDetails,
    purchaseDelete,
    supplierPurchaseSummaryGet,
    productAliasLearn,
    productAliasesList,
    productAliasAdd,
    productAliasDelete,
};
