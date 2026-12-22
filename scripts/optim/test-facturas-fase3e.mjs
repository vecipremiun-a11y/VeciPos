// Facturas Fase 3e: aprender la estructura completa de la factura y reconstruirla.
//
// Kevin, 21-dic-2026, con la factura 2390512 de Coca Cola: la columna
// «Adicional» venía vacía en la de ejemplo, así que el modelo no la conocía; la
// siguiente trajo $1.560 en la Coca Cola Zero, el costo no lo incluyó y el pedido
// dio $70.224 en vez de $71.774. «No quiero que aprenda solamente los datos de la
// primera factura: que conozca todas las columnas y recuerde cuáles pueden venir
// vacías.» Las cinco pruebas que pidió, con sus dos facturas reales:
//   A) la de ejemplo con «Adicional» vacía: la columna queda en el modelo;
//   B) la 2390512: nueve columnas, los $1.560 en su producto y el total exacto;
//   C) otra vez vacía: la columna sigue y no hay errores;
//   D) otro proveedor con cuatro columnas: las suyas, sin heredar las de Coca Cola;
//   E) una columna que el modelo no conocía: no se pierde el valor, Luna la
//      estudia, se pregunta solo si hace falta y queda en el modelo.
// Y lo que las rodea: historial, base sin la migración, compra, y lo impreso.
// No gasta nada: bases locales armadas con las migraciones, OpenAI de mentira.
//
//   node scripts/optim/test-facturas-fase3e.mjs

import { createClient } from '@libsql/client';
import { readFileSync, readdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    campoDeColumna, claveDePie, columnasDe, columnasDeLaFactura, normalizarColumnas, numeroImpreso, cantidadImpresa, usarCeldas,
    pieDe, reconstruirFactura, controlesDelAdicional, fichaDeColumna, efectoDe,
} from '../../src/lib/columnasFactura.js';
import { costosConAprendizaje, textoParaLeer, validarFactura } from '../../src/lib/costoFactura.js';
import { resumenDelPedido, totalesDeCompra, paraLaCompra } from '../../src/lib/pedidoFactura.js';
import { modelosFacturaActions, modelosParaLeer, limpiarModelo, limpiarAprendizaje, bloqueDeModelos } from '../../api/_lib/modelosFactura.js';
import { pedidoLectura, queVolverAMirar, prepararLectura } from '../../api/_lib/lectorFactura.js';
import { avanzar, conocidoDe, ESQUEMA_COMPRENSION, INSTRUCCIONES_COMPRENSION } from '../../api/_lib/aprendizajeFactura.js';
import { purchaseActions } from '../../api/_lib/purchaseActions.js';
import { columnasPorEstudiar, columnasEstudiadas } from '../../api/_lib/estudiarColumnas.js';
import { encargar, estadoDelTrabajo, armarPedido } from '../../api/ai/factura-pedido.js';

let fallas = 0;
const check = (l, ok, extra = '') => {
    console.log(`${ok ? '  OK  ' : ' FALLA'} ${l}${!ok && extra !== '' ? ' -> ' + extra : ''}`);
    if (!ok) fallas++;
};
const json = (x) => JSON.stringify(x);
const cerca = (a, b, tol = 0.01) => Math.abs(Number(a) - Number(b)) <= tol;
function rut(cuerpo) {
    let s = 0, m = 2;
    const d = String(cuerpo);
    for (let i = d.length - 1; i >= 0; i--) { s += Number(d[i]) * m; m = m === 7 ? 2 : m + 1; }
    const r = 11 - (s % 11);
    return `${d}-${r === 11 ? '0' : r === 10 ? 'K' : r}`;
}
const RUT_COCA = rut(96100200), RUT_ABARROTES = rut(76543210);

// ── Las dos facturas reales de Coca Cola (solo datos del proveedor) ─────────
const COLS = ['Código', 'Descripción', 'Cantidad', 'Precio Unitario', '% Desc.', 'Neto Total', 'Flete Total', 'I.V.A.', 'Adicional'];
const n = (t, pct = false) => numeroImpreso(t, { pct });
/** El renglón como lo devuelve el lector: las celdas tal cual y los números en su campo. */
const renglon = (celdas, cols = COLS, sin = []) => {
    const de = (c) => celdas[cols.indexOf(c)] ?? '';
    const q = cantidadImpresa(de('Cantidad'));
    const neto = n(de('Neto Total'));
    const l = {
        celdas, codigo: de('Código'), descripcion: de('Descripción'), cantidad: q.cantidad, sueltas: q.sueltas,
        precioLista: n(de('Precio Unitario')), descuentoPct: n(de('% Desc.'), true), neto, flete: n(de('Flete Total')),
        ivaMonto: n(de('I.V.A.')), adicional: n(de('Adicional')), costo: neto / q.cantidad, totalLinea: neto, empaque: 'X06', iva: 19,
    };
    for (const k of sin) l[k] = null;
    return l;
};
const FILAS_A = [
    ['4643', 'POWERADE FROZEN BLAST X06 PET 850 CC', '1/0', '3.785', '26.64', '2.777', '1.257', '766', ''],
    ['4645', 'POWERADE ROJO X06 PET 850 CC', '1/0', '3.785', '26.64', '2.777', '1.257', '766', ''],
    ['4649', 'POWERADE FROZEN BLAST X06 PET 1.100 CC', '1/0', '6.216', '17.11', '5.152', '1.347', '1.235', ''],
    ['4651', 'POWERADE ROJO X06 PET 1.100 CC', '1/0', '6.216', '17.11', '5.152', '1.347', '1.235', ''],
    ['2503', 'BENEDICTINO SIN GAS X06 PET 1500 CC', '2/0', '4.348', '24.37', '6.577', '1.388', '1.513', ''],
    ['2504', 'BENEDICTINO CON GAS X06 PET 1500 CC', '2/0', '4.348', '24.37', '6.577', '1.388', '1.513', ''],
    ['2598', 'BENEDICTINO SIN GAS X6 PET 2500 CC', '1/0', '4.097', '5.00', '3.892', '945', '919', ''],
    ['7223', 'NECTAR DURAZNO X06 TETRA 200CC', '1/0', '1.456', '', '1.456', '225', '319', ''],
];
const PIE_A = [['TOTAL LIQUIDO:', ''], ['TOTAL LISTA', '42.947'], ['TOTAL DESCUENTOS (-)', '-8.587'], ['AFECTO ADICIONAL (=)', ''], ['TOTAL FLETES', '9.154'],
    ['NETO (=)', '43.514'], ['I.V.A 19 %', '8.268'], ['DEPOSITO GARANTIA ENVASES', ''], ['CUOTA', ''], ['TOTAL', '51.782']];
const FILAS_B = [
    ['2508', 'BENEDICTINO SIN GAS X06 PET 500 CC', '3/0', '3.111', '5.00', '8.866', '753', '1.828', ''],
    ['2509', 'BENEDICTINO CON GAS X06 PET 500 CC', '2/0', '3.111', '5.00', '5.911', '502', '1.218', ''],
    ['4643', 'POWERADE FROZEN BLAST X06 PET 850 CC', '2/0', '3.785', '26.64', '5.553', '2.514', '1.533', ''],
    ['4645', 'POWERADE ROJO X06 PET 850 CC', '2/0', '3.785', '26.64', '5.553', '2.514', '1.533', ''],
    ['2520', 'BENEDICTINO SIN GAS X06 PET 3.000 CC', '1/0', '4.679', '5.00', '4.445', '1.203', '1.073', ''],
    ['7229', 'DEL VALLE DURAZNO X06 LATA 340', '1/0', '3.799', '5.00', '3.609', '403', '762', ''],
    ['0381', 'COCA COLA ZERO AZUCAR X06 LATA 350 CC', '4/0', '3.901', '', '15.604', '1.572', '3.263', '1.560'],
];
const PIE_B = [['TOTAL LIQUIDO:', ''], ['TOTAL LISTA', '54.777'], ['TOTAL DESCUENTOS (-)', '-5.235'], ['AFECTO ADICIONAL (=)', '15.604'], ['TOTAL FLETES', '9.461'],
    ['NETO (=)', '59.003'], ['I.A.B.A. 10%', '1.560'], ['I.V.A 19 %', '11.211'], ['DEPOSITO GARANTIA ENVASES', ''], ['CUOTA', ''], ['TOTAL', '71.774']];
const totalesDe = (pie) => {
    const v = (e) => { const x = pie.find(([k]) => k === e); return x && x[1] ? Math.abs(n(x[1])) : null; };
    return { lista: v('TOTAL LISTA'), descuentos: v('TOTAL DESCUENTOS (-)'), fletes: v('TOTAL FLETES'), neto: v('NETO (=)'), iva: v('I.V.A 19 %'), adicional: v('I.A.B.A. 10%'), total: v('TOTAL') };
};
const leida = (numero, filas, pie, { cols = COLS, sin = [] } = {}) => ({
    proveedor: 'EMBOTELLADORA IQUIQUE S.A.', rutEmisor: RUT_COCA, numeroFactura: numero, fecha: '2026-12-21', totalNeto: totalesDe(pie).neto,
    columnas: cols, lineas: filas.map((f) => renglon(f, cols, sin)), pie: pie.map(([etiqueta, texto]) => ({ etiqueta, texto })), totales: totalesDe(pie),
    impuestosPie: pie.filter(([e]) => /I\.A\.B\.A/.test(e)).map(([etiqueta, t]) => ({ etiqueta, valor: n(t) })),
});

// Lo aprendido el 19-dic con la factura A, como quedó guardado en producción (sin
// la función de cada columna: solo el encabezado y qué contiene).
const IVA = { clave: 'iva', nombre: 'IVA', ley: '', esIva: true, porRenglonImpreso: true, base: 'neto_flete', etiquetaTotal: 'I.V.A 19 %', tasas: [], recuperable: 'si', porQueRecuperable: '', verificado: false };
const CONTIENE = ['código del producto', 'nombre y características del producto', 'cantidad de cajas y sueltas', 'precio unitario', 'porcentaje de descuento', 'total neto del renglón', 'flete del renglón', 'IVA del renglón', 'impuesto adicional del renglón'];
const DE_ANTES = {
    version: 1, estado: 'validado',
    columnas: COLS.map((encabezado, i) => ({ encabezado, contiene: CONTIENE[i] })),
    pie: [['TOTAL LISTA', 'lista'], ['TOTAL DESCUENTOS (-)', 'descuentos'], ['TOTAL FLETES', 'fletes'], ['NETO (=)', 'neto'], ['I.V.A 19 %', 'iva'], ['TOTAL', 'total'],
        ['TOTAL LIQUIDO:', 'vacio'], ['AFECTO ADICIONAL (=)', 'vacio'], ['DEPOSITO GARANTIA ENVASES', 'vacio'], ['CUOTA', 'vacio']].map(([etiqueta, clave]) => ({ etiqueta, clave })),
    conceptos: [
        { nombre: 'Flete Total', valor: 9154, naturaleza: 'cargo', esCosto: 'si' },
        { nombre: 'Adicional', valor: null, naturaleza: 'impuesto', esCosto: 'no', explicacion: 'El recuadro está vacío y la factura no cobra impuesto adicional; no se agrega.' },
    ],
    impuestos: [IVA], costo: { incluyeFlete: true },
    productos: FILAS_A.map((f) => ({ codigo: f[0], descripcion: f[1], unidadMedida: 'caja', unidadesPorCaja: 6, impuestos: [{ clave: 'iva', tasa: 19, motivo: '' }] })),
    conocimiento: { formato: [], comercial: [], tributario: [], empresa: [] }, conversacion: [],
};

async function base(hasta = '9999') {
    const dir = mkdtempSync(join(tmpdir(), 'fase3e-'));
    const db = createClient({ url: `file:${join(dir, 't.db').split(String.fromCharCode(92)).join('/')}` });
    // Base descartable: sin esperar al disco en cada sentencia (diez veces más rápido).
    await db.execute('PRAGMA synchronous=OFF');
    for (const f of readdirSync('migrations').filter((x) => /^\d{4}_.*\.sql$/.test(x) && x < hasta).sort()) {
        for (const s of readFileSync(join('migrations', f), 'utf8').replace(/--[^\n]*/g, '').split(/;\s*(?:\n|$)/).map((x) => x.trim()).filter(Boolean)) {
            try { await db.execute(s); } catch (e) { if (!/duplicate column|already exists/i.test(e.message)) throw e; }
        }
    }
    await db.execute("INSERT INTO companies (id, name) VALUES ('acme','Acme')");
    await db.execute("INSERT INTO users (id, username, password, name, role, company_id) VALUES (1,'k','x','Kevin','user','acme')");
    await db.execute("INSERT INTO user_companies VALUES (1,'acme','owner')");
    return db;
}
const KEVIN = { uid: 1, username: 'Kevin' };
const CATALOGO = [['Benedictino Sin Gas 500cc', 534], ['Benedictino Con Gas 500cc', 534], ['Powerade Frozen Blast 850ml', 672], ['Powerade Rojo 850ml', 672],
    ['Benedictino Sin Gas 3Lt', 941], ['Del Valle Durazno Lata 340ml', 669], ['Coca Cola Zero Azucar Lata 350cc', 716], ['Powerade Frozen Blast 1.1Lt', 1083],
    ['Powerade Rojo 1.1Lt', 1083], ['Benedictino Sin Gas 1.5Lt', 664], ['Benedictino Con Gas 1.5Lt', 664], ['Benedictino Sin Gas 2.5Lt', 806], ['Nectar Durazno 200ml', 280]];
const crearProducto = async (db, nombre, costo, categoria = 'Bebidas') => Number((await db.execute({
    sql: "INSERT INTO products (company_id, name, sku, price, cost, stock, unit, tax_rate, category, units_per_box) VALUES ('acme', ?, ?, 2000, ?, 0, 'Und', 19, ?, 0) RETURNING id",
    args: [nombre, `sku-${nombre}`, costo, categoria],
})).rows[0].id);
const crearProveedor = async (db, nombre, r) => Number((await db.execute({
    sql: "INSERT INTO suppliers (name, company_id, status, rut) VALUES (?, 'acme', 'active', ?) RETURNING id", args: [nombre, r],
})).rows[0].id);

/** Una empresa con Coca Cola, su catálogo y el modelo tal como está hoy en producción. */
async function montar(hasta) {
    const db = await base(hasta);
    const sid = await crearProveedor(db, 'Coca Cola', RUT_COCA);
    const ids = {};
    for (const [nombre, costo] of CATALOGO) ids[nombre] = await crearProducto(db, nombre, costo);
    const g = await modelosFacturaActions.save(db, 'acme', KEVIN, {
        supplierId: sid,
        modelo: limpiarModelo({
            name: 'Factura afecta', howToRecognize: 'columnas Flete y Adicional', quantityUnit: 'cajas', quantityFormat: 'cajas_sueltas', costParts: ['neto', 'flete'],
            columns: DE_ANTES.columnas.map((c) => `${c.encabezado}: ${c.contiene}`).join('\n'),
            knowledge: 'Pie de la factura: «AFECTO ADICIONAL (=)» va SIN monto en este tipo de factura: no le copies el valor de un recuadro vecino.',
        }),
    });
    await db.execute({ sql: 'UPDATE supplier_invoice_models SET learning = ? WHERE id = ?', args: [json(DE_ANTES), g.modelo.id] });
    return { db, sid, ids, mid: g.modelo.id };
}

function openaiDeMentira() {
    const respuestas = new Map(), llamadas = [];
    return {
        llamadas,
        files: { create: async () => ({ id: 'file-1' }), delete: async () => {} },
        responses: {
            create: async (p) => { llamadas.push(p); const id = `resp_${llamadas.length}`; respuestas.set(id, { id, status: 'queued', output: [] }); return { id, status: 'queued' }; },
            retrieve: async (id) => ({ ...respuestas.get(id) }),
            cancel: async () => {},
        },
        terminar(texto, status = 'completed') {
            const id = `resp_${llamadas.length}`;
            respuestas.set(id, {
                id, status, output_text: typeof texto === 'string' ? texto : json(texto), output: [],
                usage: { input_tokens: 10, output_tokens: 10, input_tokens_details: { cached_tokens: 0 } },
            });
        },
    };
}
const FOTO = 'data:image/jpeg;base64,' + Buffer.from('foto').toString('base64');

/** Carga una factura de punta a punta. `luna`: lo que contesta si se le pregunta por una columna. */
async function cargar(m, leido, { luna = null, estadoLuna = 'completed' } = {}) {
    // El tope de cargas por minuto no es lo que se prueba acá.
    await m.db.execute('DELETE FROM ai_invoice_jobs');
    const ai = openaiDeMentira();
    const conModelo = { ...leido, modelo: leido.modelo ?? `M${m.mid}` };
    const e = await encargar(m.db, KEVIN, 'acme', 'leer', null, await armarPedido(m.db, 'acme', 'leer', { imagen: FOTO }), ai);
    ai.terminar(conModelo);
    const etapas = [];
    let r = await estadoDelTrabajo(m.db, KEVIN, 'acme', e.trabajo, ai);
    for (let k = 0; r.pendiente && k < 5; k++) {
        etapas.push(r.etapa);
        if (r.etapa === 'columnas') ai.terminar(luna || { columnas: [] }, estadoLuna);
        else ai.terminar(r.etapa === 'emparejar' ? { productos: [] } : conModelo);
        r = await estadoDelTrabajo(m.db, KEVIN, 'acme', e.trabajo, ai);
    }
    return { r, etapas, ai };
}
const pedidoDe = async (m, id) => {
    const f = (await m.db.execute({ sql: 'SELECT * FROM supplier_orders WHERE id = ?', args: [id] })).rows[0];
    return { ...f, items: JSON.parse(f.items) };
};
const aprendidoDe = async (m) => JSON.parse((await m.db.execute({ sql: 'SELECT learning FROM supplier_invoice_models WHERE id = ?', args: [m.mid] })).rows[0].learning);
/** El pedido pasado a Compras, como lo arma la pantalla. */
const enCompras = (items) => totalesDeCompra(items.map((i) => ({ quantity: i.quantity, cost: i.cost, tax: i.taxRate, total: i.quantity * i.cost, ...paraLaCompra(i) })));

// ── 1. Encabezados y números ────────────────────────────────────────────────
console.log('1. Qué es cada columna y cada recuadro, por su encabezado');
{
    const r = COLS.map((c) => campoDeColumna(c));
    check('las nueve de Coca Cola', json(r) === json(['codigo', 'descripcion', 'cantidad', 'precio', 'descuento_pct', 'neto', 'flete', 'iva', 'adicional']), json(r));
    const zf = ['CANTIDAD', 'UNIDAD DE MEDIDA', 'DESCRIPCION DE LAS MERCANCIAS', 'PRECIO UNITARIO ($)', 'DOCUMENTO INGRESO (TIPO, N°, AÑO, ITEM)', 'CIF TOTAL', 'VENTA TOTAL ($)'].map((c) => campoDeColumna(c));
    check('las siete de Zona Franca (el CIF y el documento de ingreso son informativos)', json(zf) === json(['cantidad', 'unidad', 'descripcion', 'precio', 'informativo', 'informativo', 'neto']), json(zf));
    check('la base no es el impuesto: AFECTO ADICIONAL es «base», I.A.B.A. 10% es el impuesto', claveDePie('AFECTO ADICIONAL (=)') === 'base' && claveDePie('I.A.B.A. 10%') === 'adicional');
    check('números impresos: 1.560, 5.507,62, 16,16 y 26.64 %', n('1.560') === 1560 && n('5.507,62') === 5507.62 && n('16,16') === 16.16 && n('26.64', true) === 26.64 && n('') === null && n('X06') === null);
    const mal = columnasDeLaFactura(['Código', 'Descripcion', 'Cantidad', 'Precio Unitano', '% Desc.', 'Neto Total', 'Flete Total', 'IVA', 'Adicional'], columnasDe(DE_ANTES));
    check('una letra mal leída no es una columna nueva («Precio Unitano»)', !mal.some((c) => c.nueva) && mal[3].encabezado === 'Precio Unitario', json(mal.map((c) => c.encabezado)));
    check('«VALOR» y «TOTAL»: el neto del renglón es uno solo, el último', normalizarColumnas([{ encabezado: 'DETALLE' }, { encabezado: 'VALOR' }, { encabezado: 'TOTAL' }]).map((c) => c.campo).join() === 'descripcion,informativo,neto');
    const f = fichaDeColumna(columnasDe(DE_ANTES)[8]);
    check('la ficha de «Adicional»: impuesto, dinero, por producto, puede venir vacía', f.naturaleza === 'Impuesto' && f.tipo === 'Dinero' && f.nivel === 'Por producto' && f.puedeVacia && f.editable);
}

// ── A. La factura de ejemplo, con «Adicional» vacía ─────────────────────────
console.log('A. La de ejemplo trae «Adicional» vacía');
const CLAVE_A = { lista: 'TOTAL LISTA', descuentos: 'TOTAL DESCUENTOS (-)', fletes: 'TOTAL FLETES', neto: 'NETO (=)', iva: 'I.V.A 19 %', total: 'TOTAL' };
const lecturaA = () => {
    const l = leida('2381193', FILAS_A, PIE_A);
    return {
        orientacion: 'derecha', documento: { tipo: 'FACTURA ELECTRONICA', numero: '2381193', fecha: '2026-12-14', emisor: 'EMBOTELLADORA IQUIQUE S.A.', rutEmisor: RUT_COCA, leyendas: [] },
        encabezado: [{ etiqueta: 'Fecha', contiene: 'fecha de emisión' }, { etiqueta: 'CONTADO', contiene: 'condición de pago' }],
        columnas: DE_ANTES.columnas, renglones: l.lineas.map((x) => ({ ...x, unidadMedida: '', dudas: [] })),
        totales: Object.entries(CLAVE_A).map(([clave, etiqueta]) => ({ etiqueta, clave, valor: l.totales[clave], evidencia: '', dudoso: false })),
        vacios: PIE_A.filter(([, t]) => !t).map(([e]) => e),
    };
};
const CAMPOS = ['codigo', 'descripcion', 'cantidad', 'precio', 'descuento_pct', 'neto', 'flete', 'iva', 'adicional'];
const comprensionA = {
    mensaje: 'Factura afecta.', observaciones: [], operacion: { tipo: 'Venta afecta', regimen: '', explicacion: '' }, conceptos: [],
    columnas: COLS.map((encabezado, i) => ({
        encabezado, campo: CAMPOS[i], enCosto: ['no', 'no', 'no', 'no', 'no', 'si', 'si', 'no', 'depende'][i],
        nombre: i === 8 ? 'Impuesto adicional a las bebidas analcohólicas (IABA)' : '', vacia: i === 8,
        explicacion: i === 8 ? 'Viene impreso en el renglón de la bebida que lo paga.' : '', fuente: i === 8 ? 'https://www.sii.cl' : '',
    })),
    pie: [{ etiqueta: 'AFECTO ADICIONAL (=)', clave: 'base', explicacion: 'Base del impuesto adicional.' }],
    impuestos: [IVA], renglones: FILAS_A.map((_, i) => ({ renglon: i + 1, unidadMedida: 'caja', unidadesPorCaja: 6, impuestos: [{ clave: 'iva', tasa: 19, motivo: '' }] })),
    costo: { incluyeFlete: true, explicacion: '' }, incognitas: [], preguntas: [], investigaciones: [],
    modelo: { nombre: 'Factura afecta', comoReconocerla: 'x', cantidadEn: 'cajas', formatoCantidad: 'cajas_sueltas', ivaModo: 'renglon', preciosConIva: false, noCargar: '', notas: '' },
    conocimiento: { formato: [], comercial: [], tributario: [], empresa: [] }, fuentes: [],
};
const nuevoA = (() => {
    // Por las etapas de verdad: lo que devuelve la IA se limpia y se valida.
    const p = avanzar({ etapa: 'lectura', archivo: 'f', proveedor: { name: 'Coca Cola' } }, { id: 'r1', output_text: json(lecturaA()) });
    const fin = avanzar(p.params, { id: 'r2', output_text: json(comprensionA) });
    return { ...fin.final, guardado: limpiarAprendizaje(fin.final.aprendizaje) };
})();
{
    const a = nuevoA.guardado;
    const adic = a.columnas.find((c) => c.encabezado === 'Adicional');
    check('el modelo queda validado y con las nueve columnas, en orden', a.estado === 'validado' && json(a.columnas.map((c) => c.encabezado)) === json(COLS), json(a.validacion));
    check('«Adicional» quedó: impuesto, vacía en el ejemplo, con lo que hay que hacer cuando traiga valor', adic?.campo === 'adicional' && adic.vacia && /IABA/.test(adic.nombre) && /bebida que lo paga/.test(adic.explicacion), json(adic));
    check('…investigada, no verificada: todavía no se vio con un valor', adic.estado === 'investigada' && a.columnas.find((c) => c.encabezado === 'Neto Total').estado === 'verificada');
    check('los recuadros vacíos del resumen también, con lo que serían', a.pie.find((x) => x.etiqueta === 'AFECTO ADICIONAL (=)')?.clave === 'base'
        && a.pie.find((x) => x.etiqueta === 'DEPOSITO GARANTIA ENVASES')?.clave === 'otro_cargo' && a.pie.filter((x) => x.vacio).length === 4, json(a.pie));
    check('los datos generales, aparte de la tabla y del resumen', a.encabezado.length === 2);
    check('la vista previa trae la factura con sus nueve columnas', a.vista.columnas.length === 9 && a.vista.filas.length === 8 && a.vista.filas[0].celdas[8] === '' && a.vista.filas[0].celdas[2] === '1/0');
    check('al lector se le dice que puede traer monto en otros productos', /La columna «Adicional».*puede traer un monto/.test(textoParaLeer(a)) && !/va SIN monto/.test(textoParaLeer(a)));
    check('a Luna se le pide la función de TODAS, también las vacías', ESQUEMA_COMPRENSION.required.includes('columnas') && ESQUEMA_COMPRENSION.required.includes('pie') && /también los que hoy van vacíos/.test(INSTRUCCIONES_COMPRENSION));
    const conOtra = { ...lecturaA(), columnas: [...DE_ANTES.columnas, { encabezado: 'XQZ', contiene: '' }], renglones: lecturaA().renglones.map((r) => ({ ...r, celdas: [...r.celdas, '77'] })) };
    const sinUna = validarFactura({ lectura: conOtra, comprension: comprensionA });
    check('una columna con datos que nadie explicó no se da por comprendida', !sinUna.validado && sinUna.economia.pendientes.some((p) => p.tipo === 'columna' && p.texto.includes('«XQZ»')), json(sinUna.economia.pendientes));
    const viejas = columnasDe(DE_ANTES);
    check('un modelo ya guardado (sin funciones) se entiende igual, y se sabe que «Adicional» iba vacía', viejas.length === 9 && viejas[8].vacia && viejas[8].campo === 'adicional'
        && pieDe(DE_ANTES).find((x) => x.etiqueta === 'AFECTO ADICIONAL (=)').clave === 'base');
    check('la próxima vez que se estudie, Luna recibe la estructura', /Columna «Adicional».*iba vacía/.test(conocidoDe([{ id: 5, name: 'Factura afecta', learning: a }], 5)));
}

// ── B. La 2390512 ───────────────────────────────────────────────────────────
console.log('B. La 2390512: $1.560 en la columna que venía vacía');
const m = await montar();
let pedidoB;
{
    const { r, etapas, ai } = await cargar(m, leida('2390512', FILAS_B, PIE_B));
    const esquema = ai.llamadas[0].text.format.schema;
    check('al lector se le piden todas las columnas, las celdas y el resumen', ['columnas', 'pie'].every((k) => esquema.required.includes(k)) && esquema.properties.lineas.items.required.includes('celdas'));
    check('con el modelo de hoy, sin volver a enseñarlo: pedido creado con los 7, sin segunda mirada', r.success && r.emparejados === 7 && !etapas.length, json([etapas, r.error, r.sinEmparejar]).slice(0, 300));
    const zero = r.items.find((i) => i.renglon === 7);
    check('Coca Cola Zero: ($15.604 + $1.572 + $1.560) ÷ 24 = $780,67', zero.cantidad === 24 && cerca(zero.costo, 780.67) && zero.impuestos[0].monto === 1560 && zero.impuestos[0].tasa === 10, json(zero));
    check('…solo ella lleva el impuesto', r.items.filter((i) => i.impuestos).length === 1);
    check('el costo queda sin duda', r.costoAprendido.estado === 'ok' && !r.costoAprendido.dudas.length, json(r.costoAprendido.dudas));
    check('el total del pedido es el de la factura: $71.774', r.total === 71774, String(r.total));
    const c = Object.fromEntries(r.cuadre.controles.map((x) => [x.clave, x]));
    check('el resumen se comprueba: columna = impuesto, base = $15.604, base × 10 % = impuesto, y el total', r.cuadre.estado === 'ok' && c.adicional?.ok && c.base_adicional?.factura === 15604 && c.base_adicional.ok && c.tasa_adicional?.ok && c.total.ok, json(r.cuadre));
    const f = r.facturaImpresa;
    check('la factura se reconstruye con sus nueve columnas y cada número en la suya', json(f.columnas.map((x) => x.encabezado)) === json(COLS) && json(f.filas.map((x) => x.celdas)) === json(FILAS_B), json(f.filas[6]));
    check('…y el resumen, recuadro por recuadro', json(f.pie.map((x) => [x.etiqueta, x.texto])) === json(PIE_B));
    check('«Adicional» se destaca: hasta hoy venía vacía', f.columnas[8].eraVacia === true && r.novedades.some((t) => t.includes('«Adicional»')), json(r.novedades));
    check('no se pregunta nada: no hay incertidumbre', r.preguntas.length === 0);

    pedidoB = r.pedidoId;
    const p = await pedidoDe(m, r.pedidoId);
    const res = resumenDelPedido(p.items, p.total_amount);
    check('en el pedido, cada concepto aparte: neto, impuesto, IVA y total', res.neto === 59002 && res.impuestos[0].monto === 1560 && Math.abs(res.iva - 11211) <= 1 && res.total === 71774, json(res));
    const dz = p.items.find((i) => i.renglon === 7).desglose;
    check('…y por producto: neto, flete, IVA, adicional y costo', dz.neto === 15604 && dz.flete === 1572 && dz.iva === 3263 && dz.adicional === 1560 && dz.costo === 18736, json(dz));
    const compra = enCompras(p.items);
    check('al pasarlo a compra el IVA no se cobra sobre el impuesto: $71.774 exactos (si no, daría $72.069)', cerca(compra.total, 71774) && Math.round(compra.impuestos) === 1560, json(compra));
    const editada = totalesDeCompra(p.items.map((i, k) => ({ quantity: k ? i.quantity : 17, cost: i.cost, tax: i.taxRate, total: (k ? i.quantity : 17) * i.cost, ...paraLaCompra(i) })));
    check('…y si se cambia un renglón en la compra, ese se vuelve a calcular', cerca(editada.total, 71774 - p.items[0].total + 17 * 534.39 * 1.19, 0.02), json(editada));
    check('el neto impreso cuadra: $1 de redondeo no es un producto que falta', r.factura.diferencia === 0, json(r.factura));
    const g = await purchaseActions.supplierOrderFactura(m.db, 'acme', KEVIN, { id: r.pedidoId });
    check('la factura queda guardada con el pedido', g.success && g.factura?.filas.length === 7 && g.factura.numero === '2390512' && g.factura.modelo === 'Factura afecta');
    check('…y otra empresa no la ve', (await purchaseActions.supplierOrderFactura(m.db, 'otra', KEVIN, { id: r.pedidoId })).factura === null);

    const a = await aprendidoDe(m);
    const adic = a.columnas.find((x) => x.encabezado === 'Adicional');
    check('el modelo aprendió: «Adicional» ya se vio con valor, verificada, con la factura como evidencia', !adic.vacia && adic.estado === 'verificada' && adic.evidencia?.factura === '2390512', json(adic));
    check('…y el recuadro «I.A.B.A. 10%» entró al resumen', a.pie.some((x) => x.etiqueta === 'I.A.B.A. 10%' && x.clave === 'adicional' && x.opcional));
    check('…y las demás, comprobadas con los totales, también quedan verificadas', a.columnas.every((x) => x.estado === 'verificada'), json(a.columnas.map((x) => x.estado)));
    check('…sin perder nada de lo anterior', a.columnas.length === 9 && a.productos.length === 8 && a.impuestos.length === 1 && a.conceptos.length === 2);
    const h = await modelosFacturaActions.historial(m.db, 'acme', KEVIN, { id: m.mid });
    const copia = (await m.db.execute('SELECT learning FROM supplier_invoice_model_history ORDER BY id LIMIT 1')).rows[0];
    check('cómo era antes queda en el historial, entero', h.historial.length === 1 && /2390512/.test(h.historial[0].cambio) && copia.learning === json(DE_ANTES) && a.versionEstructura === 2, json(h));
    const lista = await modelosFacturaActions.list(m.db, 'acme', KEVIN, { supplierId: m.sid });
    check('el modelo muestra la última factura cargada con él', lista.modelos[0].ultimaFactura?.numero === '2390512');
}
{
    // Con el modelo enseñado de nuevo (con la función de cada columna), lo mismo.
    const x = prepararLectura({ ...leida('2390512', FILAS_B, PIE_B), modelo: 'M9' }, [{ id: 9, learning: nuevoA.guardado }]);
    const r = costosConAprendizaje({ lineas: x.lineas, totales: x.totales, impuestosPie: x.impuestosPie, aprendizaje: nuevoA.guardado, columnas: x.columnasFactura });
    check('con el modelo enseñado en la Fase 3e: mismo costo y el nombre que dio Luna', r.estado === 'ok' && cerca(r.filas[6].costoUnidadCompra, 780.67) && /IABA/.test(r.impuestos[0].nombre), json(r.impuestos));

    const viejo = [{ id: m.mid, learning: DE_ANTES }];
    const y = prepararLectura({ ...leida('2390512', FILAS_B, PIE_B, { sin: ['adicional'] }), modelo: `M${m.mid}` }, viejo);
    check('si el campo quedó vacío pero la celda trae $1.560, no se pierde', y.lineas[6].adicional === 1560 && y.lineas[0].adicional == null);
    // Ni en el campo ni en la celda: el resumen lo delata y se vuelve a mirar ESA columna.
    const ciegas = FILAS_B.map((f) => f.map((c, i) => (i === 8 ? '' : c)));
    const obs = queVolverAMirar({ ...leida('2390512', ciegas, PIE_B), modelo: `M${m.mid}` }, viejo);
    check('si no se vio en ninguna parte, se vuelve a mirar esa columna', obs.some((o) => o.includes('«Adicional»') && o.includes('$1.560')), json(obs));
    const nada = queVolverAMirar({ ...leida('2390512', FILAS_B, PIE_B), modelo: `M${m.mid}` }, viejo);
    check('leída bien, no se vuelve a mirar nada', nada.length === 0, json(nada));
    const sinPie = costosConAprendizaje({ lineas: leida('1', FILAS_B, PIE_B).lineas, totales: { ...totalesDe(PIE_B), adicional: null }, impuestosPie: [], aprendizaje: DE_ANTES });
    check('si el resumen no muestra ningún impuesto, no se da por hecho que «Adicional» lo sea: queda en duda', sinPie.estado === 'dudas' && /ningún impuesto que los explique/.test(sinPie.dudas[0].texto) && cerca(sinPie.filas[6].costoUnidadCompra, 780.67), json(sinPie.dudas));
    const bloque = bloqueDeModelos(await modelosParaLeer(m.db, 'acme'), { columnas: true });
    check('el texto de los modelos viejos ya no dice «va SIN monto en este tipo de factura»', !/va SIN monto/.test(bloque) && /iba sin monto en la factura de ejemplo/.test(bloque));
}

// ── C. Otra vez vacía ───────────────────────────────────────────────────────
console.log('C. La siguiente la trae vacía de nuevo');
{
    const { r } = await cargar(m, leida('2395000', FILAS_A, PIE_A));
    check('se carga sin errores ni dudas, con el total de la factura', r.success && r.emparejados === 8 && r.costoAprendido.estado === 'ok' && !r.costoAprendido.dudas.length && r.total === 51782, json([r.error, r.sinEmparejar, r.costoAprendido, r.total]).slice(0, 400));
    check('la columna se ve, vacía', r.facturaImpresa.columnas.length === 9 && r.facturaImpresa.filas.every((f) => f.celdas[8] === ''));
    const a = await aprendidoDe(m);
    check('sigue en el modelo y no se registra ningún cambio', a.columnas.length === 9 && a.columnas[8].estado === 'verificada' && a.versionEstructura === 2 && r.novedades.length === 0, json([r.novedades, a.versionEstructura, a.columnas.map((c) => c.estado)]));
    check('la segunda factura con impuesto se carga igual', (await cargar(m, leida('2395001', FILAS_B, PIE_B))).r.total === 71774);
}

// ── D. Otro proveedor, cuatro columnas ──────────────────────────────────────
console.log('D. Otro proveedor, con cuatro columnas');
{
    const cols = ['Descripción', 'Cantidad', 'Precio Unitario', 'Total'];
    const filas = [['ARROZ GRANO LARGO 1KG', '10', '990', '9.900'], ['ACEITE VEGETAL 900ML', '12', '1.650', '19.800']];
    const sid = await crearProveedor(m.db, 'Abarrotes', RUT_ABARROTES);
    for (const p of ['Arroz Grano Largo 1kg', 'Aceite Vegetal 900ml']) await crearProducto(m.db, p, 1000, 'Abarrotes');
    const lineas = filas.map((celdas) => {
        const [descripcion, q, pr, t] = celdas;
        return { celdas, codigo: null, descripcion, cantidad: n(q), sueltas: null, precioLista: n(pr), descuentoPct: null, neto: n(t), flete: null, ivaMonto: null, adicional: null, costo: n(pr), totalLinea: n(t), empaque: '', iva: 19 };
    });
    const lectura = {
        documento: { tipo: 'FACTURA ELECTRONICA', numero: '4481', emisor: 'ABARROTES', rutEmisor: RUT_ABARROTES, leyendas: [] }, encabezado: [],
        columnas: cols.map((encabezado) => ({ encabezado, contiene: '' })), renglones: lineas.map((l) => ({ ...l, dudas: [] })),
        totales: [{ etiqueta: 'NETO', clave: 'neto', valor: 29700 }, { etiqueta: 'I.V.A. 19%', clave: 'iva', valor: 5643 }, { etiqueta: 'TOTAL', clave: 'total', valor: 35343 }], vacios: [],
    };
    const comprension = {
        ...comprensionA, pie: [],
        columnas: cols.map((encabezado, i) => ({ encabezado, campo: ['descripcion', 'cantidad', 'precio', 'neto'][i], enCosto: i === 3 ? 'si' : 'no', nombre: '', vacia: false, explicacion: '', fuente: '' })),
        impuestos: [{ ...IVA, porRenglonImpreso: false, base: 'neto', etiquetaTotal: 'I.V.A. 19%' }],
        renglones: filas.map((_, i) => ({ renglon: i + 1, unidadMedida: 'unidad', unidadesPorCaja: null, impuestos: [{ clave: 'iva', tasa: 19, motivo: '' }] })), costo: { incluyeFlete: false },
    };
    const g = await modelosFacturaActions.save(m.db, 'acme', KEVIN, { supplierId: sid, modelo: { ...limpiarModelo({ name: 'Con IVA', costParts: ['neto'], columns: cols.join('\n') }), learning: { lectura, comprension, historial: [] } } });
    check('su modelo tiene sus cuatro columnas, sin heredar las de Coca Cola', g.success && !g.enRevision && json(g.modelo.learning.columnas.map((c) => c.encabezado)) === json(cols), json(g.modelo?.learning?.validacion || g));
    const { r } = await cargar(m, {
        proveedor: 'ABARROTES', rutEmisor: RUT_ABARROTES, numeroFactura: '4482', fecha: '2026-12-21', totalNeto: 29700, columnas: cols, lineas,
        pie: [['NETO', '29.700'], ['I.V.A. 19%', '5.643'], ['TOTAL', '35.343']].map(([etiqueta, texto]) => ({ etiqueta, texto })),
        totales: { lista: null, descuentos: null, fletes: null, neto: 29700, iva: 5643, adicional: null, total: 35343 }, impuestosPie: [], modelo: `M${g.modelo.id}`,
    });
    check('su factura se arma con cuatro columnas', r.success && json(r.facturaImpresa.columnas.map((c) => c.encabezado)) === json(cols) && r.facturaImpresa.filas[0].celdas.length === 4 && r.total === 35343, json([r.error, r.total, r.sinEmparejar]));
    check('la de Coca Cola sigue con nueve', (await aprendidoDe(m)).columnas.length === 9);
}

// ── E. Una columna que el modelo no conocía ─────────────────────────────────
console.log('E. Una columna nueva: «Cargo Logístico»');
const COLS_E = [...COLS.slice(0, 7), 'Cargo Logístico', ...COLS.slice(7)];
const FILAS_E = [
    ['2508', 'BENEDICTINO SIN GAS X06 PET 500 CC', '3/0', '3.111', '5.00', '8.866', '753', '240', '1.873', ''],
    ['4643', 'POWERADE FROZEN BLAST X06 PET 850 CC', '2/0', '3.785', '26.64', '5.553', '2.514', '160', '1.563', ''],
    ['0381', 'COCA COLA ZERO AZUCAR X06 LATA 350 CC', '4/0', '3.901', '', '15.604', '1.572', '320', '3.324', '1.560'],
];
const PIE_E = [['TOTAL LISTA', '32.507'], ['TOTAL DESCUENTOS (-)', '-2.484'], ['AFECTO ADICIONAL (=)', '15.604'], ['TOTAL FLETES', '4.839'], ['TOTAL CARGO LOGISTICO', '720'],
    ['NETO (=)', '35.582'], ['I.A.B.A. 10%', '1.560'], ['I.V.A 19 %', '6.761'], ['TOTAL', '43.903']];
const dice = (enCosto, fuente = '') => ({ columnas: [{ encabezado: 'Cargo Logístico', campo: 'cargo', enCosto, nombre: 'Cargo por logística', explicacion: 'Lo cobra el proveedor por preparar el pedido.', fuente }] });
{
    const e = await cargar(m, leida('2399901', FILAS_E, PIE_E, { cols: COLS_E }), { luna: dice('depende') });
    const r = e.r;
    const aLuna = e.ai.llamadas[1]?.input?.[0]?.content || [];
    check('Luna estudia solo esa columna, con los valores y el resumen, sin la foto', json(e.etapas) === '["columnas"]' && aLuna.length === 1 && /Columnas NUEVAS: «Cargo Logístico»/.test(aLuna[0].text), json(e.etapas));
    check('no hizo falta volver a mirar la foto: con el cargo, el neto, el IVA y el total cuadran', r.success && r.cuadre.estado === 'ok' && r.cuadre.controles.some((c) => c.clave === 'neto_con_cargos' && c.ok), json(r.cuadre));
    check('la columna se ve en su lugar, con sus valores', r.facturaImpresa.columnas[7].encabezado === 'Cargo Logístico' && r.facturaImpresa.columnas[7].nueva && json(r.facturaImpresa.filas.map((f) => f.celdas[7])) === '["240","160","320"]');
    check('ningún valor se corrió de columna', json(r.facturaImpresa.filas.map((f) => f.celdas)) === json(FILAS_E));
    check('como no se sabe si es costo, se pregunta una vez y no se suma', r.preguntas.length === 1 && r.preguntas[0].monto === 720 && r.costoAprendido.dudas.length === 3 && cerca(r.items[0].costo, (8866 + 753) / 18), json([r.preguntas, r.items[0]]));
    check('…su total del resumen no se cuenta dos veces', !r.costoAprendido.avisos.some((t) => t.includes('TOTAL CARGO LOGISTICO')), json(r.costoAprendido.avisos));
    check('…pero se paga: el total del pedido es el de la factura', r.total === 43903, String(r.total));
    const p = await pedidoDe(m, r.pedidoId);
    const res = resumenDelPedido(p.items, p.total_amount);
    check('…y va por separado en el resumen', res.aparte[0]?.nombre === 'Cargo por logística' && res.aparte[0].monto === 720 && res.aparte[0].porConfirmar && Math.abs(res.iva - 6761) <= 1, json(res));
    check('…también en la compra', cerca(enCompras(p.items).total, 43903), json(enCompras(p.items)));
    check('…y no se dice que falta por cargar', r.factura.diferencia === 0, json(r.factura));
    let a = await aprendidoDe(m);
    check('entra al modelo en su lugar, opcional y por confirmar', a.columnas.length === 10 && a.columnas[7].encabezado === 'Cargo Logístico' && a.columnas[7].opcional && a.columnas[7].estado === 'pendiente', json(a.columnas[7]));

    // La persona contesta que sí.
    const c1 = await purchaseActions.supplierOrderCargo(m.db, 'acme', KEVIN, { id: r.pedidoId, columna: 'Cargo Logístico', esCosto: true });
    const c2 = await modelosFacturaActions.columna(m.db, 'acme', KEVIN, { id: m.mid, encabezado: 'Cargo Logístico', enCosto: 'si' });
    check('al confirmarlo, el costo lo incluye y la plata del pedido no cambia', c1.success && c2.success && cerca(c1.items[0].cost, (8866 + 753 + 240) / 18) && c1.total_amount === 43903 && !c1.items.some((i) => i.dudaCosto || i.aparte), json(c1.items?.[0]));
    a = await aprendidoDe(m);
    check('…y el modelo lo sabe: verificada, es costo', a.columnas[7].enCosto === 'si' && a.columnas[7].estado === 'verificada');
    const s = await cargar(m, leida('2399902', FILAS_E, PIE_E, { cols: COLS_E }));
    check('la siguiente entra sola: sin estudiar ni preguntar, con el cargo en el costo', !s.etapas.length && !s.r.preguntas.length && cerca(s.r.items[0].costo, (8866 + 753 + 240) / 18) && s.r.costoAprendido.estado === 'ok' && s.r.total === 43903, json([s.etapas, s.r.items?.[0], s.r.costoAprendido?.dudas, s.r.total]));
    const sin = await cargar(m, leida('2399903', FILAS_B, PIE_B));
    check('y una que no trae esa columna se carga igual, con sus nueve; el modelo conserva las diez', sin.r.total === 71774 && sin.r.facturaImpresa.columnas.length === 9 && (await aprendidoDe(m)).columnas.length === 10);
}
{
    const m2 = await montar();
    const si = await cargar(m2, leida('2399901', FILAS_E, PIE_E, { cols: COLS_E }), { luna: dice('si', 'https://ejemplo.cl/logistica') });
    check('si Luna lo puede afirmar, se suma sin preguntar', !si.r.preguntas.length && cerca(si.r.items[2].costo, (15604 + 1572 + 320 + 1560) / 24) && si.r.costoAprendido.estado === 'ok' && si.r.total === 43903, json([si.r.preguntas, si.r.items?.[2], si.r.costoAprendido?.dudas, si.r.total]));
    const col = (await aprendidoDe(m2)).columnas[7];
    check('…y queda «investigada», con su fuente', col.estado === 'investigada' && /ejemplo\.cl/.test(col.fuente), json(col));
    const m3 = await montar();
    const mal = await cargar(m3, leida('2399901', FILAS_E, PIE_E, { cols: COLS_E }), { estadoLuna: 'failed' });
    check('si Luna no contesta, la factura se carga igual y se pregunta', mal.r.success && mal.r.total === 43903 && mal.r.preguntas.length === 1, json([mal.r.error, mal.r.total]));
    // «Flete» nuevo que da el total del resumen: se sabe solo, sin Luna.
    const sinFlete = { ...DE_ANTES, columnas: DE_ANTES.columnas.filter((c) => c.encabezado !== 'Flete Total') };
    const x = prepararLectura({ ...leida('1', FILAS_B, PIE_B), modelo: 'M7' }, [{ id: 7, learning: sinFlete }]);
    check('una columna nueva que da un total del resumen no necesita a Luna', x.columnasFactura[6].nueva && columnasPorEstudiar(x).length === 0);
    check('lo que Luna diga de otra columna no cuenta', columnasEstudiadas(json({ columnas: [{ encabezado: 'Otra', campo: 'cargo', enCosto: 'si', nombre: '', explicacion: '', fuente: '' }] }), ['Cargo Logístico']).length === 0);

    // Volver a enseñar el modelo con una factura que no trae la columna: no se pierde.
    const g = await modelosFacturaActions.save(m2.db, 'acme', KEVIN, {
        supplierId: m2.sid,
        modelo: { ...limpiarModelo({ name: 'Factura afecta', quantityUnit: 'cajas', quantityFormat: 'cajas_sueltas', costParts: ['neto', 'flete'] }), id: m2.mid, learning: { ...nuevoA.aprendizaje } },
    });
    const hist = await modelosFacturaActions.historial(m2.db, 'acme', KEVIN, { id: m2.mid });
    check('volver a enseñarlo conserva la columna opcional y deja copia', g.success && g.modelo.learning.columnas.length === 10 && g.modelo.learning.columnas[7].encabezado === 'Cargo Logístico' && hist.historial.length === 2, json(g.modelo?.learning?.columnas?.map((c) => c.encabezado) || g));
    const c = await modelosFacturaActions.columna(m2.db, 'acme', KEVIN, { id: m2.mid, encabezado: 'Adicional', enCosto: 'no' });
    const rec = await cargar(m2, leida('2390599', FILAS_B, PIE_B));
    const p = await pedidoDe(m2, rec.r.pedidoId);
    check('si la empresa recupera el impuesto, sale del costo pero se paga: $715,67 y $71.774', c.success && cerca(rec.r.items[6].costo, 715.67) && rec.r.total === 71774 && resumenDelPedido(p.items, p.total_amount).aparte[0]?.monto === 1560, json([c.error, rec.r.items?.[6], rec.r.total]));
}

// ── 2. Lo que las rodea ─────────────────────────────────────────────────────
console.log('2. Lo demás');
{
    const v = await montar('0053');
    const { r } = await cargar(v, leida('2390512', FILAS_B, PIE_B));
    const sinGuardar = await purchaseActions.supplierOrderFactura(v.db, 'acme', KEVIN, { id: r.pedidoId });
    check('sin la migración 0053: el pedido, el costo y el modelo funcionan igual', r.success && r.total === 71774 && (await aprendidoDe(v)).columnas[8].estado === 'verificada' && sinGuardar.success && sinGuardar.factura === null, json(r.error));
    check('…y el pedido se puede borrar', (await purchaseActions.supplierOrderDelete(v.db, 'acme', KEVIN, { id: r.pedidoId })).success);
    await purchaseActions.supplierOrderDelete(m.db, 'acme', KEVIN, { id: pedidoB });
    check('al borrar un pedido se va su factura', (await purchaseActions.supplierOrderFactura(m.db, 'acme', KEVIN, { id: pedidoB })).factura === null);
    check('la lectura de las APK viejas no cambia: ni celdas ni resumen', !json(pedidoLectura({ imagen: FOTO }).text).includes('celdas'));
    const dos = usarCeldas([{ celdas: ['VINO', '1.000', '315', '50'], neto: 1000, adicional: null }], normalizarColumnas([{ encabezado: 'Descripción' }, { encabezado: 'Neto' }, { encabezado: 'ILA' }, { encabezado: 'Imp. Específico' }]));
    check('dos columnas de impuesto se suman', dos.lineas[0].adicional === 365);
    const fletes = usarCeldas([{ celdas: ['X', '1.000', '100', '50'], neto: 1000, flete: 100 }], normalizarColumnas([{ encabezado: 'Descripción' }, { encabezado: 'Neto' }, { encabezado: 'Flete' }, { encabezado: 'Despacho' }]));
    check('…y dos de flete, aunque el campo traiga solo una', fletes.lineas[0].flete === 150);
    check('Luna no puede poner el precio o la cantidad «en el costo»: ya están en el neto', normalizarColumnas([{ encabezado: 'Precio', campo: 'precio', enCosto: 'si' }])[0].enCosto === 'no');
    check('«Descripción» es la descripción aunque Luna la llame informativa', normalizarColumnas([{ encabezado: 'Descripción', campo: 'informativo', enCosto: 'no' }, { encabezado: 'CIF TOTAL', campo: 'informativo', enCosto: 'no' }]).map((c) => c.campo).join() === 'descripcion,informativo');
    const conTotal = validarFactura({ lectura: lecturaA(), comprension: { ...comprensionA, conceptos: [{ nombre: 'TOTAL', valor: 51782, naturaleza: 'otro', esCosto: 'depende' }] } });
    check('un «TOTAL» que Luna anota como «depende» no deja la factura sin validar', conTotal.validado, json(conTotal.economia.pendientes));
    check('un pedido de antes, sin conceptos, se resume igual', json(resumenDelPedido([{ cost: 1000, quantity: 2, total: 2380, taxRate: 19 }], 2380)) === json({ neto: 2000, impuestos: [], aparte: [], iva: 380, total: 2380 }));
    const armada = reconstruirFactura({ renglones: [{ descripcion: 'X', cantidad: 2, precioLista: 100, neto: 200 }], totales: { neto: 200, total: 238 } });
    check('sin encabezados leídos, la factura se arma con lo que haya', armada.columnas.map((c) => c.encabezado).join() === 'Descripción,Cantidad,Precio,Neto', json(armada));
    const malLeida = controlesDelAdicional([{ neto: 15604, adicional: 1560 }], [{ clave: 'base', valor: 16604, etiqueta: 'AFECTO' }, { clave: 'adicional', valor: 1560, etiqueta: 'I.A.B.A. 10%' }]);
    check('la base mal leída se nota', malLeida.filter((c) => !c.ok).length === 2, json(malLeida));
    check('el IVA nunca se suma solo al costo', efectoDe({ campo: 'iva', enCosto: 'no' }).tono === 'credito');
    const mano = await cargar(v, leida('2390777', [FILAS_B[6], ['9999', 'PRODUCTO QUE NO EXISTE X06', '1/0', '1.000', '', '1.000', '100', '209', '']], [['NETO (=)', '18.276'], ['I.A.B.A. 10%', '1.560'], ['I.V.A 19 %', '3.472'], ['TOTAL', '23.308']]));
    const item = { id: v.ids['Benedictino Sin Gas 500cc'], name: 'Elegido a mano', cost: 183.33, costWithTax: 218, quantity: 6, taxRate: 19, renglon: 2, total: 1309 };
    const ag = await purchaseActions.supplierOrderAddItems(v.db, 'acme', KEVIN, { id: mano.r.pedidoId, items: [item] });
    check('un renglón enganchado a mano entra con su total exacto', ag.success && ag.total_amount === 23308, json([mano.r.total, ag.total_amount]));
    const caja = await purchaseActions.supplierOrderSetItemPack(v.db, 'acme', KEVIN, { id: mano.r.pedidoId, productId: v.ids['Coca Cola Zero Azucar Lata 350cc'], unidades: 2 });
    check('repartir por caja no cambia la plata de un renglón con impuesto', caja.success && caja.total === 23308, json(caja.total));
}

console.log(fallas ? `\n${fallas} FALLA(S)` : '\ntodo OK');
process.exit(fallas ? 1 : 0);
