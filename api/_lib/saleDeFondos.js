// Fondos, Fase 2: de dónde sale la plata de un pago (Kevin, 7-dic-2026).
//
// «Voy a pagar una factura que ya se venció y la plata la saco de fondos: ¿cómo
// hago para que se descuente?». Y después: «las compras igual tienen que tener
// pagos desde fondo; revisa bien dónde se necesita para que todo cuadre».
//
// Lo que paga el negocio fuera de Gastos —una factura de proveedor, una compra al
// contado o su abono inicial, un adelanto de sueldo— elige ahora de dónde sale:
//
//   { fondo: id }  una cuenta de Fondos (Efectivo, un banco, la caja chica): queda
//                  un retiro en esa cuenta, ligado al pago (subtype + detail).
//   'caja'         la caja abierta de quien paga: queda como retiro de esa caja,
//                  así el cierre no sale corto. Fondos lo ve solo, porque el
//                  efectivo entra a Fondos por lo que se cuenta al cerrar.
//   'fuera'        nada (lo de siempre): un pago que no sale de los fondos.
//
// Un datáfono no paga nada: su plata llega con el depósito.
//
// Y no se paga con más de lo que hay (Kevin, 7-dic-2026): revisarSaldo mira lo
// que tiene la cuenta ahora —o lo que hay en la caja— antes de guardar. Una cuenta
// automática que todavía no se cuadra no se revisa: su saldo no se sabe.
//
// No escribe por su cuenta: devuelve las consultas para que cada acción las meta
// en su propio batch, junto con el pago, y queden las dos cosas o ninguna.

import { diaLocal, saldoDeCuenta, faltaSaldo, NOMBRE_CUENTA_SQL } from './fondosCuentas.js';
import { efectivoEnCaja } from './registerActions.js';

const TZ_DEFECTO = 'America/Santiago';
const plata = (x) => Math.round((Number(x) || 0) * 100) / 100;

/** Lo que eligió la persona, ya revisado contra la base. */
export async function prepararSalida(turso, companyId, session, saleDe) {
    if (saleDe === 'caja') {
        const r = await turso.execute({
            sql: "SELECT id FROM cash_registers WHERE user_id = ? AND company_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1",
            args: [session?.uid ?? null, companyId],
        });
        if (!r.rows[0]) return { error: 'No tienes una caja abierta. Abre tu caja o elige de qué cuenta sale la plata.' };
        return { tipo: 'caja', cajaId: Number(r.rows[0].id) };
    }
    const id = saleDe && typeof saleDe === 'object' ? Number(saleDe.fondo) : NaN;
    if (Number.isFinite(id) && id > 0) {
        const r = await turso.execute({
            sql: `SELECT f.id, f.kind, c.timezone,
                         ${NOMBRE_CUENTA_SQL} AS nombre
                  FROM finance_funds f LEFT JOIN companies c ON c.id = f.company_id
                  WHERE f.id = ? AND f.company_id = ? AND f.active = 1`,
            args: [id, companyId],
        });
        const f = r.rows[0];
        if (!f) return { error: 'Esa cuenta de Fondos ya no existe o está desactivada. Elige otra.' };
        if (f.kind === 'terminal') return { error: 'De un datáfono no sale plata para pagar: elige el efectivo o una cuenta.' };
        return { tipo: 'fondo', fondoId: Number(f.id), tz: f.timezone || TZ_DEFECTO, nombre: String(f.nombre || 'La cuenta') };
    }
    return { tipo: 'fuera' };
}

/**
 * ¿Alcanza la plata? null si sí (o si no se puede saber); si no, el texto del error.
 *   devolver: lo que ya había salido de esa cuenta por este mismo pago (al editarlo).
 */
export async function revisarSaldo(turso, companyId, plan, monto, { devolver = 0 } = {}) {
    const m = plata(monto);
    if (!plan || plan.tipo === 'fuera' || !(m > 0)) return null;
    if (plan.tipo === 'caja') {
        return faltaSaldo('Tu caja', await efectivoEnCaja(turso, companyId, plan.cajaId), m);
    }
    const tiene = await saldoDeCuenta(turso, companyId, plan.fondoId);
    return faltaSaldo(plan.nombre, tiene === null ? null : tiene + (Number(devolver) || 0), m);
}

/**
 * Las consultas del pago según lo elegido.
 *   subtipo: 'purchase' | 'advance' (Fondos lo muestra como «Pago a proveedor»…)
 *   texto:   lo que se lee en el detalle de la cuenta o en la caja
 *   detalle: con qué quedó ligado ({ compra: id } / { adelanto: id }), para
 *            borrarlo si se borra la compra o el adelanto
 *   fecha:   'YYYY-MM-DD' del pago (sin ella, hoy en la hora de la empresa)
 */
export function consultasDeSalida(plan, { companyId, session, monto, fecha = null, subtipo, texto, detalle = null, grupo = null }) {
    const m = plata(monto);
    if (!plan || plan.tipo === 'fuera' || !(m > 0)) return [];
    const ahora = new Date().toISOString();
    const leyenda = String(texto || 'Pago').slice(0, 200);
    if (plan.tipo === 'caja') {
        return [{
            sql: 'INSERT INTO cash_movements (register_id, type, amount, reason, date, company_id) VALUES (?, ?, ?, ?, ?, ?)',
            args: [plan.cajaId, 'OUT', m, leyenda, ahora, companyId],
        }];
    }
    // Una fecha «de mañana» es el día UTC que pone el navegador de noche: es hoy.
    const hoy = diaLocal(Date.now(), plan.tz);
    const dada = /^\d{4}-\d{2}-\d{2}$/.test(String(fecha || '')) ? String(fecha) : null;
    const dia = dada && dada < hoy ? dada : hoy;
    return [{
        sql: `INSERT INTO finance_fund_movements
              (company_id, fund_id, kind, subtype, amount, movement_date, description, group_id, detail, created_by, created_at)
              VALUES (?, ?, 'withdrawal', ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [companyId, plan.fondoId, subtipo, m, dia, leyenda, grupo, detalle ? JSON.stringify(detalle) : null,
            session?.uid ?? null, ahora],
    }];
}

/** Borra lo que salió de Fondos por una compra o un adelanto que se borra. */
export async function borrarSalidasLigadas(turso, companyId, subtipo, clave, id) {
    try {
        await turso.execute({
            sql: `DELETE FROM finance_fund_movements
                  WHERE company_id = ? AND subtype = ? AND json_extract(detail, ?) = ?`,
            args: [companyId, subtipo, `$.${clave}`, Number(id)],
        });
    } catch (e) {
        if (!/no such column|no such table/i.test(String(e?.message || ''))) throw e;
    }
}

export const nuevoGrupoSalida = (letra) => `${letra}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
