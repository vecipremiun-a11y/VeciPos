// Leer una factura con la IA, esperando lo que haga falta (Facturas Fase 2b).
//
// Kevin, 17-dic-2026: que la IA tenga tiempo libre para pensar. Eso pasa de
// los 60 segundos que da el servidor por llamada, así que la lectura se encarga
// y esta función pregunta cada pocos segundos cómo va, hasta que termina.
//
// Si el servidor responde de una (versión vieja, o la base sin la tabla de
// trabajos), esa respuesta ya es la final y no se espera nada.
//
// Fase 3b: una sesión con Luna se puede retomar. `onTrabajo` avisa el número
// del trabajo apenas se encarga, la pantalla lo anota, y con
// `seguirLecturaConIA` vuelve a preguntar por él aunque se haya cerrado la
// ventana (el servidor sigue con la etapa siguiente cuando alguien pregunta).

import { fetchConLimite } from './conectividad';

const URL = '/api/ai/factura-pedido';
const CADA_MS = 3000;
// Lo que la pantalla está dispuesta a esperar. El servidor corta a los 15
// minutos una lectura, y cada etapa de una sesión de aprendizaje (Fase 3a: hasta
// cuatro etapas, una de ellas investigando en internet).
const TOPE_MS = 16 * 60_000;
const TOPE_SESION_MS = 61 * 60_000;
const SESIONES = new Set(['aprender', 'conversar']);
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
 * `onEspera(segundos, etapa)`: se llama mientras la IA trabaja, para mostrar el
 * reloj y, en una sesión de aprendizaje, la etapa en que va.
 * `sigue()`: devuelve false si la pantalla se cerró; ahí se deja de preguntar.
 * `onTrabajo(trabajo, etapa)`: el número del trabajo, apenas se encargó.
 *
 * Devuelve la respuesta del servidor (con `success`), o null si se dejó de esperar.
 */
export async function leerFacturaConIA(cuerpo, { onEspera, sigue = () => true, onTrabajo } = {}) {
    const data = await pedir({ ...cuerpo, espera: true }, 90_000);
    if (!data?.pendiente) return data;
    onTrabajo?.(data.trabajo, data.etapa || null);
    return seguirLecturaConIA({ companyId: cuerpo.companyId, trabajo: data.trabajo, modo: cuerpo.modo, etapa: data.etapa }, { onEspera, sigue });
}

/**
 * Sigue esperando un trabajo ya encargado: el de recién, o uno que quedó a
 * medias cuando se cerró la ventana. `segundos` cuenta desde que se encargó.
 */
export async function seguirLecturaConIA({ companyId, trabajo, modo, etapa: etapaInicial = null, segundos = 0 }, { onEspera, sigue = () => true } = {}) {
    const inicio = Date.now() - segundos * 1000;
    const desde = Date.now();
    const tope = SESIONES.has(modo) ? TOPE_SESION_MS : TOPE_MS;
    let data = null;
    let etapa = etapaInicial;
    let fallos = 0;
    while (sigue()) {
        onEspera?.(Math.round((Date.now() - inicio) / 1000), etapa);
        if (Date.now() - desde > tope) {
            return { success: false, error: 'La lectura tardó demasiado. Vuelve a intentarlo con una foto más nítida.' };
        }
        await esperar(CADA_MS);
        if (!sigue()) return null;
        try {
            data = await pedir({ companyId, modo: 'estado', trabajo }, 30_000);
            fallos = 0;
        } catch {
            fallos++;
            if (fallos >= FALLOS_SEGUIDOS) {
                return { success: false, error: 'Se perdió la conexión mientras se leía la factura. Revisa la señal y vuelve a intentarlo.' };
            }
            continue;
        }
        if (!data?.pendiente) return data;
        if (data.etapa) etapa = data.etapa;
    }
    return null;
}

// ── La sesión con Luna que quedó a medias ────────────────────────────────────

const VIDA_SESION_MS = 6 * 24 * 3600_000;   // el servidor guarda los trabajos 7 días
const claveSesion = (companyId, supplierId) => `posveci.lunaSesion.${companyId}.${supplierId}`;

/** Anota la sesión en curso de un proveedor, para retomarla si se cierra la ventana. */
export function anotarSesion(companyId, supplierId, datos) {
    try { localStorage.setItem(claveSesion(companyId, supplierId), JSON.stringify({ ...datos, anotada: Date.now() })); } catch { /* sin almacenamiento: no se retoma */ }
}

/** La sesión que quedó a medias con ese proveedor, o null. */
export function sesionAnotada(companyId, supplierId) {
    try {
        const d = JSON.parse(localStorage.getItem(claveSesion(companyId, supplierId)) || 'null');
        if (!d?.trabajo || !(Date.now() - Number(d.anotada) < VIDA_SESION_MS)) return null;
        return d;
    } catch { return null; }
}

export function olvidarSesion(companyId, supplierId) {
    try { localStorage.removeItem(claveSesion(companyId, supplierId)); } catch { /* noop */ }
}

/** «1:05» para el reloj de espera. */
export function reloj(segundos) {
    const s = Math.max(0, Math.round(segundos || 0));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Lo que va haciendo la IA, según cuánto lleva: para que la espera no parezca colgada. */
export function queHace(segundos, modo = 'leer', etapa = null) {
    const s = segundos || 0;
    if (etapa === 'revision') return 'Volviendo a mirar las cifras que no cuadran con las cuentas…';
    // Fase 3d: Luna busca en el catálogo los productos que no se reconocieron solos.
    if (etapa === 'emparejar') return 'Buscando en tu catálogo los productos que no se reconocieron solos…';
    // Fase 3e: una columna que no estaba en el modelo del proveedor.
    if (etapa === 'columnas') return 'Averiguando qué es una columna nueva de esta factura…';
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
