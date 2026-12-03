// Ejecuta lo que el Asistente IA propuso, DESPUÉS de que la persona confirmó.
//
// Cada cosa va por la misma función que usa su pantalla (addProduct, addPurchase,
// registerClientPayment…): así la tienda web, el stock, los lotes, la caja y lo que
// muestra el POS quedan igual que si se hiciera a mano. Acá no hay lógica propia.

import { useStore } from '../store/useStore';
import { dataApiCall } from './dataApi';

const S = () => useStore.getState();
const listo = (texto) => ({ success: true, texto });
const fallo = (r, texto) => ({ success: false, error: r?.message || r?.error || texto });

const EJECUTAR = {
    crear_producto: async ({ datos }) => {
        const r = await S().addProduct(datos);
        return r?.success ? listo(`Listo: ${datos.name} quedó creado.`) : fallo(r, 'No se pudo crear el producto.');
    },

    borrar_producto: async ({ datos }) => {
        // deleteProduct toma el SKU del producto en memoria para avisarle a la tienda
        // web. El asistente puede borrar uno que esta pantalla no tiene cargado.
        const estaba = S().products.some((p) => p.id === datos.id);
        if (!estaba) useStore.setState((s) => ({ products: [...s.products, { id: datos.id, sku: datos.sku, name: datos.name }] }));
        const r = await S().deleteProduct(datos.id);
        if (r?.success === false) {
            if (!estaba) useStore.setState((s) => ({ products: s.products.filter((p) => p.id !== datos.id) }));
            return fallo(r, 'No se pudo borrar el producto.');
        }
        return listo(`Listo: ${datos.name} quedó borrado.`);
    },

    cambio_producto: async ({ productoId, producto, sku, datos }) => {
        const r = await S().updateProduct(productoId, { ...datos, sku, _parcial: true });
        return r?.success ? listo(`Listo: ${producto} quedó actualizado.`) : fallo(r, 'No se pudo aplicar el cambio.');
    },

    crear_pedido: async ({ datos }) => {
        const r = await S().createSupplierOrder(datos);
        return r?.success
            ? listo(`Listo: pedido #${r.order?.id} a ${datos.supplier_name} creado. Cuando llegue la mercadería, dime y lo ingreso como compra.`)
            : fallo(r, 'No se pudo crear el pedido.');
    },

    borrar_pedido: async ({ datos }) => {
        const r = await S().deleteSupplierOrder(datos.id);
        return r?.success ? listo(`Listo: el pedido #${datos.id} quedó borrado.`) : fallo(r, 'No se pudo borrar el pedido.');
    },

    crear_compra: async ({ datos }) => {
        const r = await S().addPurchase(datos.purchase);
        if (!r?.success) {
            // Sin respuesta no quiere decir que no se guardó. Confirmar de nuevo es
            // seguro: la compra lleva su clave y el servidor no la duplica.
            return r?._network
                ? { success: false, reintentar: true, error: 'No llegó la respuesta del servidor. Confirma de nuevo: si ya se guardó, no se duplica.' }
                : fallo(r, 'No se pudo ingresar la compra.');
        }
        let texto = r.repetida ? `Esa compra ya estaba ingresada (#${r.purchaseId}): no se duplicó.` : `Listo: compra #${r.purchaseId} ingresada y stock actualizado.`;
        if (datos.pedidoId) {
            const e = await S().setSupplierOrderStatus(datos.pedidoId, 'received');
            texto += e?.success ? ` El pedido #${datos.pedidoId} quedó como recibido.` : ` El pedido #${datos.pedidoId} sigue pendiente: márcalo a mano.`;
        }
        if (r.itemsSinAplicar?.length) texto += ` Ojo: ${r.itemsSinAplicar.map((i) => i.name).join(', ')} no llegó al inventario.`;
        return listo(texto);
    },

    abono_cliente: async ({ datos }) => {
        // El reparto se recalcula recién ahora: pudo entrar otro pago mientras tanto.
        const r = await dataApiCall('asistente.revisarAbono', {
            companyId: S().activeCompanyId, clienteId: datos.client.id, monto: datos.amount, deuda: datos.deuda,
        });
        if (!r?.success) return fallo(r, 'No se pudo revisar la deuda del cliente.');
        const p = await S().registerClientPayment(datos.client, r.amount, r.distribution, datos.paymentMethod);
        return p?.success ? listo(`Listo: el pago de ${datos.client.name} quedó registrado.`) : fallo(p, 'No se pudo registrar el pago.');
    },

    crear_proveedor: async ({ datos }) => {
        const r = await S().addSupplier(datos);
        return r?.success ? listo(`Listo: ${datos.name} quedó creado como proveedor (proveedor_id ${r.supplier?.id}).`) : fallo(r, 'No se pudo crear el proveedor.');
    },

    // Memoria y recordatorios (Fase 2): no hay pantalla de antes, van directo a su acción.
    anotar: ({ datos }) => memoria('anotar', { texto: datos.texto },
        () => 'Listo, lo voy a tener presente. Lo puedes ver o borrar en Memoria.'),

    olvidar_nota: ({ datos }) => memoria('olvidarNota', { id: datos.id }, () => 'Listo, ya no lo tengo anotado.'),

    crear_recordatorio: ({ datos }) => memoria('crearRecordatorio', datos,
        () => `Listo: te lo recuerdo el ${fechaCorta(datos.dia)}${datos.hora ? ` a las ${datos.hora}` : ''}.`),

    cerrar_recordatorio: ({ datos }) => memoria(datos.hecho ? 'recordatorioHecho' : 'borrarRecordatorio', { id: datos.id },
        (r) => (!datos.hecho ? 'Listo, recordatorio borrado.'
            : r.proxima ? `Listo, marcado como hecho. Vuelve a aparecer el ${fechaCorta(r.proxima)}.` : 'Listo, marcado como hecho.')),
};

/** "viernes 4 de diciembre" de un AAAA-MM-DD, sin que la zona del teléfono lo corra un día. */
export const fechaCorta = (dia) => new Intl.DateTimeFormat('es-CL', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' })
    .format(new Date(`${dia}T12:00:00Z`)).replace(',', '');

const ERRORES_MEMORIA = {
    SIN_TABLA: 'La memoria del asistente se activa con la próxima actualización del sistema.',
    SIN_ROL: 'No tienes acceso al asistente en esta sucursal.',
    SIN_APP: 'El Asistente IA no está activo en esta sucursal.',
};

async function memoria(accion, datos, texto) {
    const r = await dataApiCall(`asistente.${accion}`, { companyId: S().activeCompanyId, ...datos });
    if (r?.success) return listo(texto(r));
    return { success: false, error: ERRORES_MEMORIA[r?.error] || r?.error || 'No se pudo guardar.' };
}

export async function ejecutarPropuesta(propuesta) {
    const fn = Object.hasOwn(EJECUTAR, propuesta?.tipo) ? EJECUTAR[propuesta.tipo] : null;
    if (!fn) return { success: false, error: 'Esta versión de la app no sabe hacer eso. Actualízala e intenta de nuevo.' };
    if (propuesta.permiso && !S().hasPermission(propuesta.permiso)) {
        return { success: false, error: 'No tienes permiso para hacer esto.' };
    }
    try {
        return await fn(propuesta);
    } catch (e) {
        return { success: false, error: `No se pudo: ${e.message}` };
    }
}

// ── "Sí" y "no" escritos en el chat ──────────────────────────────────────
//
// Solo respuestas CORTAS y claras. Cualquier otra cosa ("sí, pero cámbiale el
// precio") va a la IA: no puede ejecutar lo que la persona quiso corregir.

const pelar = (t) => String(t || '').normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase()
    .replace(/[.,;:!¡¿?]/g, ' ').replace(/\s+/g, ' ').trim();

const SI = /^(si+|sip|sii+|ok|okey|okay|dale|ya|listo|confirmo|confirmar|confirmado|correcto|exacto|hazlo|adelante|de acuerdo|estoy seguro|estoy segura|obvio|claro)$/;
const SI_LARGO = /^(si+|sip|dale|ok|okey|ya|claro)( (si|dale|ok|seguro|segura|estoy seguro|estoy segura|por favor|porfa|confirmo|confirmar|correcto|hazlo|borralo|borrala|borra|eliminalo|eliminala|crealo|creala|crea|ingresalo|ingresala|registralo|registrala|aplicalo|es ese|ese mismo|adelante|gracias))+$/;
const NO = /^(no|nop|nopo|cancela|cancelar|cancelalo|dejalo|olvidalo|mejor no|no gracias|todavia no|aun no|no no)$/;

/** 'si' | 'no' | null */
export function respuestaCorta(texto) {
    if (/[?¿]/.test(String(texto))) return null;   // "¿sí?" es una pregunta
    const t = pelar(texto);
    if (NO.test(t)) return 'no';
    if (SI.test(t) || SI_LARGO.test(t)) return 'si';
    return null;
}
