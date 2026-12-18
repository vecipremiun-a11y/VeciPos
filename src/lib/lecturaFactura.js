// Leer una factura con la IA, esperando lo que haga falta (Facturas Fase 2b).
//
// Kevin, 17-dic-2026: que la IA tenga tiempo libre para pensar. Eso pasa de
// los 60 segundos que da el servidor por llamada, así que la lectura se encarga
// y esta función pregunta cada pocos segundos cómo va, hasta que termina.
//
// Si el servidor responde de una (versión vieja, o la base sin la tabla de
// trabajos), esa respuesta ya es la final y no se espera nada.

import { fetchConLimite } from './conectividad';

const URL = '/api/ai/factura-pedido';
const CADA_MS = 3000;
// Lo que la pantalla está dispuesta a esperar. El servidor corta a los 15.
const TOPE_MS = 16 * 60_000;
// Cortes de red seguidos que se aguantan antes de rendirse (el celular puede
// perder señal un momento mientras espera).
const FALLOS_SEGUIDOS = 6;

const esperar = (ms) => new Promise((ok) => setTimeout(ok, ms));

async function pedir(cuerpo, ms) {
    const r = await fetchConLimite(URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(cuerpo),
    }, ms);
    return r.json().catch(() => null);
}

/**
 * Manda la lectura y espera el resultado.
 *
 * `cuerpo`: { companyId, imagen, modo, supplierId, modelo, explicacion }.
 * `onEspera(segundos)`: se llama mientras la IA trabaja, para mostrar el reloj.
 * `sigue()`: devuelve false si la pantalla se cerró; ahí se deja de preguntar.
 *
 * Devuelve la respuesta del servidor (con `success`), o null si se dejó de esperar.
 */
export async function leerFacturaConIA(cuerpo, { onEspera, sigue = () => true } = {}) {
    const inicio = Date.now();
    let data = await pedir({ ...cuerpo, espera: true }, 90_000);
    if (!data?.pendiente) return data;

    const trabajo = data.trabajo;
    let fallos = 0;
    while (sigue()) {
        onEspera?.(Math.round((Date.now() - inicio) / 1000));
        if (Date.now() - inicio > TOPE_MS) {
            return { success: false, error: 'La lectura tardó demasiado. Vuelve a intentarlo con una foto más nítida.' };
        }
        await esperar(CADA_MS);
        if (!sigue()) return null;
        try {
            data = await pedir({ companyId: cuerpo.companyId, modo: 'estado', trabajo }, 30_000);
            fallos = 0;
        } catch {
            fallos++;
            if (fallos >= FALLOS_SEGUIDOS) {
                return { success: false, error: 'Se perdió la conexión mientras se leía la factura. Revisa la señal y vuelve a intentarlo.' };
            }
            continue;
        }
        if (!data?.pendiente) return data;
    }
    return null;
}

/** «1:05» para el reloj de espera. */
export function reloj(segundos) {
    const s = Math.max(0, Math.round(segundos || 0));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Lo que va haciendo la IA, según cuánto lleva: para que la espera no parezca colgada. */
export function queHace(segundos, modo = 'leer') {
    const s = segundos || 0;
    if (modo === 'modelo' || modo === 'corregir') {
        if (s < 20) return 'Mirando cómo está armada la factura…';
        if (s < 60) return 'Investigando al proveedor y sus impuestos…';
        if (s < 120) return 'Revisando columna por columna…';
        return 'Revisando que las cuentas cuadren…';
    }
    if (s < 15) return 'Leyendo cada renglón…';
    if (s < 45) return 'Copiando cada columna: precio, descuento, neto, flete…';
    return 'Revisando que las cuentas cuadren con los totales…';
}
