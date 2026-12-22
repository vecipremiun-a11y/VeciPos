// Facturas Fase 3d: cargar la factura con lo aprendido y encontrar los productos.
//
// Kevin, 19-dic-2026, después de cargar la 9181274 (Zona Franca) en Pedidos:
// entró 1 producto de 10, el costo salió «en duda» y tardó 277 s. «Al cargar la
// factura usa lo aprendido en proveedor; acá se centra en encontrar los
// productos y sacar bien el costo; si necesita información de un producto, que
// la busque en internet.» Prueba:
//   1) los tamaños que dice un renglón y los del catálogo («2.5» = 2.500 ml);
//   2) marca y tamaño: los 10 renglones reales contra el catálogo real (8 solos,
//      2 con la duda de si es desechable), y cuándo NO elegir;
//   3) buscarProducto en una base: lo aprendido sigue primero, y ya no propone
//      shampoo para la Sprite;
//   4) el costo de compra: el mismo de la sesión con Luna (con el impuesto que
//      falta saber si se recupera), sin «duda»;
//   5) lo que se le pide a Luna y cómo se valida lo que elige;
//   6) el pedido con lo que eligió Luna: seguro entra; si duda, queda afuera
//      con su sugerencia primero y la caja aprendida;
//   7) de punta a punta con un OpenAI de mentira: lectura con tope de Python →
//      Luna → pedido; si Luna falla o no hace falta, como antes;
//   8) el cuadre sin el control de costo que diría otro número.
// No gasta nada: bases locales armadas con las migraciones, OpenAI de mentira.
//
//   node scripts/optim/test-facturas-fase3d.mjs

import { createClient } from '@libsql/client';
import { readFileSync, readdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tamanosDeFactura, tamanoDeCatalogo, porMarcaYTamano, palabrasClave } from '../../api/_lib/marcaTamano.js';
import { pedidoEmparejar, eleccionesDe, textoEmparejar, INSTRUCCIONES_EMPAREJAR, PRESUPUESTO_EMPAREJAR } from '../../api/_lib/emparejarConLuna.js';
import { pedidoLectura, pedidoSegundaMirada, PRESUPUESTO_CARGA, INSTRUCCIONES_PYTHON } from '../../api/_lib/lectorFactura.js';
import { modelosFacturaActions, modelosParaLeer, limpiarModelo, claveModelo } from '../../api/_lib/modelosFactura.js';
import { supplierOrderFromInvoice, buscarProducto } from '../../api/_lib/purchaseActions.js';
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

// ── La factura 9181274 como la leyó el lector el 19-dic (solo datos del proveedor) ──
const ZF = [
    ['INCA KOLA PET 2.5 1X6', 7822.03, 7822, 18], ['AQUARIUS LIMON 1600CC (1X6)', 6477.27, 6477, 10],
    ['COCA COLA ZERO 591CC (6PZASX 591)', 5909.09, 5909, 10], ['FANTA PET 591 FSUG (6X591)', 5507.62, 5508, 18],
    ['SPRITE PET O.W. 1.5 LT (6 PZAS.X1.500 CC)', 9091.80, 9092, 10], ['FANTA PET 1500 FSUG (6X1500)', 8475.42, 8475, 18],
    ['INCA KOLA PET 1.5 LTS 6PZAS X 1500 CC', 8475.42, 8475, 18], ['FANTA PET 2500 FSUG (2500X6)', 7530.08, 7530, 18],
    ['COCA COLA ZERO PET 3 LT.(6 PZAS.X3.000 CC.)', 12727.27, 12727, 10], ['FANTA PET 3000 FSUG (6X3000)', 11864.40, 11864, 18],
];
// El costo por unidad que mostró la sesión con Luna (Fase 3c, medido en vivo).
const POR_UNIDAD = [1538.33, 1187.5, 1083.33, 1083.17, 1666.83, 1666.83, 1666.83, 1480.83, 2333.33, 2333.33];
const L = (descripcion, cantidad, precioLista, neto) => ({
    codigo: null, descripcion, cantidad, sueltas: null, precioLista, descuentoPct: null, neto, flete: null,
    ivaMonto: null, adicional: null, costo: neto / cantidad, totalLinea: neto, empaque: '', iva: 0,
});
const LINEAS = ZF.map(([d, p, n]) => L(d, 1, p, n));
const TOTALES = { lista: null, descuentos: null, fletes: null, neto: 83879, iva: null, adicional: 12363, total: 96242 };
const PIE = [{ etiqueta: 'IMPUESTOS ADICIONALES', valor: 12363 }];

// El catálogo de bebidas de la tienda, con los nombres y costos reales del 19-dic.
const CATALOGO = [
    ['Fanta 1.5Lt', 1667], ['Fanta 1Lt', 750], ['Fanta 2.5Lt', 1583], ['Fanta 237ml', 333], ['Fanta 2Lt', 1334], ['Fanta 3Lt', 2333],
    ['Fanta 591ml', 1083], ['Fanta Desechable 2.5Lt', 1490], ['Fanta Lata 350cc', 917], ['Fanta Pomelo 350ml', 917],
    ['Arom Ambientador Fantasía Marina 225g', 1008],
    ['Sprite 1.5Lt', 1667], ['Sprite Zero 1.5Lt', 1461], ['Sprite 591cc', 791], ['Sprite Lata 350cc', 917],
    ['Inca Kola 2.5Lt', 1583], ['Inca Kola 2.5lt Descartable', 1492], ['Inca kola 1.5Lt', 1667], ['Inca Kola 2Lt', 1334], ['Inca Kola 3Lt', 2333], ['Inca Kola 237ml', 333],
    ['Aquarius Limón 1.6Lt', 1225], ['Aquarius Limonada 500cc', 600], ['Aquarius Manzana 1.6Lt', 1188], ['Aquarius Pera 1.6Lt', 1186],
    ['Coca Cola Zero 591cc', 1083], ['Coca Cola Zero 3Lt', 2333], ['Coca Cola 3Lt', 2333], ['Coca Cola Zero 1.5Lt', 1667], ['Coca Cola Zero Lata 350cc', 917],
    ['Pet Nature shampoo Aloe Vera 500ml', 4990], ['Petbrilho Shampoo de Avena y Miel 500ml', 3990],
];
const filasCatalogo = CATALOGO.map(([name], i) => ({ id: i + 1, name }));
const ESPERADO = ['Inca Kola 2.5Lt|Inca Kola 2.5lt Descartable', 'Aquarius Limón 1.6Lt', 'Coca Cola Zero 591cc', 'Fanta 591ml', 'Sprite 1.5Lt',
    'Fanta 1.5Lt', 'Inca kola 1.5Lt', 'Fanta 2.5Lt|Fanta Desechable 2.5Lt', 'Coca Cola Zero 3Lt', 'Fanta 3Lt'];
const comoQuedo = (r) => (!r ? 'nada' : r.ambiguo ? r.candidatos.map((c) => c.name).join('|') : (r.producto?.name || r.name));

// ── 1. Los tamaños ──────────────────────────────────────────────────────────
console.log('1. Los tamaños que dice cada renglón');
{
    const esperados = [2500, 1600, 591, 591, 1500, 1500, 1500, 2500, 3000, 3000];
    const leidos = ZF.map(([d]) => [...tamanosDeFactura(d)]);
    check('los 10 renglones reales: «2.5» = 2.500, «1600CC», «6X591», «1.500 CC», «3 LT.», «2500X6»',
        leidos.every((t, i) => t.length === 1 && t[0] === esperados[i]), json(leidos));
    check('un armado sin tamaño no inventa uno («12x5u», «1X6», «24X8»)',
        tamanosDeFactura('SALCHICHA SUREÑA VACIO 12x5u').size === 0 && tamanosDeFactura('TOALLA FEM KOTEX NOCT 24X8').size === 0);
    check('los números chicos sueltos no son tamaños («6 PZAS», «12 UND»)', tamanosDeFactura('CHOCMAN 6 PZAS 12 UND').size === 0);
    check('gramos y kilos: «240GX14» = 240, «1KG» = 1.000', tamanosDeFactura('DORITOS QUESO 240GX14').has(240) && tamanosDeFactura('HARINA 1KG').has(1000));
    const cat = ['Fanta 2.5Lt', 'Aquarius Limón 1.6Lt', 'Coca Cola Zero Desechable 2,5Lt', 'Inca Kola Lata 350 ml', 'Sprite 591cc', 'Doritos Queso 240g', 'Coca Cola'].map(tamanoDeCatalogo);
    check('el tamaño del catálogo: 2,5 L, 1,6 L, «2,5Lt» con coma, «350 ml», 591 cc, 240 g; sin tamaño, nada',
        json(cat) === json([2500, 1600, 2500, 350, 591, 240, null]), json(cat));
    check('las palabras que identifican, sin envase ni unidades («PET», «LTS», «O.W.»)',
        json(palabrasClave('SPRITE PET O.W. 1.5 LT (6 PZAS.X1.500 CC)')) === json(['sprite']) && json(palabrasClave('Aquarius Limón 1.6Lt')) === json(['aquarius', 'limon']));
}

// ── 2. Marca y tamaño ───────────────────────────────────────────────────────
console.log('2. Marca y tamaño, con el catálogo real');
{
    const r = ZF.map(([d]) => comoQuedo(porMarcaYTamano(d, filasCatalogo)));
    check('8 de los 10 renglones encuentran su producto solos', r.filter((x, i) => x === ESPERADO[i] && !x.includes('|')).length === 8, json(r));
    check('…y los otros 2 vuelven con la duda real, solo con esos dos (desechable o no)', r[0] === ESPERADO[0] && r[7] === ESPERADO[7], json([r[0], r[7]]));
    check('si la factura dice «ZERO», no es la Coca Cola normal', comoQuedo(porMarcaYTamano('COCA COLA ZERO PET 3 LT', filasCatalogo)) === 'Coca Cola Zero 3Lt');
    check('…y si no lo dice, no es la Zero', comoQuedo(porMarcaYTamano('COCA COLA PET 3 LT', filasCatalogo)) === 'Coca Cola 3Lt');
    check('la Coca Cola normal de 591 no cae en la Zero aunque sea la única de ese tamaño', porMarcaYTamano('COCA COLA 591CC (6PZASX 591)', filasCatalogo) === null);
    check('si la factura dice «DESECHABLE», es la desechable', comoQuedo(porMarcaYTamano('FANTA DESECHABLE 2500', filasCatalogo)) === 'Fanta Desechable 2.5Lt');
    check('el sabor manda: «AQUARIUS MANZANA 1600CC» es la de manzana', comoQuedo(porMarcaYTamano('AQUARIUS MANZANA 1600CC (1X6)', filasCatalogo)) === 'Aquarius Manzana 1.6Lt');
    check('«FANTA PET 1000» es la Fanta 1Lt (1.000 ml)', comoQuedo(porMarcaYTamano('FANTA PET 1000 FSUG (6X1000)', filasCatalogo)) === 'Fanta 1Lt');
    check('un tamaño que el catálogo no tiene: nada (sigue el emparejador de siempre)', porMarcaYTamano('FANTA PET 1250 FSUG (6X1250)', filasCatalogo) === null);
    check('sin tamaño en el renglón no decide nada', porMarcaYTamano('FANTA NARANJA', filasCatalogo) === null);
    check('«Sprite» nunca da shampoo', !r[4].includes('hampoo'));
    const lecheros = [{ id: 1, name: 'Soprole Leche Entera 1lt' }, { id: 2, name: 'Soprole Leche Semidescremada 1lt' }];
    check('otro proveedor: «SOPROLE LECHE ENTERA UHT 12X1LT» es la entera', comoQuedo(porMarcaYTamano('SOPROLE LECHE ENTERA UHT 12X1LT', lecheros)) === 'Soprole Leche Entera 1lt');
}

// ── 3 y siguientes: en una base ─────────────────────────────────────────────
async function base(hasta = '9999') {
    const dir = mkdtempSync(join(tmpdir(), 'fase3d-'));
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
        args: [nombre, `sku-${nombre}`, costo],
    });
    return Number(r.rows[0].id);
}

// Lo aprendido con la sesión de Luna: tasas por producto y la caja de 6. El
// impuesto: «falta saber» si la empresa lo recupera (como el modelo real).
const sesion = (recuperable) => ({
    lectura: {
        documento: { tipo: 'FACTURA', numero: '9181274', emisor: 'EMBOTELLADORA IQUIQUE S.A.', rutEmisor: RUT_COCA, operacion: 'Zona Franca', leyendas: [] },
        columnas: [], renglones: LINEAS.map((l) => ({ ...l, unidadMedida: 'SET', otros: [], dudas: [] })),
        totales: [
            { etiqueta: 'TOTAL ($)', clave: 'neto', valor: 83879 },
            { etiqueta: 'IMPUESTOS ADICIONALES', clave: 'adicional', valor: 12363 },
            { etiqueta: 'TOTAL A PAGAR ($)', clave: 'total', valor: 96242 },
        ],
    },
    comprension: {
        mensaje: 'Listo.', operacion: { tipo: 'Zona Franca', regimen: '', explicacion: '' }, conceptos: [],
        impuestos: [{ clave: 'iaba', nombre: 'Impuesto adicional a bebidas analcohólicas (IABA)', ley: 'Art. 42 a) DL 825', esIva: false, porRenglonImpreso: false, base: 'neto', etiquetaTotal: 'IMPUESTOS ADICIONALES', tasas: [], recuperable, porQueRecuperable: '', verificado: true }],
        renglones: ZF.map((z, i) => ({ renglon: i + 1, unidadMedida: 'caja', unidadesPorCaja: 6, impuestos: [{ clave: 'iaba', tasa: z[3], motivo: z[3] === 18 ? `${z[0].split(' ')[0]} regular: más de 15 g de azúcar por 240 ml` : 'sin azúcar' }] })),
        costo: { incluyeFlete: false, explicacion: '' }, incognitas: [], preguntas: [],
        modelo: { nombre: 'Zona franca', comoReconocerla: 'CIF TOTAL', cantidadEn: 'cajas', formatoCantidad: 'numero', ivaModo: 'exenta', preciosConIva: false, noCargar: '', notas: '' },
        conocimiento: { formato: [], comercial: [], tributario: [], empresa: [] }, fuentes: [],
    },
    historial: [],
});

const db = await base();
const coca = await proveedor(db, 'Coca Cola', RUT_COCA);
const ids = {};
for (const [n, c] of CATALOGO) ids[n] = await producto(db, n, c);
const g = await modelosFacturaActions.save(db, 'acme', KEVIN, {
    supplierId: coca.id,
    modelo: { ...limpiarModelo({ name: 'Zona franca', quantityUnit: 'cajas', taxMode: 'exenta', costParts: ['neto'] }), learning: sesion('preguntar') },
});
const modelos = await modelosParaLeer(db, 'acme');
const clave = claveModelo(modelos.find((m) => m.name === 'Zona franca'));
const cargar = (extra = {}) => supplierOrderFromInvoice(db, 'acme', KEVIN, {
    proveedor: 'EMBOTELLADORA IQUIQUE S.A.', rut: RUT_COCA, lineas: LINEAS, numeroFactura: '9181274',
    modelos, modeloElegido: clave, totales: TOTALES, impuestosPie: PIE, simular: true, ...extra,
});

console.log('3. buscarProducto en la base');
{
    check('el modelo con lo aprendido quedó guardado', g.success && g.modelo.learning?.impuestos?.[0]?.recuperable === 'preguntar', json(g).slice(0, 200));
    const r = [];
    for (const [d] of ZF) r.push(await buscarProducto(db, 'acme', d, null, coca.id));
    check('los mismos 8 solos y 2 en duda, ahora en la base', r.map(comoQuedo).every((x, i) => x === ESPERADO[i]), json(r.map(comoQuedo)));
    check('…marcados «marca y tamaño», con su ficha completa', r.filter((x) => x?.porTamano).length === 8 && r.filter((x) => x?.porTamano).every((x) => Number(x.cost) > 0 && x.sku));
    check('…la duda dice qué no dice la factura y trae el costo de cada uno', /descartable/.test(r[0].motivo) && /desechable/.test(r[7].motivo) && r[7].candidatos.every((c) => c.cost > 0), json([r[0].motivo, r[7].candidatos]));
    // Lo aprendido va primero: Kevin ya eligió la Aquarius una vez.
    await db.execute({ sql: "INSERT INTO product_supplier_aliases (company_id, product_id, alias_text, supplier_id, source, created_at) VALUES ('acme', ?, 'aquariuslimon1600cc1x6', ?, 'manual', '2026-12-19')", args: [ids['Aquarius Limón 1.6Lt'], coca.id] });
    const a = await buscarProducto(db, 'acme', ZF[1][0], null, coca.id);
    check('lo aprendido (el texto que eligió la persona) sigue primero', a?.aprendido === 'nombre' && a.name === 'Aquarius Limón 1.6Lt', json(a));
    // Sin la Sprite de 1,5 L en el catálogo: antes se cargaba el shampoo («PET» + «500»).
    await db.execute({ sql: "UPDATE products SET company_id = 'otra' WHERE id = ?", args: [ids['Sprite 1.5Lt']] });
    const s = await buscarProducto(db, 'acme', ZF[4][0], null, coca.id);
    const nombres = s?.ambiguo ? s.candidatos.map((c) => c.name) : [s?.name];
    check('sin la Sprite 1,5 L, ya no entra ni se propone shampoo («PET» y «1.500» no puntúan)', !nombres.some((n) => /hampoo/i.test(n || '')), json(s));
    await db.execute({ sql: "UPDATE products SET company_id = 'acme' WHERE id = ?", args: [ids['Sprite 1.5Lt']] });
}

console.log('4. El costo de compra, el mismo de la sesión con Luna');
{
    const r = await cargar();
    check('el pedido usa lo aprendido y el costo queda «ok», sin duda', r.success && r.costoAprendido?.estado === 'ok' && !r.costoAprendido.dudas.length, json(r.costoAprendido?.dudas));
    const porRenglon = new Map(r.items.map((i) => [i.renglon, i]));
    check('cada producto con el costo por unidad que mostró Luna (con el IABA que falta saber si se recupera)',
        [...porRenglon].every(([k, i]) => cerca(i.costo, POR_UNIDAD[k - 1])), json(r.items.map((i) => [i.renglon, i.costo])));
    check('…6 unidades por pack, como aprendió', r.items.every((i) => i.cantidad === 6 && i.unidadesPorCaja === 6));
    check('…ningún renglón con «costo en duda»', !r.items.some((i) => i.dudaCosto));
    check('…se ve el impuesto, marcado «por confirmar si se recupera»', r.items[0].impuestos?.[0]?.porConfirmar === true && r.items[0].impuestos[0].tasa === 10, json(r.items[0]));
    check('…y se avisa cuánto baja si se recupera ($83.879)', r.costoAprendido.avisos.some((t) => t.includes('$12.363') && t.includes('$83.879')), json(r.costoAprendido.avisos));
    check('…el impuesto en el costo cuenta aparte del neto impreso', r.impuestosEnCosto === Math.round(r.items.reduce((s, i) => s + (i.impuestos?.[0]?.monto || 0), 0)), `${r.impuestosEnCosto}`);
    const enAfuera = r.sinEmparejar.find((x) => x.renglon === 1);
    check('lo que queda afuera trae la caja aprendida y lo que se sabe del producto', enAfuera?.unidadesPorCaja === 6 && /INCA regular/.test(enAfuera.sabido || '') && enAfuera.impuestoEnCosto === 1408, json(enAfuera));

    // Si la empresa SÍ lo recupera: el costo va sin el impuesto, como siempre.
    const db2 = await base();
    const coca2 = await proveedor(db2, 'Coca Cola', RUT_COCA);
    for (const [n, c] of CATALOGO) await producto(db2, n, c);
    await modelosFacturaActions.save(db2, 'acme', KEVIN, { supplierId: coca2.id, modelo: { ...limpiarModelo({ name: 'Zona franca', quantityUnit: 'cajas', taxMode: 'exenta', costParts: ['neto'] }), learning: sesion('si') } });
    const m2 = await modelosParaLeer(db2, 'acme');
    const si = await supplierOrderFromInvoice(db2, 'acme', KEVIN, { proveedor: 'x', rut: RUT_COCA, lineas: LINEAS, modelos: m2, modeloElegido: claveModelo(m2[0]), totales: TOTALES, impuestosPie: PIE, simular: true });
    check('si la empresa lo recupera, el costo va sin el impuesto (Coca Cola Zero 591: $984,83)', cerca(si.items.find((i) => i.renglon === 3).costo, 984.83) && si.impuestosEnCosto === 0 && !si.costoAprendido.avisos.length, json(si.items[1]));
}

console.log('5. Lo que se le pide a Luna');
{
    const renglones = [{
        renglon: 1, descripcion: ZF[0][0], codigo: null, unidadesPorCaja: 6, costoUnidad: 1538.33, sabido: 'Inca Kola regular: 21 g de azúcar',
        duda: 'hay 2 del mismo tamaño', candidatos: [{ id: 5423, name: 'Inca Kola 2.5Lt', cost: 1583 }, { id: 8016, name: 'Inca Kola 2.5lt Descartable', cost: 1492 }],
    }];
    const p = pedidoEmparejar({ proveedor: 'Coca Cola', renglones });
    const contenido = p.input[0].content;
    check('sin la foto y sin volver a leer: solo texto', contenido.length === 1 && contenido[0].type === 'input_text' && !p.tools.some((t) => t.type === 'code_interpreter'));
    check('puede buscar en internet, con tope (4) y respuesta con forma fija', p.tools[0].type === 'web_search' && p.max_tool_calls === PRESUPUESTO_EMPAREJAR.herramientas && PRESUPUESTO_EMPAREJAR.herramientas === 4
        && p.text.format.strict === true && p.max_output_tokens > 0);
    check('…no vuelve a analizar la factura ni sus impuestos', /NO vuelvas a analizar la factura/.test(INSTRUCCIONES_EMPAREJAR));
    check('…y en internet no manda datos de la tienda', /PRIVACIDAD/.test(INSTRUCCIONES_EMPAREJAR) && /Nunca datos de la tienda/.test(INSTRUCCIONES_EMPAREJAR));
    const t = textoEmparejar({ proveedor: 'Coca Cola', renglones });
    check('cada renglón con lo que se sabe, el costo por unidad y los candidatos con su costo',
        t.includes('Inca Kola regular') && t.includes('$1.538,33') && t.includes('id 8016: Inca Kola 2.5lt Descartable (costo guardado $1.492)') && t.includes('packs o cajas de 6'), t);

    const pasados = [{ renglon: 1, ids: [5423, 8016] }, { renglon: 8, ids: [5074, 8287] }];
    const e = eleccionesDe(json({ productos: [
        { renglon: 1, productoId: 8016, seguro: true, motivo: 'PET sin «RET»' },
        { renglon: 8, productoId: 9999, seguro: true, motivo: 'inventado' },
        { renglon: 5, productoId: 5074, seguro: true, motivo: 'renglón que no se le pasó' },
    ] }), pasados);
    check('lo que elige Luna se valida: solo un candidato de ESE renglón', e.size === 1 && e.get(1).productId === 8016 && e.get(1).seguro === true, json([...e]));
    check('…un JSON roto no cuenta', eleccionesDe('no es json', pasados).size === 0);
    check('…«seguro» tiene que venir en true', eleccionesDe(json({ productos: [{ renglon: 1, productoId: 8016, seguro: 'si', motivo: '' }] }), pasados).get(1).seguro === false);
}

console.log('6. El pedido con lo que eligió Luna');
{
    const elecciones = new Map([
        [1, { productId: ids['Inca Kola 2.5lt Descartable'], seguro: true, motivo: 'PET sin RET es desechable; su costo es el más cercano' }],
        [8, { productId: ids['Fanta Desechable 2.5Lt'], seguro: false, motivo: 'Probablemente la desechable' }],
        // Uno que ya se emparejó solo: no se toca.
        [4, { productId: ids['Fanta 2Lt'], seguro: true, motivo: 'no debería usarse' }],
    ]);
    const r = await cargar({ elecciones });
    const inca = r.items.find((i) => i.renglon === 1);
    check('seguro: entra al pedido marcado «Luna», con su motivo', inca?.producto === 'Inca Kola 2.5lt Descartable' && inca.comoSeEmparejo === 'Luna' && /desechable/.test(inca.motivoLuna), json(inca));
    check('…con la caja aprendida y el costo de compra ($1.538,33 × 6)', inca.cantidad === 6 && cerca(inca.costo, 1538.33));
    check('lo que se emparejó solo no lo cambia Luna', r.items.find((i) => i.renglon === 4)?.producto === 'Fanta 591ml');
    const fanta = r.sinEmparejar.find((x) => x.renglon === 8);
    check('si Luna duda: queda afuera con su sugerencia PRIMERO y marcada', fanta?.candidatos?.[0]?.name === 'Fanta Desechable 2.5Lt' && fanta.candidatos[0].sugerido === true
        && fanta.candidatos.length === 2 && /Probablemente/.test(fanta.motivoLuna), json(fanta));
    check('…con la caja aprendida, para que al tocarla entre por unidad', fanta.unidadesPorCaja === 6 && fanta.cantidad === 1 && cerca(fanta.costo, 8885));
    check('9 de 10 en el pedido', r.emparejados === 9, r.emparejados);

    // Lo que se elige a mano entra IGUAL que lo que se empareja solo: se compara
    // cada candidato (`entra`) con el mismo producto elegido por Luna.
    const igualQueSolo = async (nombre, linea, cambios = {}) => {
        const ms = modelos.map((m) => ({ ...m, ...cambios }));
        const opciones = { lineas: [linea], modelos: ms, totales: null, impuestosPie: [] };
        const mano = (await cargar(opciones)).sinEmparejar[0]?.candidatos?.find((c) => c.name === nombre)?.entra;
        const solo = (await cargar({ ...opciones, elecciones: new Map([[1, { productId: ids[nombre], seguro: true, motivo: 'x' }]]) })).items[0];
        return { mano, solo, ok: Boolean(mano && solo) && mano.cantidad === solo.cantidad && cerca(mano.costo, solo.costo) };
    };
    const FANTA = 'Fanta Desechable 2.5Lt';
    const f25 = { ...L(ZF[7][0], 1, 7530.08, 7530), empaque: 'X06' };
    const pack = await igualQueSolo(FANTA, f25);
    check('elegir a mano un pack de 6: 6 × $1.480,83, igual que solo', pack.ok && pack.mano.cantidad === 6 && cerca(pack.mano.costo, 1480.83), json(pack));
    const mixta = await igualQueSolo(FANTA, { ...f25, sueltas: 3, neto: 11295, precioLista: null }, { quantityFormat: 'cajas_sueltas' });
    check('…«1/3» (una caja y tres sueltas) son 9 unidades, no 6', mixta.ok && mixta.mano.cantidad === 9, json(mixta));
    const soloS = await igualQueSolo(FANTA, { ...f25, cantidad: 0, sueltas: 3, neto: 3765, precioLista: null }, { quantityFormat: 'cajas_sueltas' });
    check('…«0/3» son 3 unidades, no 18', soloS.ok && soloS.mano.cantidad === 3, json(soloS));
    const unid = await igualQueSolo(FANTA, { ...L(ZF[7][0], 6, 1255, 7530), empaque: 'X06' }, { quantityUnit: 'unidades' });
    check('…si la factura ya cuenta unidades, no se multiplica', unid.ok && unid.mano.cantidad === 6, json(unid));
    await db.execute({ sql: 'UPDATE products SET extra_taxes = ? WHERE id = ?', args: [json([{ name: 'IABA', rate: 18 }]), ids[FANTA]] });
    const ficha = await igualQueSolo(FANTA, f25);
    check('…si su ficha ya suma el impuesto, no se cuenta dos veces ($1.255)', ficha.ok && cerca(ficha.mano.costo, 1255) && ficha.mano.impuestoEnCosto === 0, json(ficha));
    await db.execute({ sql: 'UPDATE products SET extra_taxes = NULL WHERE id = ?', args: [ids[FANTA]] });

    // No se crea el pedido con «simular»; sin simular, sí, y guarda quién lo eligió.
    const real = await cargar({ elecciones, simular: false });
    const guardado = JSON.parse((await db.execute({ sql: 'SELECT items FROM supplier_orders WHERE id = ?', args: [real.pedidoId] })).rows[0].items);
    check('el pedido guarda que lo identificó Luna (para revisarlo en el pedido)', guardado.find((i) => i.renglon === 1)?.comoSeEmparejo === 'Luna');
}

// ── 7. De punta a punta ─────────────────────────────────────────────────────
function openaiDeMentira() {
    const respuestas = new Map();
    const llamadas = { create: [], files: [], borrados: [], cancel: 0 };
    let fallarCreate = false;
    return {
        llamadas, respuestas,
        set fallar(v) { fallarCreate = v; },
        files: {
            create: async (p) => { llamadas.files.push(p); return { id: `file-${llamadas.files.length}` }; },
            delete: async (id) => { llamadas.borrados.push(id); },
        },
        responses: {
            create: async (p) => {
                if (fallarCreate) throw new Error('OpenAI no responde');
                llamadas.create.push(p);
                const id = `resp_${llamadas.create.length}`;
                respuestas.set(id, { id, status: 'queued', output: [], usage: null });
                return { id, status: 'queued' };
            },
            retrieve: async (id) => ({ ...respuestas.get(id) }),
            cancel: async () => { llamadas.cancel++; },
        },
        terminar(id, texto, status = 'completed') {
            respuestas.set(id, { id, status, output_text: texto, output: [], usage: { input_tokens: 5000, output_tokens: 2000, input_tokens_details: { cached_tokens: 0 } } });
        },
    };
}
const FOTO = 'data:image/jpeg;base64,' + Buffer.from('foto de prueba').toString('base64');
const lectura = (numero) => json({
    proveedor: 'EMBOTELLADORA IQUIQUE S.A.', rutEmisor: RUT_COCA, numeroFactura: numero, fecha: '2026-12-19', totalNeto: 83879,
    lineas: LINEAS, totales: TOTALES, impuestosPie: PIE, modelo: clave,
});
console.log('7. De punta a punta');
{
    const ai = openaiDeMentira();
    const pedido = await armarPedido(db, 'acme', 'leer', { imagen: FOTO });
    const e = await encargar(db, KEVIN, 'acme', 'leer', null, pedido, ai);
    const lect = ai.llamadas.create[0];
    check('la lectura va con tope de Python (16) y de salida', lect.max_tool_calls === PRESUPUESTO_CARGA.herramientas && PRESUPUESTO_CARGA.herramientas === 16 && lect.max_output_tokens === PRESUPUESTO_CARGA.tokens);
    check('…y sabe que el formato de un modelo aprendido ya se estudió', lect.instructions.includes(INSTRUCCIONES_PYTHON) && /ya se estudió: no lo vuelvas a investigar/.test(INSTRUCCIONES_PYTHON));
    ai.terminar('resp_1', lectura('9181274'));
    const s1 = await estadoDelTrabajo(db, KEVIN, 'acme', e.trabajo, ai);
    const luna = ai.llamadas.create[1];
    check('la lectura cuadra: no hay segunda mirada, pero quedan 2 sin producto → Luna', s1.pendiente && s1.etapa === 'emparejar' && ai.llamadas.create.length === 2, json(s1));
    check('…a Luna van solo esos 2 renglones, sin la foto', luna.input[0].content.length === 1 && /Renglón 1:/.test(luna.input[0].content[0].text) && /Renglón 8:/.test(luna.input[0].content[0].text)
        && !/Renglón 4:/.test(luna.input[0].content[0].text) && luna.tools[0].type === 'web_search');
    check('…la foto no se borra todavía, y el pedido no se creó', ai.llamadas.borrados.length === 0);
    // lecturaFactura.js importa sin extensión (lo resuelve Vite): se mira el texto.
    check('mientras busca, la pantalla lo dice', /etapa === 'emparejar'\) return 'Buscando en tu catálogo/.test(readFileSync('src/lib/lecturaFactura.js', 'utf8')));
    const idInca = ids['Inca Kola 2.5lt Descartable'], idFanta = ids['Fanta Desechable 2.5Lt'];
    ai.terminar('resp_2', json({ productos: [
        { renglon: 1, productoId: idInca, seguro: true, motivo: 'PET sin RET es desechable' },
        { renglon: 8, productoId: idFanta, seguro: true, motivo: 'PET sin RET es desechable' },
    ] }));
    const s2 = await estadoDelTrabajo(db, KEVIN, 'acme', e.trabajo, ai);
    check('con lo que eligió Luna: pedido creado con los 10 productos', s2.success && s2.pedidoId > 0 && s2.emparejados === 10 && !s2.sinEmparejar.length, json(s2).slice(0, 300));
    check('…los 2 de Luna, marcados', s2.items.filter((i) => i.comoSeEmparejo === 'Luna').map((i) => i.renglon).join() === '1,8');
    check('…con el costo de la sesión con Luna, sin duda', s2.items.every((i) => cerca(i.costo, POR_UNIDAD[i.renglon - 1])) && s2.costoAprendido?.estado === 'ok');
    check('…el neto impreso cuadra con lo cargado (el impuesto va aparte)', s2.factura.diferencia === 0, json(s2.factura));
    check('…y la foto se borra al final', json(ai.llamadas.borrados) === '["file-1"]');
    const cobros = (await db.execute("SELECT kind, credits FROM ai_usage WHERE company_id = 'acme' ORDER BY id")).rows.map((x) => `${x.kind}:${x.credits}`);
    check('se cobra una foto; Luna solo anota lo que costó', json(cobros.slice(-2)) === json(['foto:3', 'sigue:0']), json(cobros));
    const otra = await estadoDelTrabajo(db, KEVIN, 'acme', e.trabajo, ai);
    check('preguntar de nuevo no crea otro pedido', otra.pedidoId === s2.pedidoId);

    // Si Luna no termina: el pedido sale igual, con los 2 para elegir.
    const e2 = await encargar(db, KEVIN, 'acme', 'leer', null, await armarPedido(db, 'acme', 'leer', { imagen: FOTO }), ai);
    ai.terminar('resp_3', lectura('9181275'));
    await estadoDelTrabajo(db, KEVIN, 'acme', e2.trabajo, ai);
    ai.terminar('resp_4', '', 'failed');
    const f = await estadoDelTrabajo(db, KEVIN, 'acme', e2.trabajo, ai);
    check('si Luna falla, el pedido sale con 8 y los 2 para elegir con un toque', f.success && f.emparejados === 8 && f.sinEmparejar.length === 2 && f.sinEmparejar.every((x) => x.candidatos?.length === 2), json(f).slice(0, 300));

    // Si no se puede encargar a Luna: como antes, sin esperar.
    const e3 = await encargar(db, KEVIN, 'acme', 'leer', null, await armarPedido(db, 'acme', 'leer', { imagen: FOTO }), ai);
    ai.terminar('resp_5', lectura('9181276'));
    ai.fallar = true;
    const n = await estadoDelTrabajo(db, KEVIN, 'acme', e3.trabajo, ai);
    ai.fallar = false;
    check('si no se puede encargar a Luna, el pedido sale igual al tiro', n.success && n.emparejados === 8, json(n).slice(0, 200));

    // Con todo resuelto (la persona ya eligió una vez), no se llama a Luna.
    for (const [texto, id] of [['incakolapet251x6', idInca], ['fantapet2500fsug2500x6', idFanta]]) {
        await db.execute({ sql: "INSERT INTO product_supplier_aliases (company_id, product_id, alias_text, supplier_id, source, created_at) VALUES ('acme', ?, ?, ?, 'manual', '2026-12-19')", args: [id, texto, coca.id] });
    }
    const antes = ai.llamadas.create.length;
    const e4 = await encargar(db, KEVIN, 'acme', 'leer', null, await armarPedido(db, 'acme', 'leer', { imagen: FOTO }), ai);
    ai.terminar(`resp_${antes + 1}`, lectura('9181277'));
    const t = await estadoDelTrabajo(db, KEVIN, 'acme', e4.trabajo, ai);
    check('lo que ya se eligió una vez entra solo: 10 de 10 sin llamar a Luna', t.success && t.emparejados === 10 && ai.llamadas.create.length === antes + 1, json(t).slice(0, 200));

    // 8. El cuadre: con lo aprendido, sin el control «Costo que se carga (sin IVA)».
    console.log('8. El cuadre');
    check('con lo aprendido el cuadre no muestra el «costo sin IVA» (diría $83.879 y se cargan $96.242)',
        t.cuadre && !t.cuadre.controles.some((c) => c.clave === 'costo') && t.cuadre.estado === 'ok', json(t.cuadre));
}

// La segunda mirada hereda el tope de la lectura.
{
    const b = pedidoLectura({ archivo: 'file-1', modelos, columnas: true });
    const sm = pedidoSegundaMirada({ base: b, previo: 'resp_1', observaciones: ['x'] });
    check('la segunda mirada usa el mismo tope', sm.max_tool_calls === PRESUPUESTO_CARGA.herramientas);
    const vieja = pedidoLectura({ imagen: FOTO });
    check('la lectura de las APK viejas (sin Python) no cambia', vieja.max_tool_calls === undefined && vieja.tools === undefined);
}

console.log(fallas ? `\n${fallas} FALLA(S)` : '\ntodo OK');
process.exit(fallas ? 1 : 0);
