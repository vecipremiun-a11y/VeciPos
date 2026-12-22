// Facturas Fase 3b: cargar una factura con lo que el modelo aprendió con Luna.
//
// Kevin, 18-dic-2026: «terminas las fases». El modelo de Zona Franca sabe qué
// tasa del impuesto adicional paga cada producto (18 % Inca Kola y Fanta, 10 %
// Coca Cola Zero, Sprite y Aquarius). Al cargar la factura SIGUIENTE de ese
// tipo, el costo de cada producto tiene que llevar su impuesto, comprobado con
// el pie, sin volver a preguntarle a la IA. Prueba:
//   1) el motor: cada renglón con su tasa, productos nuevos (tasa deducida del
//      total, o en duda), un reparto que no da, un impuesto que el modelo no
//      conoce, dos impuestos en la misma factura;
//   2) lo que se le pide al lector: cada impuesto del pie por separado;
//   3) el modelo: viaja con lo aprendido, editarlo no lo borra, la caja de Luna;
//   4) el pedido: costos con el impuesto, la ficha que ya lo suma, las dudas
//      guardadas en el renglón, el neto contra lo impreso;
//   5) la sesión que se retoma: el tope es por etapa y la foto vence sola;
//   6) cargar con Python y una segunda mirada si las cuentas no dan (medido
//      el 18-dic: sin Python el lector inventó 5 de 10 renglones de la factura
//      de Zona Franca; con Python los leyó bien pero equivocó el pie).
// Con un OpenAI de mentira: no gasta nada. Bases locales armadas con las
// migraciones; no toca ninguna real.
//
//   node scripts/optim/test-facturas-fase3b.mjs

import { createClient } from '@libsql/client';
import { readFileSync, readdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { costosConAprendizaje, totalesDelLector, dudasPorRenglon } from '../../src/lib/costoFactura.js';
import { corregirCantidades } from '../../src/lib/cuadreFactura.js';
import {
    ESQUEMA_COLUMNAS, INSTRUCCIONES_COLUMNAS, INSTRUCCIONES_PYTHON, pedidoLectura, queVolverAMirar, pedidoSegundaMirada,
} from '../../api/_lib/lectorFactura.js';
import { textoParaLeer } from '../../src/lib/costoFactura.js';
import {
    modelosFacturaActions, modelosParaLeer, limpiarAprendizaje, limpiarModelo, aprendizajeParaProbar, bultoSegunModelo, claveModelo,
} from '../../api/_lib/modelosFactura.js';
import { supplierOrderFromInvoice, purchaseActions } from '../../api/_lib/purchaseActions.js';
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
const RUT_COCA = rut(96100200);

// ── Lo aprendido con la factura de ejemplo N° 9181274 (Zona Franca) ─────────
// Los mismos datos de la prueba de la Fase 3a: solo datos del proveedor.
const ZF = [
    ['INCA KOLA PET 2.5 1X6', 7822.03, 7822, 18], ['AQUARIUS LIMON 1600CC (1X6)', 6477.27, 6477, 10],
    ['COCA COLA ZERO 591CC (6PZASX 591)', 5909.09, 5909, 10], ['FANTA PET 591 FSUG (6X591)', 5507.62, 5508, 18],
    ['SPRITE PET 0.W. 1.5 LT (6 PZAS.X1.500 CC)', 9091.80, 9092, 10], ['FANTA PET 1500 FSUG (6X1500)', 8475.42, 8475, 18],
    ['INCA KOLA PET 1.5 LTS 6PZAS X 1500 CC', 8475.42, 8475, 18], ['FANTA PET 2500 FSUG (2500X6)', 7530.08, 7530, 18],
    ['COCA COLA ZERO PET 3 LT.(6 PZAS.X3.000 CC.)', 12727.27, 12727, 10], ['FANTA PET 3000 FSUG (6X3000)', 11864.40, 11864, 18],
];
const LECTURA_ZF = {
    documento: { tipo: 'FACTURA', numero: '9181274', emisor: 'EMBOTELLADORA IQUIQUE S.A.', rutEmisor: RUT_COCA, operacion: 'Venta en Zona Franca', leyendas: [] },
    columnas: [{ encabezado: 'CIF TOTAL', contiene: 'valor aduanero en dólares' }],
    renglones: ZF.map(([d, p, n]) => ({
        codigo: null, descripcion: d, cantidad: 1, sueltas: null, precioLista: p, descuentoPct: null, neto: n, flete: null,
        ivaMonto: null, adicional: null, unidadMedida: 'SET', empaque: '', otros: [], dudas: [], costo: n, totalLinea: n,
    })),
    totales: [
        { etiqueta: 'TOTAL ($)', clave: 'neto', valor: 83879 },
        { etiqueta: 'IMPUESTOS ADICIONALES', clave: 'adicional', valor: 12363 },
        { etiqueta: 'TOTAL A PAGAR ($)', clave: 'total', valor: 96242 },
    ],
};
const IABA = { clave: 'iaba', nombre: 'Impuesto adicional a bebidas analcohólicas', ley: 'Art. 42 a) DL 825', esIva: false, porRenglonImpreso: false, base: 'neto', etiquetaTotal: 'IMPUESTOS ADICIONALES', tasas: [], recuperable: 'no', porQueRecuperable: '', verificado: true };
const COMPRENSION_ZF = {
    mensaje: 'Listo.', operacion: { tipo: 'Zona Franca', regimen: '', explicacion: '' }, conceptos: [],
    impuestos: [IABA],
    renglones: ZF.map((z, i) => ({ renglon: i + 1, unidadMedida: 'caja', unidadesPorCaja: 6, impuestos: [{ clave: 'iaba', tasa: z[3], motivo: z[3] === 18 ? 'más de 15 g de azúcar por 240 ml' : 'sin azúcar' }] })),
    costo: { incluyeFlete: true, explicacion: '' }, incognitas: [], preguntas: [],
    modelo: { nombre: 'Zona franca', comoReconocerla: 'CIF TOTAL', cantidadEn: 'cajas', formatoCantidad: 'numero', ivaModo: 'exenta', preciosConIva: false, noCargar: '', notas: '' },
    conocimiento: { formato: [], comercial: [], tributario: [], empresa: ['El comercio no recupera el impuesto adicional a las bebidas: es costo.'] },
    fuentes: [],
};
const SESION_ZF = { lectura: LECTURA_ZF, comprension: COMPRENSION_ZF, historial: [] };
const APRENDIDO_ZF = limpiarAprendizaje(SESION_ZF);

// La factura SIGUIENTE de Zona Franca, como la devuelve el lector (con otras
// cantidades). Neto 51.371; impuesto: 2.816 + 648 + 2.974 + 1.273 = 7.711.
const L = (descripcion, cantidad, precioLista, neto, extra = {}) => ({
    codigo: null, descripcion, cantidad, sueltas: null, precioLista, descuentoPct: null, neto, flete: null,
    ivaMonto: null, adicional: null, costo: neto / cantidad, totalLinea: neto, empaque: '', iva: 0, ...extra,
});
const SIGUIENTE = [
    L('INCA KOLA PET 2.5 1X6', 2, 7822.03, 15644),
    L('AQUARIUS LIMON 1600CC (1X6)', 1, 6477.27, 6477),
    L('FANTA PET 591 FSUG (6X591)', 3, 5507.62, 16523),
    L('COCA COLA ZERO PET 3 LT.(6 PZAS.X3.000 CC.)', 1, 12727.27, 12727),
];
const TOTALES_SIG = { lista: null, descuentos: null, fletes: null, neto: 51371, iva: null, adicional: 7711, total: 59082 };
const POR_UNIDAD_SIG = [1538.33, 1187.5, 1083.17, 2333.33];

// ── 1. El motor ─────────────────────────────────────────────────────────────
console.log('1. El motor: lo aprendido en la factura siguiente');
{
    check('lo aprendido trae la tasa de cada producto', APRENDIDO_ZF.estado === 'validado' && APRENDIDO_ZF.productos[0].impuestos[0].tasa === 18);
    const lineas = corregirCantidades(SIGUIENTE).lineas;
    const r = costosConAprendizaje({ lineas, totales: TOTALES_SIG, aprendizaje: APRENDIDO_ZF, exenta: true });
    check('cada producto se reconoce por su descripción', r.renglones.every((x) => x.conocido), json(r.renglones));
    check('…con la tasa que aprendió: 18 % Inca Kola y Fanta, 10 % Aquarius y Coca Cola Zero',
        json(r.filas.map((f) => f.impuestos[0]?.tasa)) === json([18, 10, 18, 10]), json(r.filas.map((f) => f.impuestos)));
    check('…el reparto da los $7.711 impresos', r.impuestos[0]?.ok && r.impuestos[0].repartido === 7711 && r.impuestos[0].impreso === 7711, json(r.impuestos));
    check('…sin dudas', r.estado === 'ok' && !r.dudas.length, json(r.dudas));
    check('…costo = neto + impuesto (Inca Kola 2 cajas: $15.644 + $2.816 = $18.460)', r.filas[0].costo === 18460 && r.filas[0].noRecuperables === 2816);
    check('…por unidad, con la caja de 6 que vio Luna', r.filas.every((f, i) => cerca(f.costoUnidad, POR_UNIDAD_SIG[i])), json(r.filas.map((f) => f.costoUnidad)));
    check('…la caja aprendida viaja por renglón', r.renglones.every((x) => x.unidadesPorCaja === 6));

    const conCodigo = { ...APRENDIDO_ZF, productos: APRENDIDO_ZF.productos.map((p, i) => ({ ...p, codigo: `C${i}` })) };
    const otroNombre = lineas.map((l, i) => ({ ...l, codigo: ['C0', 'C1', 'C3', 'C8'][i], descripcion: `${l.descripcion} NUEVA ETIQUETA` }));
    const rc = costosConAprendizaje({ lineas: otroNombre, totales: TOTALES_SIG, aprendizaje: conCodigo, exenta: true });
    check('con código, se reconoce aunque cambie la descripción', rc.renglones.every((x) => x.conocido) && rc.estado === 'ok', json(rc.dudas));
    const tildes = lineas.map((l, i) => (i === 1 ? { ...l, descripcion: 'aquarius limón 1600cc 1x6' } : l));
    check('…y la descripción sin importar mayúsculas, tildes ni signos', costosConAprendizaje({ lineas: tildes, totales: TOTALES_SIG, aprendizaje: APRENDIDO_ZF, exenta: true }).renglones[1].conocido);

    // Un producto que no estaba en la factura de ejemplo: Sprite Zero (paga 10 %).
    const nuevo = [...lineas, L('SPRITE ZERO PET 1.5 LT (6X1500)', 1, 9091.80, 9092)];
    const rn = costosConAprendizaje({ lineas: nuevo, totales: { ...TOTALES_SIG, neto: 60463, adicional: 8620 }, aprendizaje: APRENDIDO_ZF, exenta: true });
    check('producto nuevo: su tasa se deduce del total impreso (10 %)', rn.nuevos[0]?.estado === 'deducido' && rn.nuevos[0].tasas[0].tasa === 10 && rn.filas[4].impuestos[0]?.monto === 909, json(rn.nuevos));
    check('…se avisa para confirmarla, sin frenar', rn.estado === 'ok' && rn.avisos.some((t) => t.includes('SPRITE ZERO') && t.includes('10 %')), json([rn.avisos, rn.dudas]));
    check('…y el reparto completo da lo impreso', rn.impuestos[0].ok && rn.impuestos[0].repartido === 8620);
    const agua = [...lineas, L('BENEDICTINO SIN GAS 1500 (6X1500)', 1, 4348, 4348)];
    const ra = costosConAprendizaje({ lineas: agua, totales: TOTALES_SIG, aprendizaje: APRENDIDO_ZF, exenta: true });
    check('un producto nuevo que no paga (agua): se deduce que no paga', ra.nuevos[0]?.estado === 'deducido' && ra.nuevos[0].tasas[0].tasa === 0 && !ra.filas[4].impuestos.length && ra.estado === 'ok', json([ra.nuevos, ra.dudas]));
    const dos = [...lineas, L('NUEVA A', 1, 1000, 1000), L('NUEVA B', 1, 1000, 1000)];
    const rd = costosConAprendizaje({ lineas: dos, totales: { ...TOTALES_SIG, adicional: 7711 + 280 }, aprendizaje: APRENDIDO_ZF, exenta: true });
    check('dos nuevos que cuadran de dos formas (10+18 o 18+10): no se adivina, quedan en duda',
        rd.estado === 'dudas' && rd.nuevos.every((n) => n.estado === 'sin_tasa') && rd.dudas.filter((d) => d.renglon >= 5).length === 2, json(rd.dudas));
    check('…su costo entra sin el impuesto, y lo dice', rd.filas[4].costo === 1000 && rd.dudas.some((d) => d.texto.includes('Su costo entró sin ese impuesto')));

    const mal = costosConAprendizaje({ lineas, totales: { ...TOTALES_SIG, adicional: 7700 }, aprendizaje: APRENDIDO_ZF, exenta: true });
    check('el pie dice otra cosa: duda en cada producto con ese impuesto', mal.estado === 'dudas' && mal.dudas.length === 4 && mal.dudas[0].texto.includes('7.700'), json(mal.dudas));
    const sinPie = costosConAprendizaje({ lineas, totales: { ...TOTALES_SIG, adicional: null }, aprendizaje: APRENDIDO_ZF, exenta: true });
    check('el pie no muestra el impuesto: no se puede comprobar, duda', sinPie.estado === 'dudas' && sinPie.dudas.every((d) => d.texto.includes('no muestra el total')), json(sinPie.dudas));

    // El modelo con IVA (sin impuesto adicional) y una factura que sí lo trae.
    const conIva = limpiarAprendizaje({
        lectura: { renglones: [{ descripcion: 'POWERADE ROJO X06 PET 850 CC', cantidad: 1, precioLista: 3785, descuentoPct: 26.64, neto: 2777, flete: 1257, ivaMonto: 766, dudas: [] }], totales: [{ etiqueta: 'NETO', clave: 'neto', valor: 2777 }] },
        comprension: {
            ...COMPRENSION_ZF,
            impuestos: [{ clave: 'iva', nombre: 'IVA', esIva: true, porRenglonImpreso: true, base: 'neto_flete', etiquetaTotal: 'I.V.A. 19%', tasas: [], recuperable: 'si', verificado: true }],
            renglones: [{ renglon: 1, unidadMedida: 'caja', unidadesPorCaja: 6, impuestos: [{ clave: 'iva', tasa: 19, motivo: '' }] }],
        },
        historial: [],
    });
    const powerade = [L('POWERADE ROJO X06 PET 850 CC', 1, 3785, 2777, { descuentoPct: 26.64, flete: 1257, ivaMonto: 766, iva: 19 })];
    const ri = costosConAprendizaje({ lineas: powerade, totales: { neto: 4034, iva: 766, total: 4800 }, aprendizaje: conIva });
    check('con IVA: el costo es neto + flete y el IVA se recupera (sin dudas)', ri.filas[0].costo === 4034 && ri.filas[0].recuperables === 766 && ri.estado === 'ok', json([ri.filas[0], ri.dudas]));
    const ri2 = costosConAprendizaje({ lineas: powerade, totales: { neto: 4034, iva: 766, adicional: 500, total: 5300 }, aprendizaje: conIva });
    check('…si el pie trae un impuesto que el modelo no conoce: duda en toda la factura', ri2.estado === 'dudas' && ri2.dudas[0].renglon == null && ri2.dudas[0].texto.includes('que el modelo no conoce'), json(ri2.dudas));
    const nuevoIva = costosConAprendizaje({ lineas: [...powerade, L('AGUA NUEVA X06', 1, 2000, 2000, { flete: 300, ivaMonto: 437, iva: 19 })], totales: { neto: 6334, iva: 1203 }, aprendizaje: conIva });
    check('…un producto nuevo sin impuestos especiales no tiene nada que dudar', nuevoIva.estado === 'ok' && nuevoIva.filas[1].costo === 2300, json(nuevoIva.dudas));

    // Dos impuestos en la misma factura (como la de CCU: cerveza y bebidas).
    const dosImp = limpiarAprendizaje({
        lectura: { renglones: [{ descripcion: 'CERVEZA X6', cantidad: 1, precioLista: 10000, neto: 10000, dudas: [] }, { descripcion: 'BEBIDA X6', cantidad: 1, precioLista: 5000, neto: 5000, dudas: [] }], totales: [] },
        comprension: {
            ...COMPRENSION_ZF,
            impuestos: [{ ...IABA, clave: 'ila', nombre: 'ILA cerveza', etiquetaTotal: 'ILA 20,5 %' }, { ...IABA, etiquetaTotal: 'IMPUESTOS ADICIONALES' }],
            renglones: [
                { renglon: 1, unidadMedida: 'caja', unidadesPorCaja: 6, impuestos: [{ clave: 'ila', tasa: 20.5, motivo: '' }] },
                { renglon: 2, unidadMedida: 'caja', unidadesPorCaja: 6, impuestos: [{ clave: 'iaba', tasa: 18, motivo: '' }] },
            ],
        },
        historial: [],
    });
    const ccu = [L('CERVEZA X6', 2, 10000, 20000), L('BEBIDA X6', 1, 5000, 5000)];
    const separados = costosConAprendizaje({ lineas: ccu, totales: { neto: 25000, adicional: 5000 }, impuestosPie: [{ etiqueta: 'ILA 20,5 %', valor: 4100 }, { etiqueta: 'IABA 18 %', valor: 900 }], aprendizaje: dosImp, exenta: true });
    check('dos impuestos con su total cada uno: se comprueba cada reparto', separados.estado === 'ok' && separados.impuestos.length === 2 && separados.impuestos.every((i) => i.ok), json(separados.impuestos));
    const malSep = costosConAprendizaje({ lineas: ccu, totales: { neto: 25000, adicional: 5000 }, impuestosPie: [{ etiqueta: 'ILA 20,5 %', valor: 4500 }, { etiqueta: 'IABA 18 %', valor: 500 }], aprendizaje: dosImp, exenta: true });
    check('…si cada uno no da, se nota aunque la suma sí dé', malSep.estado === 'dudas' && malSep.impuestos.every((i) => !i.ok), json(malSep.impuestos));
    const juntos = costosConAprendizaje({ lineas: ccu, totales: { neto: 25000, adicional: 5000 }, aprendizaje: dosImp, exenta: true });
    check('…con una sola cifra en el pie, se comparan juntos', juntos.estado === 'ok' && juntos.impuestos.length === 1 && juntos.impuestos[0].ok && juntos.impuestos[0].repartido === 5000, json(juntos.impuestos));

    check('los totales del lector, como los lee el motor', json(totalesDelLector({ neto: 100, iva: null, adicional: 19, total: 119 }).map((t) => t.clave)) === json(['neto', 'total', 'adicional']));
    check('…con los impuestos del pie por separado, en vez de la suma', totalesDelLector({ adicional: 5 }, [{ etiqueta: 'A', valor: 2 }, { etiqueta: 'B', valor: 3 }]).filter((t) => t.clave === 'adicional').length === 2);
    const porR = dudasPorRenglon({ dudas: [{ renglon: 2, texto: 'x' }, { renglon: null, texto: 'general' }] });
    check('las dudas de un renglón llevan también las generales', porR(2) === 'x general' && porR(1) === 'general');
    check('sin nada aprendido no rompe', costosConAprendizaje({ lineas }).estado === 'ok');
}

// ── 2. Lo que se le pide al lector ──────────────────────────────────────────
console.log('2. Lo que se le pide al lector');
{
    const pie = ESQUEMA_COLUMNAS.properties.impuestosPie;
    check('el lector devuelve cada impuesto del pie por separado', ESQUEMA_COLUMNAS.required.includes('impuestosPie') && pie.type === 'array'
        && json(pie.items.required) === json(['etiqueta', 'valor']) && pie.items.additionalProperties === false);
    check('…y la suma sigue en totales.adicional (lo de la Fase 2b no cambia)', ESQUEMA_COLUMNAS.properties.totales.required.includes('adicional'));
    check('…las instrucciones lo piden', /impuestosPie/.test(INSTRUCCIONES_COLUMNAS) && pedidoLectura({ imagen: 'data:image/jpeg;base64,AA', columnas: true }).instructions.includes('impuestosPie'));
    check('la lectura de siempre (APK vieja) no lo pide', !pedidoLectura({ imagen: 'data:image/jpeg;base64,AA' }).text.format.schema.properties.impuestosPie);
}

// ── 3 y 4. El modelo y el pedido ────────────────────────────────────────────
async function base(hasta = '9999') {
    const dir = mkdtempSync(join(tmpdir(), 'fase3b-'));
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
async function proveedor(db, nombre, ruts = null) {
    const r = await db.execute({ sql: "INSERT INTO suppliers (name, company_id, status, rut) VALUES (?, 'acme', 'active', ?) RETURNING id", args: [nombre, ruts] });
    return { id: Number(r.rows[0].id), name: nombre };
}
async function producto(db, nombre, costo) {
    const r = await db.execute({
        sql: `INSERT INTO products (company_id, name, sku, price, cost, stock, unit, tax_rate, category, units_per_box)
              VALUES ('acme', ?, ?, 2000, ?, 0, 'Und', 19, 'Bebidas', 0) RETURNING id`,
        args: [nombre, `sku-${nombre.slice(0, 20)}`, costo],
    });
    return Number(r.rows[0].id);
}

console.log('3. El modelo con lo aprendido');
const db = await base();
const coca = await proveedor(db, 'Coca Cola', RUT_COCA);
const g = await modelosFacturaActions.save(db, 'acme', KEVIN, { supplierId: coca.id, modelo: { ...limpiarModelo({ name: 'Zona franca', quantityUnit: 'cajas', taxMode: 'exenta', costParts: ['neto'] }), learning: SESION_ZF } });
{
    check('el modelo de Zona Franca queda validado y activo', g.success && g.modelo.active && g.modelo.learning?.estado === 'validado', json(g).slice(0, 200));
    const leer = await modelosParaLeer(db, 'acme');
    check('el lector lo recibe CON lo aprendido', leer[0]?.learning?.productos?.length === 10 && leer[0].learning.impuestos[0].clave === 'iaba');
    // Lo que manda la pantalla al editar: el modelo entero, con lo aprendido ya guardado.
    const ed = await modelosFacturaActions.save(db, 'acme', KEVIN, { supplierId: coca.id, modelo: { ...g.modelo, notes: 'nota nueva' } });
    check('editar el modelo desde la pantalla no borra lo aprendido ni lo desactiva', ed.success && !ed.enRevision && ed.modelo.active
        && ed.modelo.learning?.estado === 'validado' && ed.modelo.learning.productos.length === 10 && ed.modelo.notes === 'nota nueva', json(ed).slice(0, 300));
    check('…lo guardado no se vuelve a escribir (no viene de una sesión)', limpiarModelo({ name: 'x', learning: g.modelo.learning }).learning === undefined);
    const prueba = aprendizajeParaProbar(g.modelo.learning);
    check('para probar un modelo guardado: lo aprendido, limpio', prueba?.productos?.length === 10 && prueba.impuestos[0].recuperable === 'no' && prueba.costo.incluyeFlete === true);
    check('…una sesión no pasa por ahí (se valida al guardar)', aprendizajeParaProbar(SESION_ZF) === null && aprendizajeParaProbar(null) === null);

    const bulto = { unidades: 7, seguro: false, motivo: 'el costo guardado da ese factor' };
    check('la caja de Luna (6) manda sobre un factor de costo que no es (7)', bultoSegunModelo(bulto, { cost: 1303.67, units_per_box: 0 }, 9230, 'cajas', '', 'INCA KOLA PET 2.5 1X6', 6)?.unidades === 6);
    check('…también si el modelo no dice «en cajas»', bultoSegunModelo(bulto, { cost: 1303.67, units_per_box: 0 }, 9230, 'renglon', '', 'x', 6)?.unidades === 6);
    check('…la caja guardada a mano va primero', bultoSegunModelo(null, { cost: 1303.67, units_per_box: 6 }, 9230, 'cajas', '', 'x', 12)?.unidades === 6);
    check('…sin caja de Luna, todo como antes', bultoSegunModelo(bulto, { cost: 1303.67 }, 9230, 'renglon', '', 'x') === bulto);

    const vieja = await base('0052');
    const cv = await proveedor(vieja, 'Coca Cola', RUT_COCA);
    await modelosFacturaActions.save(vieja, 'acme', KEVIN, { supplierId: cv.id, modelo: { name: 'Con IVA', costParts: ['neto', 'flete'] } });
    const lv = await modelosParaLeer(vieja, 'acme');
    check('sin la 0052 el lector sigue recibiendo los modelos (sin lo aprendido)', lv.length === 1 && lv[0].learning === undefined && json(lv[0].costParts) === json(['neto', 'flete']));
}

console.log('4. El pedido con lo aprendido');
{
    const ids = [];
    for (const [d, , n] of ZF) ids.push(await producto(db, d, Math.round((n / 6) * 100) / 100));
    const modelos = await modelosParaLeer(db, 'acme');
    const clave = claveModelo(modelos[0]);
    const cargar = (extra = {}) => supplierOrderFromInvoice(db, 'acme', KEVIN, {
        proveedor: 'EMBOTELLADORA IQUIQUE S.A.', rut: RUT_COCA, lineas: SIGUIENTE, numeroFactura: '9200001',
        modelos, modeloElegido: clave, totales: TOTALES_SIG, ...extra,
    });

    const r = await cargar({ simular: true });
    check('el pedido usa el modelo con lo aprendido', r.success && r.modeloFactura?.conAprendizaje && r.costoAprendido?.estado === 'ok', json(r.costoAprendido));
    check('…cada producto por unidad, con la caja de 6 y su impuesto', r.items.every((i, k) => cerca(i.costo, POR_UNIDAD_SIG[k]) && i.unidadesPorCaja === 6), json(r.items.map((i) => [i.costo, i.unidadesPorCaja])));
    check('…la cantidad en unidades (Inca Kola: 2 cajas = 12)', r.items[0].cantidad === 12 && r.items[2].cantidad === 18);
    check('…se ve qué impuesto entró y con qué tasa', r.items[0].impuestos?.[0]?.tasa === 18 && r.items[0].impuestos[0].monto === 2816);
    check('…el costo de la factura: neto + impuesto = $59.082', cerca(r.totalNeto, 59082, 1) && r.impuestosEnCosto === 7711, `${r.totalNeto} ${r.impuestosEnCosto}`);
    // El pedido redondea el costo con IVA de cada unidad al peso, como siempre (en Compras se recalcula sin redondear).
    check('…exenta: el total del pedido es el mismo, salvo el redondeo al peso por unidad', cerca(r.total, 59082, r.items.reduce((t, i) => t + i.cantidad, 0) * 0.5), r.total);
    check('…sin dudas en ningún renglón', !r.items.some((i) => i.dudaCosto));

    // La ficha de la Fanta ya suma el impuesto en «Otros impuestos».
    await db.execute({ sql: 'UPDATE products SET extra_taxes = ? WHERE id = ?', args: [JSON.stringify([{ name: 'IABA', rate: 18 }]), ids[3]] });
    const f = await cargar({ simular: true });
    const fanta = f.items[2];
    check('si la ficha ya suma el impuesto, no se cuenta dos veces: entra sin él', cerca(fanta.costo, 16523 / 18) && !fanta.impuestos, json(fanta));
    check('…y se avisa', f.costoAprendido.enFicha.some((x) => x.producto === 'FANTA PET 591 FSUG (6X591)' && x.impuesto === 2974), json(f.costoAprendido.enFicha));
    check('…los demás siguen con su impuesto', cerca(f.items[0].costo, 1538.33) && f.impuestosEnCosto === 7711 - 2974);
    await db.execute({ sql: 'UPDATE products SET extra_taxes = NULL WHERE id = ?', args: [ids[3]] });

    // El pie no da: el pedido se crea igual, con la duda en cada renglón.
    const m = await cargar({ totales: { ...TOTALES_SIG, adicional: 7700 } });
    check('si el reparto no da con el pie, el pedido se crea igual', m.success && m.pedidoId > 0);
    check('…con la duda en cada producto', m.items.every((i) => i.dudaCosto?.includes('7.700')) && m.costoAprendido.estado === 'dudas');
    const guardado = JSON.parse((await db.execute({ sql: 'SELECT items FROM supplier_orders WHERE id = ?', args: [m.pedidoId] })).rows[0].items);
    check('…y la duda queda guardada en el pedido, para pedir revisarla al pasar a compra', guardado.every((i) => i.dudaCosto));
    const add = await purchaseActions.supplierOrderAddItems(db, 'acme', KEVIN, { id: m.pedidoId, items: [{ id: ids[5], name: 'x', cost: 1, quantity: 1, taxRate: 0, dudaCosto: 'revisar' }] });
    check('enganchar a mano un renglón con duda la conserva', add.success && add.items.find((i) => i.id === ids[5])?.dudaCosto === 'revisar');

    // Un producto que no está en lo aprendido ni en el catálogo: queda afuera con su costo y su duda.
    const conNuevos = await cargar({
        simular: true,
        lineas: [...SIGUIENTE, L('NUEVA A', 1, 1000, 1000), L('NUEVA B', 1, 1000, 1000)],
        totales: { ...TOTALES_SIG, adicional: 7711 + 280 },
    });
    check('afuera del catálogo, el renglón nuevo lleva su duda', conNuevos.sinEmparejar.length === 2 && conNuevos.sinEmparejar.every((x) => x.dudaCosto), json(conNuevos.sinEmparejar));

    // Sin lo aprendido (modelo de la Fase 2b): como antes.
    const otro = await proveedor(db, 'CCU', rut(76555444));
    await modelosFacturaActions.save(db, 'acme', KEVIN, { supplierId: otro.id, modelo: { name: 'Normal', costParts: ['neto'] } });
    const todos = await modelosParaLeer(db, 'acme');
    const normal = todos.find((x) => x.name === 'Normal');
    const s = await supplierOrderFromInvoice(db, 'acme', KEVIN, {
        proveedor: 'CCU', rut: rut(76555444), lineas: SIGUIENTE.slice(0, 1), modelos: todos, modeloElegido: claveModelo(normal), totales: TOTALES_SIG, simular: true,
    });
    check('un modelo sin lo aprendido carga como en la Fase 2b (sin impuesto, sin dudas)', s.success && !s.costoAprendido && !s.modeloFactura.conAprendizaje && s.impuestosEnCosto === 0, json(s.costoAprendido));
}

// ── El lector de punta a punta, con un OpenAI de mentira ────────────────────
function openaiDeMentira() {
    const respuestas = new Map();
    const llamadas = { create: [], files: [], borrados: [], cancel: 0 };
    return {
        llamadas, respuestas,
        files: {
            create: async (p) => { llamadas.files.push(p); return { id: `file-${llamadas.files.length}` }; },
            delete: async (id) => { llamadas.borrados.push(id); },
        },
        responses: {
            create: async (p) => {
                llamadas.create.push(p);
                const id = `resp_${llamadas.create.length}`;
                respuestas.set(id, { id, status: 'queued', output: [], usage: null });
                return { id, status: 'queued' };
            },
            retrieve: async (id) => ({ ...respuestas.get(id) }),
            cancel: async () => { llamadas.cancel++; },
        },
        terminar(id, texto) {
            respuestas.set(id, { id, status: 'completed', output_text: texto, output: [], usage: { input_tokens: 5000, output_tokens: 2000, input_tokens_details: { cached_tokens: 0 } } });
        },
    };
}
const FOTO = 'data:image/jpeg;base64,' + Buffer.from('foto de prueba').toString('base64');
{
    const ai = openaiDeMentira();
    const pedido = await armarPedido(db, 'acme', 'leer', { imagen: FOTO });
    const e = await encargar(db, KEVIN, 'acme', 'leer', null, pedido, ai);
    check('el lector recibe los modelos con lo que saben (las tasas por producto)', ai.llamadas.create[0].instructions.includes('18 % a INCA KOLA PET 2.5 1X6'));
    const modelos = await modelosParaLeer(db, 'acme');
    ai.terminar('resp_1', JSON.stringify({
        proveedor: 'EMBOTELLADORA IQUIQUE S.A.', rutEmisor: RUT_COCA, numeroFactura: '9200002', fecha: '2026-12-18', totalNeto: 51371,
        lineas: SIGUIENTE, totales: TOTALES_SIG, impuestosPie: [{ etiqueta: 'IMPUESTOS ADICIONALES', valor: 7711 }],
        modelo: claveModelo(modelos.find((x) => x.name === 'Zona franca')),
    }));
    const s = await estadoDelTrabajo(db, KEVIN, 'acme', e.trabajo, ai);
    check('cargar la factura: pedido creado con el costo con impuesto', s.success && s.pedidoId > 0 && cerca(s.items[0].costo, 1538.33), json(s).slice(0, 300));
    check('…el neto impreso cuadra con lo cargado (el impuesto no cuenta como faltante)', s.factura.diferencia === 0 && s.impuestosEnCosto === 7711, json(s.factura));
    check('…y vuelve lo que se armó con lo aprendido', s.costoAprendido?.estado === 'ok' && s.costoAprendido.impuestos[0].repartido === 7711);

    // «Probar» con la sesión todavía sin guardar.
    const p2 = await armarPedido(db, 'acme', 'probar', { imagen: FOTO, prov: coca, modelo: { name: 'Prueba', quantityUnit: 'cajas', taxMode: 'exenta', learning: SESION_ZF } });
    check('probar un modelo de una sesión: viaja con lo aprendido', p2.guardar.modelo.learning?.productos?.length === 10);
    const p3 = await armarPedido(db, 'acme', 'probar', { imagen: FOTO, prov: coca, modelo: { ...g.modelo } });
    check('…y uno ya guardado, con lo que tenía', p3.guardar.modelo.learning?.productos?.length === 10 && p3.guardar.modelo.learning.estado === 'validado');
}

// ── 5. La sesión que se retoma ──────────────────────────────────────────────
console.log('5. La sesión que se retoma');
{
    const ai = openaiDeMentira();
    const pedido = await armarPedido(db, 'acme', 'aprender', { imagen: FOTO, prov: coca, sesion: {} });
    const e = await encargar(db, KEVIN, 'acme', 'aprender', coca.id, pedido, ai);
    check('la foto vence sola en OpenAI al día siguiente, aunque se abandone la sesión',
        ai.llamadas.files[0].expires_after?.anchor === 'created_at' && ai.llamadas.files[0].expires_after.seconds === 86400, json(ai.llamadas.files[0].expires_after));
    const hace = (min) => new Date(Date.now() - min * 60_000).toISOString();
    await db.execute({ sql: 'UPDATE ai_invoice_jobs SET created_at = ?, updated_at = ? WHERE id = ?', args: [hace(40), hace(2), e.trabajo] });
    const s = await estadoDelTrabajo(db, KEVIN, 'acme', e.trabajo, ai);
    check('una sesión de hace 40 min con la etapa encargada hace 2: sigue esperando', s.pendiente && ai.llamadas.cancel === 0, json(s));
    await db.execute({ sql: 'UPDATE ai_invoice_jobs SET updated_at = ? WHERE id = ?', args: [hace(16), e.trabajo] });
    const t = await estadoDelTrabajo(db, KEVIN, 'acme', e.trabajo, ai);
    check('…una etapa que lleva más de 15 min: se corta y se borra la foto', !t.success && /tardó demasiado/.test(t.error) && ai.llamadas.cancel === 1 && ai.llamadas.borrados.includes('file-1'), json(t));
}

// ── 6. Cargar con Python y la segunda mirada ────────────────────────────────
console.log('6. Cargar con Python y la segunda mirada');
{
    // Como leyó el lector con Python la factura real el 18-dic: «FS06» donde Luna leyó «FSUG».
    const leidas = ['INCA KOLA PET 2.5 1X6', 'AQUARIUS LIMON 1600CC (1X6)', 'COCA COLA ZERO 591CC (6PZASX 591)', 'FANTA PET 591 FS06 (6X591)',
        'SPRITE PET O.W. 1.5 LT (6 PZAS.X1.500 CC)', 'FANTA PET 1500 FS06 (6X1500)', 'INCA KOLA PET 1.5 LTS 6PZAS X 1500 CC', 'FANTA PET 2500 FS06 (2500X6)',
        'COCA COLA ZERO PET 3 LT.(6 PZAS.X3.000 CC.)', 'FANTA PET 3000 FS06 (6X3000)'];
    const real = ZF.map(([, precio, neto], i) => L(leidas[i], 1, precio, neto));
    const mot = costosConAprendizaje({ lineas: real, totales: { neto: 83879, adicional: 12363, total: 96242 }, aprendizaje: APRENDIDO_ZF, exenta: true });
    check('lo que lee el lector («FS06», «O.W.») se reconoce por parecido: los 10', mot.renglones.every((r) => r.conocido) && mot.renglones.filter((r) => r.como === 'parecido').length === 5, json(mot.renglones.map((r) => r.como)));
    check('…con la tasa de cada uno: el reparto da los $12.363', mot.estado === 'ok' && mot.impuestos[0].repartido === 12363, json(mot.impuestos));
    check('…y se ve con qué producto aprendido se emparejó', mot.renglones[3].aprendidoComo === 'FANTA PET 591 FSUG (6X591)' && mot.renglones[3].parecido >= 0.85);
    const otroTamano = costosConAprendizaje({ lineas: [L('FANTA PET 1000 FSUG (6X1000)', 1, 6000, 6000)], totales: { adicional: 1080 }, aprendizaje: APRENDIDO_ZF, exenta: true });
    check('un tamaño que no estaba no se confunde con otro: es nuevo (y su tasa se deduce)', !otroTamano.renglones[0].conocido && otroTamano.nuevos[0].tasas[0]?.tasa === 18, json(otroTamano.renglones));
    const regular = costosConAprendizaje({ lineas: [L('COCA COLA 591CC (6PZASX 591)', 1, 5909.09, 5909)], totales: { adicional: 1064 }, aprendizaje: APRENDIDO_ZF, exenta: true });
    check('…ni la Coca Cola regular con la Zero (85 % parecidas, otra tasa): es nueva y paga 18 %', !regular.renglones[0].conocido && regular.nuevos[0].tasas[0]?.tasa === 18, json([regular.renglones, regular.nuevos]));

    check('lo aprendido guarda cómo se llama cada total del pie (sin los montos)', json(APRENDIDO_ZF.pie) === json([
        { etiqueta: 'TOTAL ($)', clave: 'neto' }, { etiqueta: 'IMPUESTOS ADICIONALES', clave: 'adicional' }, { etiqueta: 'TOTAL A PAGAR ($)', clave: 'total' },
    ]), json(APRENDIDO_ZF.pie));
    check('…y se lo dice al lector', textoParaLeer(APRENDIDO_ZF).includes('«TOTAL ($)» es el NETO'), textoParaLeer(APRENDIDO_ZF));

    const modelo = { ...g.modelo, supplierName: 'Coca Cola', supplierRuts: [RUT_COCA] };
    const leido = { modelo: claveModelo(modelo), lineas: real, totales: { neto: null, adicional: 12533, total: 96412 }, impuestosPie: [{ etiqueta: 'Impto.Adic.', valor: 12533 }] };
    const obs = queVolverAMirar(leido, [modelo]);
    check('el pie mal leído ($12.533): se pide volver a mirarlo, con la cuenta', obs.some((o) => o.includes('12.363') && o.includes('12.533')), json(obs));
    check('…y el neto que no copió, con el nombre que tiene en esta factura', obs.some((o) => o.includes('«TOTAL ($)»')), json(obs));
    check('bien leída: no hay nada que volver a mirar', queVolverAMirar({ ...leido, totales: { neto: 83879, adicional: 12363, total: 96242 }, impuestosPie: [{ etiqueta: 'IMPUESTOS ADICIONALES', valor: 12363 }] }, [modelo]).length === 0);
    const sinModelo = queVolverAMirar({ lineas: real, totales: { neto: 90000, total: 1 } }, []);
    check('sin modelo aprendido, una suma que no da no frena (fletes y envases quedan afuera)', sinModelo.length === 0, json(sinModelo));
    const renglonMal = queVolverAMirar({ lineas: real.map((l, i) => (i === 0 ? { ...l, neto: 7000 } : l)), totales: {} }, []);
    check('…pero un renglón que no da con su propio precio, sí', renglonMal.length === 1 && renglonMal[0].includes('Renglón 1'), json(renglonMal));

    const base = pedidoLectura({ archivo: 'file-9', modelos: [modelo], columnas: true });
    check('con la foto subida, el lector usa Python y la ve como archivo', base.tools?.[0]?.type === 'code_interpreter' && base.tools[0].container.file_ids[0] === 'file-9'
        && base.input[0].content[1].file_id === 'file-9' && base.instructions.includes(INSTRUCCIONES_PYTHON));
    check('…y le pide copiar el pie dígito por dígito, sin sacarlo de los renglones', /dígito por dígito/.test(INSTRUCCIONES_PYTHON) && /no los saques sumando/.test(INSTRUCCIONES_PYTHON));
    const sm = pedidoSegundaMirada({ base, previo: 'resp_1', observaciones: obs });
    check('la segunda mirada sigue la lectura anterior, con Python y el mismo esquema', sm.previous_response_id === 'resp_1' && sm.tools === base.tools && sm.text === base.text
        && sm.input.length === 1 && sm.input[0].content[0].text.includes('12.533') && /nunca cambies un número/.test(sm.input[0].content[0].text));

    // En el servidor: subir la foto, segunda mirada, cobrar una foto, borrar la foto.
    const ai = openaiDeMentira();
    const pedido = await armarPedido(db, 'acme', 'leer', { imagen: FOTO });
    const e = await encargar(db, KEVIN, 'acme', 'leer', null, pedido, ai);
    check('cargar: la foto se sube (vence sola) y el lector la abre con Python', ai.llamadas.files.length === 1 && ai.llamadas.files[0].expires_after?.seconds === 86400
        && ai.llamadas.create[0].tools?.[0]?.container?.file_ids?.[0] === 'file-1');
    const mod = (await modelosParaLeer(db, 'acme')).find((x) => x.name === 'Zona franca');
    const respuesta = (totales, pie) => JSON.stringify({
        proveedor: 'EMBOTELLADORA IQUIQUE S.A.', rutEmisor: RUT_COCA, numeroFactura: '9200003', fecha: '2026-12-18', totalNeto: totales.neto || 0,
        lineas: SIGUIENTE, totales, impuestosPie: pie, modelo: claveModelo(mod),
    });
    ai.terminar('resp_1', respuesta({ ...TOTALES_SIG, neto: null, adicional: 7881 }, [{ etiqueta: 'Impto.Adic.', valor: 7881 }]));
    let s1 = await estadoDelTrabajo(db, KEVIN, 'acme', e.trabajo, ai);
    check('el pie no da con lo aprendido: segunda mirada, sin crear el pedido todavía', s1.pendiente && s1.etapa === 'revision' && ai.llamadas.create.length === 2
        && ai.llamadas.create[1].previous_response_id === 'resp_1', json(s1));
    check('…sin borrar la foto (la necesita)', ai.llamadas.borrados.length === 0);
    ai.terminar('resp_2', respuesta(TOTALES_SIG, [{ etiqueta: 'IMPUESTOS ADICIONALES', valor: 7711 }]));
    s1 = await estadoDelTrabajo(db, KEVIN, 'acme', e.trabajo, ai);
    check('…con el pie bien leído, el pedido sale sin dudas', s1.success && s1.pedidoId > 0 && s1.costoAprendido?.estado === 'ok', json(s1).slice(0, 300));
    check('…y la foto se borra', json(ai.llamadas.borrados) === '["file-1"]');
    const cobros = (await db.execute("SELECT kind, credits FROM ai_usage WHERE company_id = 'acme' ORDER BY id")).rows.map((x) => `${x.kind}:${x.credits}`);
    check('se cobra una foto; la segunda mirada solo anota su costo', json(cobros.slice(-2)) === json(['foto:3', 'sigue:0']), json(cobros));

    // Si la segunda mirada falla, vale la primera lectura (con sus dudas).
    const e2 = await encargar(db, KEVIN, 'acme', 'leer', null, await armarPedido(db, 'acme', 'leer', { imagen: FOTO }), ai);
    ai.terminar('resp_3', respuesta({ ...TOTALES_SIG, adicional: 7881 }, []));
    await estadoDelTrabajo(db, KEVIN, 'acme', e2.trabajo, ai);
    ai.respuestas.set('resp_4', { id: 'resp_4', status: 'failed', output: [], usage: null });
    const s2 = await estadoDelTrabajo(db, KEVIN, 'acme', e2.trabajo, ai);
    check('si la segunda mirada falla, se carga con la primera, con la duda a la vista', s2.success && s2.pedidoId > 0 && s2.costoAprendido?.estado === 'dudas', json(s2).slice(0, 300));

    // Bien leída a la primera: sin segunda mirada.
    const e3 = await encargar(db, KEVIN, 'acme', 'leer', null, await armarPedido(db, 'acme', 'leer', { imagen: FOTO }), ai);
    const antes = ai.llamadas.create.length;
    ai.terminar(`resp_${antes}`, respuesta(TOTALES_SIG, [{ etiqueta: 'IMPUESTOS ADICIONALES', valor: 7711 }]));
    const s3 = await estadoDelTrabajo(db, KEVIN, 'acme', e3.trabajo, ai);
    check('bien leída a la primera: sin segunda mirada', s3.success && ai.llamadas.create.length === antes, json(s3).slice(0, 200));

    // Sin poder subir la foto: se lee como antes, sin Python.
    const sinArchivos = { ...openaiDeMentira(), files: undefined };
    const e4 = await encargar(db, KEVIN, 'acme', 'leer', null, await armarPedido(db, 'acme', 'leer', { imagen: FOTO }), sinArchivos);
    check('si la foto no se puede subir, se lee igual (sin Python)', e4.success && e4.pendiente && !sinArchivos.llamadas.create[0].tools && sinArchivos.llamadas.create[0].input[0].content[1].image_url === FOTO);
}

console.log(fallas ? `\n${fallas} FALLAS` : '\nTodo OK');
process.exit(fallas ? 1 : 0);
