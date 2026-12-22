// Facturas por proveedor, Fase 2b (migración 0051): el costo lo arma el
// sistema, la lectura se revisa sola y la IA piensa sin apuro.
//
// Kevin, 17-dic-2026: la factura de Coca Cola trae el flete aparte en cada
// renglón y el costo real es neto + flete (2.777 + 1.257 = 4.034 ÷ 6 = $672).
// Prueba, con los números de esa factura:
//   1) la cuenta: costo por renglón y por unidad, cantidades corregidas con el
//      precio impreso y el cuadre con los totales del pie;
//   2) lo que se le pide a la IA: esquemas estrictos, tiempo para pensar,
//      búsqueda solo al armar el modelo, la lectura vieja intacta;
//   3) el modelo con sus datos nuevos (y sin la 0051);
//   4) el pedido: costos con flete, cajas/sueltas, la prueba que no crea nada;
//   5) en segundo plano: una sola vez el pedido y el cobro, nadie ve la lectura
//      de otro, cortes y topes. Con un OpenAI de mentira: no gasta nada.
//
// Corre contra bases locales armadas con las migraciones. No toca ninguna real.
//
//   node scripts/optim/test-facturas-fase2b.mjs

import { createClient } from '@libsql/client';
import { readFileSync, readdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    partesValidas, costoDelRenglon, unidadesDelEmpaque, calcularRenglones, cuadrarFactura, corregirCantidades,
} from '../../src/lib/cuadreFactura.js';
import {
    ESQUEMA, ESQUEMA_COLUMNAS, INSTRUCCIONES, INSTRUCCIONES_COLUMNAS, pedidoLectura, pedidoMuestra, busquedasDe, usoDe,
    ESFUERZO_LECTURA, ESFUERZO_MODELO,
} from '../../api/_lib/lectorFactura.js';
import {
    modelosFacturaActions, modelosParaLeer, bloqueDeModelos, esquemaConModelo, claveModelo,
    propuestaDesdeMuestra, muestraDesdeLectura, ESQUEMA_MUESTRA, INSTRUCCIONES_MUESTRA,
} from '../../api/_lib/modelosFactura.js';
import { supplierOrderFromInvoice } from '../../api/_lib/purchaseActions.js';
import { costoDe } from '../../api/_lib/aiGuards.js';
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
const RUT_OTRO = rut(76555444);

async function base(hasta = '9999') {
    const dir = mkdtempSync(join(tmpdir(), 'fase2b-'));
    const db = createClient({ url: `file:${join(dir, 't.db').split(String.fromCharCode(92)).join('/')}` });
    // Base descartable: sin esperar al disco en cada sentencia (diez veces más rápido).
    await db.execute('PRAGMA synchronous=OFF');
    for (const f of readdirSync('migrations').filter((x) => /^\d{4}_.*\.sql$/.test(x) && x < hasta).sort()) {
        for (const s of readFileSync(join('migrations', f), 'utf8').replace(/--[^\n]*/g, '').split(/;\s*(?:\n|$)/).map((x) => x.trim()).filter(Boolean)) {
            try { await db.execute(s); } catch (e) { if (!/duplicate column|already exists/i.test(e.message)) throw e; }
        }
    }
    await db.execute("INSERT INTO companies (id, name) VALUES ('acme','Acme')");
    await db.execute("INSERT INTO companies (id, name) VALUES ('otra','Otra')");
    await db.execute("INSERT INTO users (id, username, password, name, role, company_id) VALUES (1,'k','x','Kevin','user','acme')");
    await db.execute("INSERT INTO user_companies VALUES (1,'acme','owner')");
    await db.execute("INSERT INTO users (id, username, password, name, role, company_id) VALUES (2,'c','x','Cajera','user','acme')");
    await db.execute("INSERT INTO user_companies VALUES (2,'acme','owner')");
    return db;
}
const KEVIN = { uid: 1, username: 'Kevin' };
const OTRA_PERSONA = { uid: 2, username: 'Cajera' };

async function proveedor(db, nombre, ruts = null) {
    const r = await db.execute({
        sql: `INSERT INTO suppliers (name, company_id, status, rut) VALUES (?, 'acme', 'active', ?) RETURNING id`,
        args: [nombre, ruts],
    });
    return Number(r.rows[0].id);
}
async function producto(db, nombre, { costo = 0, caja = 0 } = {}) {
    const r = await db.execute({
        sql: `INSERT INTO products (company_id, name, sku, price, cost, stock, unit, tax_rate, category, units_per_box)
              VALUES ('acme', ?, ?, 1000, ?, 5, 'Und', 19, 'Bebidas', ?) RETURNING id`,
        args: [nombre, `sku-${nombre}`, costo, caja],
    });
    return Number(r.rows[0].id);
}
const cuenta = async (db, tabla, donde = '1=1') => Number((await db.execute(`SELECT COUNT(*) AS n FROM ${tabla} WHERE ${donde}`)).rows[0].n);

// La factura N° 2387963 de Coca Cola (Embotelladora Iquique), tal como la lee
// la IA con columnas. Solo datos del proveedor.
const R = (codigo, descripcion, cantidad, precioLista, descuentoPct, neto, flete, ivaMonto) => ({
    codigo, descripcion, cantidad, sueltas: 0, precioLista, descuentoPct, neto, flete, ivaMonto, adicional: null,
    costo: neto / cantidad, totalLinea: neto, empaque: 'X06', iva: 19,
});
const COCA = [
    R('4643', 'POWERADE FROZEN BLAST X06 PET 850 CC', 1, 3785, 26.64, 2777, 1257, 766),
    R('4645', 'POWERADE ROJO X06 PET 850 CC', 1, 3785, 26.64, 2777, 1257, 766),
    R('4649', 'POWERADE FROZEN BLAST X06 PET 1.100 CC', 1, 6216, 17.11, 5152, 1347, 1235),
    R('4651', 'POWERADE ROJO X06 PET 1.100 CC', 1, 6216, 17.11, 5152, 1347, 1235),
    R('2503', 'BENEDICTINO SIN GAS X06 PET 1500 CC', 2, 4348, 24.37, 6577, 1388, 1513),
    R('2504', 'BENEDICTINO CON GAS X06 PET 1500 CC', 2, 4348, 24.37, 6577, 1388, 1513),
    R('2598', 'BENEDICTINO SIN GAS X6 PET 2500 CC', 1, 4097, 5, 3892, 945, 919),
    R('7223', 'NECTAR DURAZNO X06 TETRA 200CC', 1, 1456, null, 1456, 225, 319),
];
const TOTALES = { lista: 42947, descuentos: 8587, fletes: 9154, neto: 43514, iva: 8268, adicional: null, total: 51782 };
// Lo que dio ChatGPT, y lo que tiene que dar el sistema: costo por botella sin IVA.
const POR_BOTELLA = [672.33, 672.33, 1083.17, 1083.17, 663.75, 663.75, 806.17, 280.17];
// Como la leyó la IA el 17-dic: el Benedictino 2500 con «2/0» donde dice «1/0».
const COCA_MAL_LEIDA = COCA.map((l, i) => (i === 6 ? { ...l, cantidad: 2, costo: l.neto / 2 } : l));
const NETO_FLETE = ['neto', 'flete'];

// ── 1. La cuenta ───────────────────────────────────────────────────────────
console.log('1. La cuenta');
{
    check('las partes: el flete trae el neto', json(partesValidas(['flete'])) === json(NETO_FLETE));
    check('las partes: vacías o inválidas, ninguna', json(partesValidas([])) === '[]' && json(partesValidas(['iva', 'x'])) === '[]');
    check('las partes van en orden fijo', json(partesValidas(['adicional', 'flete', 'neto'])) === json(['neto', 'flete', 'adicional']));

    check('costo del renglón: neto + flete = 4.034', costoDelRenglon(COCA[0], NETO_FLETE) === 4034);
    check('costo del renglón: solo neto = 2.777', costoDelRenglon(COCA[0], ['neto']) === 2777);
    check('sin partes, o sin neto impreso: no se sabe', costoDelRenglon(COCA[0], []) === null && costoDelRenglon({ ...COCA[0], neto: null }, NETO_FLETE) === null);
    check('el adicional se suma solo si el modelo lo pide', costoDelRenglon({ ...COCA[0], adicional: 500 }, ['neto', 'adicional']) === 3277
        && costoDelRenglon({ ...COCA[0], adicional: 500 }, NETO_FLETE) === 4034);

    const packs = [
        ['POWERADE ROJO X06 PET 850 CC', 6], ['BENEDICTINO X6 PET 2500', 6], ['COCA COLA x12 LATA', 12], ['AGUA 6 UN', 6],
        ['Salchicha 12x5u', null], ['Fanta 1.5L', null], ['MAX 500 ML', null], ['X1 suelta', null], ['', null],
    ];
    for (const [t, u] of packs) check(`el pack de «${t}» = ${u}`, unidadesDelEmpaque(t) === u, unidadesDelEmpaque(t));

    const calc = calcularRenglones(COCA, { partes: NETO_FLETE });
    check('costo por botella igual al de ChatGPT', calc.every((r, i) => cerca(r.costoUnidad, POR_BOTELLA[i])), json(calc.map((r) => r.costoUnidad)));
    check('costo de la caja con 2 cajas: 7.965 ÷ 2', calc[4].costoCaja === 3982.5 && calc[4].porCaja === 6 && calc[4].unidades === 12);
    check('el costo total es el neto de la factura: 43.514', calc.reduce((s, r) => s + r.total, 0) === 43514);
    const sinModelo = calcularRenglones(COCA, { partes: [] });
    check('sin partes, el costo es el que leyó la IA (sin flete): 34.360', sinModelo.reduce((s, r) => s + r.total, 0) === 34360);
    const sueltas = calcularRenglones([{ ...COCA[0], sueltas: 3 }], { partes: NETO_FLETE, formato: 'cajas_sueltas' })[0];
    check('1 caja de 6 y 3 sueltas: 9 unidades, 4.034 ÷ 9', sueltas.unidades === 9 && cerca(sueltas.costoUnidad, 448.22) && sueltas.costoCaja === null);
    const soloSueltas = calcularRenglones([{ ...COCA[0], cantidad: 0, sueltas: 4 }], { partes: NETO_FLETE, formato: 'cajas_sueltas' })[0];
    check('0 cajas y 4 sueltas: 4 unidades', soloSueltas.unidades === 4 && cerca(soloSueltas.costoUnidad, 1008.5));

    const c = cuadrarFactura({ lineas: COCA, totales: TOTALES, partes: NETO_FLETE });
    check('la factura cuadra: los 7 controles', c.estado === 'ok' && c.controles.length === 7 && c.controles.every((x) => x.ok), json(c.controles));
    check('el neto del pie se compara con productos + fletes', c.controles.some((x) => x.clave === 'neto_con_fletes' && x.leido === 43514));
    check('el IVA por renglón suma 8.266 y el pie 8.268: es redondeo, cuadra', c.controles.find((x) => x.clave === 'iva')?.diferencia === 2);
    check('sin renglones con problemas', c.renglones.length === 0 && !c.fleteSinSumar);

    const sinFlete = cuadrarFactura({ lineas: COCA, totales: TOTALES, partes: [] });
    check('sin el flete en el costo: el costo no cuadra', sinFlete.estado === 'diferencias' && sinFlete.controles.find((x) => x.clave === 'costo')?.diferencia === 9154);
    check('…y lo dice: «trae flete y el costo no lo suma» (9.154)', sinFlete.fleteSinSumar === true && sinFlete.fletes === 9154);
    check('…pero la lectura en sí cuadra', sinFlete.controles.filter((x) => x.clave !== 'costo').every((x) => x.ok));

    const mal = cuadrarFactura({ lineas: COCA_MAL_LEIDA, totales: TOTALES, partes: NETO_FLETE });
    check('«2/0» mal leído: no cuadra el total lista', mal.controles.find((x) => x.clave === 'lista')?.ok === false);
    check('…y dice qué renglón: 4.097 × 2 − 5 % ≠ 3.892', mal.renglones.length === 1 && mal.renglones[0].renglon === 7 && mal.renglones[0].tipo === 'neto' && mal.renglones[0].esperado === 7784, json(mal.renglones));
    const rev = corregirCantidades(COCA_MAL_LEIDA);
    check('el precio impreso corrige la cantidad: 2 → 1', rev.lineas[6].cantidad === 1 && rev.corregidas.length === 1 && rev.corregidas[0].leida === 2, json(rev.corregidas));
    check('…con el costo del renglón al día (neto ÷ cantidad)', rev.lineas[6].costo === 3892 && rev.lineas[6].totalLinea === 3892);
    check('…y los demás renglones quedan iguales (el mismo objeto)', rev.lineas.every((l, i) => i === 6 || l === COCA_MAL_LEIDA[i]));
    check('corregida, la factura cuadra', cuadrarFactura({ lineas: rev.lineas, totales: TOTALES, partes: NETO_FLETE }).estado === 'ok');
    check('una factura bien leída no se corrige', corregirCantidades(COCA).corregidas.length === 0);
    const kilos = corregirCantidades([{ descripcion: 'Pechuga', cantidad: 2, precioLista: 3451, descuentoPct: null, neto: 70021 }]);
    check('precio por kilo: 2 → 20,29 (el caso de Agrosuper)', kilos.lineas[0].cantidad === 20.29, kilos.lineas[0].cantidad);
    check('con sueltas no se corrige (el precio es por caja)', corregirCantidades([{ ...COCA_MAL_LEIDA[6], sueltas: 3 }]).corregidas.length === 0);
    check('la lectura vieja (sin columnas) no se toca', corregirCantidades([{ descripcion: 'x', cantidad: 2, costo: 10, totalLinea: 20 }]).corregidas.length === 0);

    const ivaMal = cuadrarFactura({ lineas: COCA.map((l, i) => (i === 2 ? { ...l, ivaMonto: 999 } : l)), totales: TOTALES, partes: NETO_FLETE });
    check('un IVA mal leído se nota en su renglón', ivaMal.renglones.some((r) => r.renglon === 3 && r.tipo === 'iva' && r.esperado === 1235), json(ivaMal.renglones));
    const deposito = cuadrarFactura({ lineas: COCA, totales: { ...TOTALES, total: 52782 }, partes: NETO_FLETE });
    const malos = deposito.controles.filter((x) => !x.ok);
    check('con depósito de envases solo falla el total', malos.length === 1 && malos[0].clave === 'total' && deposito.renglones.length === 0);
    check('exenta: no se revisa el IVA', !cuadrarFactura({ lineas: COCA, totales: TOTALES, exenta: true, partes: NETO_FLETE }).controles.some((x) => x.clave === 'iva'));
    check('sin totales ni problemas: sin datos', cuadrarFactura({ lineas: COCA, totales: null, partes: NETO_FLETE }).estado === 'sin_datos');
    check('con partes y un renglón sin neto, se dice', cuadrarFactura({ lineas: [{ ...COCA[0], neto: null }], totales: null, partes: NETO_FLETE }).renglones[0]?.tipo === 'sin_neto');
}

// ── 2. Lo que se le pide a la IA ───────────────────────────────────────────
console.log('2. Lo que se le pide a la IA');
{
    const estricto = (s, ruta = '') => {
        if (s?.type === 'object' || (Array.isArray(s?.type) && s.type.includes('object'))) {
            const props = Object.keys(s.properties || {});
            if (s.additionalProperties !== false) return `${ruta}: additionalProperties`;
            const falta = props.find((p) => !s.required?.includes(p));
            if (falta) return `${ruta}.${falta} no es obligatoria`;
            const sobra = (s.required || []).find((p) => !props.includes(p));
            if (sobra) return `${ruta}.${sobra} obligatoria pero no existe`;
            for (const p of props) { const e = estricto(s.properties[p], `${ruta}.${p}`); if (e) return e; }
        }
        if (s?.items) return estricto(s.items, `${ruta}[]`);
        return null;
    };
    check('el esquema de columnas es estricto', estricto(ESQUEMA_COLUMNAS) === null, estricto(ESQUEMA_COLUMNAS));
    check('…también con `modelo`', estricto(esquemaConModelo(ESQUEMA_COLUMNAS, [{ id: 3 }])) === null);
    check('el de la factura de ejemplo es estricto', estricto(ESQUEMA_MUESTRA) === null, estricto(ESQUEMA_MUESTRA));
    const items = ESQUEMA_COLUMNAS.properties.lineas.items;
    check('cada renglón trae precio, descuento, neto, flete, IVA, adicional y sueltas',
        ['precioLista', 'descuentoPct', 'neto', 'flete', 'ivaMonto', 'adicional', 'sueltas'].every((k) => items.required.includes(k)));
    check('y la factura, sus totales del pie', ESQUEMA_COLUMNAS.required.includes('totales')
        && json(ESQUEMA_COLUMNAS.properties.totales.required) === json(['lista', 'descuentos', 'fletes', 'neto', 'iva', 'adicional', 'total']));
    check('el esquema de siempre no cambió', ESQUEMA.properties.lineas.items.required.length === 7 && !ESQUEMA.properties.totales);

    const img = 'data:image/jpeg;base64,AAAA';
    const viejo = pedidoLectura({ imagen: img });
    check('la lectura vieja: sin tiempo extra, foto «auto», el esquema de siempre',
        !viejo.reasoning && viejo.input[0].content[1].detail === 'auto' && viejo.text.format.schema === ESQUEMA && viejo.instructions === INSTRUCCIONES);
    const nueva = pedidoLectura({ imagen: img, columnas: true });
    check(`la lectura nueva piensa «${ESFUERZO_LECTURA}» con la foto en alta`, nueva.reasoning?.effort === 'high' && nueva.input[0].content[1].detail === 'high');
    check('…pide las columnas impresas y no busca en internet', nueva.instructions.includes(INSTRUCCIONES_COLUMNAS) && !nueva.tools);
    const muestra = pedidoMuestra({ imagen: img, proveedor: 'Coca Cola' });
    check(`el modelo se arma pensando «${ESFUERZO_MODELO}» y con búsqueda en internet`,
        muestra.reasoning?.effort === 'xhigh' && muestra.tools?.[0]?.type === 'web_search' && muestra.input[0].content[1].detail === 'high');
    check('las instrucciones prohíben buscar los datos del cliente', /Nunca pongas en una búsqueda/.test(INSTRUCCIONES_MUESTRA) && /CLIENTE/.test(INSTRUCCIONES_MUESTRA));
    check('…y piden investigar el costo real y el ILA según el SII', /costo real/.test(INSTRUCCIONES_MUESTRA) && /ILA/.test(INSTRUCCIONES_MUESTRA) && /SII/.test(INSTRUCCIONES_MUESTRA));
    const rapida = pedidoMuestra({ imagen: img, proveedor: 'Coca Cola', rapido: true });
    check('la rápida (60 s): sin búsqueda ni tiempo extra', !rapida.tools && !rapida.reasoning && rapida.input[0].content[0].text.includes('no hay búsqueda'));
    const corr = pedidoMuestra({ imagen: img, proveedor: 'Coca Cola', anterior: { name: 'Con IVA', costParts: ['neto'] }, explicacion: 'El costo es neto + flete' });
    check('corregir: lleva el modelo anterior y la explicación', corr.input[0].content[0].text.includes('«El costo es neto + flete»') && corr.input[0].content[0].text.includes('"costParts"'));

    const r = { output: [{ type: 'reasoning' }, { type: 'web_search_call', action: { query: 'site:sii.cl ILA bebidas' } }, { type: 'web_search_call', action: { type: 'open_page', url: 'https://www.sii.cl/x' } }], usage: { input_tokens: 100, output_tokens: 50, input_tokens_details: { cached_tokens: 10 } } };
    check('las búsquedas se cuentan y se muestran', json(busquedasDe(r)) === json(['site:sii.cl ILA bebidas', 'https://www.sii.cl/x']));
    check('y se cobran: US$ 0,01 cada una', usoDe(r).busquedas === 2 && cerca(costoDe({ busquedas: 2 }), 0.02, 1e-9) && costoDe({}) === 0);
}

// ── 3. El modelo con sus datos nuevos ──────────────────────────────────────
console.log('3. El modelo con sus datos nuevos');
{
    const { save, list } = modelosFacturaActions;
    const db = await base();
    const coca = await proveedor(db, 'Coca Cola', RUT_COCA);
    const g = await save(db, 'acme', KEVIN, {
        supplierId: coca,
        modelo: {
            name: 'Con IVA', quantityUnit: 'cajas', costParts: ['flete'], quantityFormat: 'cajas_sueltas',
            knowledge: 'El flete de cada renglón es costo.\nX06 = pack de 6.',
            example: [{ ...COCA[0] }, { ...COCA[7] }],
        },
    });
    check('se guarda', g.success, json(g));
    check('el costo: neto + flete (el neto va siempre)', json(g.modelo?.costParts) === json(NETO_FLETE));
    check('cajas/sueltas y lo que sabe', g.modelo?.quantityFormat === 'cajas_sueltas' && g.modelo?.knowledge.includes('X06 = pack de 6'));
    const ej = g.modelo?.example?.[0] || {};
    check('el ejemplo guarda los números impresos', ej.neto === 2777 && ej.flete === 1257 && ej.precioLista === 3785 && ej.descuentoPct === 26.64);
    check('…y no guarda las columnas vacías', !('adicional' in ej) && !('descuentoPct' in (g.modelo?.example?.[1] || {})));
    const rara = await save(db, 'acme', KEVIN, { supplierId: coca, modelo: { name: 'Otra', quantityFormat: 'raro', costParts: ['iva'] } });
    check('un formato o una parte inválida no se guarda', rara.modelo?.quantityFormat === 'numero' && json(rara.modelo?.costParts) === '[]');
    const l = await list(db, 'acme', KEVIN, { supplierId: coca });
    check('la lista los trae', l.modelos.find((m) => m.name === 'Con IVA')?.costParts?.length === 2);

    const modelos = await modelosParaLeer(db, 'acme');
    const conIva = modelos.find((m) => m.name === 'Con IVA');
    check('al leer, el modelo trae el costo y el formato', json(conIva?.costParts) === json(NETO_FLETE) && conIva?.quantityFormat === 'cajas_sueltas');
    const t = bloqueDeModelos([conIva], { columnas: true });
    check('a la IA: copiar cada número, la suma la hace el sistema',
        t.includes('El costo real de cada renglón es el neto del renglón + el flete del renglón') && t.includes('`neto`, `flete`') && t.includes('la suma la hace el sistema'), t);
    check('…cajas/sueltas con su ejemplo', t.includes('"1/0" → `cantidad: 1`, `sueltas: 0`'));
    check('…lo que sabe', t.includes('Lo que se sabe de estas facturas') && t.includes('X06 = pack de 6'));
    check('…y el ejemplo con sus columnas', t.includes('precio 3785 | descuento 26,64 % | neto 2777 | flete 1257 | IVA 766'), t);
    const viejo = bloqueDeModelos([conIva], { columnas: false });
    check('a la lectura vieja: la cuenta se le explica', viejo.includes('en `totalLinea` devolvé esa suma y en `costo` esa suma dividida por la cantidad') && !viejo.includes('`sueltas: 0`'));
    check('…y el ejemplo como antes', viejo.includes('código 4643 | "POWERADE FROZEN BLAST X06 PET 850 CC" | cantidad 1 | costo 2777 | total 2777 | empaque "X06"'), viejo);

    // Sin la 0051: el modelo de la 0050 se sigue leyendo; guardar pide la migración.
    const vieja = await base('0051');
    const p2 = await proveedor(vieja, 'Coca Cola', RUT_COCA);
    await vieja.execute({
        sql: `INSERT INTO supplier_invoice_models (company_id, supplier_id, name, quantity_unit, example, created_at, updated_at)
              VALUES ('acme', ?, 'Antiguo', 'cajas', '[]', '2026-12-16', '2026-12-16')`,
        args: [p2],
    });
    const leidos = await modelosParaLeer(vieja, 'acme');
    check('sin la 0051, los modelos se leen igual', leidos.length === 1 && json(leidos[0].costParts) === '[]' && leidos[0].quantityFormat === 'numero', json(leidos));
    const sinCol = await save(vieja, 'acme', KEVIN, { supplierId: p2, modelo: { name: 'Nuevo' } });
    check('sin la 0051, guardar pide la migración', !sinCol.success && /0051/.test(sinCol.error), json(sinCol));

    // La factura de ejemplo
    const leido = {
        nombreSugerido: 'Con IVA', comoReconocerla: 'FACTURA ELECTRONICA', cantidadEn: 'cajas', formatoCantidad: 'cajas_sueltas',
        ivaModo: 'renglon', preciosConIva: false, costoSuma: ['flete', 'neto'], columnas: [{ encabezado: 'Flete Total', contiene: 'flete del renglón' }],
        noCargar: '', notas: '', conocimiento: 'El flete es costo ([sii.cl](https://www.sii.cl/a)).',
        fuentes: [{ titulo: 'SII', url: 'https://www.sii.cl/a' }, { titulo: 'Embonor', url: 'https://www.embonor.cl/faq' }],
        renglones: COCA, totales: { ...TOTALES, adicional: null },
    };
    const p = propuestaDesdeMuestra(leido);
    check('propuesta: costo neto + flete, cajas/sueltas', json(p.costParts) === json(NETO_FLETE) && p.quantityFormat === 'cajas_sueltas');
    check('propuesta: de ejemplo, los primeros 6 renglones', p.example.length === 6 && p.example[0].flete === 1257);
    check('propuesta: las fuentes no citadas van al final', p.knowledge.includes('Fuentes:') && p.knowledge.includes('embonor.cl/faq') && p.knowledge.split('https://www.sii.cl/a').length === 2, p.knowledge);
    const mu = muestraDesdeLectura(leido);
    check('la muestra trae los 8 renglones y los totales', mu.renglones.length === 8 && mu.totales.neto === 43514 && mu.totales.adicional === null);
    check('con la muestra, la pantalla cuadra la factura', cuadrarFactura({ lineas: mu.renglones, totales: mu.totales, partes: p.costParts }).estado === 'ok');
}

// ── 4. El pedido ───────────────────────────────────────────────────────────
console.log('4. El pedido');
async function escenario() {
    const db = await base();
    const coca = await proveedor(db, 'Coca Cola', RUT_COCA);
    const ids = [];
    for (const [i, l] of COCA.entries()) {
        // Uno con la caja guardada, uno con un costo viejo sin flete, el resto sin nada.
        ids.push(await producto(db, l.descripcion, { costo: i === 1 ? 463 : 0, caja: i === 0 ? 6 : 0 }));
    }
    const modelo = (await modelosFacturaActions.save(db, 'acme', KEVIN, {
        supplierId: coca,
        modelo: { name: 'Con IVA', quantityUnit: 'cajas', costParts: NETO_FLETE, quantityFormat: 'cajas_sueltas' },
    })).modelo;
    const modelos = await modelosParaLeer(db, 'acme');
    return { db, coca, ids, modelo, modelos };
}
{
    const { db, ids, modelo, modelos } = await escenario();
    const r = await supplierOrderFromInvoice(db, 'acme', KEVIN, {
        proveedor: 'EMBOTELLADORA IQUIQUE S.A.', rut: RUT_COCA, lineas: COCA_MAL_LEIDA, numeroFactura: '2387963',
        modelos, modeloElegido: claveModelo(modelo),
    });
    check('se crea el pedido con los 8 renglones', r.success && r.emparejados === 8, json(r).slice(0, 300));
    check('costo por botella igual al de ChatGPT', r.items?.every((i, k) => cerca(i.costo, POR_BOTELLA[k])), json(r.items?.map((i) => i.costo)));
    check('cantidades en botellas: 6 por caja', json(r.items?.map((i) => i.cantidad)) === json([6, 6, 6, 6, 12, 12, 6, 6]));
    check('la cantidad mal leída se corrigió con el precio (2 → 1)', r.corregidas?.some((c) => c.leida === 2 && c.usada === 1), json(r.corregidas));
    check('el neto cargado es el de la factura: 43.514', Math.abs(r.totalNeto - 43514) < 1, r.totalNeto);
    check('dice de dónde salió el costo', json(r.modeloFactura?.costo) === json(NETO_FLETE) && r.modeloFactura?.costosPorModelo === 8);
    check('cada renglón dice cajas y cuántas trae', r.items?.[4]?.cajas === 2 && r.items?.[4]?.unidadesPorCaja === 6);
    const fichas = (await db.execute({ sql: `SELECT units_per_box FROM products WHERE id IN (${ids.join(',')}) ORDER BY id`, args: [] })).rows.map((x) => Number(x.units_per_box));
    check('lo que dedujo el modelo no pisa la ficha', json(fichas) === json([6, 0, 0, 0, 0, 0, 0, 0]), json(fichas));

    const sinModelo = await supplierOrderFromInvoice(db, 'acme', KEVIN, {
        proveedor: 'EMBOTELLADORA IQUIQUE S.A.', rut: RUT_COCA, lineas: COCA, numeroFactura: '2387963-b',
    });
    check('sin modelo, el costo es el de antes (sin flete): 34.360', Math.abs(sinModelo.totalNeto - 34360) < 1, sinModelo.totalNeto);
}
{
    const { db, modelo, modelos } = await escenario();
    const caja = (extra) => ({ ...COCA[0], ...extra });
    const r = await supplierOrderFromInvoice(db, 'acme', KEVIN, {
        proveedor: 'Coca Cola', rut: RUT_COCA, numeroFactura: 'S-1', modelos, modeloElegido: claveModelo(modelo),
        lineas: [
            caja({ sueltas: 3 }),                                                         // 1/3, con caja guardada (6)
            { ...COCA[2], sueltas: 2, empaque: '', descripcion: 'POWERADE FROZEN BLAST X06 PET 1.100 CC' }, // 1/2, X06 en el nombre
            { ...COCA[7], cantidad: 0, sueltas: 4 },                                       // 0/4: solo sueltas
        ],
    });
    const [a, b, c] = r.items || [];
    check('1 caja de 6 + 3 sueltas = 9 botellas a 4.034 ÷ 9', a?.cantidad === 9 && cerca(a?.costo, 448.22), json(a));
    check('1 caja «X06» + 2 sueltas = 8 botellas', b?.cantidad === 8 && cerca(b?.costo, 6499 / 8), json(b));
    check('0 cajas + 4 sueltas = 4 botellas, sin repartir', c?.cantidad === 4 && cerca(c?.costo, 1681 / 4) && !c?.unidadesPorCaja, json(c));
    check('las sueltas se informan en «venían por caja»', r.porCaja?.some((p) => p.sueltas === 3 && p.unidades === 6));

    const sinCaja = await supplierOrderFromInvoice(db, 'acme', KEVIN, {
        proveedor: 'Coca Cola', rut: RUT_COCA, numeroFactura: 'S-2', modelos, modeloElegido: claveModelo(modelo),
        lineas: [{ ...COCA[3], sueltas: 3, empaque: '', descripcion: 'POWERADE ROJO PET 1.100 CC' }],
    });
    check('1/3 sin saber cuántas trae la caja: se avisa', sinCaja.cajasSinDato?.[0]?.sueltas === 3 || sinCaja.sinEmparejar?.length === 1, json(sinCaja).slice(0, 300));
}
{
    const { db, coca, ids, modelo } = await escenario();
    await db.execute({ sql: 'UPDATE products SET cost = 700 WHERE id = ?', args: [ids[3]] });
    const antes = await cuenta(db, 'supplier_orders');
    const fichas = json((await db.execute('SELECT id, units_per_box, cost FROM products ORDER BY id')).rows);
    const temporal = { ...modelo, id: 0, supplierId: coca, supplierName: 'Coca Cola', supplierRuts: [] };
    const r = await supplierOrderFromInvoice(db, 'acme', KEVIN, {
        proveedor: 'Nombre cualquiera', rut: RUT_OTRO, lineas: COCA, numeroFactura: 'P-1',
        modelos: [temporal], modeloElegido: claveModelo(temporal), simular: true, supplierIdForzado: coca,
    });
    check('probar: no crea ningún pedido', r.simulado && r.pedidoId === null && (await cuenta(db, 'supplier_orders')) === antes);
    check('probar: no toca ninguna ficha', json((await db.execute('SELECT id, units_per_box, cost FROM products ORDER BY id')).rows) === fichas);
    check('probar: usa el proveedor del modelo aunque el RUT sea otro', r.supplierId === coca && r.modeloFactura?.nombre === 'Con IVA');
    check('probar: muestra los costos con flete', r.items?.every((i, k) => cerca(i.costo, POR_BOTELLA[k])), json(r.items?.map((i) => i.costo)));
    const ajeno = await supplierOrderFromInvoice(db, 'acme', KEVIN, { lineas: COCA, simular: true, supplierIdForzado: 9999 });
    check('probar con un proveedor de otra empresa: no', !ajeno.success);
}

// ── 5. En segundo plano ────────────────────────────────────────────────────
console.log('5. En segundo plano');
function openaiDeMentira() {
    const estado = { status: 'queued', output_text: '', usage: null, output: [] };
    const llamadas = { create: [], cancel: 0 };
    return {
        estado, llamadas,
        responses: {
            create: async (p) => { llamadas.create.push(p); return { id: `resp_${llamadas.create.length}`, status: 'queued' }; },
            retrieve: async () => ({ ...estado }),
            cancel: async () => { llamadas.cancel++; },
        },
    };
}
const USO = { input_tokens: 6949, output_tokens: 3413, input_tokens_details: { cached_tokens: 0 } };
const LECTURA = (modelo) => JSON.stringify({
    proveedor: 'EMBOTELLADORA IQUIQUE S.A.', rutEmisor: RUT_COCA, numeroFactura: '2387963', fecha: '2026-12-17',
    totalNeto: 43514, lineas: COCA_MAL_LEIDA, totales: TOTALES, modelo,
});
{
    const { db, modelo } = await escenario();
    const ai = openaiDeMentira();
    const pedido = await armarPedido(db, 'acme', 'leer', { imagen: 'data:image/jpeg;base64,AAAA' });
    check('leer: la lectura nueva, con el modelo del proveedor', pedido.openai.reasoning?.effort === 'high' && pedido.openai.instructions.includes('«Con IVA»'));
    const e = await encargar(db, KEVIN, 'acme', 'leer', null, pedido, ai);
    check('se encarga en segundo plano', e.success && e.pendiente && e.trabajo && ai.llamadas.create[0]?.background === true, json(e));
    const fila = (await db.execute({ sql: 'SELECT * FROM ai_invoice_jobs WHERE id = ?', args: [e.trabajo] })).rows[0];
    check('la fila: pendiente, con la respuesta de OpenAI', fila?.status === 'pendiente' && fila?.response_id === 'resp_1' && Number(fila?.user_id) === 1);

    ai.estado.status = 'in_progress';
    const p1 = await estadoDelTrabajo(db, KEVIN, 'acme', e.trabajo, ai);
    check('mientras piensa: pendiente, sin cobrar', p1.pendiente && (await cuenta(db, 'ai_usage')) === 0);

    ai.estado.status = 'completed';
    ai.estado.output_text = LECTURA(claveModelo(modelo));
    ai.estado.usage = USO;
    const fin = await estadoDelTrabajo(db, KEVIN, 'acme', e.trabajo, ai);
    check('terminó: crea el pedido', fin.success && fin.pedidoId > 0 && (await cuenta(db, 'supplier_orders')) === 1, json(fin).slice(0, 300));
    check('…con el cuadre: la factura cuadra (con la cantidad corregida)', fin.cuadre?.estado === 'ok' && fin.corregidas?.length === 1, json(fin.cuadre));
    check('…y cobra una vez: 3 créditos', (await cuenta(db, 'ai_usage', "kind = 'foto' AND credits = 3")) === 1);
    const otraVez = await estadoDelTrabajo(db, KEVIN, 'acme', e.trabajo, ai);
    check('preguntar otra vez: la misma respuesta, sin otro pedido ni otro cobro',
        otraVez.pedidoId === fin.pedidoId && (await cuenta(db, 'supplier_orders')) === 1 && (await cuenta(db, 'ai_usage')) === 1);
    check('otra persona no ve la lectura', !(await estadoDelTrabajo(db, OTRA_PERSONA, 'acme', e.trabajo, ai)).success);
    check('otra empresa no ve la lectura', !(await estadoDelTrabajo(db, KEVIN, 'otra', e.trabajo, ai)).success);
    check('una lectura que no existe', /ya no está/.test((await estadoDelTrabajo(db, KEVIN, 'acme', 'no-existe', ai)).error));
}
{
    const { db } = await escenario();
    const ai = openaiDeMentira();
    const pedido = await armarPedido(db, 'acme', 'leer', { imagen: 'x' });
    const a = await encargar(db, KEVIN, 'acme', 'leer', null, pedido, ai);
    ai.estado.status = 'failed';
    const f = await estadoDelTrabajo(db, KEVIN, 'acme', a.trabajo, ai);
    check('falló en OpenAI sin gasto: error y sin cobro', !f.success && (await cuenta(db, 'ai_usage')) === 0);

    const b = await encargar(db, KEVIN, 'acme', 'leer', null, pedido, ai);
    ai.estado.status = 'incomplete';
    ai.estado.usage = USO;
    const g = await estadoDelTrabajo(db, KEVIN, 'acme', b.trabajo, ai);
    check('quedó a medias con gasto: se dice y se cobra', /a medias/.test(g.error) && (await cuenta(db, 'ai_usage')) === 1);

    const c = await encargar(db, KEVIN, 'acme', 'leer', null, pedido, ai);
    await db.execute({ sql: 'UPDATE ai_invoice_jobs SET created_at = ? WHERE id = ?', args: [new Date(Date.now() - 16 * 60_000).toISOString(), c.trabajo] });
    ai.estado.status = 'in_progress';
    const h = await estadoDelTrabajo(db, KEVIN, 'acme', c.trabajo, ai);
    check('más de 15 minutos: se corta y se cancela en OpenAI', /tardó demasiado/.test(h.error) && ai.llamadas.cancel === 1);

    const d = await encargar(db, KEVIN, 'acme', 'leer', null, pedido, ai);
    await db.execute({ sql: "UPDATE ai_invoice_jobs SET status = 'procesando', updated_at = ? WHERE id = ?", args: [new Date(Date.now() - 4 * 60_000).toISOString(), d.trabajo] });
    const i = await estadoDelTrabajo(db, KEVIN, 'acme', d.trabajo, ai);
    check('trabada a mitad de procesar: se da por perdida', /se cortó/.test(i.error));

    await db.execute({
        sql: `INSERT INTO ai_invoice_jobs (id, company_id, user_id, mode, status, created_at, updated_at) VALUES ('viejo', 'acme', 1, 'leer', 'listo', ?, ?)`,
        args: [new Date(Date.now() - 8 * 24 * 3600_000).toISOString(), new Date().toISOString()],
    });
    // Van 3 en el último minuto (la de 16 minutos atrás no cuenta): 7 más llegan a 10.
    for (let k = 0; k < 7; k++) await encargar(db, KEVIN, 'acme', 'leer', null, pedido, ai);
    check('con 10 en el minuto', (await cuenta(db, 'ai_invoice_jobs', `created_at >= '${new Date(Date.now() - 60_000).toISOString()}'`)) === 10);
    check('las de más de 7 días se borran solas', (await cuenta(db, 'ai_invoice_jobs', "id = 'viejo'")) === 0);
    const tope = await encargar(db, KEVIN, 'acme', 'leer', null, pedido, ai);
    check('10 encargos en un minuto: se frena', tope.error === 'RITMO', json(tope));

    const sinTabla = await base('0051');
    check('sin la 0051: no se encarga (se lee al instante)', (await encargar(sinTabla, KEVIN, 'acme', 'leer', null, pedido, ai)) === null);
}
{
    const { db, coca, modelo } = await escenario();
    const ai = openaiDeMentira();
    const prov = { id: coca, name: 'Coca Cola', rut: RUT_COCA };
    const pedido = await armarPedido(db, 'acme', 'probar', { imagen: 'x', prov, modelo: { ...modelo, name: 'Probando' } });
    check('probar: la IA ve solo el modelo que se prueba', pedido.openai.instructions.includes('«Probando»') && pedido.guardar.modelo.supplierId === coca);
    const e = await encargar(db, KEVIN, 'acme', 'probar', coca, pedido, ai);
    ai.estado.status = 'completed';
    ai.estado.output_text = LECTURA(claveModelo(pedido.guardar.modelo));
    ai.estado.usage = USO;
    const antes = await cuenta(db, 'supplier_orders');
    const r = await estadoDelTrabajo(db, KEVIN, 'acme', e.trabajo, ai);
    check('probar: cómo quedaría, sin crear el pedido', r.success && r.prueba?.emparejados === 8 && (await cuenta(db, 'supplier_orders')) === antes, json(r).slice(0, 300));
    check('probar: reconoció el modelo y cuadra', r.reconocido === true && r.cuadre?.estado === 'ok');
    check('probar: costos con flete', r.prueba.items.every((i, k) => cerca(i.costo, POR_BOTELLA[k])));

    const m = await armarPedido(db, 'acme', 'modelo', { imagen: 'x', prov });
    check('modelo: con búsqueda en internet', m.openai.tools?.[0]?.type === 'web_search');
    const e2 = await encargar(db, KEVIN, 'acme', 'modelo', coca, m, ai);
    ai.estado.output_text = JSON.stringify({
        proveedor: 'EMBOTELLADORA IQUIQUE S.A.', rutEmisor: RUT_COCA, tipoDocumento: 'FACTURA ELECTRONICA', nombreSugerido: 'Con IVA',
        comoReconocerla: 'FACTURA ELECTRONICA con Flete Total', columnas: [{ encabezado: 'Flete Total', contiene: 'flete' }],
        cantidadEn: 'cajas', formatoCantidad: 'cajas_sueltas', ivaModo: 'renglon', preciosConIva: false, costoSuma: NETO_FLETE,
        noCargar: '', notas: '', conocimiento: 'El flete es costo.', fuentes: [], renglones: COCA, totales: TOTALES,
    });
    ai.estado.output = [{ type: 'web_search_call', action: { query: 'Embotelladora Iquique factura flete' } }];
    const r2 = await estadoDelTrabajo(db, KEVIN, 'acme', e2.trabajo, ai);
    check('modelo: propuesta, la factura entera y el RUT', r2.success && json(r2.propuesta?.costParts) === json(NETO_FLETE) && r2.muestra?.renglones?.length === 8 && r2.rut?.yaGuardado === true, json(r2).slice(0, 300));
    check('modelo: muestra lo que buscó', json(r2.busquedas) === json(['Embotelladora Iquique factura flete']));
    check('modelo: la búsqueda queda en el costo', Number((await db.execute("SELECT cost_usd FROM ai_usage ORDER BY id DESC LIMIT 1")).rows[0].cost_usd) > 0.01);
}

console.log(fallas ? `\n${fallas} FALLA(S)` : '\nTodo OK');
process.exit(fallas ? 1 : 0);
