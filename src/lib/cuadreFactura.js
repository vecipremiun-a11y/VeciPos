// La cuenta de cada renglón y el cuadre de la factura (Facturas Fase 2b).
//
// Kevin, 17-dic-2026: la factura de Coca Cola trae el flete en una columna
// aparte de cada renglón, y el costo real del pack es Neto Total + Flete Total
// (2.777 + 1.257 = 4.034; ÷ 6 = $672 por botella). El lector lo cargaba a
// 2.777, un 31 % menos: copiaba la factura en casilleros que no tenían lugar
// para el flete, y una regla decía que los fletes no se cargan.
//
// Desde acá la IA copia cada columna TAL COMO ESTÁ IMPRESA y la cuenta la hace
// este código, que no se equivoca sumando. Con los totales del pie se revisa
// que la lectura cuadre: si un renglón quedó mal leído o afuera, la suma no da
// y se dice cuál.
//
// Es puro (sin base ni red): lo usan el servidor al cargar la factura y la
// pantalla del modelo para mostrar la cuenta mientras se edita.

/** Las columnas del renglón que pueden formar el costo. El neto siempre va. */
export const PARTES_COSTO = ['neto', 'flete', 'adicional'];
/** Cómo viene escrita la cantidad: un número, o cajas/sueltas («1/0», «2/3»). */
export const FORMATOS_CANTIDAD = ['numero', 'cajas_sueltas'];
export const TASA_IVA = 19;

const valor = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const x = Number(v);
    return Number.isFinite(x) ? x : null;
};
const redondear = (v, d = 2) => Math.round(v * 10 ** d) / 10 ** d;
/** Los cargos con columna propia de un renglón (Fase 3e), en pesos. */
const cargosDe = (l) => (l?.cargos || []).reduce((s, c) => s + (valor(c?.monto) || 0), 0);

/** Las partes del costo, limpias y en orden fijo. Si hay alguna, el neto va siempre. */
export function partesValidas(partes) {
    const lista = new Set(Array.isArray(partes) ? partes.filter((p) => PARTES_COSTO.includes(p)) : []);
    if (lista.size) lista.add('neto');
    return PARTES_COSTO.filter((p) => lista.has(p));
}

/** Lo que cuesta el renglón entero, sin IVA, según las partes del modelo. null si no se puede saber. */
export function costoDelRenglon(l, partes) {
    const lista = partesValidas(partes);
    const neto = valor(l?.neto);
    if (!lista.length || !(neto > 0)) return null;
    let total = neto;
    if (lista.includes('flete')) total += Math.max(0, valor(l?.flete) || 0);
    if (lista.includes('adicional')) total += Math.max(0, valor(l?.adicional) || 0);
    return redondear(total);
}

/**
 * La cantidad, revisada con el precio impreso: precio × cantidad − descuento
 * tiene que dar el neto del renglón. Si no da por más de un 2 %, la cantidad
 * correcta es la que sí lo da.
 *
 * Medido el 17-dic-2026 con la factura de Coca Cola: la IA leyó «2/0» donde
 * decía «1/0» en el Benedictino 2500 (precio 4.097, −5 %, neto 3.892). Con
 * esta cuenta sale 1 exacto. Es el mismo control que ya se hacía con el total
 * del renglón (precio por kilo vs. por unidad), ahora con los números
 * impresos. No toca renglones con sueltas («1/3»): ahí el precio es por caja.
 *
 * Devuelve copias de los renglones (con `costo` = neto ÷ cantidad en los
 * corregidos, para que no se vuelva a «corregir» con el costo viejo) y la
 * lista de lo que cambió.
 */
export function corregirCantidades(lineas) {
    const corregidas = [];
    const salida = (lineas || []).map((l) => {
        const precio = valor(l?.precioLista), neto = valor(l?.neto), cant = valor(l?.cantidad);
        if (!(precio > 0) || !(neto > 0) || !(cant > 0) || valor(l?.sueltas) > 0) return l;
        const segunPrecio = neto / (precio * (1 - (valor(l?.descuentoPct) || 0) / 100));
        if (!Number.isFinite(segunPrecio) || segunPrecio <= 0) return l;
        if (Math.abs(segunPrecio - cant) <= segunPrecio * 0.02) return l;
        const usada = redondear(segunPrecio, 3);
        corregidas.push({ descripcion: l.descripcion, leida: cant, usada, totalImpreso: neto });
        return { ...l, cantidad: usada, costo: redondear(neto / usada, 4), totalLinea: neto };
    });
    return { lineas: salida, corregidas };
}

/**
 * Cuántas unidades trae el pack según lo impreso: «X06» = 6, «X12» = 12,
 * «6 UN» = 6. null si no lo dice.
 *
 * Solo la forma explícita: «Fanta 1.5L» no es un pack de 2, y «12x5u» (caja
 * de 12 paquetes de 5) la resuelve el detector de cajas, que ve los dos números.
 */
export function unidadesDelEmpaque(texto) {
    const t = String(texto || '');
    const m = t.match(/(?:^|[^A-Z0-9])X\s?0*(\d{1,3})(?![\d.,])/i)
        || t.match(/(?:^|[^A-Z0-9.,])0*(\d{1,3})\s?(?:UN|UND|UNID|UNIDADES)\b/i);
    const u = m ? Number(m[1]) : 0;
    return u >= 2 && u <= 200 ? u : null;
}

/**
 * Cada renglón con su costo según el modelo, como lo haría un contador: cajas,
 * lo que cuesta el renglón, cuántas trae la caja y el costo por unidad.
 *
 * Sin partes de costo, el renglón cuesta lo que leyó la IA (`costo` ×
 * cantidad), que es como se cargaba antes.
 */
export function calcularRenglones(lineas, { partes = [], formato = 'numero' } = {}) {
    return (lineas || []).map((l, i) => {
        const cajas = valor(l?.cantidad) || 0;
        const sueltas = formato === 'cajas_sueltas' ? Math.max(0, valor(l?.sueltas) || 0) : 0;
        const porModelo = costoDelRenglon(l, partes);
        const leido = valor(l?.costo) > 0 && cajas > 0 ? valor(l.costo) * cajas : (valor(l?.totalLinea) || null);
        const total = porModelo ?? leido;
        const porCaja = unidadesDelEmpaque(l?.empaque) || unidadesDelEmpaque(l?.descripcion);
        let unidades = null;
        if (porCaja) unidades = cajas * porCaja + sueltas;
        else if (!cajas && sueltas) unidades = sueltas;
        return {
            renglon: i + 1,
            codigo: l?.codigo || null,
            descripcion: l?.descripcion || '',
            cajas,
            sueltas,
            total: total != null ? redondear(total) : null,
            porModelo: porModelo != null,
            costoCaja: total != null && cajas > 0 && !sueltas ? redondear(total / cajas) : null,
            porCaja,
            unidades: unidades || null,
            costoUnidad: total != null && unidades ? redondear(total / unidades) : null,
        };
    });
}

/**
 * ¿La lectura cuadra con la factura?
 *
 * Por renglón: el neto tiene que ser precio × cantidad − descuento, y el IVA el
 * 19 % de lo afecto. Con los totales del pie: lista, descuentos, fletes, neto,
 * IVA y total. Y lo más importante: que el COSTO que se va a cargar sume el
 * neto de la factura. Si la factura trae flete por renglón y el costo no lo
 * incluye, se dice con todas las letras (`fleteSinSumar`).
 *
 * Tolerancia: 2 pesos, o 1 por renglón en las sumas (cada renglón redondea al
 * peso: en la de Coca Cola los IVA de los renglones suman 8.266 y el pie dice
 * 8.268).
 *
 * `otros`: lo que el resumen cobra aparte (depósito de envases, recargos), para
 * que el total a pagar también cuadre.
 *
 * `estado`: 'ok' | 'diferencias' | 'sin_datos' (no trajo con qué comparar).
 */
export function cuadrarFactura({ lineas = [], totales = null, exenta = false, partes = [], tasa = TASA_IVA, otros = 0 } = {}) {
    const ls = Array.isArray(lineas) ? lineas : [];
    const t = totales || {};
    const lista = partesValidas(partes);
    const renglones = [];

    ls.forEach((l, i) => {
        const neto = valor(l?.neto);
        const precio = valor(l?.precioLista);
        const desc = valor(l?.descuentoPct) || 0;
        const cant = valor(l?.cantidad);
        const sueltas = valor(l?.sueltas) || 0;
        const base = { renglon: i + 1, descripcion: l?.descripcion || '' };
        if (lista.length && !(neto > 0)) {
            renglones.push({ ...base, tipo: 'sin_neto' });
            return;
        }
        if (neto > 0 && precio > 0 && cant > 0 && !sueltas) {
            const esperado = precio * cant * (1 - desc / 100);
            if (Math.abs(esperado - neto) > Math.max(2, neto * 0.005)) {
                renglones.push({ ...base, tipo: 'neto', esperado: redondear(esperado, 0), impreso: neto, precio, cantidad: cant, descuento: desc });
            }
        }
        const iva = valor(l?.ivaMonto);
        if (!exenta && iva != null && neto > 0) {
            const flete = Math.max(0, valor(l?.flete) || 0);
            const conFlete = (tasa / 100) * (neto + flete);
            const soloNeto = (tasa / 100) * neto;
            const conCargos = conFlete + (tasa / 100) * cargosDe(l);
            if (Math.abs(iva - conFlete) > 2 && Math.abs(iva - soloNeto) > 2 && Math.abs(iva - conCargos) > 2) {
                renglones.push({ ...base, tipo: 'iva', esperado: redondear(flete ? conFlete : soloNeto, 0), impreso: iva });
            }
        }
    });

    const tol = Math.max(2, ls.length);
    const suma = (campo) => ls.reduce((s, l) => s + (valor(l?.[campo]) || 0), 0);
    const alguno = (campo) => ls.some((l) => valor(l?.[campo]) != null);
    const controles = [];
    const agregar = (clave, factura, leido, tolerancia = tol) => {
        if (factura == null || leido == null) return;
        controles.push({
            clave, factura: redondear(factura, 0), leido: redondear(leido, 0),
            diferencia: redondear(factura - leido, 0), ok: Math.abs(factura - leido) <= tolerancia,
        });
    };

    const tLista = valor(t.lista), tDesc = valor(t.descuentos), tFletes = valor(t.fletes);
    const tNeto = valor(t.neto), tIva = valor(t.iva), tAdic = valor(t.adicional), tTotal = valor(t.total);
    const sumaNeto = suma('neto');
    const sumaFlete = suma('flete');

    if (alguno('precioLista') && !ls.some((l) => valor(l?.sueltas) > 0)) {
        agregar('lista', tLista, ls.reduce((s, l) => s + (valor(l?.precioLista) || 0) * (valor(l?.cantidad) || 0), 0));
    }
    if (alguno('neto') && tLista != null && tDesc != null) agregar('productos', tLista - Math.abs(tDesc), sumaNeto);
    if (alguno('flete')) agregar('fletes', tFletes, sumaFlete);
    if (alguno('neto') && tNeto != null) {
        // El NETO del pie puede ser solo productos o productos + fletes: se
        // compara con el que corresponda.
        const conFlete = sumaNeto + sumaFlete;
        const usaFlete = sumaFlete > 0 && Math.abs(tNeto - conFlete) <= Math.abs(tNeto - sumaNeto);
        // Fase 3e: o también con los cargos que traen su propia columna.
        const cargos = ls.reduce((s, l) => s + cargosDe(l), 0);
        const elegido = usaFlete ? conFlete : sumaNeto;
        const usaCargos = cargos > 0 && Math.abs(tNeto - (conFlete + cargos)) < Math.abs(tNeto - elegido);
        agregar(usaCargos ? 'neto_con_cargos' : usaFlete ? 'neto_con_fletes' : 'neto', tNeto, usaCargos ? conFlete + cargos : elegido);
    }
    if (!exenta && alguno('ivaMonto')) agregar('iva', tIva, suma('ivaMonto'), tol + 1);
    if (tNeto != null && tTotal != null) agregar('total', tTotal, tNeto + (tIva || 0) + (tAdic || 0) + (Number(otros) || 0), 2);

    // Lo que se va a cargar como costo, contra el neto del pie.
    let costoCargado = null;
    if (tNeto != null && ls.length) {
        costoCargado = ls.reduce((s, l) => {
            const porModelo = costoDelRenglon(l, lista);
            if (porModelo != null) return s + porModelo;
            const c = valor(l?.costo), q = valor(l?.cantidad);
            return s + (c > 0 && q > 0 ? c * q : (valor(l?.totalLinea) || 0));
        }, 0);
        agregar('costo', tNeto, costoCargado);
    }
    const ctrlCosto = controles.find((c) => c.clave === 'costo');
    const fleteSinSumar = Boolean(ctrlCosto && !ctrlCosto.ok && sumaFlete > 0 && !lista.includes('flete')
        && Math.abs(tNeto - (costoCargado + sumaFlete)) <= tol);

    const estado = !controles.length && !renglones.length
        ? 'sin_datos'
        : (controles.every((c) => c.ok) && !renglones.length ? 'ok' : 'diferencias');
    return { estado, controles, renglones, fleteSinSumar, fletes: redondear(sumaFlete, 0) };
}

/** Qué dice cada control, para mostrarlo. */
export const NOMBRE_CONTROL = {
    lista: 'Total lista',
    productos: 'Productos con descuento',
    fletes: 'Fletes',
    neto: 'Neto',
    neto_con_fletes: 'Neto (productos + fletes)',
    neto_con_cargos: 'Neto (productos + fletes + otros cargos)',
    iva: 'IVA',
    total: 'Total de la factura',
    costo: 'Costo que se carga (sin IVA)',
    // Fase 3e: el impuesto adicional, entre los productos y el resumen (columnasFactura.js).
    adicional: 'Impuesto adicional',
    base_adicional: 'Base del impuesto adicional',
    tasa_adicional: 'Impuesto adicional = base × tasa',
};
