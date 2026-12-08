// «Sale de» (Fondos, Fase 2): las cuentas para elegir y cómo se mandan al
// servidor. El selector está en src/components/finance/SaleDe.jsx.
//
// Valores: '' (sin elegir) · 'f:<id>' (una cuenta) · 'caja' (mi caja abierta) ·
// 'fuera' (no sale de los fondos).
//
// Qué cuentas se ofrecen depende del medio de pago y del monto (Kevin, 7-dic-2026):
// «si pongo efectivo, ¿cómo me deja elegir cuentas bancarias?». En efectivo, el
// efectivo de fondos, la caja abierta o fuera; con transferencia, tarjeta o
// cheque, los bancos o fuera. Y una cuenta que no tiene la plata no se puede
// elegir: el servidor lo revisa otra vez al guardar.

import { useEffect, useState } from 'react';
import { dataApiCall } from './dataApi';

export const paraServidor = (valor) => {
    if (typeof valor === 'string' && valor.startsWith('f:')) return { fondo: Number(valor.slice(2)) };
    if (valor === 'caja') return 'caja';
    return 'fuera';
};
export const fondoDe = (valor) => (typeof valor === 'string' && valor.startsWith('f:') ? Number(valor.slice(2)) : null);

const sinTildes = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase();

/**
 * 'efectivo' | 'banco' | null (sin medio o uno que no se reconoce: se ofrece todo).
 * Tarjeta, débito, crédito y cheque salen de un banco.
 */
export function tipoDeMedio(metodo) {
    const m = sinTildes(metodo);
    if (!m) return null;
    if (/efectivo|cash|contado/.test(m)) return 'efectivo';
    if (/transfer|tarjeta|debito|credito|cheque|banco|deposito/.test(m)) return 'banco';
    return null;
}

/** ¿Esta cuenta sirve para este medio? Un fondo a mano (caja chica, capital…) sirve para todos. */
export function cuentaSirve(kind, metodo) {
    const tipo = tipoDeMedio(metodo);
    if (tipo === null || kind === 'manual') return true;
    return tipo === 'efectivo' ? kind === 'cash' : kind === 'bank';
}

const redondo = (n) => Math.round((Number(n) || 0) * 100) / 100;
/** ¿Alcanza? Un saldo que no se sabe (cuenta sin cuadrar) no frena. */
export const alcanza = (saldo, monto) => saldo === null || saldo === undefined || redondo(saldo) >= redondo(monto);

/**
 * Las opciones del selector, ya filtradas por el medio.
 *   { valor, texto, saldo, alcanza }
 */
export function listaSaleDe(opciones, { metodo = null, monto = 0, conCaja = true, textoFuera = 'Fuera de los fondos' } = {}) {
    if (!opciones?.visible) return [];
    const lista = (opciones.cuentas || [])
        .filter((c) => cuentaSirve(c.kind, metodo))
        .map((c) => ({
            valor: `f:${c.id}`,
            texto: c.kind === 'cash' ? 'Efectivo de fondos' : c.nombre,
            saldo: c.saldo ?? null,
            alcanza: alcanza(c.saldo, monto),
        }));
    if (conCaja && opciones.cajaAbierta && tipoDeMedio(metodo) !== 'banco') {
        lista.push({ valor: 'caja', texto: 'De mi caja abierta', saldo: opciones.cajaSaldo ?? null, alcanza: alcanza(opciones.cajaSaldo, monto) });
    }
    lista.push({ valor: 'fuera', texto: textoFuera, saldo: null, alcanza: true });
    return lista;
}

/**
 * Lo elegido, revisado: { lista, elegida, falta }. falta = el texto para quien
 * paga si la cuenta elegida no tiene la plata (el botón de guardar se apaga).
 */
export function revisarSaleDe(opciones, valor, contexto = {}) {
    const lista = listaSaleDe(opciones, contexto);
    const elegida = lista.find((o) => o.valor === valor) || null;
    const monto = Number(contexto.monto) || 0;
    const falta = elegida && monto > 0 && !elegida.alcanza
        ? `${elegida.valor === 'caja' ? 'Tu caja' : elegida.texto} no tiene saldo suficiente para este pago.`
        : null;
    return { lista, elegida, falta };
}

/** Las cuentas para elegir, cada vez que se abre el formulario. */
export function useSaleDe(companyId, abierto) {
    const [estado, setEstado] = useState({ cargando: true, cuentas: [], iniciado: false, cajaAbierta: false, cajaSaldo: null });
    useEffect(() => {
        if (!abierto || !companyId) return undefined;
        let vigente = true;
        setEstado((e) => ({ ...e, cargando: true }));
        dataApiCall('finance.fundsOptions', { companyId }).then((r) => {
            if (!vigente) return;
            setEstado(r?.success
                ? { cargando: false, cuentas: r.cuentas || [], iniciado: Boolean(r.iniciado), cajaAbierta: Boolean(r.cajaAbierta), cajaSaldo: r.cajaSaldo ?? null }
                : { cargando: false, cuentas: [], iniciado: false, cajaAbierta: false, cajaSaldo: null });
        });
        return () => { vigente = false; };
    }, [companyId, abierto]);
    const visible = estado.cuentas.length > 0;
    return {
        ...estado,
        visible,
        // Elegir es obligatorio solo si la empresa ya lleva sus fondos.
        requerido: visible && estado.iniciado,
        porDefecto: visible && estado.iniciado ? '' : 'fuera',
    };
}
