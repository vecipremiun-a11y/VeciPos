// Los tres candados de la App de IA, antes de gastar un peso en OpenAI.
//
// Por qué viven acá y no en el cliente: todas las demás Apps se controlan con
// hasApp() en el navegador, y está bien — si alguien lo saltea, lo peor que
// pasa es que vea una pantalla que no compró. Esta App es distinta: controla
// GASTO REAL. Con el gate solo en el cliente, cualquiera con la sesión abierta
// puede golpear el endpoint y generarle a POSVECI una factura que nadie pidió.
//
// El orden importa: primero lo barato (ritmo), después lo que consulta la base
// (licencia y cupo). Un bucle descontrolado se corta en el primer candado sin
// llegar a tocar la base, que es justo cuando la base está bajo presión.

// ── Parámetros del producto ──────────────────────────────────────────────
export const CUPO_MENSUAL = 2000;   // lo que se promete y se cobra
export const AVISO_DESDE  = 0.8;    // avisar al 80% (1.600)
export const TOPE_POR_MIN = 10;     // nadie escribe 10 preguntas en un minuto

// Una foto de factura consume bastante más que una pregunta de texto. Si ambas
// contaran 1, el cupo mediría clics en vez de gasto, que es lo que hay que
// limitar. Se revisa con datos reales cuando la Fase 2 esté andando.
//
// El resumen del día no lo pide el cliente: lo escribe el sistema. Se registra
// (para ver el costo real) pero no descuenta de sus 2.000 consultas.
//
// La voz de VECI (Realtime) todavía no descuenta: Kevin decide cómo cobrarla con lo
// que se mida (3-dic-2026). Mientras tanto la frena VOZ_MINUTOS_MES.
//
// `sigue`: un análisis largo que siguió en otra llamada (api/ai/consultar.js). La
// pregunta ya descontó al hacerse; lo que sigue se anota solo para ver el costo real.
export const CREDITOS = { consulta: 1, foto: 3, resumen: 0, voz: 0, veci_abrir: 0, sigue: 0 };

// Tope de voz por sucursal y mes mientras se mide. Provisorio: lo fija Kevin
// cuando decida el cobro.
export const VOZ_MINUTOS_MES = 60;

// Precios oficiales por millón de tokens (developers.openai.com/api/docs/pricing,
// revisados el 3-dic-2026). La transcripción de lo que dice la persona se cobra
// aparte, por minuto.
export const PRECIOS = {
    'gpt-5.6-luna': { texto: { entrada: 0.20, cache: 0.02, salida: 1.20 } },
    'gpt-realtime-2.1': {
        texto: { entrada: 4, cache: 0.40, salida: 24 },
        audio: { entrada: 32, cache: 0.40, salida: 64 },
        imagen: { entrada: 5, cache: 0.50 },
    },
    'gpt-realtime-2.1-mini': {
        texto: { entrada: 0.60, cache: 0.06, salida: 2.40 },
        audio: { entrada: 10, cache: 0.30, salida: 20 },
        imagen: { entrada: 0.80, cache: 0.08 },
    },
};
export const TRANSCRIPCION_USD_MIN = 0.003;   // gpt-4o-mini-transcribe
// La búsqueda en internet de la IA (Facturas Fase 2b, al armar el modelo de un
// proveedor) se cobra por búsqueda, aparte de los tokens: US$ 10 cada 1.000.
export const BUSQUEDA_USD = 0.01;
// Python de la IA (Facturas Fase 3a: endereza y agranda la foto antes de leer):
// cada contenedor que abre se cobra aparte.
export const CONTENEDOR_USD = 0.03;

/**
 * Lo que costó, en dólares.
 *
 * `uso` trae los totales (input incluye lo que salió de caché) y, en Realtime, el
 * detalle de audio e imagen. El texto es lo que queda.
 */
export function costoDe(uso = {}, modelo = 'gpt-5.6-luna', segundos = 0) {
    const p = PRECIOS[modelo] || PRECIOS['gpt-5.6-luna'];
    const a = uso.audio || {};
    const im = uso.imagen || {};
    const n = (v) => Math.max(0, Number(v) || 0);
    const textoCache = n(uso.cached) - n(a.cached) - n(im.cached);
    const textoEntrada = n(uso.input) - n(a.input) - n(im.input) - textoCache;
    const textoSalida = n(uso.output) - n(a.output);
    // Antes de esto se cobraba la caché dos veces: `input` ya la incluye.
    let usd = n(textoEntrada) * p.texto.entrada + n(textoCache) * p.texto.cache + n(textoSalida) * p.texto.salida;
    if (p.audio) usd += n(n(a.input) - n(a.cached)) * p.audio.entrada + n(a.cached) * p.audio.cache + n(a.output) * p.audio.salida;
    if (p.imagen) usd += n(n(im.input) - n(im.cached)) * p.imagen.entrada + n(im.cached) * p.imagen.cache;
    return usd / 1e6 + (n(segundos) / 60) * TRANSCRIPCION_USD_MIN + n(uso.busquedas) * BUSQUEDA_USD
        + n(uso.contenedores) * CONTENEDOR_USD;
}

/**
 * El mes en horario chileno, como 'YYYY-MM'.
 *
 * El servidor corre en UTC: una consulta de las 22:00 del 31 de agosto en Chile
 * ya es 1 de septiembre en UTC. Contar por la fecha cruda le regalaría al
 * cliente consultas del mes siguiente —o se las cobraría dos veces— justo en el
 * corte, que es cuando más se nota. Mismo problema que tuvimos con los reportes
 * de ventas por día.
 */
export function periodoActual(fecha = new Date()) {
    const partes = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Santiago',
        year: 'numeric',
        month: '2-digit',
    }).formatToParts(fecha);
    const y = partes.find(p => p.type === 'year').value;
    const m = partes.find(p => p.type === 'month').value;
    return `${y}-${m}`;
}

/**
 * Candado 1 — ritmo. Es el único que protege de verdad el bolsillo.
 *
 * El cupo mensual defiende el modelo de negocio, pero llega tarde: para cuando
 * avisa, el gasto ya ocurrió. Un bucle mal escrito a una consulta por segundo
 * son 2,6 millones al mes; con este tope se topa a los pocos segundos.
 */
export async function ritmoExcedido(turso, companyId) {
    const desde = new Date(Date.now() - 60_000).toISOString();
    const r = await turso.execute({
        sql: 'SELECT COUNT(*) AS n FROM ai_usage WHERE company_id = ? AND created_at >= ?',
        args: [companyId, desde],
    });
    return Number(r.rows[0]?.n || 0) >= TOPE_POR_MIN;
}

/**
 * Candado 0 — quién puede usarlo. Solo dueño y administradores.
 *
 * No es una restricción de comodidad: el asistente ve márgenes, costos, sueldos,
 * liquidaciones, deudas de clientes y descuadres de caja. Eso no es información
 * para el mostrador. Se descubrió en producción, cuando una cajera llegó a la
 * pantalla.
 *
 * Se comprueba en el SERVIDOR y no solo en el menú, porque esconder la opción no
 * impide llamar al endpoint: cualquiera con la sesión abierta puede hacerlo a
 * mano. Mismo criterio que la licencia de la App.
 */
// Dueño y administradores entran sin configurar nada. Cualquier otro rol
// necesita que el dueño le active el permiso `ai.use` desde la pantalla de
// Roles — apagado por defecto.
//
// Antes esto era una lista fija en el código, lo que dejaba afuera al bodeguero
// aunque el dueño quisiera dárselo. Pasarlo a permiso mueve la decisión a donde
// corresponde: la toma el dueño de la sucursal, queda registrada, y se revisa o
// se quita desde la misma pantalla que el resto.
const ROLES_SIEMPRE = new Set(['owner', 'super_admin', 'Administrador']);
const PERMISO_IA = 'ai.use';

async function rolesDe(turso, userId, companyId) {
    const r = await turso.execute({
        sql: `SELECT uc.role AS rol_empresa, u.role AS rol_global
              FROM user_companies uc
              LEFT JOIN users u ON u.id = uc.user_id
              WHERE uc.user_id = ? AND uc.company_id = ? LIMIT 1`,
        args: [userId, companyId],
    });
    return r.rows[0] || null;
}

const esJefe = (fila) => ROLES_SIEMPRE.has(fila.rol_empresa) || ROLES_SIEMPRE.has(fila.rol_global);

/** Dueño o administrador de ESTA empresa. El permiso `ai.use` no alcanza. */
export async function esDuenoOAdmin(turso, userId, companyId) {
    const fila = await rolesDe(turso, userId, companyId);
    return Boolean(fila) && esJefe(fila);
}

/** ¿Puede hacer esto en ESTA empresa? Misma regla que hasPermission() en la pantalla. */
export async function tienePermiso(turso, userId, companyId, permiso) {
    const fila = await rolesDe(turso, userId, companyId);
    if (!fila) return false;
    if (esJefe(fila)) return true;

    // Se exige granted = 1 explícito: una fila ausente es "no", igual que en el
    // resto del sistema (negar por defecto).
    const p = await turso.execute({
        sql: `SELECT granted FROM role_permissions
              WHERE company_id = ? AND role = ? AND permission = ? LIMIT 1`,
        args: [companyId, fila.rol_empresa, permiso],
    });
    return Number(p.rows[0]?.granted) === 1;
}

export const puedeUsarIA = (turso, userId, companyId) => tienePermiso(turso, userId, companyId, PERMISO_IA);

/**
 * Candado 2 — licencia. La App tiene que estar activa o en prueba para ESTA
 * sucursal. Se consulta la misma tabla que usa el Marketplace, así que cancelar
 * la App corta el acceso sin ningún paso extra.
 */
export async function tieneAppIA(turso, companyId) {
    const r = await turso.execute({
        sql: `SELECT status, trial_ends_at FROM company_apps
              WHERE company_id = ? AND app_key = 'ia' LIMIT 1`,
        args: [companyId],
    });
    const fila = r.rows[0];
    if (!fila) return false;
    if (fila.status === 'active') return true;
    // En prueba: vale hasta que se venza. Sin fecha se trata como vencida, no
    // como infinita — ante la duda, no gastar.
    if (fila.status === 'trial' && fila.trial_ends_at) {
        return new Date(fila.trial_ends_at) > new Date();
    }
    return false;
}

/**
 * Candado 3 — cupo del mes. Devuelve el estado completo para que la pantalla
 * pueda avisar al 80% sin tener que preguntar de nuevo.
 */
export async function estadoCupo(turso, companyId) {
    const period = periodoActual();
    const r = await turso.execute({
        sql: 'SELECT COALESCE(SUM(credits), 0) AS usados FROM ai_usage WHERE company_id = ? AND period = ?',
        args: [companyId, period],
    });
    const usados = Number(r.rows[0]?.usados || 0);
    const restantes = Math.max(0, CUPO_MENSUAL - usados);
    return {
        period,
        usados,
        cupo: CUPO_MENSUAL,
        restantes,
        agotado: usados >= CUPO_MENSUAL,
        avisar: usados >= CUPO_MENSUAL * AVISO_DESDE && usados < CUPO_MENSUAL,
    };
}

/**
 * Registra lo consumido. Guarda tokens y costo además de los créditos: la tabla
 * de márgenes del plan es una estimación, esto va a ser el dato real con el que
 * revisar si los US$ 10 y las 2.000 consultas siguen dando.
 */
export async function registrarConsumo(turso, { companyId, userId, kind = 'consulta', uso = {}, modelo = 'gpt-5.6-luna', segundos = null }) {
    const creditos = CREDITOS[kind] ?? 1;
    const costo = costoDe(uso, modelo, segundos || 0);
    const base = [
        companyId, userId ?? null, kind, creditos, periodoActual(),
        uso.input || 0, uso.cached || 0, uso.output || 0,
        costo, new Date().toISOString(),
    ];
    // Los segundos de voz y el detalle (audio, imagen, modelo) van en columnas de la
    // 0044. Sin ella se guarda igual, sin esos dos datos: nada se rompe.
    const detalle = modelo !== 'gpt-5.6-luna' || segundos
        ? JSON.stringify({ modelo, audio: uso.audio || null, imagen: uso.imagen || null })
        : null;
    if (detalle) {
        try {
            await turso.execute({
                sql: `INSERT INTO ai_usage
                        (company_id, user_id, kind, credits, period,
                         input_tokens, cached_tokens, output_tokens, cost_usd, created_at, seconds, detail)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                args: [...base, segundos ?? null, detalle],
            });
            return { creditos, costo };
        } catch (e) {
            if (!/no such column|has no column/i.test(e.message)) throw e;
        }
    }
    await turso.execute({
        sql: `INSERT INTO ai_usage
                (company_id, user_id, kind, credits, period,
                 input_tokens, cached_tokens, output_tokens, cost_usd, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: base,
    });
    return { creditos, costo };
}

/**
 * Minutos de voz usados este mes por la sucursal. Sin la columna (antes de la 0044)
 * no hay cómo contarlos: se devuelve 0 y el tope lo pone cada llamada (10 minutos).
 */
export async function minutosDeVoz(turso, companyId) {
    try {
        const r = await turso.execute({
            sql: "SELECT COALESCE(SUM(seconds), 0) AS s FROM ai_usage WHERE company_id = ? AND period = ? AND kind = 'voz'",
            args: [companyId, periodoActual()],
        });
        return Number(r.rows[0]?.s || 0) / 60;
    } catch (e) {
        if (/no such column|has no column/i.test(e.message)) return 0;
        throw e;
    }
}
