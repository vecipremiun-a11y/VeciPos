// Venta server-side (Fase 1 · Paso 10) — CORAZÓN del POS.
//
// saleCommit ejecuta la fase crítica que antes corría en el navegador con el
// token de Turso: validación de crédito, lecturas frescas de productos/lotes,
// pre-cálculo FEFO y la transacción (INSERT venta + UPDATEs con guardas de
// concurrencia + audit). La lógica se portó TAL CUAL de useStore.addSale —
// mismas reglas, mismos mensajes de error, mismas guardas `stock >= ?`.
//
// El cliente conserva: rama offline (Dexie), estado local optimista, sync
// WooCommerce, impresión, cola failsafe y el trigger de emisión SII.
// Para eso, esta acción DEVUELVE los pre-cálculos (itemsToProcess,
// productsToUpdate, lotsToUpdate, productsInfo) y los flags de sii_config.

import { mirrorSaleItems } from '../../src/lib/itemNormalization.js';
import { PRODUCT_COLS_SIN_IMAGEN } from './reportActions.js';
import { cupoCredito, textoSinCupo } from '../../src/lib/creditoCliente.js';

/** Margen que se le perdona al reloj del equipo por adelantado (5 min). */
const DESFASE_FUTURO_MS = 5 * 60 * 1000;
/** Una venta encolada más de 30 días es un reloj roto, no una venta vieja. */
const ANTIGUEDAD_MAX_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Devuelve la fecha del cobro en ISO, o la del servidor si la que manda el
 * navegador no es creíble. NUNCA lanza: ante cualquier duda, la del servidor.
 *
 * Se le cree al cliente a propósito —es el único que sabe a qué hora se cobró
 * de verdad— pero acotado: un reloj mal puesto no puede mandar una venta al
 * futuro ni al año pasado, porque eso ensucia cierres de caja y reportes ya
 * cerrados.
 */
export function fechaDelCobro(valor, ahora = Date.now()) {
    if (typeof valor !== 'string' || valor.length < 10 || valor.length > 40) {
        return new Date(ahora).toISOString();
    }
    const t = Date.parse(valor);
    if (!Number.isFinite(t)) return new Date(ahora).toISOString();
    if (t > ahora + DESFASE_FUTURO_MS) return new Date(ahora).toISOString();
    if (t < ahora - ANTIGUEDAD_MAX_MS) return new Date(ahora).toISOString();
    return new Date(t).toISOString();
}

/**
 * Despierta el camino de escritura de la base, para que no lo pague una venta.
 *
 * Qué se midió contra producción el 4-sep-2026: las LECTURAS contestan en
 * ~130 ms siempre. Las ESCRITURAS, en cambio, cuestan ~260 ms cuando el nodo
 * primario está despierto, pero la PRIMERA después de un rato sin escribir
 * costó 10.582 ms. Diez segundos y medio. Una venta que caiga justo ahí se pasa
 * del límite de 12 s del navegador y termina en la cola offline —no se pierde,
 * pero la cajera espera y la venta no queda registrada al toque.
 *
 * Verificado que es de la BASE y no de la conexión: apenas despierta, una
 * conexión recién creada escribe en 258 ms.
 *
 * Esto abre una transacción, no hace nada y la deshace. Toma el candado de
 * escritura un viaje y lo suelta —lo mismo que cuesta una venta normal—, así
 * que el primero en esperar es el sistema y no la persona en la caja.
 */
export async function calentarEscritura(turso) {
    const desde = Date.now();
    let tx = null;
    try {
        tx = await turso.transaction();
        await tx.execute('SELECT 1');
        await tx.rollback();
        return { success: true, ms: Date.now() - desde };
    } catch (e) {
        try { if (tx) await tx.rollback(); } catch { /* ya cerrada */ }
        // Nunca hace fallar nada: es una preparación, no una operación.
        return { success: false, ms: Date.now() - desde, error: e?.message || String(e) };
    }
}

export async function saleCommit(turso, companyId, session, body) {
    const { sale } = body;

    // ── FASE 1: Validación rápida ────────────────────────────────
    if (!sale?.items?.length || !sale.total || sale.total < 0) {
        return { success: false, error: 'Datos de venta inválidos' };
    }
    const saleTotal = parseFloat(sale.total);

    // ── Antes que nada: ¿esta venta ya entró? ────────────────────
    //
    // El navegador manda un identificador propio de la venta, el mismo en cada
    // reintento. Si ya está en la base, esta llamada es un reintento de algo que
    // salió bien —la venta se registró pero la respuesta no llegó a tiempo— y
    // hay que devolver la venta existente, NO crear otra.
    //
    // Sin esto, una respuesta lenta se cobraba dos veces: el 12-ago-2026 una
    // venta quedó cargada tres veces en trece segundos. Ver migración 0021.
    const clientSaleId = typeof sale.clientSaleId === 'string' && sale.clientSaleId.length <= 64
        ? sale.clientSaleId
        : null;

    // El control anti-duplicado y los flags de la empresa van en UN viaje.
    //
    // Antes eran dos consultas seguidas, una esperando a la otra, y cada viaje
    // a la base cuesta ~130 ms desde una función de Vercel. Con la cajera
    // esperando, ese cuarto de segundo se nota. No dependen entre sí.
    const [yaEsta, coRes] = await turso.batch([
        {
            sql: clientSaleId
                ? 'SELECT id, total, status FROM sales WHERE company_id = ? AND client_sale_id = ? LIMIT 1'
                : 'SELECT id, total, status FROM sales WHERE 0',
            args: clientSaleId ? [companyId, clientSaleId] : [],
        },
        { sql: 'SELECT inventory_adjustment_mode, credit_block_mode FROM companies WHERE id = ?', args: [companyId] },
    ], 'read');

    if (clientSaleId) {
        const previa = yaEsta.rows[0];
        if (previa) {
            // Se responde como éxito a propósito: para quien vendió, la venta SÍ
            // quedó registrada. Devolver un error acá haría que el POS la
            // encolara otra vez y el ciclo no terminaría nunca.
            return {
                success: true,
                saleId: Number(previa.id),
                duplicada: true,
                message: 'Esta venta ya estaba registrada.',
            };
        }
    }

    // Flags de la empresa leídos de la BD (fuente de verdad, no del cliente).
    // Vinieron en el mismo viaje que el control anti-duplicado, más arriba.
    const co = coRes.rows[0] || {};
    const inventoryAdjustmentMode = Number(co.inventory_adjustment_mode) === 1;
    const creditBlockMode = co.credit_block_mode || 'warn';

    // ── Una venta que se cobró sin conexión NO se rechaza por stock ──
    //
    // Cuando la venta llega desde la cola offline, el stock que se mira acá es
    // de AHORA y la venta fue hace horas: en el medio pudo entrar mercadería,
    // pudo vender otra caja, pudo hacerse un ajuste. Rechazarla por ese número
    // no deshace nada — el cliente ya se llevó el producto y ya pagó. Lo único
    // que se pierde es el registro de la venta.
    //
    // Así que entra igual y el producto queda marcado `pending_adjustment`, que
    // es exactamente para lo que existe esa marca: "acá el número no cuadra,
    // hay que contarlo". El stock puede quedar negativo, y eso es más honesto
    // que un cero con la venta perdida.
    //
    // Ojo: esto vale SOLO para ventas ya cobradas que vienen de la cola. Una
    // venta online sigue respetando el stock como siempre.
    const ventaYaCobradaOffline = sale.ventaOffline === true;
    const permitirSinStock = inventoryAdjustmentMode || ventaYaCobradaOffline;

    // ── Validación de crédito (contra la BD, no el estado del navegador) ──
    let creditWarning = null;
    let clientRow = null;
    if (sale.client?.id) {
        const cRes = await turso.execute({
            sql: 'SELECT id, client_status, credit_enabled, credit_limit, credit_period_days FROM clients WHERE id = ? AND company_id = ?',
            args: [sale.client.id, companyId],
        });
        clientRow = cRes.rows[0] || null;
        if (clientRow) {
            if (clientRow.client_status === 'blocked') {
                return { success: false, error: 'CLIENT_BLOCKED', message: 'Este cliente está bloqueado y no puede realizar compras.' };
            }
            if (sale.paymentMethod === 'Crédito') {
                if (clientRow.client_status === 'credit_blocked' || Number(clientRow.credit_enabled) === 0) {
                    return { success: false, error: 'CREDIT_NOT_ALLOWED', message: 'Este cliente no tiene habilitado el crédito.' };
                }
                if (clientRow.credit_limit > 0) {
                    // La deuda como la ve la caja: lo que falta pagar de cada venta
                    // a crédito, con los abonos ya descontados (ver clientCreditStatus
                    // en api/data/actions.js y src/utils/deuda.js). Antes acá se
                    // sumaba el total entero, y a un cliente que había abonado se lo
                    // frenaba aunque la caja le mostrara saldo.
                    const debtRes = await turso.execute({
                        sql: `SELECT COALESCE(SUM(total - COALESCE(amount_paid, 0)), 0) as total_debt FROM sales
                              WHERE client_id = ? AND company_id = ? AND payment_method = 'Crédito'
                              AND status NOT IN ('paid', 'cancelled')
                              AND (total - COALESCE(amount_paid, 0)) >= 1`,
                        args: [sale.client.id, companyId],
                    });
                    const currentDebt = parseFloat(debtRes.rows[0]?.total_debt || 0);
                    // Kevin, 18-dic-2026: límite $50.000, debe $49.000, anota $2.500 →
                    // «Saldo de crédito disponible: $1.000» (src/lib/creditoCliente.js).
                    const cupo = cupoCredito({ limite: clientRow.credit_limit, deuda: currentDebt, monto: saleTotal });
                    if (cupo && !cupo.alcanza) {
                        if (creditBlockMode === 'block') {
                            return { success: false, error: 'CREDIT_LIMIT_EXCEEDED', message: textoSinCupo(cupo, saleTotal) };
                        }
                        creditWarning = textoSinCupo(cupo, saleTotal);
                    }
                }
            }
        }
    }

    // ── FASE 2: Pre-cálculos (lecturas frescas) ──────────────────
    const regularItems = sale.items.filter(i => !i.is_combo);
    const comboItems = sale.items.filter(i => i.is_combo);
    const regularIds = regularItems.map(i => i.id);
    const comboComponentIds = comboItems.flatMap(c => (c.combo_items || []).map(ci => ci.product_id));
    const allProductIds = [...new Set([...regularIds, ...comboComponentIds])];

    const itemIds = allProductIds.length > 0 ? allProductIds : [0];
    const placeholders = itemIds.map(() => '?').join(',');

    // Un solo round-trip para productos, lotes y la caja abierta (antes eran dos).
    const [dbProductsRes, dbLotsRes, openRegRes] = await turso.batch([
        {
            // Sin la foto en base64. Medido el 9-ago-2026: una venta de 8 productos
            // con imagen bajaba 0,619 MB y tardaba 252 ms; sin la columna son
            // 0,004 MB y 149 ms (la latencia base hasta Turso es 134 ms).
            //
            // Es seguro y se verificó antes de tocar acá: `image` no aparece en
            // ninguna parte de este archivo, estas filas solo alimentan búsquedas
            // internas (stock, costo, impuesto) y lo que vuelve al navegador es
            // `productsInfo`, que mapea seis campos explícitos sin la foto.
            sql: `SELECT ${PRODUCT_COLS_SIN_IMAGEN} FROM products WHERE id IN (${placeholders}) AND company_id = ?`,
            args: [...itemIds, companyId],
        },
        {
            sql: `SELECT * FROM product_lots WHERE product_id IN (${placeholders}) AND company_id = ? AND quantity > 0`,
            args: [...itemIds, companyId],
        },
        {
            // La caja la resuelve el SERVIDOR desde la sesión, no la manda el cliente:
            // una pestaña desactualizada podría mandar la caja de otro turno. Si el
            // usuario no tiene caja abierta queda NULL y la venta no entra a ninguna.
            sql: "SELECT id FROM cash_registers WHERE user_id = ? AND company_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1",
            args: [session?.uid ?? null, companyId],
        },
    ], 'read');
    const dbProducts = dbProductsRes.rows;
    const freshLots = dbLotsRes.rows;
    const registerId = openRegRes.rows[0]?.id ?? null;

    const itemsToProcess = [];
    const productsToUpdate = [];
    const lotsToUpdate = [];
    const productsToMarkPending = [];

    const productsMap = new Map(dbProducts.map(p => [String(p.id), p]));
    const lotsByProduct = new Map();
    freshLots.forEach(lot => {
        const pId = String(lot.product_id);
        if (!lotsByProduct.has(pId)) lotsByProduct.set(pId, []);
        lotsByProduct.get(pId).push(lot);
    });

    const today = new Date().toISOString().split('T')[0];
    const fefoSort = (a, b) => {
        const aExpired = a.expiry_date && a.expiry_date < today;
        const bExpired = b.expiry_date && b.expiry_date < today;
        if (aExpired !== bExpired) return aExpired ? 1 : -1;
        if (!a.expiry_date) return 1;
        if (!b.expiry_date) return -1;
        return new Date(a.expiry_date) - new Date(b.expiry_date);
    };

    for (const item of sale.items) {
        if (item.is_combo) {
            const quantity = parseFloat(item.quantity);
            itemsToProcess.push({
                id: item.id,
                name: item.name,
                quantity,
                price: parseFloat(item.price),
                cost: parseFloat(item.cost) || 0,
                tax_rate: parseFloat(item.tax_rate) || 0,
                is_combo: true,
            });

            for (const comp of (item.combo_items || [])) {
                const compIdStr = String(comp.product_id);
                const compProduct = productsMap.get(compIdStr);
                if (!compProduct) {
                    return {
                        success: false,
                        error: `Combo "${item.name}": componente faltante (id ${comp.product_id}). No se puede procesar la venta.`,
                    };
                }
                const compDeduct = (parseFloat(comp.quantity) || 1) * quantity;
                const existing = productsToUpdate.find(p => String(p.id) === compIdStr);
                if (existing) existing.quantityToDeduct += compDeduct;
                else productsToUpdate.push({ id: comp.product_id, quantityToDeduct: compDeduct, markPending: false });

                const compLots = (lotsByProduct.get(compIdStr) || []).filter(l => l.quantity > 0).sort(fefoSort);
                let compRemaining = compDeduct;
                for (const lot of compLots) {
                    if (compRemaining <= 0) break;
                    const deduct = Math.min(lot.quantity, compRemaining);
                    lotsToUpdate.push({ id: Number(lot.id), deduct });
                    compRemaining -= deduct;
                }
            }
            continue;
        }

        const itemIdStr = String(item.id);
        const product = productsMap.get(itemIdStr);
        if (!product) {
            console.error(`❌ ITEM SKIPPED (Not found in DB): Item ID ${item.id} (${item.name}).`);
            continue;
        }

        const quantity = parseFloat(item.quantity);
        if (quantity <= 0) {
            return { success: false, error: `Cantidad inválida para ${item.name}` };
        }

        const itemLots = lotsByProduct.get(itemIdStr) || [];
        const totalLotQty = itemLots.reduce((sum, l) => sum + (l.quantity || 0), 0);
        const legacyStock = Math.max(0, product.stock - totalLotQty);
        const validLotStock = itemLots
            .filter(l => l.quantity > 0 && (!l.expiry_date || l.expiry_date >= today))
            .reduce((sum, l) => sum + l.quantity, 0);
        const totalSellable = legacyStock + validLotStock;

        if (!permitirSinStock && quantity > totalSellable) {
            return { success: false, error: `Stock insuficiente para: ${product.name}` };
        }
        if (quantity > totalSellable) productsToMarkPending.push(item.id);

        itemsToProcess.push({
            id: item.id,
            name: item.name,
            quantity,
            price: parseFloat(item.price),
            cost: parseFloat(item.cost) || 0,
            tax_rate: parseFloat(item.tax_rate) || 0,
            discountPercent: parseFloat(item.discountPercent) || 0,
        });
        productsToUpdate.push({
            id: item.id,
            quantityToDeduct: quantity,
            markPending: productsToMarkPending.includes(item.id),
        });

        const validLots = itemLots.filter(l => l.quantity > 0).sort(fefoSort);
        let remainingQty = quantity;
        for (const lot of validLots) {
            if (remainingQty <= 0) break;
            const deduct = Math.min(lot.quantity, remainingQty);
            lotsToUpdate.push({ id: Number(lot.id), deduct });
            remainingQty -= deduct;
        }
    }

    // ── FASE 3: Transacción con guardas de concurrencia ──────────
    // La transacción se abre DENTRO del try: abrirla también puede fallar
    // (`SQLITE_BUSY` con la base ocupada), y ese error tiene que pasar por la
    // misma recuperación que el resto — si no, sale un 500 y la venta se queda
    // dando vueltas en la cola del POS.
    let tx = null;
    let saleId;
    // ── La hora de la venta es la del COBRO, no la de la subida ──────
    //
    // Antes se guardaba `new Date()` del servidor, o sea el momento en que la
    // venta llegaba. Para una venta online da lo mismo —son milisegundos—, pero
    // para una que estuvo horas en la cola offline es otra cosa: el 3-sep-2026
    // se cayó la base, la cola se vació de golpe a las 16:28 y 41 ventas de toda
    // la mañana quedaron todas estampadas dentro del mismo minuto. El historial
    // dejó de servir para revisar el día: no había orden, no se sabía qué se
    // vendió a qué hora, y el gráfico por horas mostraba un pico falso.
    //
    // Ahora el navegador manda la hora del cobro y esa es la que se guarda.
    // Se valida antes de creerle, porque el reloj del equipo puede estar mal:
    // se acepta solo una fecha entendible, no futura (más allá de 5 minutos de
    // desfase) y de menos de 30 días. Fuera de ese rango se usa la del servidor.
    const now = fechaDelCobro(sale.offlineCreatedAt);

    try {
        tx = await turso.transaction();
        const itemsJson = JSON.stringify(itemsToProcess);
        const detailsJson = JSON.stringify(sale.paymentDetails);

        let paymentDueDate = null;
        if (sale.paymentMethod === 'Crédito' && clientRow) {
            const periodDays = clientRow.credit_period_days || 30;
            // El plazo del crédito corre desde que se fió, no desde que la venta
            // logró subir: si estuvo tres días en la cola, el cliente no gana
            // tres días de plazo.
            const dueDate = new Date(now);
            dueDate.setDate(dueDate.getDate() + periodDays);
            paymentDueDate = dueDate.toISOString();
        }

        // TODAS las sentencias en UN solo viaje (tx.batch), no una por una.
        //
        // Por qué importa: `turso.transaction()` abre con BEGIN IMMEDIATE, que
        // toma el candado de escritura de TODA la base en el primer instante y no
        // lo suelta hasta el commit. Mandando las sentencias de a una, ese candado
        // quedaba tomado durante ~10 idas y vueltas de red: con una sola caja y
        // red rápida son milisegundos, pero con varias cajas vendiendo a la vez
        // cada venta esperaba a que terminaran todas las anteriores.
        //
        // El 3-sep-2026 eso dejó la base sin aceptar escrituras: las lecturas
        // andaban en 140 ms y cualquier escritura se colgaba más de 2 minutos.
        // Lo detectó el soporte de Turso al ver la cantidad de BEGIN IMMEDIATE.
        //
        // Con el batch, el candado se toma y se suelta en un viaje. Las guardas
        // de concurrencia se mantienen igual: siguen siendo UPDATE con
        // `WHERE stock >= ?` y se sigue mirando `rowsAffected` de cada uno.
        const stmts = [
            {
                sql: `INSERT INTO sales
                      (company_id, user_id, date, items, total, summary, payment_method, payment_details, status, client_id, client_name, payment_due_date, register_id, client_sale_id)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?)`,
                args: [
                    companyId, session?.uid ?? null, now, itemsJson, saleTotal,
                    sale.summary ?? null, sale.paymentMethod ?? null, detailsJson,
                    sale.client?.id || null, sale.client?.name || null, paymentDueDate,
                    registerId, clientSaleId,
                ],
            },
        ];

        // Se anota a qué corresponde cada posición del batch para poder mapear
        // después el `rowsAffected` de vuelta al producto o lote que falló.
        const guardas = [];

        for (const p of productsToUpdate) {
            guardas.push({ indice: stmts.length, kind: 'product', p });
            stmts.push(permitirSinStock
                ? {
                    sql: `UPDATE products
                          SET stock = ROUND(stock - ?, 3),
                              pending_adjustment = CASE WHEN ? THEN 1 ELSE pending_adjustment END
                          WHERE id = ? AND company_id = ?`,
                    args: [p.quantityToDeduct, p.markPending ? 1 : 0, p.id, companyId],
                }
                : {
                    sql: `UPDATE products
                          SET stock = ROUND(stock - ?, 3),
                              pending_adjustment = CASE WHEN ? THEN 1 ELSE pending_adjustment END
                          WHERE id = ? AND company_id = ? AND stock >= ?`,
                    args: [p.quantityToDeduct, p.markPending ? 1 : 0, p.id, companyId, p.quantityToDeduct],
                });
        }

        for (const l of lotsToUpdate) {
            guardas.push({ indice: stmts.length, kind: 'lot', l });
            stmts.push(permitirSinStock
                ? {
                    sql: 'UPDATE product_lots SET quantity = ROUND(quantity - ?, 3) WHERE id = ?',
                    args: [l.deduct, l.id],
                }
                : {
                    sql: 'UPDATE product_lots SET quantity = ROUND(quantity - ?, 3) WHERE id = ? AND quantity >= ?',
                    args: [l.deduct, l.id, l.deduct],
                });
        }

        stmts.push({
            sql: `INSERT INTO audit_logs
                  (company_id, user_id, action, entity, details, created_at)
                  VALUES (?, ?, 'CREATE', 'SALE', ?, ?)`,
            args: [companyId, session?.uid ?? null, JSON.stringify({ total: saleTotal, itemsCount: itemsToProcess.length }), now],
        });

        const batchRes = await tx.batch(stmts);

        const rawSaleId = batchRes[0]?.lastInsertRowid || Date.now();
        saleId = typeof rawSaleId === 'bigint' ? Number(rawSaleId) : rawSaleId;

        const updateResults = guardas.map(g => ({ ...g, res: batchRes[g.indice] }));

        // La guarda de "otra caja vendió primero" tampoco aplica a una venta ya
        // cobrada offline: no hay carrera que perder, la venta pasó hace horas.
        if (!permitirSinStock) {
            const failed = updateResults.filter(r => Number(r.res?.rowsAffected ?? 0) === 0);
            if (failed.length > 0) {
                const failedProducts = failed
                    .filter(f => f.kind === 'product')
                    .map(f => productsMap.get(String(f.p.id))?.name || `product#${f.p.id}`);
                const failedLots = failed.filter(f => f.kind === 'lot').map(f => `lot#${f.l.id}`);
                await tx.rollback();
                const detail = [...failedProducts, ...failedLots].join(', ');
                return {
                    success: false,
                    error: 'CONCURRENT_STOCK',
                    message: `Stock insuficiente (otra caja vendió primero): ${detail}`,
                };
            }
        }

        await tx.commit();
    } catch (error) {
        try { if (tx) await tx.rollback(); } catch { /* tx ya pudo cerrarse */ }

        // La venta ya estaba guardada: es un reintento que llegó antes de que la
        // original terminara de escribirse.
        //
        // El control anti-duplicado de arriba mira si la venta ya existe, pero
        // entre ese SELECT y este INSERT hay una ventana: si el reintento entra
        // ahí, los dos pasan el control y el segundo choca contra el índice único.
        //
        // Devolver un 500 acá era el peor final posible: el POS lo toma como
        // "no se guardó" y la deja en la cola, que vuelve a reintentar, que
        // vuelve a chocar. Así se quedan ventas dando vueltas para siempre
        // ESTANDO YA COBRADAS — visto en producción el 3-sep-2026, con 120
        // ventas encoladas y 3-5 intentos cada una.
        //
        // El choque contra el índice único ES la confirmación de que la venta
        // existe. Se busca y se devuelve como éxito, igual que el control de
        // arriba, para que el POS la saque de la cola.
        // No se mira QUÉ error fue, sino si la venta quedó guardada.
        //
        // La carrera se manifiesta de varias formas según cómo caiga: choque
        // contra el índice único, `SQLITE_BUSY: database is locked`, o un corte
        // de red justo después del commit. En los tres casos la pregunta útil es
        // la misma —¿la venta está en la base?— y la respuesta se busca igual.
        if (clientSaleId) {
            try {
                const previa = await turso.execute({
                    sql: 'SELECT id, total, status FROM sales WHERE company_id = ? AND client_sale_id = ? LIMIT 1',
                    args: [companyId, clientSaleId],
                });
                const fila = previa.rows[0];
                if (fila) {
                    console.warn(`↩️ saleCommit: reintento de una venta ya registrada (id ${fila.id}); se devuelve la existente.`);
                    return {
                        success: true,
                        duplicated: true,
                        saleId: Number(fila.id),
                        date: now,
                        itemsToProcess,
                        productsToUpdate: [],
                        lotsToUpdate: [],
                        productsInfo: [],
                    };
                }
            } catch (e2) {
                console.error('saleCommit: no se pudo recuperar la venta duplicada:', e2?.message || e2);
            }
        }

        console.error('❌ saleCommit failed, rolled back:', error);
        // 500 → el cliente encola la venta en su cola failsafe (mismo comportamiento de antes)
        throw error;
    }

    // Espejo de sale_items y flags del SII, en PARALELO.
    //
    // Las dos corren después del commit y ninguna depende de la otra, pero iban
    // una atrás de la otra: dos viajes a la base que la caja esperaba de más.
    // Juntas cuestan lo que la más lenta. Ninguna puede hacer fallar la venta:
    // la venta ya está guardada.
    let sii = null;
    const [, resSii] = await Promise.all([
        mirrorSaleItems(turso, {
            saleId,
            companyId,
            saleDate: now,
            items: itemsToProcess,
            source: 'live',
        }).catch(err => { console.error('[fase4] mirrorSaleItems:', err?.message || err); }),
        turso.execute({
            sql: 'SELECT auto_emit, is_active FROM sii_config WHERE company_id = ?',
            args: [companyId],
        }).catch(() => null),
    ]);
    try {
        if (resSii?.rows?.[0]) {
            sii = { auto_emit: Number(resSii.rows[0].auto_emit), is_active: Number(resSii.rows[0].is_active) };
        }
    } catch { /* sin config SII */ }

    // Info mínima de productos para el estado local optimista + sync tienda
    const productsInfo = dbProducts.map(p => ({
        id: p.id, name: p.name, sku: p.sku, stock: p.stock, unit: p.unit,
        pending_adjustment: p.pending_adjustment,
    }));

    return {
        success: true,
        saleId,
        date: now,
        creditWarning,
        itemsToProcess,
        productsToUpdate,
        lotsToUpdate,
        productsInfo,
        sii,
    };
}

// ─────────────────────────────────────────────────────────────────
// Anulación de venta (Fase 1 · Paso 12) — lógica portada tal cual de
// cancelSale: marcar cancelada + restaurar stock y lotes + audit REFUND.
// Devuelve la venta, sus items y el stock fresco para el sync a tienda.
// ─────────────────────────────────────────────────────────────────

export async function saleCancel(turso, companyId, session, { saleId, observation = '', hasOpenRegister = false }) {
    if (!saleId) return { success: false, error: 'Falta saleId' };

    const saleRes = await turso.execute({
        sql: 'SELECT * FROM sales WHERE id = ? AND company_id = ?',
        args: [saleId, companyId],
    });
    if (saleRes.rows.length === 0) return { success: false, error: 'Venta no encontrada' };
    const sale = saleRes.rows[0];

    let items = [];
    try { items = typeof sale.items === 'string' ? JSON.parse(sale.items || '[]') : (sale.items || []); } catch { items = []; }

    const queries = [{
        sql: "UPDATE sales SET status = 'cancelled', observation = ? WHERE id = ? AND company_id = ?",
        args: [observation, saleId, companyId],
    }];

    for (const item of items) {
        queries.push({
            sql: 'UPDATE products SET stock = ROUND(stock + ?, 3) WHERE id = ? AND company_id = ?',
            args: [item.quantity, item.id, companyId],
        });
        // Restaurar al lote más reciente (mismo criterio que antes)
        queries.push({
            sql: `UPDATE product_lots
                   SET quantity = quantity + ?
                   WHERE id = (
                       SELECT id FROM product_lots
                       WHERE product_id = ? AND company_id = ?
                       ORDER BY created_at DESC LIMIT 1
                   )`,
            args: [item.quantity, item.id, companyId],
        });
    }

    if (hasOpenRegister) {
        queries.push({
            sql: 'INSERT INTO audit_logs (company_id, user_id, action, entity, details, created_at) VALUES (?, ?, ?, ?, ?, ?)',
            args: [companyId, session?.uid ?? null, 'REFUND', 'SALE',
                JSON.stringify({ saleId, total: sale.total, reason: observation }), new Date().toISOString()],
        });
    }

    await turso.batch(queries);

    // Stock fresco post-restauración para el sync a la tienda online
    let products = [];
    const productIds = items.map(i => i.id).filter(Boolean);
    if (productIds.length > 0) {
        const placeholders = productIds.map(() => '?').join(',');
        const pRes = await turso.execute({
            sql: `SELECT id, sku, stock, unit FROM products WHERE id IN (${placeholders}) AND company_id = ?`,
            args: [...productIds, companyId],
        });
        products = pRes.rows;
    }

    return {
        success: true,
        sale: {
            id: sale.id, total: sale.total, date: sale.date, user_id: sale.user_id,
            payment_method: sale.payment_method, client_id: sale.client_id, client_name: sale.client_name,
        },
        items,
        products,
    };
}

// Detalle completo de una venta (+ folio DTE si existe)
export async function saleDetails(turso, companyId, session, { saleId }) {
    if (!saleId) return { success: false, error: 'Falta saleId' };
    const result = await turso.execute({
        sql: 'SELECT * FROM sales WHERE id = ? AND company_id = ?',
        args: [saleId, companyId],
    });
    if (result.rows.length === 0) return { success: true, sale: null };

    let dte_folio = null, dte_tipo = null;
    try {
        const dteResult = await turso.execute({
            sql: "SELECT folio, tipo_dte FROM sii_dtes WHERE sale_id = ? AND company_id = ? AND estado IN ('sent', 'accepted') LIMIT 1",
            args: [saleId, companyId],
        });
        if (dteResult.rows.length > 0) {
            dte_folio = dteResult.rows[0].folio;
            dte_tipo = dteResult.rows[0].tipo_dte;
        }
    } catch { /* sii_dtes puede no existir aún */ }

    return { success: true, sale: result.rows[0], dte_folio, dte_tipo };
}

// ─────────────────────────────────────────────────────────────────
// Agregaciones de venta (Fase 1 · Paso 11) — mismos UPSERTs que corrían
// en el navegador (FASE 7.x), ahora en UN solo batch atómico server-side.
// dateStr y hour llegan del cliente ya calculados en su zona horaria.
// ─────────────────────────────────────────────────────────────────

function aggregationTotals(saleData) {
    const items = Array.isArray(saleData.items) ? saleData.items : [];
    const itemsSold = items.reduce((sum, item) => sum + (parseFloat(item.quantity) || 0), 0);
    const cost = items.reduce((sum, item) => sum + ((parseFloat(item.cost) || 0) * (parseFloat(item.quantity) || 0)), 0);
    return { items, itemsSold, cost, profit: saleData.total - cost };
}

function profitParts(item) {
    const price = parseFloat(item.price) || 0;
    const qty = parseFloat(item.quantity) || 0;
    const costUnit = parseFloat(item.cost) || 0;
    const taxRate = parseFloat(item.tax_rate) || 0;
    const netPrice = taxRate > 0 ? price / (1 + taxRate / 100) : price;
    return {
        revenue: price * qty,
        cost: costUnit * qty,
        tax: (price * qty) - (netPrice * qty),
        profit: (netPrice - costUnit) * qty,
    };
}

export async function saleAggregations(turso, companyId, session, body) {
    const { saleData, userId, userName, dateStr, hour } = body;
    if (!saleData || !dateStr) return { success: false, error: 'Faltan datos de agregación' };

    const { items, itemsSold, profit } = aggregationTotals(saleData);
    const now = new Date().toISOString();
    const saleTime = new Date(saleData.date).toISOString();
    const hr = parseInt(hour, 10) || 0;

    const queries = [
        {
            sql: `INSERT INTO sales_daily_summary
                    (company_id, day, total_sales, total_orders, updated_at)
                  VALUES (?, ?, ?, 1, datetime('now'))
                  ON CONFLICT(company_id, day) DO UPDATE SET
                    total_sales = total_sales + excluded.total_sales,
                    total_orders = total_orders + 1,
                    updated_at = datetime('now')`,
            args: [companyId, dateStr, saleData.total],
        },
        {
            sql: `INSERT INTO vendor_daily_performance
                    (id, company_id, user_id, user_name, date, total_sales, total_amount, total_profit,
                     avg_ticket, total_items_sold, first_sale_time, last_sale_time, created_at, updated_at)
                  VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)
                  ON CONFLICT(company_id, user_id, date) DO UPDATE SET
                    total_sales = total_sales + 1,
                    total_amount = total_amount + excluded.total_amount,
                    total_profit = total_profit + excluded.total_profit,
                    avg_ticket = (total_amount + excluded.total_amount) / (total_sales + 1),
                    total_items_sold = total_items_sold + excluded.total_items_sold,
                    last_sale_time = excluded.last_sale_time,
                    updated_at = excluded.updated_at`,
            args: [`perf_${companyId}_${userId}_${dateStr}`, companyId, userId, userName, dateStr,
                saleData.total, profit, saleData.total, itemsSold, saleTime, saleTime, now, now],
        },
        {
            sql: `INSERT INTO hourly_sales_stats
                    (id, company_id, date, hour, total_sales, total_amount, created_at, updated_at)
                  VALUES (?, ?, ?, ?, 1, ?, ?, ?)
                  ON CONFLICT(company_id, date, hour) DO UPDATE SET
                    total_sales = total_sales + 1,
                    total_amount = total_amount + excluded.total_amount,
                    updated_at = excluded.updated_at`,
            args: [`hourly_${companyId}_${dateStr}_${hr}`, companyId, dateStr, hr, saleData.total, now, now],
        },
        ...items.map(item => {
            const p = profitParts(item);
            return {
                sql: `INSERT INTO product_daily_profit
                        (company_id, product_id, day, total_quantity, total_revenue,
                         total_cost, total_tax, total_profit, updated_at)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
                      ON CONFLICT(company_id, product_id, day) DO UPDATE SET
                        total_quantity = total_quantity + excluded.total_quantity,
                        total_revenue = total_revenue + excluded.total_revenue,
                        total_cost = total_cost + excluded.total_cost,
                        total_tax = total_tax + excluded.total_tax,
                        total_profit = total_profit + excluded.total_profit,
                        updated_at = CURRENT_TIMESTAMP`,
                args: [companyId, item.id, dateStr, item.quantity, p.revenue, p.cost, p.tax, p.profit],
            };
        }),
        ...items.map(item => {
            const revenue = item.price * item.quantity;
            return {
                sql: `INSERT INTO product_movement_stats
                        (id, company_id, product_id, product_name, total_sold_all_time,
                         total_revenue_all_time, sold_last_7_days, revenue_last_7_days,
                         sold_last_30_days, revenue_last_30_days, last_sale_date, updated_at)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                      ON CONFLICT(company_id, product_id) DO UPDATE SET
                        total_sold_all_time = total_sold_all_time + excluded.total_sold_all_time,
                        total_revenue_all_time = total_revenue_all_time + excluded.total_revenue_all_time,
                        sold_last_7_days = sold_last_7_days + excluded.sold_last_7_days,
                        revenue_last_7_days = revenue_last_7_days + excluded.revenue_last_7_days,
                        sold_last_30_days = sold_last_30_days + excluded.sold_last_30_days,
                        revenue_last_30_days = revenue_last_30_days + excluded.revenue_last_30_days,
                        last_sale_date = excluded.last_sale_date,
                        updated_at = excluded.updated_at`,
                args: [`stats_${companyId}_${item.id}`, companyId, item.id, item.name, item.quantity, revenue,
                    item.quantity, revenue, item.quantity, revenue, now, now],
            };
        }),
    ];

    await turso.batch(queries);
    return { success: true };
}

export async function saleAggregationsReverse(turso, companyId, session, body) {
    const { saleData, userId, dateStr, hour } = body;
    if (!saleData || !Array.isArray(saleData.items) || !dateStr) {
        return { success: false, error: 'Missing sale data' };
    }

    const { items, itemsSold, profit } = aggregationTotals(saleData);
    const now = new Date().toISOString();
    const hr = parseInt(hour, 10) || 0;

    const queries = [
        {
            sql: `UPDATE sales_daily_summary SET
                    total_sales = MAX(0, total_sales - ?),
                    total_orders = MAX(0, total_orders - 1),
                    updated_at = datetime('now')
                  WHERE company_id = ? AND day = ?`,
            args: [saleData.total, companyId, dateStr],
        },
        {
            sql: `UPDATE vendor_daily_performance SET
                    total_sales = MAX(0, total_sales - 1),
                    total_amount = MAX(0, total_amount - ?),
                    total_profit = MAX(0, total_profit - ?),
                    avg_ticket = CASE WHEN (total_sales - 1) > 0 THEN (total_amount - ?) / (total_sales - 1) ELSE 0 END,
                    total_items_sold = MAX(0, total_items_sold - ?),
                    updated_at = datetime('now')
                  WHERE id = ?`,
            args: [saleData.total, profit, saleData.total, itemsSold, `perf_${companyId}_${userId}_${dateStr}`],
        },
        {
            sql: `UPDATE hourly_sales_stats SET
                    total_sales = MAX(0, total_sales - 1),
                    total_amount = MAX(0, total_amount - ?),
                    updated_at = datetime('now')
                  WHERE id = ?`,
            args: [saleData.total, `hourly_${companyId}_${dateStr}_${hr}`],
        },
        ...items.map(item => {
            const p = profitParts(item);
            return {
                sql: `UPDATE product_daily_profit SET
                        total_quantity = MAX(0, total_quantity - ?),
                        total_revenue = MAX(0, total_revenue - ?),
                        total_cost = MAX(0, total_cost - ?),
                        total_tax = MAX(0, total_tax - ?),
                        total_profit = MAX(0, total_profit - ?),
                        updated_at = CURRENT_TIMESTAMP
                      WHERE company_id = ? AND product_id = ? AND day = ?`,
                args: [item.quantity, p.revenue, p.cost, p.tax, p.profit, companyId, item.id, dateStr],
            };
        }),
        ...items.map(item => {
            const revenue = item.price * item.quantity;
            return {
                sql: `UPDATE product_movement_stats SET
                        total_sold_all_time = MAX(0, total_sold_all_time - ?),
                        total_revenue_all_time = MAX(0, total_revenue_all_time - ?),
                        sold_last_7_days = MAX(0, sold_last_7_days - ?),
                        revenue_last_7_days = MAX(0, revenue_last_7_days - ?),
                        sold_last_30_days = MAX(0, sold_last_30_days - ?),
                        revenue_last_30_days = MAX(0, revenue_last_30_days - ?),
                        updated_at = ?
                      WHERE id = ?`,
                args: [item.quantity, revenue, item.quantity, revenue, item.quantity, revenue, now, `stats_${companyId}_${item.id}`],
            };
        }),
    ];

    const results = await turso.batch(queries);
    // Paridad con reverseVendorDailyPerformance: avisar si la fila no existía
    if (Number(results[1]?.rowsAffected ?? 0) === 0) {
        console.warn(`⚠️ saleAggregationsReverse: vendor_daily_performance sin fila (perf_${companyId}_${userId}_${dateStr}). Saltado.`);
    }
    return { success: true };
}
