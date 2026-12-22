// La factura columna por columna (Facturas Fase 3e).
//
// Kevin, 21-dic-2026, con la factura 2390512 de Coca Cola: «aprender una
// factura no es solo lograr sumar lo que justo trae la de ejemplo; tiene que
// saber cada columna». La factura de ejemplo traía la columna «Adicional» vacía,
// así que el modelo guardó que esa factura «no cobra impuesto adicional». La
// siguiente trajo Coca Cola Zero con $1.560 en esa columna: el lector lo copió
// bien, pero el costo lo dejó afuera y el pedido no dio con el total.
//
// Desde acá, de cada tipo de factura se sabe TODAS sus columnas (y los recuadros
// del pie), aunque vengan vacías: qué dato trae cada una y si se suma al costo.
// Y al cargar una factura se reconstruye tal cual: cada número en su columna,
// con los encabezados de ese proveedor.
//
// La función de cada columna la dice Luna al estudiar la factura (`campo`,
// `enCosto`). Los modelos de antes no la tienen: se deduce del encabezado, así
// que funcionan sin volver a enseñarlos.
//
// Es puro (sin base ni red): lo usan el servidor y la pantalla.

/** Qué dato puede traer una columna de la tabla de productos. */
export const CAMPOS_COLUMNA = [
    'codigo', 'descripcion', 'cantidad', 'unidad', 'precio', 'descuento_pct', 'descuento_monto', 'neto', 'flete', 'iva',
    'adicional', 'cargo', 'total_con_impuestos', 'informativo', 'desconocida',
];
/** ¿Lo que trae la columna es parte del costo? «depende»: de si la empresa lo recupera. */
export const EN_COSTO = ['si', 'no', 'depende'];

/** Cuánto se sabe de una columna. */
export const ESTADOS_COLUMNA = ['detectada', 'interpretada', 'investigada', 'verificada', 'pendiente'];

const EN_COSTO_POR_CAMPO = { neto: 'si', flete: 'si', adicional: 'depende', cargo: 'depende' };
const enCostoDe = (campo) => EN_COSTO_POR_CAMPO[campo] || 'no';
/** Solo de estas tiene sentido decidir si van en el costo: el precio o la cantidad ya están en el neto. */
const SE_DECIDE = new Set(['flete', 'iva', 'adicional', 'cargo', 'desconocida']);

/** En qué campo del renglón va cada columna con número. */
const CAMPO_DEL_RENGLON = {
    precio: 'precioLista', descuento_pct: 'descuentoPct', neto: 'neto', flete: 'flete', iva: 'ivaMonto', adicional: 'adicional',
};

/**
 * Lo que se sabe de cada tipo de columna: qué clase de dato es, su naturaleza,
 * qué cuenta se hace con ella y si una factura de ese proveedor siempre la trae
 * con valor. Con esto se arma la «Estructura de la factura».
 */
const FICHA = {
    codigo: { tipo: 'Texto', naturaleza: 'Dato', operacion: 'Reconoce el producto', obligatoria: true },
    descripcion: { tipo: 'Texto', naturaleza: 'Dato', operacion: 'Reconoce el producto y cuántas unidades trae la caja', obligatoria: true },
    cantidad: { tipo: 'Número', naturaleza: 'Dato', operacion: 'Cantidad × precio = valor del renglón', obligatoria: true },
    unidad: { tipo: 'Texto', naturaleza: 'Dato', operacion: 'Dice en qué se mide la cantidad' },
    precio: { tipo: 'Dinero', naturaleza: 'Precio', operacion: 'Precio × cantidad − descuento = neto', obligatoria: true },
    descuento_pct: { tipo: 'Porcentaje', naturaleza: 'Descuento', operacion: 'Se resta de precio × cantidad' },
    descuento_monto: { tipo: 'Dinero', naturaleza: 'Descuento', operacion: 'Se resta de precio × cantidad' },
    neto: { tipo: 'Dinero', naturaleza: 'Precio', operacion: 'Es el valor del renglón, base del costo', obligatoria: true },
    flete: { tipo: 'Dinero', naturaleza: 'Cargo', operacion: 'Se suma al neto del renglón' },
    iva: { tipo: 'Dinero', naturaleza: 'Impuesto', operacion: '19 % sobre lo afecto; va aparte del costo' },
    adicional: { tipo: 'Dinero', naturaleza: 'Impuesto', operacion: 'Impuesto del producto de ese renglón; su total está en el pie' },
    cargo: { tipo: 'Dinero', naturaleza: 'Cargo', operacion: 'Cobro aparte del precio del producto' },
    total_con_impuestos: { tipo: 'Dinero', naturaleza: 'Precio', operacion: 'Neto más sus impuestos: no se vuelve a sumar' },
    informativo: { tipo: 'Dato', naturaleza: 'Informativo', operacion: 'No entra en las cuentas' },
    desconocida: { tipo: 'Por saber', naturaleza: 'Por saber', operacion: 'Falta saber qué función cumple' },
};

/** Para comparar encabezados: sin tildes ni signos, en mayúsculas («I.V.A.» = «I V A»). El % queda. */
const plano = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase()
    .replace(/[^A-Z0-9%]+/g, ' ').trim();
const linea = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const valor = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const x = Number(v);
    return Number.isFinite(x) ? x : null;
};

// ── Qué es cada columna, por su encabezado ───────────────────────────────────

// En orden: la primera que calza manda. «CIF TOTAL» es informativa antes que un
// total; «PRECIO UNITARIO» es precio antes que una cantidad de unidades.
const REGLAS_COLUMNA = [
    [/\bCIF\b|\bDOC(UMENTO)? (DE )?INGRESO|ADUAN|PARTIDA|\bLOTE\b|VENCIM|\bCOD(IGO)?( DE)? (IMP|ADIC|ILA)/, 'informativo'],
    [/\bCODIGO\b|\bCOD\b|\bSKU\b|\bEAN\b|\bBARRAS?\b|^ITEM$|^ART(ICULO)?$/, 'codigo'],
    [/\bPRECIO|\bP (UNIT|LISTA|U)\b|(VALOR|COSTO) UNIT/, 'precio'],
    [/DESCRIP|DETALLE|PRODUCTO|MERCADERIA|MERCANCIA|\bGLOSA\b|\bNOMBRE\b/, 'descripcion'],
    [/(DESCUENTO|\bDESC\b|\bDCTO\b|\bDSCTO\b|\bDTO\b|BONIF).*(%|PORC)|(%|PORC).*(DESC|DCTO|DSCTO|DTO|BONIF)/, 'descuento_pct'],
    [/DESCUENTO|\bDCTO\b|\bDSCTO\b|\bDTO\b|BONIF/, 'descuento_monto'],
    [/UNIDAD(ES)? DE MEDIDA|UNID? MED|\bU M\b|\bUM\b|\bMEDIDA\b|^UNIDAD$/, 'unidad'],
    [/FLETE|TRANSPORTE|DESPACHO/, 'flete'],
    [/TOTAL (C|CON) (IVA|I V A|IMP)|\b(IVA|I V A) INCL|\bBRUTO\b/, 'total_con_impuestos'],
    [/^(MONTO |VALOR )?(IVA|I V A)( \d+)?( ?%)?$|IMPUESTO AL VALOR/, 'iva'],
    [/^%|\bPORC|\bTASA\b|\bAFECT[OA]\b/, 'informativo'],
    [/ADICIONAL|\bADIC\b|\bILA\b|\bI L A\b|\bIABA\b|\bI A B A\b|IMPUESTO|\bIMPTOS?\b|\bIMP\b|ESPECIFICO/, 'adicional'],
    [/ENVASE|DEPOSITO|GARANTIA|\bRECARGO|\bCARGO|\bSEGURO\b|LOGISTIC/, 'cargo'],
    [/\bCANT|\bCAJAS?\b|\bBULTOS?\b|\bKILOS?\b|\bKGS?\b|\bCJS?\b|\bUNI(D|DS|DADES)?\b|DISPLAY|\bPACKS?\b|\bPESO\b|\bLITROS?\b/, 'cantidad'],
    [/NETO|TOTAL|\bVALOR\b|\bIMPORTE\b|\bMONTO\b|\bVENTA\b/, 'neto'],
];

const porReglas = (texto, reglas) => (texto ? (reglas.find(([re]) => re.test(texto)) || [])[1] || null : null);

/**
 * Qué trae una columna según su encabezado y, si no alcanza, según lo que se
 * anotó de ella («impuesto adicional del renglón»). «desconocida» si no se sabe.
 */
export function campoDeColumna(encabezado, contiene = '') {
    return porReglas(plano(encabezado), REGLAS_COLUMNA) || porReglas(plano(contiene), REGLAS_COLUMNA) || 'desconocida';
}

/**
 * Las columnas con su función, listas para usar. Lo que dijo Luna se respeta;
 * lo que falta se deduce. Solo una columna es el neto del renglón: si se
 * dedujeron varias («VALOR» y «TOTAL»), la de más a la derecha.
 */
export function normalizarColumnas(columnas) {
    const out = (Array.isArray(columnas) ? columnas : []).slice(0, 24).map((c) => {
        // «Descripción» es la descripción aunque Luna diga que es «informativa»
        // porque no se suma al costo (pasó el 21-dic, en la prueba de abarrotes).
        const delNombre = porReglas(plano(c?.encabezado), REGLAS_COLUMNA);
        const obvio = ['informativo', 'desconocida'].includes(c?.campo) && ['codigo', 'descripcion', 'cantidad', 'unidad', 'precio'].includes(delNombre);
        const dicho = obvio ? delNombre : (CAMPOS_COLUMNA.includes(c?.campo) && c.campo !== 'desconocida' ? c.campo : null);
        const campo = dicho || campoDeColumna(c?.encabezado, c?.contiene);
        return {
            encabezado: linea(c?.encabezado, 60),
            contiene: linea(c?.contiene, 160),
            campo,
            enCosto: dicho && SE_DECIDE.has(campo) && EN_COSTO.includes(c?.enCosto) ? c.enCosto : enCostoDe(campo),
            ...(linea(c?.nombre, 120) ? { nombre: linea(c.nombre, 120) } : {}),
            ...(linea(c?.explicacion, 300) ? { explicacion: linea(c.explicacion, 300) } : {}),
            ...(c?.vacia ? { vacia: true } : {}),
            ...(c?.opcional ? { opcional: true } : {}),
            ...(c?.nueva ? { nueva: true } : {}),
            ...(linea(c?.fuente, 400) ? { fuente: linea(c.fuente, 400) } : {}),
            ...(c?.evidencia?.factura ? { evidencia: { factura: linea(c.evidencia.factura, 40), fecha: linea(c.evidencia.fecha, 30) } } : {}),
            estado: ESTADOS_COLUMNA.includes(c?.estado) ? c.estado : (campo === 'desconocida' ? 'detectada' : 'interpretada'),
            ...(dicho ? {} : { deducida: true }),
        };
    }).filter((c) => c.encabezado);
    const netos = out.filter((c) => c.campo === 'neto');
    if (netos.length > 1) {
        const queda = netos.filter((c) => !c.deducida).pop() || netos[netos.length - 1];
        for (const c of netos) if (c !== queda) Object.assign(c, { campo: 'informativo', enCosto: 'no' });
    }
    return out;
}

/** Las columnas de un modelo guardado: las de su aprendizaje o, si no tiene, las del texto («Código: código del producto»). */
export function columnasDe(aprendizaje, texto = '') {
    const suyas = aprendizaje?.columnas || [];
    if (suyas.length) {
        // Los modelos de antes no decían cuáles iban vacías, pero sí anotaban el
        // concepto sin monto («Adicional: el recuadro está vacío»).
        const sinMonto = suyas.some((c) => c?.campo) ? [] : (aprendizaje.conceptos || [])
            .filter((x) => valor(x?.valor) == null && ['impuesto', 'cargo', 'descuento'].includes(x?.naturaleza)).map((x) => plano(x.nombre));
        return normalizarColumnas(suyas.map((c) => (sinMonto.includes(plano(c?.encabezado)) ? { ...c, vacia: true } : c)));
    }
    return normalizarColumnas(String(texto || '').split(/\r?\n/).map((l) => {
        const i = l.indexOf(':');
        return i > 0 ? { encabezado: l.slice(0, i), contiene: l.slice(i + 1) } : { encabezado: l, contiene: '' };
    }));
}

/**
 * Al volver a enseñar un modelo: las columnas de la factura nueva y, en su
 * lugar, las que ya se conocían y esta no trae. Una columna opcional no se
 * pierde porque una factura no la traiga.
 */
export function conservarColumnas(nuevas, anteriores) {
    const lista = nuevas.map((c) => ({ ...c }));
    let ultima = -1;
    for (const c of anteriores || []) {
        const k = lista.findIndex((x) => plano(x.encabezado) === plano(c.encabezado) || casiIgual(plano(x.encabezado), plano(c.encabezado)));
        if (k >= 0) { ultima = k; continue; }
        lista.splice(ultima + 1, 0, { ...c, opcional: true });
        ultima++;
    }
    return lista;
}

/**
 * Las columnas de ESTA factura: los encabezados que leyó el lector, cada uno
 * con la función que se aprendió de él. Sin encabezados leídos, las aprendidas.
 */
export function columnasDeLaFactura(leidas, aprendidas = [], estudiadas = []) {
    const encabezados = (Array.isArray(leidas) ? leidas : []).map((e) => linea(e, 60));
    if (!encabezados.some(Boolean)) return aprendidas;
    const libres = [...aprendidas];
    const tomar = (cual) => { const i = libres.findIndex(cual); return i < 0 ? null : libres.splice(i, 1)[0]; };
    // Primero los que se llaman igual; después los que se leyeron con una letra
    // de diferencia («Precio Unitano»); y con la misma cantidad de columnas, por
    // su lugar. Lo que no calza con ninguna es una columna nueva.
    const pares = encabezados.map((e) => tomar((c) => plano(c.encabezado) === plano(e)));
    encabezados.forEach((e, i) => { if (!pares[i] && e) pares[i] = tomar((c) => casiIgual(plano(c.encabezado), plano(e))); });
    if (encabezados.length === aprendidas.length) encabezados.forEach((e, i) => { if (!pares[i] && libres.includes(aprendidas[i])) pares[i] = tomar((c) => c === aprendidas[i]); });
    return normalizarColumnas(encabezados.map((e, i) => {
        if (pares[i]) return { ...pares[i], encabezado: pares[i].encabezado || e };
        // Lo que Luna averiguó de una columna que no estaba en el modelo.
        const est = (estudiadas || []).find((c) => plano(c?.encabezado) === plano(e));
        return { ...(est || {}), encabezado: e || `Columna ${i + 1}`, ...(aprendidas.length ? { nueva: true, opcional: true } : {}) };
    }));
}

/** ¿Es el mismo encabezado con una o dos letras mal leídas? */
function casiIgual(a, b) {
    if (a.length < 5 || b.length < 5) return false;
    let antes = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
        const fila = [i];
        for (let j = 1; j <= b.length; j++) fila[j] = Math.min(antes[j] + 1, fila[j - 1] + 1, antes[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        antes = fila;
    }
    return antes[b.length] / Math.max(a.length, b.length) <= 0.2;
}

/** Todo lo que se sabe de una columna, para la «Estructura de la factura». */
export function fichaDeColumna(c) {
    const f = FICHA[c?.campo] || FICHA.desconocida;
    return {
        ...f,
        nivel: 'Por producto',
        puedeVacia: !f.obligatoria,
        efecto: efectoDe(c),
        // Solo de un impuesto o un cargo tiene sentido preguntar si es costo.
        editable: SE_DECIDE.has(c?.campo),
    };
}

/** Qué hace la columna con el costo, para mostrarlo: { tono, texto }. */
export function efectoDe(c) {
    const e = (tono, texto) => ({ tono, texto });
    switch (c?.campo) {
        case 'codigo': case 'descripcion': return e('dato', 'Identifica el producto');
        case 'cantidad': return e('dato', 'Cuenta lo comprado');
        case 'unidad': return e('dato', 'Dice en qué se mide');
        case 'precio': return e('dato', 'Ya está dentro del neto');
        case 'descuento_pct': case 'descuento_monto': return e('dato', 'Ya está descontado en el neto');
        case 'neto': return e('base', 'Base del costo');
        case 'iva': return c.enCosto === 'si' ? e('suma', 'Se suma al costo') : e('credito', 'No se suma: se recupera como crédito');
        case 'flete': return c.enCosto === 'no' ? e('dato', 'No se suma al costo') : e('suma', 'Se suma al costo');
        case 'adicional': return c.enCosto === 'no' ? e('credito', 'No se suma: se recupera como crédito') : e('suma', 'Se suma al costo');
        case 'cargo': return c.enCosto === 'si' ? e('suma', 'Se suma al costo') : c.enCosto === 'no' ? e('dato', 'No se suma al costo') : e('duda', 'Por confirmar si es costo');
        case 'total_con_impuestos': return e('dato', 'No se suma: ya incluye los impuestos');
        case 'informativo': return e('dato', 'Informativa: no se suma');
        default: return e('duda', 'Sin identificar');
    }
}

// ── Los números tal como están impresos ──────────────────────────────────────

/**
 * Un número impreso a la chilena: «1.560» = 1560, «5.507,62» = 5507.62, «16,16»
 * = 16.16. En los porcentajes el punto es decimal («26.64»). null si no es un número.
 */
export function numeroImpreso(texto, { pct = false } = {}) {
    let t = String(texto ?? '').replace(/[$%\s]/g, '').replace(/[−–]/g, '-');
    const negativo = /^\(.+\)$/.test(t) || /^-|-$/.test(t);
    t = t.replace(/[()-]/g, '');
    if (!/^[\d.,]*\d[\d.,]*$/.test(t)) return null;
    const coma = t.lastIndexOf(','), punto = t.lastIndexOf('.');
    let n;
    if (coma >= 0 && punto > coma) n = Number(t.replace(/,/g, ''));                                    // 5,507.62
    else if (coma >= 0) n = Number(`${t.slice(0, coma).replace(/[.,]/g, '')}.${t.slice(coma + 1)}`);   // 5.507,62
    else if (!pct && /^\d{1,3}(\.\d{3})+$/.test(t)) n = Number(t.replace(/\./g, ''));                  // 1.560
    else n = Number(t);
    if (!Number.isFinite(n)) return null;
    return negativo ? -n : n;
}

/** «3/0» = 3 cajas y 0 sueltas; «20,290» = 20.29. null si no es una cantidad. */
export function cantidadImpresa(texto) {
    const m = String(texto ?? '').trim().match(/^(\d+)\s*\/\s*(\d+)$/);
    if (m) return { cantidad: Number(m[1]), sueltas: Number(m[2]) };
    const n = numeroImpreso(texto);
    return n == null ? null : { cantidad: n, sueltas: null };
}

const NUMERO = new Intl.NumberFormat('es-CL', { maximumFractionDigits: 2 });

/** El renglón en celdas, una por columna: las leídas tal cual o, si faltan, con sus números. */
export function celdasDe(l, columnas) {
    if (Array.isArray(l?.celdas) && l.celdas.length === columnas.length) return l.celdas.map((c) => linea(c, 80));
    const otros = new Map((l?.otros || []).map((o) => [plano(o?.columna), linea(o?.texto, 80) || (valor(o?.valor) != null ? NUMERO.format(o.valor) : '')]));
    const usados = new Set();
    return columnas.map((c) => {
        if (otros.has(plano(c.encabezado))) return otros.get(plano(c.encabezado));
        if (usados.has(c.campo)) return '';
        usados.add(c.campo);
        if (c.campo === 'codigo') return l?.codigo ? String(l.codigo) : '';
        if (c.campo === 'descripcion') return linea(l?.descripcion, 80);
        if (c.campo === 'unidad') return linea(l?.unidadMedida, 20);
        if (c.campo === 'cantidad') {
            if (valor(l?.cantidad) == null) return '';
            return valor(l?.sueltas) != null ? `${l.cantidad}/${l.sueltas}` : NUMERO.format(l.cantidad);
        }
        const v = valor(l?.[CAMPO_DEL_RENGLON[c.campo]]);
        return v == null ? '' : NUMERO.format(v);
    });
}

/**
 * Lo que dicen las celdas, puesto en los campos con que se hacen las cuentas.
 *
 * El lector devuelve cada renglón dos veces: tal cual (celdas) y ordenado en
 * campos (neto, flete, adicional…). Si un número está en su celda y su campo
 * quedó vacío, se usa el de la celda: una columna que casi siempre va vacía es
 * justo la que se pasa por alto. Los cargos que no tienen campo propio (envases,
 * logística) van en `cargos`, con lo que se sabe de su columna.
 *
 * Devuelve { lineas, completadas: [{ renglon, encabezado, valor }], sinIdentificar:
 * [encabezados con montos que no se sabe qué son] }.
 */
export function usarCeldas(lineas, columnas) {
    const completadas = [], sinIdentificar = new Set();
    const salida = (lineas || []).map((l, i) => {
        if (!Array.isArray(l?.celdas) || l.celdas.length !== columnas.length) {
            // Sin celdas (un número corregido a mano): los cargos que ya tenía, con
            // lo que se sabe ahora de su columna.
            if (!l?.cargos?.length) return l;
            const de = new Map(columnas.map((c) => [plano(c.encabezado), c]));
            const siguen = l.cargos.filter((x) => (de.get(plano(x.columna))?.campo ?? 'cargo') === 'cargo')
                .map((x) => { const c = de.get(plano(x.columna)); return c ? { ...x, nombre: c.nombre || c.encabezado, enCosto: c.enCosto } : x; });
            const { cargos: _c, ...sin } = l;
            return siguen.length ? { ...sin, cargos: siguen } : sin;
        }
        const nuevo = { ...l };
        delete nuevo.cargos;
        const sumas = {}, cargos = [];
        columnas.forEach((c, k) => {
            const celda = l.celdas[k];
            if (c.campo === 'cargo' || c.campo === 'desconocida') {
                const n = numeroImpreso(celda);
                if (!(n > 0)) return;
                if (c.campo === 'cargo') cargos.push({ nombre: c.nombre || c.encabezado, columna: c.encabezado, monto: n, enCosto: c.enCosto });
                else sinIdentificar.add(c.encabezado);
                return;
            }
            if (c.campo === 'cantidad') {
                const q = cantidadImpresa(celda);
                if (q && valor(l.cantidad) == null) { nuevo.cantidad = q.cantidad; if (q.sueltas != null) nuevo.sueltas = q.sueltas; }
                return;
            }
            const campo = CAMPO_DEL_RENGLON[c.campo];
            if (!campo) return;
            const n = numeroImpreso(celda, { pct: c.campo === 'descuento_pct' });
            // Dos columnas de impuesto (ILA y otro) o de flete se suman.
            if (n != null) sumas[campo] = { valor: (sumas[campo]?.valor || 0) + n, encabezado: c.encabezado, cuantas: (sumas[campo]?.cuantas || 0) + 1 };
        });
        for (const [campo, s] of Object.entries(sumas)) {
            const v = campo === 'descuentoPct' ? Math.abs(s.valor) : s.valor;
            // Con dos columnas del mismo tipo, el campo pudo traer solo una de las dos.
            const dos = s.cuantas > 1 && (campo === 'flete' || campo === 'adicional') && v > (valor(l[campo]) || 0);
            if ((valor(l[campo]) != null && !dos) || !(v > 0)) continue;
            nuevo[campo] = v;
            completadas.push({ renglon: i + 1, encabezado: s.encabezado, valor: v });
        }
        if (cargos.length) nuevo.cargos = cargos;
        return nuevo;
    });
    return { lineas: salida, completadas, sinIdentificar: [...sinIdentificar] };
}

// ── El pie ───────────────────────────────────────────────────────────────────

const REGLAS_PIE = [
    [/\bAFECTO\b|^BASE\b|BASE IMPONIBLE/, 'base'],
    [/\bCIF\b|^T C$|TIPO DE CAMBIO|\bKILOS?\b|\bBULTOS?\b|LIQUIDO|^CUOTAS?$|MONTO DE VENTA/, 'informativo'],
    [/DEPOSITO|GARANTIA|ENVASE|RECARGO|\bCARGOS?\b/, 'otro_cargo'],
    [/DESCUENTO|\bDCTO|\bDSCTO/, 'descuentos'],
    [/FLETE|TRANSPORTE|DESPACHO/, 'fletes'],
    [/\bLISTA\b|SUB ?TOTAL/, 'lista'],
    [/RETENCION/, 'retencion'],
    [/EXENT/, 'exento'],
    [/^(MONTO |TOTAL )?(IVA|I V A)\b/, 'iva'],
    [/ADICIONAL|\bADIC\b|\bILA\b|\bI L A\b|\bIABA\b|\bI A B A\b|ESPECIFICO|IMPUESTO|\bIMPTOS?\b/, 'adicional'],
    [/NETO/, 'neto'],
    [/TOTAL/, 'total'],
];

/** Qué es un recuadro del pie según su etiqueta. «informativo» si no se sabe. */
export const claveDePie = (etiqueta) => porReglas(plano(etiqueta), REGLAS_PIE) || 'informativo';

/** Qué es cada recuadro del resumen y qué cuenta se hace con él. */
const FICHA_PIE = {
    lista: ['Precio', 'Suma de precio × cantidad, antes de los descuentos', 'dato'],
    descuentos: ['Descuento', 'Se resta del total lista', 'dato'],
    fletes: ['Cargo', 'Suma de la columna del flete', 'suma'],
    neto: ['Precio', 'Lo comprado sin impuestos', 'base'],
    exento: ['Precio', 'Lo que no paga IVA', 'dato'],
    iva: ['Impuesto', '19 % del neto; se recupera como crédito', 'credito'],
    adicional: ['Impuesto', 'Impuesto adicional cobrado: se suma al total a pagar', 'suma'],
    retencion: ['Impuesto', 'Se resta del total a pagar', 'dato'],
    otro_cargo: ['Cargo', 'Cobro aparte de los productos (envases, garantías)', 'dato'],
    total: ['Precio', 'Lo que se paga', 'dato'],
    base: ['Informativo', 'Monto sobre el que se calcula el impuesto adicional: no es un cobro', 'dato'],
    informativo: ['Informativo', 'No entra en las cuentas', 'dato'],
};
export function fichaDePie(x) {
    const [naturaleza, operacion, tono] = FICHA_PIE[x?.clave] || FICHA_PIE.informativo;
    return { naturaleza, operacion, tono, nivel: 'Resumen' };
}

/**
 * Los recuadros del pie de un modelo, con su función aunque en la factura de
 * ejemplo fueran vacíos. Los modelos de antes los guardaban como «vacio», sin
 * decir qué eran: se deduce de su etiqueta.
 */
export function pieDe(aprendizaje) {
    return (aprendizaje?.pie || []).filter((x) => x?.etiqueta).map((x) => ({
        etiqueta: linea(x.etiqueta, 80),
        clave: !x.clave || x.clave === 'vacio' ? claveDePie(x.etiqueta) : x.clave,
        ...(x.vacio || x.clave === 'vacio' ? { vacio: true } : {}),
        ...(x.opcional ? { opcional: true } : {}),
        ...(x.evidencia?.factura ? { evidencia: { factura: linea(x.evidencia.factura, 40), fecha: linea(x.evidencia.fecha, 30) } } : {}),
        ...(x.explicacion ? { explicacion: linea(x.explicacion, 300) } : {}),
    }));
}

/** El pie leído ([{ etiqueta, texto }]) con la función de cada recuadro y su número. */
export function pieLeido(leido, aprendido = []) {
    return (Array.isArray(leido) ? leido : []).slice(0, 24).map((x) => {
        const etiqueta = linea(x?.etiqueta, 80);
        const texto = linea(x?.texto, 40);
        const a = aprendido.find((p) => plano(p.etiqueta) === plano(etiqueta)) || aprendido.find((p) => casiIgual(plano(p.etiqueta), plano(etiqueta)));
        return { etiqueta, texto, clave: a?.clave || claveDePie(etiqueta), valor: numeroImpreso(texto), ...(aprendido.length && !a ? { nuevo: true } : {}) };
    }).filter((x) => x.etiqueta);
}

/** Lo que suman, por columna, los cargos con columna propia: Map encabezado → pesos. */
export function sumaDeCargos(lineas) {
    const m = new Map();
    for (const l of lineas || []) for (const c of l?.cargos || []) m.set(c.columna || c.nombre, (m.get(c.columna || c.nombre) || 0) + (valor(c.monto) || 0));
    return m;
}

/**
 * Los cobros del pie que no son mercadería, flete ni impuestos (depósito de
 * envases, recargos). El total de un cargo que ya viene en su columna no cuenta:
 * es el mismo cobro («TOTAL CARGO LOGISTICO» es la suma de esa columna).
 */
export function cargosDelPie(pie, lineas = []) {
    const sumas = [...sumaDeCargos(lineas).values()];
    return (pie || []).filter((x) => x.clave === 'otro_cargo' && x.valor > 0 && !sumas.some((s) => Math.abs(s - x.valor) <= Math.max(1, (lineas || []).length)));
}

/**
 * El impuesto adicional, comprobado entre los productos y el resumen:
 *   · lo que suma la columna es el impuesto del pie;
 *   · los productos que lo pagan suman la base impresa («AFECTO ADICIONAL»);
 *   · la base por la tasa que dice la etiqueta («I.A.B.A. 10%») da el impuesto.
 * Son los que se puedan armar con lo impreso. La base no es un cobro.
 */
export function controlesDelAdicional(lineas, pie) {
    const conMonto = (lineas || []).filter((l) => valor(l?.adicional) > 0);
    const impuestos = (pie || []).filter((x) => x.clave === 'adicional' && x.valor > 0);
    const base = (pie || []).find((x) => x.clave === 'base' && x.valor > 0);
    const out = [];
    const agregar = (clave, factura, leido, tol) => out.push({
        clave, factura: Math.round(factura), leido: Math.round(leido), diferencia: Math.round(factura - leido), ok: Math.abs(factura - leido) <= tol,
    });
    const total = impuestos.reduce((s, x) => s + x.valor, 0);
    if (conMonto.length && total > 0) agregar('adicional', total, conMonto.reduce((s, l) => s + valor(l.adicional), 0), Math.max(1, conMonto.length));
    if (conMonto.length && base) agregar('base_adicional', base.valor, conMonto.reduce((s, l) => s + (valor(l.neto) || 0), 0), Math.max(1, conMonto.length));
    if (base && impuestos.length === 1) {
        const m = String(impuestos[0].etiqueta).match(/(\d{1,2}(?:[.,]\d+)?)\s*%/);
        if (m) agregar('tasa_adicional', impuestos[0].valor, base.valor * Number(m[1].replace(',', '.')) / 100, Math.max(1, conMonto.length));
    }
    return out;
}

// ── Lo que una factura nueva le enseña al modelo ─────────────────────────────

/**
 * La estructura del modelo, al día con lo que trajo esta factura:
 *   · una columna (o recuadro del pie) que no estaba se agrega en su lugar, como
 *     opcional, con la factura donde apareció;
 *   · una que se conocía vacía y ahora trae valor deja de estarlo;
 *   · nada se borra: una columna que esta factura no trae sigue en el modelo.
 *
 * `cuadra`: si la lectura dio con los totales impresos; ahí lo que trae monto
 * queda «verificada». Devuelve { columnas, pie, cambios: [texto], comprobadas }:
 * `cambios` vacío si la factura no enseñó nada nuevo, y cuántas columnas pasaron
 * a «verificada» (eso se guarda, pero no es novedad para la persona).
 */
export function aprenderDeLaFactura({ aprendidas, pieAprendido = [], columnas, renglones, pie = [], factura = '', fecha = '', cuadra = false }) {
    const evidencia = factura ? { factura: linea(factura, 40), fecha: linea(fecha, 30) } : null;
    const conDatos = columnasConDatos(renglones, columnas);
    const cambios = [];
    let comprobadas = 0;
    const lista = aprendidas.map((c) => ({ ...c }));
    let ultima = -1;    // la aprendida que va justo antes, para insertar en su lugar
    columnas.forEach((c, i) => {
        const k = lista.findIndex((x) => plano(x.encabezado) === plano(c.encabezado));
        if (k >= 0) {
            ultima = k;
            if (!conDatos[i]) return;
            if (!lista[k].vacia) {
                if (cuadra && ['interpretada', 'investigada'].includes(lista[k].estado)) {
                    lista[k] = { ...lista[k], estado: 'verificada', ...(evidencia ? { evidencia } : {}) };
                    comprobadas++;
                }
                return;
            }
            const { vacia: _v, ...resto } = lista[k];
            lista[k] = { ...resto, opcional: true, estado: cuadra ? 'verificada' : resto.estado, ...(evidencia ? { evidencia } : {}) };
            cambios.push(`«${c.encabezado}» trajo valor por primera vez`);
            return;
        }
        // Vacía y en una lectura que no cuadró: puede ser un encabezado mal leído.
        if (!conDatos[i] && !cuadra) return;
        const estado = c.campo === 'desconocida' ? 'detectada'
            : (c.campo === 'cargo' && c.enCosto === 'depende' ? 'pendiente' : (c.fuente ? 'investigada' : 'interpretada'));
        const { nueva: _n, deducida: _d, ...resto } = c;
        lista.splice(ultima + 1, 0, { ...resto, opcional: true, estado, ...(conDatos[i] ? {} : { vacia: true }), ...(evidencia ? { evidencia } : {}) });
        ultima++;
        cambios.push(`Columna nueva: «${c.encabezado}»`);
    });
    const recuadros = pieAprendido.map((x) => ({ ...x }));
    for (const x of pie) {
        const k = recuadros.findIndex((y) => plano(y.etiqueta) === plano(x.etiqueta) || casiIgual(plano(y.etiqueta), plano(x.etiqueta)));
        const conValor = x.valor != null && x.valor !== 0;
        if (k >= 0) {
            if (recuadros[k].vacio && conValor) {
                const { vacio: _v, ...resto } = recuadros[k];
                recuadros[k] = { ...resto, opcional: true, ...(evidencia ? { evidencia } : {}) };
                cambios.push(`«${x.etiqueta}» del resumen trajo valor por primera vez`);
            }
        } else if (conValor) {
            recuadros.push({ etiqueta: x.etiqueta, clave: x.clave, opcional: true, ...(evidencia ? { evidencia } : {}) });
            cambios.push(`Recuadro nuevo del resumen: «${x.etiqueta}»`);
        }
    }
    return { columnas: lista, pie: recuadros, cambios, comprobadas };
}

// ── La factura entera, tal como está en el papel ─────────────────────────────

const ETIQUETAS_TOTAL = [
    ['lista', 'TOTAL LISTA'], ['descuentos', 'DESCUENTOS'], ['fletes', 'FLETES'], ['neto', 'NETO'], ['adicional', 'IMPUESTO ADICIONAL'], ['iva', 'IVA'], ['total', 'TOTAL'],
];
const COLUMNAS_COMUNES = [
    ['Código', 'codigo', (l) => l?.codigo], ['Descripción', 'descripcion', () => true], ['Cantidad', 'cantidad', () => true],
    ['Precio', 'precio', (l) => valor(l?.precioLista) != null], ['% Desc.', 'descuento_pct', (l) => valor(l?.descuentoPct) != null],
    ['Neto', 'neto', (l) => valor(l?.neto) != null], ['Flete', 'flete', (l) => valor(l?.flete) != null],
    ['IVA', 'iva', (l) => valor(l?.ivaMonto) != null], ['Adicional', 'adicional', (l) => valor(l?.adicional) != null],
];

/**
 * La factura reconstruida: { columnas, filas: [{ renglon, celdas }], pie:
 * [{ etiqueta, texto, clave }] }. `columnas` son las de esa factura
 * (columnasDeLaFactura); sin ellas, las que se puedan armar con los números
 * leídos. `pie`: el leído tal cual o, si falta, los totales.
 */
export function reconstruirFactura({ columnas = [], renglones = [], pie = null, totales = null }) {
    const ls = Array.isArray(renglones) ? renglones.slice(0, 150) : [];
    const cols = columnas.length ? columnas : normalizarColumnas(COLUMNAS_COMUNES
        .filter(([, , hay]) => ls.some((l) => hay(l))).map(([encabezado, campo]) => ({ encabezado, campo, enCosto: enCostoDe(campo) })));
    const delPie = (pie || []).length
        ? pie.map((x) => ({ etiqueta: x.etiqueta, texto: x.texto ?? (valor(x.valor) != null ? NUMERO.format(x.valor) : ''), clave: x.clave }))
        : ETIQUETAS_TOTAL.filter(([k]) => valor(totales?.[k]) != null).map(([k, etiqueta]) => ({ etiqueta, texto: NUMERO.format(totales[k]), clave: k }));
    return {
        columnas: cols.map(({ encabezado, contiene, campo, enCosto, nombre, nueva, vacia, estado }) => ({
            encabezado, campo, enCosto, estado, ...(contiene ? { contiene } : {}), ...(nombre ? { nombre } : {}),
            // Para destacarla: no estaba en el modelo, o se conocía siempre vacía.
            ...(nueva ? { nueva: true } : {}), ...(vacia ? { eraVacia: true } : {}),
        })),
        filas: ls.map((l, i) => ({ renglon: i + 1, celdas: celdasDe(l, cols) })),
        pie: delPie,
    };
}

/** ¿La columna trae algo en algún renglón de esta factura? */
export function columnasConDatos(renglones, columnas) {
    const filas = (renglones || []).map((l) => celdasDe(l, columnas));
    return columnas.map((_, k) => filas.some((f) => {
        const t = String(f[k] ?? '').trim();
        return t !== '' && t !== '-' && t !== '0';
    }));
}
