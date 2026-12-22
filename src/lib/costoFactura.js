// El costo real de cada producto de una factura y sus dos validaciones
// (Facturas Fase 3a, «comprender la factura»).
//
// Kevin, 18-dic-2026, con la factura de Zona Franca de Embotelladora Iquique:
// la lectura «cuadraba» con los totales y aun así el costo de cada producto
// estaba mal. Faltaba el impuesto adicional de $12.363, que el pie trae en una
// sola cifra y que no se reparte parejo: Inca Kola y Fanta pagan 18 % (bebidas
// con más de 15 g de azúcar por 240 ml) y Coca Cola Zero, Sprite y Aquarius
// pagan 10 %. Una suma que da no prueba que la interpretación sea correcta.
//
// Por eso acá hay DOS validaciones, y van separadas:
//
//   A · documental (revisarDocumento): lo que se leyó coincide con lo impreso.
//       Cada renglón contra su propio precio (precio × cantidad − descuento =
//       neto) y las sumas contra los totales del pie.
//   B · económica (revisarEconomia): el costo está bien armado. Cada impuesto
//       repartido por producto con su tasa tiene que dar el total impreso de
//       ese impuesto; cada peso de la factura tiene que quedar en algún
//       producto, como costo o como crédito; y lo que depende de la empresa (si
//       un impuesto se recupera) tiene que estar contestado.
//
// La IA interpreta (qué es cada concepto, qué tasa le toca a cada producto y
// por qué) y este código hace TODAS las cuentas. Es puro: sin base ni red. Lo
// usan el servidor y la pantalla, que recalcula al instante cuando la persona
// corrige un número a mano.

import { corregirCantidades, unidadesDelEmpaque, TASA_IVA } from './cuadreFactura.js';
import { columnasDe, columnasConDatos, normalizarColumnas, pieDe, claveDePie, usarCeldas, sumaDeCargos } from './columnasFactura.js';

/** Qué puede ser cada total impreso del pie. */
export const CLAVES_TOTAL = [
    'lista', 'descuentos', 'fletes', 'neto', 'exento', 'iva', 'adicional', 'retencion', 'otro_cargo', 'total', 'informativo',
    // Fase 3e: la base de un impuesto («AFECTO ADICIONAL») no es el impuesto ni un cobro.
    'base',
];
/** En qué se mide la cantidad del renglón. */
export const UNIDADES_MEDIDA = ['unidad', 'caja', 'pack', 'kg', 'g', 'litro', 'metro', 'otro'];
const MEDIDA_CONTINUA = { kg: 'kg', g: 'g', litro: 'litro', metro: 'metro' };
/** Si un impuesto se recupera como crédito o es costo. 'preguntar': depende de la empresa y no se sabe. */
export const RECUPERABLE = ['si', 'no', 'preguntar'];

const valor = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const x = Number(v);
    return Number.isFinite(x) ? x : null;
};
const red = (v, d = 2) => Math.round(v * 10 ** d) / 10 ** d;
const pesos = (v) => '$' + new Intl.NumberFormat('es-CL', { maximumFractionDigits: 2 }).format(v);
const pct = (v) => new Intl.NumberFormat('es-CL', { maximumFractionDigits: 2 }).format(v) + ' %';
const cant = (v) => new Intl.NumberFormat('es-CL', { maximumFractionDigits: 3 }).format(v);

// Los totales que pueden aparecer varias veces y se suman (dos impuestos
// adicionales distintos). Los demás se toman una vez: «TOTAL» y «TOTAL A
// PAGAR» no se suman entre sí.
const SE_SUMAN = new Set(['adicional', 'otro_cargo', 'retencion']);
/** Los cargos con columna propia de un renglón (envases, logística), en pesos. */
const cargosDe = (l) => (l?.cargos || []).reduce((s, c) => s + (valor(c?.monto) || 0), 0);

/** El total impreso de una clave, como lo leyó la IA. null si no aparece. */
export function totalDe(totales, clave) {
    const hay = (totales || []).filter((t) => t?.clave === clave && valor(t?.valor) != null);
    if (!hay.length) return null;
    return SE_SUMAN.has(clave) ? hay.reduce((s, t) => s + valor(t.valor), 0) : valor(hay[0].valor);
}

/** El valor de un total por su etiqueta impresa («IMPUESTOS ADICIONALES»). */
function totalPorEtiqueta(totales, etiqueta) {
    const e = String(etiqueta || '').trim().toLowerCase();
    if (!e) return null;
    const t = (totales || []).find((x) => String(x?.etiqueta || '').trim().toLowerCase() === e && valor(x?.valor) != null);
    return t ? valor(t.valor) : null;
}

// ── A · Validación documental ────────────────────────────────────────────────

/**
 * Cuánto puede separarse el neto del renglón de su precio sin que sea un número
 * mal leído. Las facturas redondean el renglón al peso (5.507,62 → 5.508):
 *   · precio con decimales, sin descuento → medio peso;
 *   · con descuento en %, que viene redondeado a dos decimales → un poco más;
 *   · precio impreso sin decimales y varias unidades → medio peso por unidad.
 * Medido con las dos facturas de Embotelladora Iquique (17 y 18-dic-2026).
 */
function toleranciaRenglon(precio, cantidad, desc, esperado) {
    let tol = 0.51;
    if (desc) tol += Math.abs(esperado) * 0.00005 + 0.5;
    if (Number.isInteger(precio) && cantidad > 1) tol += 0.5 * cantidad;
    return tol;
}

/**
 * A · ¿Lo leído coincide con lo impreso?
 *
 * `lectura`: { renglones: [{ descripcion, cantidad, sueltas, precioLista,
 * descuentoPct, neto, flete, ivaMonto, adicional, dudas }], totales: [{
 * etiqueta, clave, valor }] }.
 *
 * Primero corrige la cantidad con el precio impreso (corregirCantidades, Fase
 * 2b). Después revisa cada renglón contra su propio precio y cada suma contra
 * el pie. Una suma puede ser exacta, de «redondeo» (unos pocos pesos, que un
 * número mal leído también puede explicar) o un error.
 *
 * Devuelve { estado: 'ok' | 'redondeo' | 'diferencias' | 'sin_datos',
 * controles, renglones (los problemas), dudas, corregidas, lineas }.
 */
export function revisarDocumento(lectura) {
    const { lineas, corregidas } = corregirCantidades(lectura?.renglones || []);
    const totales = lectura?.totales || [];
    const n = lineas.length;
    const problemas = [];
    const dudas = [];

    lineas.forEach((l, i) => {
        const base = { renglon: i + 1, descripcion: l?.descripcion || '' };
        const neto = valor(l?.neto), precio = valor(l?.precioLista), q = valor(l?.cantidad);
        const desc = valor(l?.descuentoPct) || 0;
        const sueltas = valor(l?.sueltas) || 0;
        for (const d of l?.dudas || []) if (String(d || '').trim()) dudas.push({ ...base, texto: String(d).trim() });
        if (!(neto > 0)) {
            problemas.push({ ...base, tipo: 'sin_neto' });
            return;
        }
        if (precio > 0 && q > 0 && !sueltas) {
            const esperado = precio * q * (1 - desc / 100);
            if (Math.abs(esperado - neto) > toleranciaRenglon(precio, q, desc, esperado)) {
                problemas.push({ ...base, tipo: 'neto', esperado: red(esperado, 0), leido: neto, precio, cantidad: q, descuento: desc });
            }
        }
        const iva = valor(l?.ivaMonto);
        if (iva != null && iva > 0) {
            const flete = Math.max(0, valor(l?.flete) || 0);
            const conFlete = (TASA_IVA / 100) * (neto + flete), soloNeto = (TASA_IVA / 100) * neto;
            // Fase 3e: el IVA también va sobre un cargo con columna propia.
            const conCargos = conFlete + (TASA_IVA / 100) * cargosDe(l);
            if (Math.abs(iva - conFlete) > 1.01 && Math.abs(iva - soloNeto) > 1.01 && Math.abs(iva - conCargos) > 1.01) {
                problemas.push({ ...base, tipo: 'iva', esperado: red(flete ? conFlete : soloNeto, 0), leido: iva });
            }
        }
    });

    const suma = (campo) => lineas.reduce((s, l) => s + (valor(l?.[campo]) || 0), 0);
    const alguno = (campo) => lineas.some((l) => valor(l?.[campo]) != null);
    const controles = [];
    // `exacto`: hasta dónde es exacto; `redondeo`: hasta dónde puede ser redondeo.
    const agregar = (clave, factura, calculado, exacto, redondeo) => {
        if (factura == null || calculado == null) return;
        const dif = red(factura - calculado, 0);
        const nivel = Math.abs(factura - calculado) <= exacto ? 'ok' : (Math.abs(factura - calculado) <= redondeo ? 'redondeo' : 'error');
        controles.push({ clave, factura: red(factura, 0), calculado: red(calculado, 0), diferencia: dif, nivel, ok: nivel === 'ok' });
    };
    const mitad = Math.max(1, Math.ceil(n / 2));

    const tLista = totalDe(totales, 'lista'), tDesc = totalDe(totales, 'descuentos'), tFletes = totalDe(totales, 'fletes');
    const tNeto = totalDe(totales, 'neto'), tIva = totalDe(totales, 'iva'), tAdic = totalDe(totales, 'adicional');
    const tExento = totalDe(totales, 'exento'), tOtro = totalDe(totales, 'otro_cargo'), tRet = totalDe(totales, 'retencion');
    const tTotal = totalDe(totales, 'total');
    const sNeto = suma('neto'), sFlete = suma('flete');

    if (alguno('precioLista') && lineas.every((l) => valor(l?.precioLista) > 0) && !lineas.some((l) => valor(l?.sueltas) > 0)) {
        agregar('lista', tLista, lineas.reduce((s, l) => s + valor(l.precioLista) * (valor(l.cantidad) || 0), 0), 1, n);
    }
    if (tLista != null && tDesc != null) agregar('productos', tLista - Math.abs(tDesc), sNeto, 1, n);
    if (alguno('flete')) agregar('fletes', tFletes, sFlete, 0, mitad);
    if (tNeto != null) {
        // El neto del pie puede ser solo productos, productos + fletes, o también
        // los otros cargos que la factura trae en su propia columna.
        const sCargos = lineas.reduce((s, l) => s + cargosDe(l), 0);
        const usaFlete = sFlete > 0 && Math.abs(tNeto - (sNeto + sFlete)) <= Math.abs(tNeto - sNeto);
        const suma0 = usaFlete ? sNeto + sFlete : sNeto;
        const usaCargos = sCargos > 0 && Math.abs(tNeto - (sNeto + sFlete + sCargos)) < Math.abs(tNeto - suma0);
        agregar(usaCargos ? 'neto_con_cargos' : usaFlete ? 'neto_con_fletes' : 'neto', tNeto, usaCargos ? sNeto + sFlete + sCargos : suma0, 0, mitad);
    }
    if (alguno('ivaMonto')) agregar('iva', tIva, suma('ivaMonto'), n, n);
    if (alguno('adicional')) agregar('adicional', tAdic, suma('adicional'), n, n);
    let sobrante = null;
    if (tTotal != null && (tNeto != null || tExento != null)) {
        // El total del pie con sus propias partes: lo único que no depende de
        // los renglones. Los fletes, si van aparte del neto.
        const partes = (tNeto || 0) + (tExento || 0) + (tIva || 0) + (tAdic || 0) + (tOtro || 0) - Math.abs(tRet || 0);
        const conFletes = partes + (tFletes || 0);
        const usaFletes = Boolean(tFletes) && Math.abs(tTotal - conFletes) < Math.abs(tTotal - partes);
        // El total de un cargo con columna propia ya puede estar dentro del neto.
        const yaEnNeto = tOtro && lineas.some((l) => cargosDe(l) > 0) && Math.abs(tTotal - (partes - tOtro)) < Math.abs(tTotal - (usaFletes ? conFletes : partes));
        const usa = yaEnNeto ? partes - tOtro : usaFletes ? conFletes : partes;
        agregar('total', tTotal, usa, 1, 2);
        if (Math.abs(tTotal - usa) > 2) sobrante = fueraDelTotal(totales, { tTotal, usa, usaFletes, tNeto, n });
    }

    let estado;
    if (!controles.length && !problemas.length) estado = 'sin_datos';
    else if (problemas.length || controles.some((c) => c.nivel === 'error')) estado = 'diferencias';
    else if (controles.some((c) => c.nivel === 'redondeo')) estado = 'redondeo';
    else estado = 'ok';
    return { estado, controles, renglones: problemas, dudas, corregidas, lineas, ...(sobrante ? { sobrante } : {}) };
}

// ── Un recuadro del pie que no entra en el total ─────────────────────────────
//
// Kevin, 19-dic-2026, factura 9181274 de Zona Franca de Embotelladora Iquique:
// el pie trae TOTAL CIF 16,16 justo al lado del recuadro «I.V.A. ($)», que va
// VACÍO. La lectura copió un IVA de $16.116, el total dejó de cuadrar (83.879 +
// 16.116 + 12.363 ≠ 96.242) y Luna terminó investigando un IVA que no existía,
// con cinco preguntas y una «diferencia de $179» que ella misma creó.
//
// La pista estaba en el propio pie: sin ese recuadro, el total cuadra EXACTO
// (83.879 + 12.363 = 96.242). Cuando pasa eso, lo primero es volver a mirar ese
// recuadro, no investigar la diferencia.

const PUEDE_SOBRAR = ['iva', 'adicional', 'otro_cargo', 'exento'];
const cifras = (v) => String(v ?? '').replace(/\D/g, '');

/** Distancia de edición entre dos cadenas cortas de cifras («1616» y «16116»: 1). */
function distanciaCifras(a, b) {
    let antes = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
        const ahora = [i];
        for (let j = 1; j <= b.length; j++) {
            ahora[j] = Math.min(antes[j] + 1, ahora[j - 1] + 1, antes[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        }
        antes = ahora;
    }
    return antes[b.length];
}

/**
 * El único recuadro del pie que, si no estuviera, haría cuadrar el total. null
 * si no hay uno solo.
 *
 * `seguro`: si alcanza para apartarlo sin preguntar. No lo es cuando el total
 * quedaría igual al neto solo (también pasa si se copió el NETO en el TOTAL) ni
 * cuando lo que sobra es un IVA que sí es el 19 % del neto (entonces lo mal
 * leído es el total). `parecido`: otro recuadro con cifras casi iguales, el
 * vecino del que probablemente se copió.
 */
function fueraDelTotal(totales, { tTotal, usa, usaFletes, tNeto, n }) {
    const primero = (clave) => totales.findIndex((t) => t?.clave === clave && valor(t?.valor) != null);
    const candidatos = [];
    totales.forEach((t, i) => {
        if (!PUEDE_SOBRAR.includes(t?.clave) || !(valor(t?.valor) > 0)) return;
        // Del IVA y del exento se usa solo el primero (como en el control).
        if (!SE_SUMAN.has(t.clave) && primero(t.clave) !== i) return;
        if (Math.abs(usa - valor(t.valor) - tTotal) <= 2) candidatos.push(i);
    });
    if (candidatos.length !== 1) return null;
    const i = candidatos[0];
    const t = totales[i];
    const v = valor(t.valor);

    // Lo que sí da el total impreso.
    const quedan = [];
    totales.forEach((x, k) => {
        if (k === i || valor(x?.valor) == null) return;
        const unaVez = ['neto', 'exento', 'iva'].includes(x?.clave) && primero(x.clave) === k;
        if (unaVez || ['adicional', 'otro_cargo', 'retencion'].includes(x?.clave) || (usaFletes && x?.clave === 'fletes')) {
            quedan.push({ etiqueta: x.etiqueta || x.clave, valor: x.clave === 'retencion' ? -Math.abs(valor(x.valor)) : valor(x.valor) });
        }
    });

    const ivaDeVerdad = t.clave === 'iva' && tNeto > 0 && Math.abs(v - Math.round(tNeto * TASA_IVA / 100)) <= Math.max(2, n);
    const vecino = totales.find((x, k) => k !== i && valor(x?.valor) != null && cifras(x.valor).length >= 3
        && distanciaCifras(cifras(x.valor), cifras(v)) <= 1);
    return {
        indice: i,
        etiqueta: t.etiqueta || t.clave,
        clave: t.clave,
        valor: v,
        total: tTotal,
        quedan,
        seguro: quedan.length >= 2 && !ivaDeVerdad,
        ...(vecino ? { parecido: { etiqueta: vecino.etiqueta || vecino.clave, valor: valor(vecino.valor) } } : {}),
    };
}

/** «TOTAL ($)» $83.879 + «IMPUESTOS ADICIONALES» $12.363 */
function textoSuma(quedan) {
    return quedan.map((q, k) => `${k ? (q.valor < 0 ? ' − ' : ' + ') : ''}«${q.etiqueta}» ${pesos(Math.abs(q.valor))}`).join('');
}

/**
 * Aparta de la lectura el recuadro que no entra en el total, si es seguro: pasa
 * a «informativo» (no es un cobro de esta factura) y queda un aviso para la
 * persona. Así nadie investiga una diferencia que salió de un número mal
 * copiado. Devuelve { lectura, aviso } (aviso null si no apartó nada).
 */
export function apartarFueraDelTotal(lectura) {
    const s = revisarDocumento(lectura).sobrante;
    if (!s?.seguro) return { lectura, aviso: null };
    const aviso = `«${s.etiqueta}»: se leyó ${pesos(s.valor)}, pero el total a pagar impreso (${pesos(s.total)}) no lo incluye: `
        + `${textoSuma(s.quedan)} = ${pesos(s.total)}. No se cuenta como un cobro de esta factura`
        + `${s.parecido ? ` (seguramente se copió el valor de «${s.parecido.etiqueta}», ${cant(s.parecido.valor)})` : ''}. Compáralo con el papel.`;
    const totales = (lectura.totales || []).map((t, k) => (k === s.indice ? { ...t, clave: 'informativo', apartado: true } : t));
    return { lectura: { ...lectura, totales, avisos: [...(lectura.avisos || []), aviso] }, aviso };
}

/** Lo que la IA tiene que volver a mirar, en palabras, para la segunda mirada. */
export function paraVolverAMirar(rev) {
    const t = [];
    for (const p of rev?.renglones || []) {
        const r = `Renglón ${p.renglon} («${p.descripcion}»)`;
        if (p.tipo === 'neto') {
            t.push(`${r}: precio ${cant(p.precio)} × cantidad ${cant(p.cantidad)}${p.descuento ? ` − ${pct(p.descuento)}` : ''} da ${pesos(p.esperado)}, pero copiaste el neto ${pesos(p.leido)}. Mira de nuevo el precio, la cantidad, el descuento y el neto.`);
        } else if (p.tipo === 'iva') {
            t.push(`${r}: el IVA que copiaste (${pesos(p.leido)}) no es el 19 % del renglón (${pesos(p.esperado)}).`);
        } else if (p.tipo === 'sin_neto') {
            t.push(`${r}: no tiene el total del renglón.`);
        }
    }
    for (const c of rev?.controles || []) {
        if (c.nivel === 'ok') continue;
        const s = c.clave === 'total' ? rev.sobrante : null;
        if (s) {
            // Lo que se le pide es mirar UN recuadro, no investigar la diferencia.
            t.push(`Total de la factura: el total a pagar que copiaste (${pesos(s.total)}) es exactamente ${textoSuma(s.quedan)}. `
                + `«${s.etiqueta}» (${pesos(s.valor)}) no entra en esa suma. Antes que nada, mira con zoom el recuadro «${s.etiqueta}»: `
                + '¿tiene un monto impreso o está vacío? Si está vacío, sácalo de `totales` y anótalo en `vacios`.'
                + (s.parecido ? ` Ojo: «${s.parecido.etiqueta}» vale ${cant(s.parecido.valor)} y sus cifras se parecen: no copies el valor del recuadro vecino.` : ''));
            continue;
        }
        t.push(`${NOMBRE_CONTROL[c.clave] || c.clave}: la suma de los renglones da ${pesos(c.calculado)} y el total impreso que copiaste es ${pesos(c.factura)} (diferencia ${pesos(c.diferencia)}).`);
    }
    for (const d of rev?.dudas || []) t.push(`Renglón ${d.renglon} («${d.descripcion}»): anotaste esta duda: ${d.texto}`);
    return t;
}

export const NOMBRE_CONTROL = {
    lista: 'Total lista',
    productos: 'Productos con descuento',
    fletes: 'Fletes',
    neto: 'Neto',
    neto_con_fletes: 'Neto (productos + fletes)',
    neto_con_cargos: 'Neto (productos + fletes + otros cargos)',
    iva: 'IVA',
    adicional: 'Impuesto adicional',
    total: 'Total de la factura',
};

// ── El costo de cada producto ────────────────────────────────────────────────

/**
 * Las reglas que sacó la IA de la factura, limpias.
 *
 * `comprension.impuestos`: [{ clave, nombre, esIva, porRenglonImpreso, base,
 * recuperable, etiquetaTotal }]. `comprension.renglones`: [{ renglon,
 * unidadMedida, unidadesPorCaja, impuestos: [{ clave, tasa, motivo }] }].
 * `comprension.costo.incluyeFlete`: si el flete es parte del costo.
 */
export function reglasDe(comprension) {
    const impuestos = (comprension?.impuestos || []).map((i) => ({
        clave: String(i?.clave || '').trim(),
        nombre: String(i?.nombre || i?.clave || '').trim(),
        esIva: Boolean(i?.esIva),
        porRenglonImpreso: Boolean(i?.porRenglonImpreso),
        base: i?.base === 'neto_flete' ? 'neto_flete' : 'neto',
        recuperable: RECUPERABLE.includes(i?.recuperable) ? i.recuperable : 'preguntar',
        etiquetaTotal: String(i?.etiquetaTotal || '').trim(),
    })).filter((i) => i.clave);
    const porRenglon = new Map();
    for (const r of comprension?.renglones || []) {
        const k = Number(r?.renglon);
        if (!Number.isInteger(k) || k < 1) continue;
        porRenglon.set(k, {
            unidadMedida: UNIDADES_MEDIDA.includes(r?.unidadMedida) ? r.unidadMedida : null,
            unidadesPorCaja: valor(r?.unidadesPorCaja) >= 1 ? valor(r.unidadesPorCaja) : null,
            impuestos: (r?.impuestos || [])
                .map((x) => ({ clave: String(x?.clave || '').trim(), tasa: valor(x?.tasa), motivo: String(x?.motivo || '').trim() }))
                .filter((x) => x.clave && x.tasa != null && x.tasa >= 0),
        });
    }
    return {
        incluyeFlete: comprension?.costo?.incluyeFlete !== false,
        impuestos,
        porRenglon,
    };
}

const QUE_ES_RECUPERABLE = {
    si: 'se recupera como crédito: no es costo',
    no: 'no se recupera: es costo',
    preguntar: 'está en el costo de compra; falta saber si tu empresa lo recupera',
};

/**
 * La tasa de un impuesto que viene impreso en pesos: $1.560 sobre $15.604 es 10 %.
 * null si no da una tasa redonda (el monto se usa igual; la tasa es para mostrarla).
 */
function tasaImpresa(monto, base) {
    if (!(monto > 0) || !(base > 0)) return null;
    const t = red((monto / base) * 100, 1);
    return t > 0 && Math.abs(Math.round(base * t / 100) - monto) <= 1 ? t : null;
}

/**
 * El costo de cada renglón, separado en sus partes, con la cuenta escrita paso
 * a paso. Sobre las líneas ya revisadas (revisarDocumento(...).lineas).
 *
 * Cada impuesto sale, en este orden: del monto impreso en el renglón si la
 * factura lo trae así; si no, de la tasa que la IA le asignó a ESE producto
 * por la base. Un producto sin tasa para un impuesto no lo paga. El IVA, si la
 * IA lo declara y el renglón no lo trae impreso, es el 19 % (o la tasa del
 * renglón).
 *
 * Costo de inventario = neto + flete (si es costo) + los impuestos que no se
 * recuperan. Los que «falta saber» no entran y se avisan.
 */
export function calcularCostos(lineas, reglas) {
    const rg = reglas || reglasDe(null);
    const filas = (lineas || []).map((l, i) => {
        const k = i + 1;
        const propia = rg.porRenglon.get(k) || { unidadMedida: null, unidadesPorCaja: null, impuestos: [] };
        const q = valor(l?.cantidad) || 0;
        const sueltas = Math.max(0, valor(l?.sueltas) || 0);
        const precio = valor(l?.precioLista);
        const neto = valor(l?.neto) ?? (valor(l?.costo) > 0 && q > 0 ? red(valor(l.costo) * q) : null);
        const lista = precio > 0 && q > 0 && !sueltas ? red(precio * q) : null;
        const descuento = lista != null && neto != null && lista - neto > 0.5 ? red(lista - neto) : 0;
        const flete = Math.max(0, valor(l?.flete) || 0);
        const pasos = [];

        if (lista != null) pasos.push(`Precio ${pesos(precio)} × ${cant(q)} = ${pesos(lista)}`);
        if (descuento) pasos.push(`Descuento${valor(l?.descuentoPct) ? ` ${pct(valor(l.descuentoPct))}` : ''}: −${pesos(descuento)}`);
        if (neto != null) pasos.push(`Neto impreso: ${pesos(neto)}`);
        const cargos = [];
        if (flete > 0) {
            cargos.push({ nombre: 'Flete', monto: flete, esCosto: rg.incluyeFlete });
            pasos.push(`Flete impreso: ${pesos(flete)} (${rg.incluyeFlete ? 'es costo' : 'no se suma al costo'})`);
        }
        // Fase 3e: otros cargos con columna propia (envases, logística), según lo
        // que se sabe de esa columna. Sin confirmar no se suma, y se avisa.
        let cargosCosto = 0;
        for (const c of l?.cargos || []) {
            const monto = valor(c?.monto);
            if (!(monto > 0)) continue;
            const esCosto = c.enCosto === 'si';
            cargos.push({ nombre: c.nombre, monto, esCosto, columna: true });
            if (esCosto) cargosCosto += monto;
            pasos.push(`${c.nombre} impreso: ${pesos(monto)} (${esCosto ? 'es costo' : 'no se suma al costo'})`);
        }

        const impuestos = [];
        for (const ri of rg.impuestos) {
            const base = (neto || 0) + (ri.base === 'neto_flete' ? flete : 0);
            const tasaPropia = propia.impuestos.find((x) => x.clave === ri.clave);
            let monto = null, tasa = tasaPropia?.tasa ?? null, origen = null;
            if (ri.esIva) {
                const impreso = valor(l?.ivaMonto);
                if (impreso != null) { monto = impreso; origen = 'impreso'; tasa = tasa ?? TASA_IVA; }
                else if (tasa != null) { monto = Math.round(base * tasa / 100); origen = 'calculado'; }
            } else if (ri.porRenglonImpreso) {
                const impreso = valor(l?.adicional);
                if (impreso != null && impreso > 0) { monto = impreso; origen = 'impreso'; tasa = tasa ?? tasaImpresa(impreso, base); }
            } else if (tasa != null) {
                monto = Math.round(base * tasa / 100);
                origen = 'calculado';
            }
            if (monto == null || !(monto > 0)) continue;
            impuestos.push({ clave: ri.clave, nombre: ri.nombre, tasa, base: red(base), monto, origen, recuperable: ri.recuperable, motivo: tasaPropia?.motivo || '' });
            const como = origen === 'impreso'
                ? `impreso ${pesos(monto)}`
                : `${pct(tasa)} de ${pesos(base)} = ${pesos(monto)}`;
            pasos.push(`${ri.nombre}: ${como} (${QUE_ES_RECUPERABLE[ri.recuperable]})${tasaPropia?.motivo ? ` — ${tasaPropia.motivo}` : ''}`);
        }

        const sumaDe = (r) => impuestos.filter((x) => x.recuperable === r).reduce((s, x) => s + x.monto, 0);
        const recuperables = sumaDe('si'), noRecuperables = sumaDe('no'), pendientes = sumaDe('preguntar');
        const costo = neto != null ? red(neto + (rg.incluyeFlete ? flete : 0) + cargosCosto + noRecuperables) : null;

        // Unidades: por kilo, litro o metro, la cantidad misma; por caja o
        // pack, lo que trae (la regla del renglón o lo impreso: «X06», «6X591»).
        const medida = propia.unidadMedida;
        const continua = MEDIDA_CONTINUA[medida] || null;
        let porCaja = null, unidades = null;
        if (continua) {
            unidades = q || null;
        } else {
            porCaja = propia.unidadesPorCaja || unidadesDelEmpaque(l?.empaque) || unidadesDelEmpaque(l?.descripcion);
            if (medida === 'unidad' && !porCaja) unidades = q + sueltas || null;
            else if (porCaja) unidades = q * porCaja + sueltas;
            else if (!q && sueltas) unidades = sueltas;
        }
        const costoCaja = costo != null && q > 0 && !sueltas && !continua ? red(costo / q) : null;
        const costoUnidad = costo != null && unidades ? red(costo / unidades) : null;
        // Fase 3c, Kevin 19-dic-2026: «mostrar primero el costo de compra y
        // después lo tributario». El costo de compra lleva lo que se pagó,
        // también los impuestos que no se sabe si la empresa recupera; `costo`
        // (el de inventario, el que usa la carga de compras) los deja fuera
        // hasta saberlo. Sin impuestos en duda, son el mismo.
        const costoCompra = costo != null ? red(costo + pendientes) : null;
        const pack = q > 0 && !sueltas && !continua;
        const costoCajaCompra = costoCompra != null && pack ? red(costoCompra / q) : null;
        const costoUnidadCompra = costoCompra != null && unidades ? red(costoCompra / unidades) : null;

        const partesCosto = [neto != null ? pesos(neto) : null, rg.incluyeFlete && flete ? pesos(flete) : null,
            ...cargos.filter((c) => c.columna && c.esCosto).map((c) => pesos(c.monto)),
            ...impuestos.filter((x) => x.recuperable === 'no').map((x) => pesos(x.monto))].filter(Boolean);
        if (pendientes && costoCompra != null) {
            const partesCompra = [...partesCosto, ...impuestos.filter((x) => x.recuperable === 'preguntar').map((x) => pesos(x.monto))];
            pasos.push(`Costo de compra: ${partesCompra.join(' + ')} = ${pesos(costoCompra)}`);
            if (costoUnidadCompra != null) {
                pasos.push(continua
                    ? `${pesos(costoCompra)} ÷ ${cant(unidades)} ${continua} = ${pesos(costoUnidadCompra)} por ${continua}`
                    : `${pesos(costoCompra)} ÷ ${cant(unidades)} unidades = ${pesos(costoUnidadCompra)} por unidad`);
            }
            pasos.push(`Si tu empresa recupera esos ${pesos(pendientes)} como crédito: ${partesCosto.join(' + ')} = ${pesos(costo)}`
                + (costoUnidad != null ? ` (${pesos(costoUnidad)} por ${continua || 'unidad'})` : ''));
        } else {
            if (costo != null) pasos.push(`Costo de inventario: ${partesCosto.join(' + ')} = ${pesos(costo)}`);
            if (costoUnidad != null) {
                pasos.push(continua
                    ? `${pesos(costo)} ÷ ${cant(unidades)} ${continua} = ${pesos(costoUnidad)} por ${continua}`
                    : `${pesos(costo)} ÷ ${cant(unidades)} unidades = ${pesos(costoUnidad)} por unidad`);
            }
        }

        return {
            renglon: k,
            codigo: l?.codigo || null,
            descripcion: l?.descripcion || '',
            cantidad: q,
            sueltas,
            medida: continua || medida || null,
            precio,
            lista,
            descuento,
            neto,
            cargos,
            impuestos,
            recuperables: red(recuperables),
            noRecuperables: red(noRecuperables),
            pendientes: red(pendientes),
            costo,
            porCaja,
            unidades,
            costoCaja,
            costoUnidad,
            costoCompra,
            costoCajaCompra,
            costoUnidadCompra,
            pasos,
        };
    });

    const total = (campo) => red(filas.reduce((s, f) => s + (f[campo] || 0), 0));
    const porImpuesto = {};
    for (const f of filas) for (const x of f.impuestos) porImpuesto[x.clave] = red((porImpuesto[x.clave] || 0) + x.monto);
    return {
        filas,
        totales: {
            neto: total('neto'),
            fletes: red(filas.reduce((s, f) => s + f.cargos.reduce((a, c) => a + (c.columna ? 0 : c.monto), 0), 0)),
            otrosCargos: red(filas.reduce((s, f) => s + f.cargos.reduce((a, c) => a + (c.columna ? c.monto : 0), 0), 0)),
            recuperables: total('recuperables'),
            noRecuperables: total('noRecuperables'),
            pendientes: total('pendientes'),
            costo: total('costo'),
            costoCompra: total('costoCompra'),
            porImpuesto,
        },
    };
}

/** «Inca Kola cuesta $1.537,67 por unidad porque…»: la cuenta del renglón en una frase. */
export function porQueCuesta(f) {
    if (f?.costo == null) return `${f?.descripcion || 'Este producto'}: falta el neto del renglón para calcular el costo.`;
    const lista = f.lista != null && f.descuento ? `el proveedor cobra ${pesos(f.lista)}, aplica ${pesos(f.descuento)} de descuento y queda en ${pesos(f.neto)}`
        : `el proveedor cobra ${pesos(f.neto)}`;
    const suma = [];
    for (const c of f.cargos) if (c.esCosto) suma.push(`el ${c.nombre.toLowerCase()} de ${pesos(c.monto)}`);
    for (const x of f.impuestos) {
        if (x.recuperable === 'no') suma.push(`${x.nombre}${x.tasa != null ? ` de ${pct(x.tasa)}` : ''} (${pesos(x.monto)}), que no se recupera`);
        else if (x.recuperable === 'preguntar') suma.push(`${x.nombre}${x.tasa != null ? ` de ${pct(x.tasa)}` : ''} (${pesos(x.monto)})`);
    }
    const recup = f.impuestos.filter((x) => x.recuperable === 'si');
    const enDuda = f.impuestos.filter((x) => x.recuperable === 'preguntar');
    // El costo de compra primero (con lo que se pagó); el de si se recupera, después.
    const total = f.costoCompra ?? f.costo;
    const unidad = f.costoUnidadCompra ?? f.costoUnidad;
    const porMedida = (v) => (f.medida && MEDIDA_CONTINUA[f.medida] ? `${pesos(v)} por ${f.medida}` : `${pesos(v)} por unidad`);
    let frase = `${f.descripcion} cuesta ${pesos(total)}`;
    if (unidad != null) frase += f.medida && MEDIDA_CONTINUA[f.medida]
        ? ` (${porMedida(unidad)})`
        : ` (${porMedida(unidad)}, ${cant(f.unidades)} unidades)`;
    const y = suma.length > 1 ? `${suma.slice(0, -1).join(', ')} y ${suma[suma.length - 1]}` : suma[0];
    frase += ` porque ${lista}${y ? `, y se suma ${y}` : ''}.`;
    if (recup.length) frase += ` ${recup.map((x) => `${x.nombre} (${pesos(x.monto)})`).join(' y ')} no es costo: se recupera como crédito.`;
    if (enDuda.length) {
        frase += ` Si tu empresa recupera ${enDuda.map((x) => x.nombre).join(' y ')} como crédito, queda en ${pesos(f.costo)}`
            + `${f.costoUnidad != null ? ` (${porMedida(f.costoUnidad)})` : ''}.`;
    }
    return frase;
}

// ── B · Validación económica y tributaria ────────────────────────────────────

const REDONDEO_REPARTO = (n) => Math.max(1, Math.ceil(n / 2));

/**
 * B · ¿El costo está bien armado y respaldado?
 *
 *   1. Cada impuesto repartido por producto da su total impreso. Con tasas
 *      calculadas, la tolerancia es medio peso por producto afectado (cada uno
 *      redondea): asignarle 10 % a un producto que paga 18 % mueve el total en
 *      cientos de pesos, así que el reparto queda comprobado o no.
 *   2. Ningún impuesto ni cargo del pie queda sin explicar.
 *   3. Cada peso de la factura queda en algún producto, como costo o como
 *      crédito: neto + cargos + impuestos = total a pagar.
 *   4. Lo que depende de la empresa está contestado, y no quedan incógnitas
 *      importantes ni preguntas sin responder.
 *
 * Devuelve { estado: 'ok' | 'revision' | 'necesita_usuario', impuestos,
 * explicado, pendientes: [{ tipo, texto, usuario }] }.
 */
export function revisarEconomia({ lectura, calculo, comprension }) {
    const reglas = reglasDe(comprension);
    const totales = lectura?.totales || [];
    const pendientes = [];
    // Lo que no frena pero importa (Fase 3c): se muestra como observación.
    const observaciones = [];
    const impuestos = [];
    const usados = new Set();

    for (const ri of reglas.impuestos) {
        const afectados = (calculo?.filas || []).filter((f) => f.impuestos.some((x) => x.clave === ri.clave));
        const repartido = red(afectados.reduce((s, f) => s + f.impuestos.find((x) => x.clave === ri.clave).monto, 0), 0);
        const claveTotal = ri.esIva ? 'iva' : 'adicional';
        const porEtiqueta = totalPorEtiqueta(totales, ri.etiquetaTotal);
        const impreso = porEtiqueta ?? (reglas.impuestos.filter((x) => (x.esIva ? 'iva' : 'adicional') === claveTotal).length === 1
            ? totalDe(totales, claveTotal) : null);
        if (porEtiqueta != null) usados.add(ri.etiquetaTotal.toLowerCase());
        else if (impreso != null) usados.add(`clave:${claveTotal}`);
        const tol = ri.porRenglonImpreso || ri.esIva ? Math.max(1, afectados.length) : REDONDEO_REPARTO(afectados.length);
        const ok = impreso != null && Math.abs(impreso - repartido) <= tol;
        const tasas = [...new Set(afectados.map((f) => f.impuestos.find((x) => x.clave === ri.clave).tasa).filter((t) => t != null))].sort((a, b) => a - b);
        impuestos.push({
            clave: ri.clave, nombre: ri.nombre, impreso, repartido, diferencia: impreso != null ? red(impreso - repartido, 0) : null,
            ok, productos: afectados.length, tasas, metodo: ri.porRenglonImpreso ? 'impreso' : 'tasas', recuperable: ri.recuperable,
        });
        if (impreso == null) {
            pendientes.push({ tipo: 'impuesto', usuario: false, texto: `No hay un total impreso de «${ri.nombre}» con el cual comprobar el reparto.` });
        } else if (!ok) {
            pendientes.push({
                tipo: 'impuesto', usuario: false,
                texto: `«${ri.nombre}»: repartido por producto da ${pesos(repartido)} y la factura dice ${pesos(impreso)} (diferencia ${pesos(red(impreso - repartido, 0))}). La tasa de algún producto no es la correcta.`,
            });
        }
        if (ri.recuperable === 'preguntar' && repartido > 0) {
            // Fase 3c: no frena. El costo de compra se calcula igual (con el
            // impuesto que se pagó) y se muestra también el de si se recupera.
            observaciones.push({
                prioridad: 'importante',
                texto: `«${ri.nombre}» (${pesos(repartido)}) está en el costo de compra. Si tu empresa lo recupera como crédito, el costo baja: está en la columna «Si lo recuperas».`,
            });
        }
    }

    // Impuestos o cargos del pie que nadie explicó: no se omiten.
    for (const t of totales) {
        if (!['iva', 'adicional', 'otro_cargo'].includes(t?.clave) || !(valor(t?.valor) > 0)) continue;
        const etiqueta = String(t.etiqueta || '').trim().toLowerCase();
        if (usados.has(etiqueta) || usados.has(`clave:${t.clave}`)) continue;
        if (t.clave === 'iva' && reglas.impuestos.some((x) => x.esIva)) continue;
        // El total de un cargo que ya está en su columna, producto por producto.
        if (t.clave === 'otro_cargo' && [...sumaDeCargos(lectura?.renglones).values()].some((s) => Math.abs(s - valor(t.valor)) <= Math.max(1, (lectura?.renglones || []).length))) continue;
        pendientes.push({
            tipo: 'sin_explicar', usuario: false,
            texto: `La factura cobra ${pesos(valor(t.valor))} de «${t.etiqueta || t.clave}» y todavía no sé a qué productos corresponde.`,
        });
    }

    // Fase 3e: una columna con datos que nadie explicó. Solo en las sesiones que
    // ya hablan de las columnas: las de antes no las traían.
    for (const c of columnasDeLaSesion({ lectura, comprension })) {
        if (!c.conDatos || (c.campo !== 'desconocida' && !(c.deducida && Array.isArray(comprension?.columnas) && c.campo === 'cargo'))) continue;
        const texto = `Falta explicar la columna «${c.encabezado}»: trae datos y no se sabe qué función cumple ni si es parte del costo.`;
        if (Array.isArray(comprension?.columnas)) pendientes.push({ tipo: 'columna', usuario: false, texto });
        else observaciones.push({ prioridad: 'importante', texto });
    }

    // Cada peso de la factura en algún producto.
    const tTotal = totalDe(totales, 'total');
    let explicado = null;
    if (tTotal != null && calculo?.filas?.length) {
        const c = calculo.totales;
        const impuestosTodos = Object.values(c.porImpuesto).reduce((s, v) => s + v, 0);
        const otros = (totalDe(totales, 'otro_cargo') || c.otrosCargos || 0) - Math.abs(totalDe(totales, 'retencion') || 0) + (totalDe(totales, 'exento') || 0);
        const suma = red(c.neto + c.fletes + impuestosTodos + otros, 0);
        const n = calculo.filas.length;
        const ok = Math.abs(tTotal - suma) <= Math.max(2, n);
        explicado = { factura: tTotal, explicado: suma, diferencia: red(tTotal - suma, 0), ok };
        if (!ok) {
            pendientes.push({
                tipo: 'total', usuario: false,
                texto: `De los ${pesos(tTotal)} que se pagan, ${pesos(Math.abs(red(tTotal - suma, 0)))} no quedaron en ningún producto${tTotal > suma ? '' : ' (sobran)'}.`,
            });
        }
    }

    // Cargos que dependen de la empresa. Los impuestos ya se ven arriba (con
    // su «falta saber si se recupera») y el precio es costo siempre: contarlos
    // acá repetía el mismo aviso una vez por producto (medido el 18-dic con la
    // factura de Zona Franca: 11 avisos iguales).
    const dependen = (comprension?.conceptos || [])
        .filter((x) => x?.esCosto === 'depende' && valor(x?.valor) > 0 && ['cargo', 'descuento', 'otro'].includes(x?.naturaleza)
            // Un total del resumen («TOTAL», «NETO») no es un concepto que pueda ser costo o no.
            && !['total', 'neto', 'lista', 'descuentos', 'exento', 'iva', 'base'].includes(claveDePie(x.nombre)))
        .map((x) => x.nombre);
    if (dependen.length) {
        pendientes.push({ tipo: 'concepto', usuario: true, texto: `Falta saber si ${dependen.length === 1 ? 'esto es costo' : 'estos conceptos son costo'} para tu empresa: ${dependen.join(', ')}.` });
    }
    // Solo frena lo bloqueante (sin eso no se puede calcular el costo de algún
    // producto). Lo importante queda como observación; lo informativo, en el
    // detalle. Las sesiones de antes de la Fase 3c traen `critica`.
    for (const x of comprension?.incognitas || []) {
        if (x?.estado === 'resuelta') continue;
        const prioridad = prioridadDe(x);
        if (prioridad === 'bloqueante') {
            pendientes.push({ tipo: 'incognita', usuario: x.estado === 'pregunta', texto: `Sin resolver: ${x.concepto}${x.queFalta ? ` — ${x.queFalta}` : ''}` });
        } else if (prioridad === 'importante') {
            observaciones.push({ prioridad, texto: `${x.concepto}${x.queFalta ? `: ${x.queFalta}` : ''}` });
        }
    }
    // Solo frenan las preguntas que cambian el costo de esta factura; las que
    // sirven para más adelante se muestran aparte (medido el 18-dic: dos
    // preguntas «operativas» dejaban sin validar una factura ya bien costeada).
    const preguntas = (comprension?.preguntas || []).filter((p) => String(p?.pregunta || '').trim() && p?.cambiaElCosto !== false);
    if (preguntas.length) {
        pendientes.push({ tipo: 'pregunta', usuario: true, texto: preguntas.length === 1 ? 'Luna necesita que le contestes una pregunta.' : `Luna necesita que le contestes ${preguntas.length} preguntas.` });
    }

    const sinUnidades = (calculo?.filas || []).filter((f) => f.costo != null && f.costoUnidad == null).length;
    const avisos = sinUnidades
        ? [`${sinUnidades === 1 ? 'Un producto' : `${sinUnidades} productos`} sin saber cuántas unidades trae: al cargar la factura manda la caja guardada de cada producto.`]
        : [];

    const estado = pendientes.some((p) => p.usuario) ? 'necesita_usuario' : (pendientes.length ? 'revision' : 'ok');
    return { estado, impuestos, explicado, pendientes, avisos, observaciones };
}

/** Cuánto importa una incógnita para el costo (Fase 3c). */
export const PRIORIDADES = ['bloqueante', 'importante', 'informativa', 'irrelevante'];
export function prioridadDe(x) {
    if (PRIORIDADES.includes(x?.prioridad)) return x.prioridad;
    return x?.critica ? 'bloqueante' : 'informativa';
}

/**
 * Todas las columnas de la factura que se está estudiando, con su función: lo
 * que dijo Luna de cada una y, si omitió alguna, lo que se deduce de su
 * encabezado. `conDatos`: si trae algo en esta factura o va vacía.
 */
export function columnasDeLaSesion({ lectura, comprension }) {
    const dichas = new Map((comprension?.columnas || []).map((c) => [llave(c?.encabezado), c]));
    const cols = normalizarColumnas((lectura?.columnas || []).map((c) => {
        const d = dichas.get(llave(c?.encabezado));
        return d ? { ...c, campo: d.campo, enCosto: d.enCosto, nombre: d.nombre, explicacion: d.explicacion, fuente: d.fuente } : { encabezado: c?.encabezado, contiene: c?.contiene };
    }));
    const conDatos = columnasConDatos(lectura?.renglones || [], cols);
    return cols.map((c, i) => ({ ...c, conDatos: conDatos[i], ...(conDatos[i] ? {} : { vacia: true }) }));
}

/** Los dos resultados juntos, y si el modelo quedó comprendido y validado. */
export function validarFactura({ lectura: tal, comprension }) {
    // Fase 3e: los cargos con columna propia, con la función que se le dio a esa columna.
    const lectura = tal?.renglones?.length ? { ...tal, renglones: usarCeldas(tal.renglones, columnasDeLaSesion({ lectura: tal, comprension })).lineas } : tal;
    const documento = revisarDocumento(lectura);
    const reglas = reglasDe(comprension);
    const calculo = calcularCostos(documento.lineas, reglas);
    const economia = revisarEconomia({ lectura: { ...lectura, renglones: documento.lineas }, calculo, comprension });
    const documentoOk = documento.estado === 'ok' || documento.estado === 'redondeo';
    return {
        documento,
        calculo,
        economia,
        validado: documentoOk && economia.estado === 'ok',
    };
}

/** Lo que el reparto de un impuesto le dice a la IA cuando no da, para que revise. */
export function paraRevisarImpuestos(economia) {
    return (economia?.pendientes || []).filter((p) => !p.usuario).map((p) => p.texto);
}

// ── Fase 3b: lo aprendido, al cargar una factura ─────────────────────────────
//
// Kevin, 18-dic-2026: «terminas las fases». El modelo guardado sabe qué tasa
// paga cada producto (Inca Kola 18 %, Coca Cola Zero 10 %…). Al cargar la
// factura siguiente del mismo tipo, el sistema reconoce cada renglón por su
// código o su descripción, le aplica su tasa y comprueba el reparto contra el
// pie. Sin llamar a la IA de nuevo: las cuentas las hace este código.
//
// Lo que no sabe, lo dice. Un producto que no estaba en la factura de ejemplo
// no tiene tasa: si con las tasas que ya se conocen hay UNA sola forma de que
// el impuesto dé el total impreso, esa es la suya (deducida, y se avisa); si hay
// varias o ninguna, el costo de ese producto queda con duda.

/** Para comparar códigos y descripciones: sin tildes, mayúsculas, sin signos. */
const llave = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ').trim();

/** Lo mismo, pegado: «591 CC» = «591CC». */
const pegado = (s) => llave(s).replace(/ /g, '');

/** Cuánto se parecen dos textos, de 0 a 1 (distancia de edición). */
function parecido(a, b) {
    if (!a || !b) return 0;
    if (a === b) return 1;
    let antes = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
        const fila = [i];
        for (let j = 1; j <= b.length; j++) {
            fila[j] = Math.min(antes[j] + 1, fila[j - 1] + 1, antes[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        }
        antes = fila;
    }
    return 1 - antes[b.length] / Math.max(a.length, b.length);
}

// Medido el 18-dic con la factura de Zona Franca: el lector lee «FS06» donde
// Luna leyó «FSUG» y «O.W.» donde leyó «0.W.» (impresora de puntos). Los 10
// productos se parecen entre 90 y 100 % a su par aprendido, y el que le sigue
// queda en 73 % como mucho: 85 % los separa.
//
// Pero «FANTA PET 1000» se parece 91 % a «FANTA PET 1500», y «COCA COLA 591»
// 85 % a «COCA COLA ZERO 591» (que paga otra tasa). Por eso además tienen que
// tener las mismas palabras contadas y los mismos números de tamaño (los de
// tres cifras o más: 591, 1500, 3000): una letra mal leída pasa; otro tamaño u
// otra variante, no.
const PARECIDO_MINIMO = 0.85;
const MARGEN_PARECIDO = 0.05;
const palabras = (s) => llave(s).split(' ').filter(Boolean);
const tamanos = (s) => palabras(s).filter((w) => /^\d{3,}$/.test(w)).sort().join(' ');
const mismaForma = (a, b) => palabras(a).length === palabras(b).length && tamanos(a) === tamanos(b);

/** El producto aprendido que es este renglón: por código, por descripción, o por parecido. */
function productoAprendido(l, { porCodigo, porTexto, todos }) {
    if (l?.codigo && porCodigo.has(llave(l.codigo))) return { p: porCodigo.get(llave(l.codigo)), como: 'codigo' };
    const exacto = porTexto.get(pegado(l?.descripcion));
    if (exacto) return { p: exacto, como: 'descripcion' };
    const d = pegado(l?.descripcion);
    if (d.length < 6) return null;
    const notas = todos.filter((p) => mismaForma(l.descripcion, p.descripcion))
        .map((p) => ({ p, n: parecido(d, pegado(p.descripcion)) })).sort((x, y) => y.n - x.n);
    const [mejor, segundo] = notas;
    if (!mejor || mejor.n < PARECIDO_MINIMO) return null;
    // Si dos se parecen casi igual, solo vale si para el costo son lo mismo.
    const mismo = (a, b) => JSON.stringify(a.impuestos || []) === JSON.stringify(b.impuestos || []) && a.unidadesPorCaja === b.unidadesPorCaja;
    if (segundo && mejor.n - segundo.n < MARGEN_PARECIDO && !mismo(mejor.p, segundo.p)) return null;
    return { p: mejor.p, como: 'parecido', parecido: Math.round(mejor.n * 100) / 100 };
}

const ETIQUETA_TOTAL = { lista: 'TOTAL LISTA', descuentos: 'DESCUENTOS', fletes: 'FLETES', neto: 'NETO', iva: 'IVA', total: 'TOTAL' };

/**
 * Los totales que devuelve el lector de facturas ({ lista, neto, iva,
 * adicional, total… } y `impuestosPie`, cada impuesto del pie por separado),
 * como los lee el motor: una lista con etiqueta, clave y valor.
 */
export function totalesDelLector(totales, impuestosPie = []) {
    const t = totales || {};
    const out = [];
    for (const [clave, etiqueta] of Object.entries(ETIQUETA_TOTAL)) {
        if (valor(t[clave]) != null) out.push({ etiqueta, clave, valor: valor(t[clave]) });
    }
    const pie = (Array.isArray(impuestosPie) ? impuestosPie : []).filter((x) => valor(x?.valor) > 0);
    if (pie.length) for (const x of pie) out.push({ etiqueta: String(x.etiqueta || '').trim(), clave: 'adicional', valor: valor(x.valor) });
    else if (valor(t.adicional) > 0) out.push({ etiqueta: '', clave: 'adicional', valor: valor(t.adicional) });
    return out;
}

// Más combinaciones que estas no se prueban: con muchos productos nuevos, la
// tasa de cada uno se pregunta.
const TOPE_NUEVOS = 8;
const TOPE_COMBINACIONES = 20_000;

/**
 * Las combinaciones de tasas de los productos nuevos con las que el impuesto da
 * el total impreso. Devuelve hasta 2 (con 2 ya se sabe que no hay una sola).
 */
function tasasQueCuadran(bases, candidatas, objetivo, tol) {
    if (!bases.length || bases.length > TOPE_NUEVOS || candidatas.length ** bases.length > TOPE_COMBINACIONES) return null;
    const halladas = [];
    const elegidas = [];
    const probar = (i, suma) => {
        if (halladas.length > 1) return;
        if (i === bases.length) {
            if (Math.abs(suma - objetivo) <= tol) halladas.push([...elegidas]);
            return;
        }
        for (const t of candidatas) {
            elegidas.push(t);
            probar(i + 1, suma + Math.round(bases[i] * t / 100));
            elegidas.pop();
        }
    };
    probar(0, 0);
    return halladas;
}

/**
 * Los impuestos aprendidos, más el que viene IMPRESO en los renglones aunque el
 * modelo no lo tenga (Fase 3e).
 *
 * Caso real, factura 2390512 de Coca Cola: la de ejemplo traía la columna
 * «Adicional» vacía, así que el modelo solo conocía el IVA. Esta trajo $1.560 en
 * la Coca Cola Zero. La columna ya dice qué es y de qué producto: no hay nada que
 * adivinar ni que repartir. Si va en el costo lo dice la función de la columna.
 *
 * Con un impuesto aprendido por tasas y el monto impreso en los renglones, manda
 * lo impreso.
 */
function conImpuestoImpreso(aprendidos, lineas, columnas, impuestosPie) {
    if (!lineas.some((l) => valor(l?.adicional) > 0)) return aprendidos;
    const otros = aprendidos.filter((i) => !i.esIva);
    if (otros.some((i) => i.porRenglonImpreso) || otros.length > 1) return aprendidos;
    if (otros.length === 1) return aprendidos.map((i) => (i.esIva ? i : { ...i, porRenglonImpreso: true }));
    const col = (columnas || []).find((c) => c.campo === 'adicional');
    const pie = (Array.isArray(impuestosPie) ? impuestosPie : []).filter((x) => valor(x?.valor) > 0);
    const etiqueta = pie.length === 1 ? String(pie[0].etiqueta || '').trim() : '';
    return [...aprendidos, {
        clave: 'adicional_impreso',
        // Con el nombre que trae el resumen, si el que se sabe no lo dice («I.A.B.A. 10%»).
        nombre: (() => {
            const n = col?.nombre || 'Impuesto adicional';
            const letras = (s) => String(s).toUpperCase().replace(/[^A-Z]/g, '');
            return etiqueta && !letras(n).includes(letras(etiqueta)) ? `${n} (${etiqueta})` : n;
        })(),
        esIva: false,
        porRenglonImpreso: true,
        base: 'neto',
        recuperable: col?.enCosto === 'si' ? 'no' : col?.enCosto === 'no' ? 'si' : 'preguntar',
        etiquetaTotal: etiqueta,
    }];
}

/**
 * El costo de cada renglón de una factura que se está cargando, con lo que el
 * modelo aprendió con Luna, y el control del reparto contra el pie.
 *
 * `lineas`: los renglones del lector, ya revisados (corregirCantidades).
 * `totales`: los del lector ({ neto, iva, adicional, total… }).
 * `impuestosPie`: cada impuesto del pie por separado [{ etiqueta, valor }].
 * `aprendizaje`: el `learning` del modelo (impuestos, productos, costo).
 *
 * Devuelve { filas (calcularCostos), renglones (si el producto se conocía y
 * cuántas trae su caja), impuestos (repartido contra impreso), nuevos, dudas
 * (cambian el costo: hay que revisarlas antes de pasar a compra), avisos,
 * estado: 'ok' | 'dudas' }.
 */
export function costosConAprendizaje({ lineas = [], totales = null, impuestosPie = [], aprendizaje = null, exenta = false, columnas = null } = {}) {
    const a = aprendizaje || {};
    const ls = Array.isArray(lineas) ? lineas : [];
    const cols = columnas || columnasDe(a);
    const columnaAdicional = cols.find((c) => c.campo === 'adicional')?.encabezado || 'Adicional';
    const impuestosA = conImpuestoImpreso((a.impuestos || []).filter((i) => String(i?.clave || '').trim()), ls, cols, impuestosPie);
    const porCodigo = new Map(), porTexto = new Map();
    const todos = (a.productos || []).filter((p) => p?.descripcion);
    for (const p of todos) {
        if (p.codigo) porCodigo.set(llave(p.codigo), p);
        porTexto.set(pegado(p.descripcion), p);
    }
    const iva = impuestosA.find((i) => i.esIva);

    // Cada renglón con su regla: la del producto aprendido, o ninguna si es nuevo.
    const renglones = ls.map((l, i) => {
        const hallado = productoAprendido(l, { porCodigo, porTexto, todos });
        const p = hallado?.p || null;
        const impuestos = p ? [...(p.impuestos || [])] : [];
        // El IVA de un producto nuevo es el general, si la factura lo lleva.
        if (!p && iva && !exenta) impuestos.push({ clave: iva.clave, tasa: TASA_IVA, motivo: '' });
        return {
            renglon: i + 1,
            conocido: Boolean(p),
            como: hallado?.como || null,
            ...(hallado?.como === 'parecido' ? { aprendidoComo: p.descripcion, parecido: hallado.parecido } : {}),
            unidadMedida: p?.unidadMedida || null,
            unidadesPorCaja: valor(p?.unidadesPorCaja) >= 1 ? valor(p.unidadesPorCaja) : null,
            // Fase 3d: lo que se supo del producto en la sesión («Fanta regular:
            // 12 g de azúcar por 100 ml»), para que Luna lo reconozca en el catálogo.
            ...(p ? { sabido: [...new Set((p.impuestos || []).map((x) => String(x?.motivo || '').trim()).filter(Boolean))].join(' ').slice(0, 300) } : {}),
            impuestos,
        };
    });
    const reglas = () => reglasDe({ impuestos: impuestosA, renglones, costo: a.costo });

    // Los impuestos del pie que no son IVA, y a qué impuesto aprendido corresponde cada uno.
    const pie = totalesDelLector(totales, impuestosPie);
    const libres = pie.filter((t) => t.clave === 'adicional');
    const noIva = reglas().impuestos.filter((i) => !i.esIva);
    const impresoDe = new Map();
    for (const ri of noIva) {
        const k = libres.findIndex((t) => llave(t.etiqueta) && llave(t.etiqueta) === llave(ri.etiquetaTotal));
        if (k >= 0) { impresoDe.set(ri.clave, libres[k].valor); libres.splice(k, 1); }
    }
    const sinPar = noIva.filter((ri) => !impresoDe.has(ri.clave));
    let grupo = null;    // varios impuestos y una sola cifra en el pie: se comparan juntos
    if (sinPar.length === 1 && libres.length) {
        impresoDe.set(sinPar[0].clave, libres.reduce((s, t) => s + t.valor, 0));
        libres.length = 0;
    } else if (sinPar.length > 1 && libres.length) {
        grupo = { claves: sinPar.map((r) => r.clave), impreso: libres.reduce((s, t) => s + t.valor, 0) };
        libres.length = 0;
    }

    const nuevos = renglones.filter((r) => !r.conocido).map((r) => ({
        renglon: r.renglon, descripcion: ls[r.renglon - 1]?.descripcion || '', estado: 'sin_tasa', tasas: [],
    }));
    const avisos = [];

    // La tasa de los productos nuevos: la única que hace que el impuesto dé lo impreso.
    for (const ri of noIva) {
        if (ri.porRenglonImpreso || !nuevos.length || !impresoDe.has(ri.clave)) continue;
        const conocidas = calcularCostos(ls, reglas()).filas
            .reduce((s, f) => s + (f.impuestos.find((x) => x.clave === ri.clave)?.monto || 0), 0);
        const candidatas = [...new Set([0, ...(a.productos || [])
            .map((p) => (p.impuestos || []).find((x) => x.clave === ri.clave)?.tasa)
            .filter((t) => valor(t) != null && t > 0)])].sort((x, y) => x - y);
        const bases = nuevos.map((n) => {
            const l = ls[n.renglon - 1] || {};
            return (valor(l.neto) || 0) + (ri.base === 'neto_flete' ? Math.max(0, valor(l.flete) || 0) : 0);
        });
        const afectados = renglones.filter((r) => r.impuestos.some((x) => x.clave === ri.clave)).length + nuevos.length;
        const halladas = tasasQueCuadran(bases, candidatas, impresoDe.get(ri.clave) - conocidas, REDONDEO_REPARTO(afectados));
        if (halladas?.length !== 1) continue;
        halladas[0].forEach((tasa, j) => {
            const n = nuevos[j];
            if (tasa > 0) {
                renglones[n.renglon - 1].impuestos.push({ clave: ri.clave, tasa, motivo: 'deducida: es la única tasa con la que el impuesto da el total impreso de la factura' });
            }
            n.tasas.push({ clave: ri.clave, nombre: ri.nombre, tasa });
            n.estado = 'deducido';
        });
    }
    // Un producto nuevo no necesita tasa si el impuesto viene impreso en su
    // renglón (o si la factura no cobra ninguno): el monto ya se sabe.
    if (noIva.every((ri) => ri.porRenglonImpreso)) for (const n of nuevos) n.estado = 'impreso';
    for (const n of nuevos) {
        if (n.estado !== 'deducido') continue;
        avisos.push(`«${n.descripcion}» no estaba en la factura de ejemplo. ${n.tasas.map((t) => (t.tasa > 0
            ? `Su ${t.nombre} (${pct(t.tasa)}) se dedujo del total impreso`
            : `No paga ${t.nombre}: así da el total impreso`)).join('; ')}. Confírmalo en el papel.`);
    }

    const calculo = calcularCostos(ls, reglas());
    const dudas = [];
    const duda = (renglon, texto) => dudas.push({ renglon, texto });
    const afectadosPor = (claves) => calculo.filas.filter((f) => f.impuestos.some((x) => claves.includes(x.clave)));
    const repartidoDe = (claves) => red(afectadosPor(claves).reduce((s, f) => s + f.impuestos
        .filter((x) => claves.includes(x.clave)).reduce((t, x) => t + x.monto, 0), 0), 0);

    const impuestos = [];
    const comparar = (claves, nombre, impreso, porRenglon) => {
        const filas = afectadosPor(claves);
        const repartido = repartidoDe(claves);
        const tol = porRenglon ? Math.max(1, filas.length) : REDONDEO_REPARTO(filas.length);
        const ok = impreso != null && Math.abs(impreso - repartido) <= tol;
        const tasas = [...new Set(filas.flatMap((f) => f.impuestos.filter((x) => claves.includes(x.clave)).map((x) => x.tasa)).filter((t) => t != null))].sort((x, y) => x - y);
        impuestos.push({ claves, nombre, impreso, repartido, diferencia: impreso != null ? red(impreso - repartido, 0) : null, ok, productos: filas.length, tasas, ...(porRenglon ? { metodo: 'impreso' } : {}) });
        // Impreso en cada renglón no necesita el total del pie para saberse.
        if (impreso == null && repartido > 0 && porRenglon && claves.includes('adicional_impreso')) {
            // Una columna que se llama «Adicional» puede no ser un impuesto: si
            // el resumen no muestra ninguno, falta saber qué es.
            for (const f of filas) duda(f.renglon, `La columna «${columnaAdicional}» trae montos (${pesos(repartido)}) y el resumen de la factura no muestra ningún impuesto que los explique. Se sumaron al costo: confírmalo en el papel.`);
        } else if (impreso == null && repartido > 0 && porRenglon) {
            avisos.push(`«${nombre}» (${pesos(repartido)}) viene impreso en los renglones y la factura no muestra su total en el pie. Compáralo con el papel.`);
        } else if (impreso == null && repartido > 0) {
            for (const f of filas) duda(f.renglon, `La factura no muestra el total de «${nombre}» para comprobar el reparto (${pesos(repartido)}).`);
        } else if (impreso != null && !ok) {
            // Con todos los productos conocidos, lo más probable es un número mal
            // leído en el pie (medido el 18-dic: 12.533 donde dice 12.363).
            const conocidos = !nuevos.some((n) => !['deducido', 'impreso'].includes(n.estado));
            const texto = `«${nombre}» ${porRenglon ? 'sumado de los renglones' : 'repartido por producto'} da ${pesos(repartido)} y la factura dice ${pesos(impreso)} (diferencia ${pesos(red(impreso - repartido, 0))}). `
                + (porRenglon
                    ? 'Algún monto de la columna o el total del pie quedó mal leído: compáralo con el papel.'
                    : conocidos
                    ? 'O el total del pie quedó mal leído, o la tasa de algún producto cambió: compáralo con el papel.'
                    : 'La tasa de algún producto no es la de esta factura.');
            if (filas.length) for (const f of filas) duda(f.renglon, texto);
            else duda(null, texto);
        }
    };
    for (const ri of noIva) {
        if (grupo?.claves.includes(ri.clave)) continue;
        comparar([ri.clave], ri.nombre, impresoDe.has(ri.clave) ? impresoDe.get(ri.clave) : null, ri.porRenglonImpreso);
    }
    if (grupo) {
        const nombres = noIva.filter((r) => grupo.claves.includes(r.clave)).map((r) => r.nombre).join(' + ');
        comparar(grupo.claves, nombres, grupo.impreso, false);
    }
    // Un impuesto del pie que el modelo no conoce: el formato cambió o el
    // proveedor cobra algo nuevo. El costo de todos los productos queda en duda.
    for (const t of libres) {
        duda(null, `La factura cobra ${pesos(t.valor)} de «${t.etiqueta || 'impuesto adicional'}» que el modelo no conoce: el costo de los productos no lo incluye. Estudia esta factura con Luna en Proveedores → Modelos.`);
    }
    // Fase 3e: un cargo con columna propia (envases, logística) que no se sabe si es costo.
    for (const f of calculo.filas) {
        const l = ls[f.renglon - 1];
        for (const c of l?.cargos || []) {
            if (c.enCosto === 'depende') duda(f.renglon, `Falta confirmar si «${c.nombre}» es parte del costo.`);
        }
    }
    for (const n of nuevos) {
        const pendientes = noIva.filter((ri) => !ri.porRenglonImpreso && !n.tasas.some((t) => t.clave === ri.clave));
        if (!pendientes.length) continue;
        duda(n.renglon, `«${n.descripcion}» no estaba en la factura de ejemplo: no sé qué tasa de ${pendientes.map((r) => r.nombre).join(' y ')} paga. Su costo entró sin ese impuesto.`);
    }
    // Fase 3d (Kevin, 19-dic-2026: «sacar bien el costo según lo aprendido»): el
    // impuesto que falta saber si la empresa recupera va en el costo de compra,
    // igual que en la sesión con Luna, y se avisa cuánto baja si se recupera. Ya
    // no es una duda: el costo de compra es ese.
    for (const ri of reglas().impuestos) {
        const monto = ri.recuperable === 'preguntar' ? repartidoDe([ri.clave]) : 0;
        if (monto > 0) {
            avisos.push(`«${ri.nombre}» (${pesos(monto)}) va en el costo de compra, como en el modelo. Si tu empresa lo recupera como crédito, el costo de la factura baja a ${pesos(calculo.totales.costo)}.`);
        }
    }

    return {
        filas: calculo.filas,
        totales: calculo.totales,
        renglones: renglones.map(({ impuestos: _i, ...r }) => r),
        impuestos,
        nuevos,
        dudas,
        avisos,
        estado: dudas.length ? 'dudas' : 'ok',
    };
}

/** Las dudas de cada renglón en un texto (las generales van en todos). */
export function dudasPorRenglon(resultado) {
    const generales = (resultado?.dudas || []).filter((d) => d.renglon == null).map((d) => d.texto);
    const por = new Map();
    for (const d of resultado?.dudas || []) {
        if (d.renglon == null) continue;
        por.set(d.renglon, [...new Set([...(por.get(d.renglon) || []), d.texto])]);
    }
    return (renglon) => [...(por.get(renglon) || []), ...generales].join(' ');
}

// ── Lo aprendido, para el lector de facturas ─────────────────────────────────

/**
 * Lo que se aprendió de la factura de ejemplo, en texto, para las instrucciones
 * del lector de facturas (el campo «Lo que sabe de estas facturas» del modelo).
 * Lo que no está verificado se dice. `a`: el `learning` guardado.
 */
const EN_EL_PIE = {
    lista: 'el total lista (totales.lista)', descuentos: 'los descuentos (totales.descuentos)', fletes: 'los fletes (totales.fletes)',
    neto: 'el NETO (totales.neto)', exento: 'el monto exento', iva: 'el IVA (totales.iva)',
    adicional: 'impuesto adicional (va en impuestosPie y su suma en totales.adicional)', retencion: 'una retención',
    base: 'la BASE del impuesto adicional, no un cobro: no va en totales.adicional ni en impuestosPie',
    otro_cargo: 'otro cargo', total: 'el TOTAL a pagar (totales.total)', informativo: 'informativo: no es un monto a pagar',
};
/** Lo que se dice de un recuadro que en la factura de ejemplo iba sin monto. */
export const VACIO_EN_EL_EJEMPLO = 'iba sin monto en la factura de ejemplo; si esta lo trae impreso DENTRO de ese recuadro, cópialo, y nunca el valor del recuadro vecino';
/** Cómo se decía antes de la Fase 3e (queda en el texto de los modelos guardados). */
export const VACIO_DE_ANTES = 'va SIN monto en este tipo de factura: no le copies el valor de un recuadro vecino';

export function textoParaLeer(a) {
    const t = [];
    const c = a?.conocimiento || {};
    if (a?.pie?.length) {
        const pie = pieDe(a);
        t.push(`Pie de la factura: ${pie.map((x) => `«${x.etiqueta}» es ${EN_EL_PIE[x.clave] || x.clave}${x.vacio ? ' (iba vacío en la de ejemplo)' : ''}`).join('; ')}.`
            + (pie.some((x) => x.vacio) ? ' Un recuadro que iba vacío puede traer monto en esta: cópialo solo si está impreso DENTRO de ese recuadro; nunca el valor del recuadro vecino.' : ''));
    }
    // Las columnas que en la factura de ejemplo iban vacías: pueden traer un
    // monto en otros productos.
    for (const x of columnasDe(a)) {
        if (!x.vacia || ['informativo', 'desconocida'].includes(x.campo)) continue;
        t.push(`La columna «${x.encabezado}»${x.nombre ? ` (${x.nombre})` : ''} iba vacía en la factura de ejemplo, pero puede traer un monto en otros productos: míralo en cada renglón.${x.explicacion ? ` ${x.explicacion}` : ''}`);
    }
    for (const x of c.formato || []) t.push(x);
    for (const x of c.comercial || []) t.push(x);
    for (const x of c.tributario || []) {
        t.push(`${x.regla}${x.verificado ? '' : ' (sin verificar)'}${x.fuente ? ` [${x.fuente}]` : ''}`);
    }
    for (const x of c.empresa || []) t.push(`De la empresa: ${x}`);
    for (const i of a?.impuestos || []) {
        if (i?.esIva) continue;
        const porTasa = new Map();
        for (const p of a?.productos || []) {
            const x = (p.impuestos || []).find((y) => y.clave === i.clave);
            if (x) porTasa.set(x.tasa, [...(porTasa.get(x.tasa) || []), p.descripcion]);
        }
        if (!porTasa.size) continue;
        const recup = i.recuperable === 'no' ? ' Es costo.' : (i.recuperable === 'si' ? ' Se recupera como crédito.' : '');
        t.push(`${i.nombre}${i.ley ? ` (${i.ley})` : ''}: ${[...porTasa].map(([tasa, ds]) => `${tasa} % a ${ds.join(', ')}`).join('; ')}.${recup}`);
    }
    return t.join('\n');
}
