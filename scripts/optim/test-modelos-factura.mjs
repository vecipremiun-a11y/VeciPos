// Facturas por proveedor, Fase 2 (migración 0050): los modelos de factura.
//
// Kevin, 15-dic-2026: que el lector sepa qué factura está leyendo. Prueba:
//   1) guardar, cambiar, listar y borrar modelos (permisos, nombres, tope);
//   2) lo que la IA recibe: el texto de los modelos y el esquema con `modelo`;
//   3) qué modelo vale: el del proveedor reconocido, nunca el de otro;
//   4) las reglas del servidor: exenta → IVA 0; cajas → a unidades; unidades → nunca;
//   5) la factura de ejemplo: la propuesta y el RUT impreso;
//   6) sin la migración: todo sigue como antes.
//
// Corre contra bases locales armadas con las migraciones. No toca ninguna real.
//
//   node scripts/optim/test-modelos-factura.mjs

import { createClient } from '@libsql/client';
import { readFileSync, readdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    modelosFacturaActions, modelosParaLeer, bloqueDeModelos, esquemaConModelo, resolverModelo,
    bultoSegunModelo, propuestaDesdeMuestra, rutDeLaMuestra, ESQUEMA_MUESTRA, claveModelo,
} from '../../api/_lib/modelosFactura.js';
import { supplierOrderFromInvoice } from '../../api/_lib/purchaseActions.js';

let fallas = 0;
const check = (l, ok, extra = '') => {
    console.log(`${ok ? '  OK  ' : ' FALLA'} ${l}${!ok && extra !== '' ? ' -> ' + extra : ''}`);
    if (!ok) fallas++;
};
const json = (x) => JSON.stringify(x);

function rut(cuerpo) {
    let s = 0, m = 2;
    const d = String(cuerpo);
    for (let i = d.length - 1; i >= 0; i--) { s += Number(d[i]) * m; m = m === 7 ? 2 : m + 1; }
    const r = 11 - (s % 11);
    return `${d}-${r === 11 ? '0' : r === 10 ? 'K' : r}`;
}
const conPuntos = (r) => r.replace(/^(\d+)-/, (_, c) => c.replace(/\B(?=(\d{3})+(?!\d))/g, '.') + '-');
const RUT_COCA = rut(96100200);
const RUT_CCU = rut(90500600);
const RUT_NUEVO = rut(76555444);
const RUT_EMPRESA = rut(77777777);

async function base(hasta = '9999') {
    const dir = mkdtempSync(join(tmpdir(), 'modfact-'));
    const db = createClient({ url: `file:${join(dir, 't.db').split(String.fromCharCode(92)).join('/')}` });
    // Base descartable: sin esperar al disco en cada sentencia (diez veces más rápido).
    await db.execute('PRAGMA synchronous=OFF');
    for (const f of readdirSync('migrations').filter((x) => /^\d{4}_.*\.sql$/.test(x) && x < hasta).sort()) {
        for (const s of readFileSync(join('migrations', f), 'utf8').replace(/--[^\n]*/g, '').split(/;\s*(?:\n|$)/).map((x) => x.trim()).filter(Boolean)) {
            try { await db.execute(s); } catch (e) { if (!/duplicate column|already exists/i.test(e.message)) throw e; }
        }
    }
    await db.execute({ sql: "INSERT INTO companies (id, name, receipt_tax_id) VALUES ('acme','Acme', ?)", args: [conPuntos(RUT_EMPRESA)] });
    await db.execute("INSERT INTO companies (id, name) VALUES ('otra','Otra')");
    await db.execute("INSERT INTO users (id, username, password, name, role, company_id) VALUES (1,'k','x','Kevin','user','acme')");
    await db.execute("INSERT INTO user_companies VALUES (1,'acme','owner')");
    await db.execute("INSERT INTO users (id, username, password, name, role, company_id) VALUES (2,'c','x','Cajera','user','acme')");
    await db.execute("INSERT INTO user_companies VALUES (2,'acme','cashier')");
    return db;
}
const KEVIN = { uid: 1, username: 'Kevin' };
const CAJERA = { uid: 2, username: 'Cajera' };

async function proveedor(db, nombre, ruts = null, empresa = 'acme') {
    const r = await db.execute({
        sql: `INSERT INTO suppliers (name, company_id, status, rut) VALUES (?, ?, 'active', ?) RETURNING id`,
        args: [nombre, empresa, ruts],
    });
    return Number(r.rows[0].id);
}
async function producto(db, nombre, { costo = 700, caja = 0, iva = 19 } = {}) {
    const r = await db.execute({
        sql: `INSERT INTO products (company_id, name, sku, price, cost, stock, unit, tax_rate, category, units_per_box)
              VALUES ('acme', ?, ?, 1000, ?, 5, 'Und', ?, 'Bebidas', ?) RETURNING id`,
        args: [nombre, `sku-${nombre}`, costo, iva, caja],
    });
    return Number(r.rows[0].id);
}
const { list, save } = modelosFacturaActions;
const borrar = modelosFacturaActions.delete;

// Un renglón de factura como lo devuelve la IA.
const renglon = (descripcion, cantidad, costo, extra = {}) => ({
    codigo: null, descripcion, cantidad, costo, totalLinea: Math.round(cantidad * costo), empaque: '', iva: 19, ...extra,
});

// ── 1. Guardar, cambiar, listar y borrar ───────────────────────────────────
console.log('1. Guardar, cambiar, listar y borrar');
{
    const db = await base();
    const coca = await proveedor(db, 'Coca Cola', RUT_COCA);
    const ajeno = await proveedor(db, 'De otra empresa', null, 'otra');

    const sinPermiso = await save(db, 'acme', CAJERA, { supplierId: coca, modelo: { name: 'Con IVA' } });
    check('una cajera sin permiso no guarda modelos', !sinPermiso.success && /no puede editar proveedores/.test(sinPermiso.error), json(sinPermiso));

    const sinNombre = await save(db, 'acme', KEVIN, { supplierId: coca, modelo: { name: '   ' } });
    check('sin nombre no se guarda', !sinNombre.success && /nombre/.test(sinNombre.error), json(sinNombre));

    const otraEmpresa = await save(db, 'acme', KEVIN, { supplierId: ajeno, modelo: { name: 'X' } });
    check('no se guarda en el proveedor de otra empresa', !otraEmpresa.success, json(otraEmpresa));

    const mini = 'data:image/jpeg;base64,' + 'A'.repeat(2000);
    const a = await save(db, 'acme', KEVIN, {
        supplierId: coca,
        modelo: {
            name: '  Zona   franca ', howToRecognize: 'Dice ZONA FRANCA', quantityUnit: 'cajas', taxMode: 'exenta',
            pricesIncludeTax: false, columns: 'CÓDIGO: código\n\n  CANT:   cajas  ', skip: 'Envases',
            notes: 'El ILA va aparte', quantityUnitRaro: 1,
            example: [{ codigo: ' 1234 ', descripcion: 'CC 1.5 DESC6', cantidad: 2, costo: 8400, totalLinea: 16800, empaque: '6' }, { descripcion: '' }],
            sampleImage: mini,
        },
    });
    check('se guarda el modelo', a.success && a.modelo.id > 0, json(a));
    check('se limpian los textos', a.modelo?.name === 'Zona franca' && a.modelo.columns === 'CÓDIGO: código\nCANT: cajas', json(a.modelo));
    check('el ejemplo queda limpio y sin renglones vacíos', a.modelo?.example.length === 1 && a.modelo.example[0].codigo === '1234', json(a.modelo?.example));
    check('reglas: cajas y exenta', a.modelo?.quantityUnit === 'cajas' && a.modelo.taxMode === 'exenta', json(a.modelo));
    check('la miniatura se guarda', a.modelo?.sampleImage === mini);

    const raro = await save(db, 'acme', KEVIN, { supplierId: coca, modelo: { name: 'Raro', quantityUnit: 'kilos', taxMode: 'mitad' } });
    check('valores fuera de lista quedan en «según el renglón»', raro.modelo?.quantityUnit === 'renglon' && raro.modelo.taxMode === 'renglon', json(raro.modelo));

    const dup = await save(db, 'acme', KEVIN, { supplierId: coca, modelo: { name: 'ZONA FRÁNCA' } });
    check('el mismo nombre (sin importar mayúsculas ni tildes) no se repite', !dup.success && /ya tiene un modelo/.test(dup.error), json(dup));

    const cambio = await save(db, 'acme', KEVIN, { supplierId: coca, modelo: { id: a.modelo.id, name: 'Zona franca', notes: 'otra nota', taxMode: 'exenta' } });
    check('cambiar con el mismo nombre se puede', cambio.success && cambio.modelo.notes === 'otra nota', json(cambio));
    check('cambiar el texto no borra la miniatura', cambio.modelo?.sampleImage === mini);

    const grande = await save(db, 'acme', KEVIN, { supplierId: coca, modelo: { id: a.modelo.id, name: 'Zona franca', sampleImage: 'data:image/jpeg;base64,' + 'A'.repeat(200000) } });
    check('una miniatura demasiado grande no se guarda (el modelo sí)', grande.success && grande.modelo.sampleImage === null, json({ ok: grande.success, img: grande.modelo?.sampleImage }));

    const ccu = await proveedor(db, 'CCU', RUT_CCU);
    const ajenoModelo = await save(db, 'acme', KEVIN, { supplierId: ccu, modelo: { id: a.modelo.id, name: 'Robado' } });
    check('no se cambia un modelo pasándolo a otro proveedor', !ajenoModelo.success, json(ajenoModelo));

    for (let i = 0; i < 4; i++) await save(db, 'acme', KEVIN, { supplierId: coca, modelo: { name: `Extra ${i}` } });
    const septimo = await save(db, 'acme', KEVIN, { supplierId: coca, modelo: { name: 'Séptimo' } });
    check('tope de 6 modelos por proveedor', !septimo.success && /hasta 6/.test(septimo.error), json(septimo));

    const l = await list(db, 'acme', KEVIN, { supplierId: coca });
    check('la lista trae los 6 de Coca Cola', l.success && l.disponible && l.modelos.length === 6, json({ n: l.modelos?.length }));
    const lOtra = await list(db, 'acme', KEVIN, { supplierId: ajeno });
    check('no se listan los de otra empresa', !lOtra.success, json(lOtra));

    const bCajera = await borrar(db, 'acme', CAJERA, { id: raro.modelo.id });
    check('una cajera no borra', !bCajera.success);
    const b = await borrar(db, 'acme', KEVIN, { id: raro.modelo.id });
    const bOtra = await borrar(db, 'otra', KEVIN, { id: a.modelo.id });
    check('se borra', b.success && (await list(db, 'acme', KEVIN, { supplierId: coca })).modelos.length === 5);
    check('no se borra desde otra empresa', !bOtra.success, json(bOtra));
    const audit = (await db.execute("SELECT COUNT(*) AS n FROM audit_logs WHERE entity = 'SUPPLIER_INVOICE_MODEL'")).rows[0].n;
    check('queda en la bitácora', Number(audit) >= 7, String(audit));
}

// ── 2. Lo que la IA recibe ─────────────────────────────────────────────────
console.log('2. Lo que la IA recibe');
{
    const db = await base();
    const coca = await proveedor(db, 'Coca Cola', `${RUT_COCA},${RUT_NUEVO}`);
    const ccu = await proveedor(db, 'CCU', RUT_CCU);
    const borrado = await proveedor(db, 'Se borró');
    const iva = (await save(db, 'acme', KEVIN, { supplierId: coca, modelo: { name: 'Con IVA', howToRecognize: 'FACTURA ELECTRÓNICA', quantityUnit: 'cajas' } })).modelo;
    const zf = (await save(db, 'acme', KEVIN, {
        supplierId: coca,
        modelo: {
            name: 'Zona franca', howToRecognize: 'Dice ZONA FRANCA', taxMode: 'exenta', columns: 'CÓD: código\nCANT: cajas',
            skip: 'Envases', notes: 'ILA aparte', example: [{ codigo: '55', descripcion: 'CC 1.5 X6', cantidad: 2.5, costo: 8400, totalLinea: 21000, empaque: 'X6' }],
        },
    })).modelo;
    await save(db, 'acme', KEVIN, { supplierId: ccu, modelo: { name: 'Normal', active: false } });
    await save(db, 'acme', KEVIN, { supplierId: borrado, modelo: { name: 'Huérfano' } });
    await db.execute({ sql: 'DELETE FROM suppliers WHERE id = ?', args: [borrado] });

    const modelos = await modelosParaLeer(db, 'acme');
    check('solo los activos y de proveedores que existen', modelos.length === 2 && modelos.every((m) => m.supplierId === coca), json(modelos.map((m) => m.name)));
    check('con el nombre y los RUT del proveedor', modelos[0].supplierName === 'Coca Cola' && modelos[0].supplierRuts.length === 2, json(modelos[0]));
    check('sin la miniatura', modelos.every((m) => m.sampleImage === undefined));

    const t = bloqueDeModelos(modelos);
    check('el texto nombra al proveedor con sus RUT', t.includes(`Proveedor «Coca Cola» · RUT ${conPuntos(RUT_COCA)}, ${conPuntos(RUT_NUEVO)}`), t.slice(0, 400));
    check('cada modelo con su clave', t.includes(`Modelo ${claveModelo(iva)}: «Con IVA»`) && t.includes(`Modelo ${claveModelo(zf)}: «Zona franca»`));
    check('dice cómo se reconoce, columnas, cajas, exenta, qué no cargar y notas',
        t.includes('Se reconoce por: Dice ZONA FRANCA') && t.includes('      CANT: cajas') && t.includes('viene en CAJAS')
        && t.includes('No lleva IVA') && t.includes('no los incluyas: Envases') && t.includes('ILA aparte'));
    check('trae el renglón de ejemplo', t.includes('código 55 | "CC 1.5 X6" | cantidad 2,5 | costo 8400 | total 21000 | empaque "X6"'), t);
    check('prohíbe usar el modelo de otro proveedor', /Nunca uses el modelo de otro proveedor/.test(t));
    check('sin modelos, nada', bloqueDeModelos([]) === '');

    const esquema = { type: 'object', properties: { a: { type: 'string' } }, required: ['a'], additionalProperties: false };
    const conModelo = esquemaConModelo(esquema, modelos);
    check('el esquema suma `modelo` con las claves y ""', json(conModelo.properties.modelo.enum) === json(['', claveModelo(iva), claveModelo(zf)]) && conModelo.required.includes('modelo'));
    check('el esquema original no se toca', !esquema.properties.modelo && esquema.required.length === 1);
    check('sin modelos, el esquema es el mismo', esquemaConModelo(esquema, []) === esquema);

    // Estricto (OpenAI): todo objeto con todas sus propiedades obligatorias y sin extras.
    const estricto = (s, ruta = '') => {
        if (s?.type === 'object' || (Array.isArray(s?.type) && s.type.includes('object'))) {
            const props = Object.keys(s.properties || {});
            if (s.additionalProperties !== false) return `${ruta}: additionalProperties`;
            const falta = props.find((p) => !s.required?.includes(p));
            if (falta) return `${ruta}.${falta} no es obligatoria`;
            for (const p of props) { const e = estricto(s.properties[p], `${ruta}.${p}`); if (e) return e; }
        }
        if (s?.items) return estricto(s.items, `${ruta}[]`);
        return null;
    };
    check('el esquema de la factura de ejemplo es estricto', estricto(ESQUEMA_MUESTRA) === null, estricto(ESQUEMA_MUESTRA));
    check('el esquema con `modelo` es estricto', estricto(conModelo) === null, estricto(conModelo));
}

// ── 3. Qué modelo vale ─────────────────────────────────────────────────────
console.log('3. Qué modelo vale');
{
    const m1 = { id: 1, supplierId: 10, name: 'Con IVA', howToRecognize: 'x', supplierName: 'Coca Cola' };
    const m2 = { id: 2, supplierId: 10, name: 'Zona franca', howToRecognize: 'y', supplierName: 'Coca Cola' };
    const m3 = { id: 3, supplierId: 20, name: 'Normal', howToRecognize: '', supplierName: 'CCU' };
    const todos = [m1, m2, m3];
    check('el elegido, del mismo proveedor', resolverModelo(todos, 'M2', 10).modelo === m2);
    check('la clave se acepta en minúscula y con espacios', resolverModelo(todos, ' m2 ', 10).modelo === m2);
    const otro = resolverModelo(todos, 'M3', 10);
    check('el de otro proveedor se descarta', otro.modelo === null && otro.descartado?.motivo === 'otro_proveedor' && otro.descartado.proveedor === 'CCU', json(otro));
    const nadie = resolverModelo(todos, 'M1', null);
    check('sin proveedor reconocido, tampoco se aplica', nadie.modelo === null && nadie.descartado?.motivo === 'sin_proveedor', json(nadie));
    check('un solo modelo sin «se reconoce por» vale aunque no lo elija', resolverModelo(todos, '', 20).modelo === m3);
    check('con dos modelos y sin elegir, ninguno', resolverModelo(todos, '', 10).modelo === null && resolverModelo(todos, '', 10).descartado === null);
    check('una clave que no existe no hace nada', resolverModelo(todos, 'M99', 10).modelo === null && resolverModelo(todos, 'M99', 10).descartado === null);
    check('sin modelos, nada', resolverModelo([], 'M1', 10).modelo === null);
}

// ── 4. Las reglas del servidor ─────────────────────────────────────────────
console.log('4. Las reglas del servidor');
{
    // bultoSegunModelo, suelto
    const seguro = { unidades: 12, seguro: true };
    const sugerencia = { unidades: 12, seguro: false, motivo: 'm' };
    check('sin modelo, lo de siempre', bultoSegunModelo(sugerencia, {}, 8400, undefined) === sugerencia);
    check('«unidades»: nunca por caja', bultoSegunModelo(seguro, {}, 8400, 'unidades') === null);
    const conModelo = (u) => json({ unidades: u, seguro: true, porModelo: true });
    check('«cajas»: la sugerencia por costo se aplica', json(bultoSegunModelo(sugerencia, { cost: 700 }, 8400, 'cajas')) === conModelo(12));
    check('«cajas»: la del armado leído en el renglón, también', json(bultoSegunModelo(sugerencia, {}, 8400, 'cajas', 'X12')) === conModelo(12));
    check('«cajas»: la que sale solo del nombre sigue siendo sugerencia', bultoSegunModelo(sugerencia, {}, 8400, 'cajas') === sugerencia);
    check('«cajas»: lo seguro sigue seguro y no es por el modelo', bultoSegunModelo(seguro, {}, 8400, 'cajas').porModelo === false);
    check('«cajas»: con la caja guardada y sin costo', json(bultoSegunModelo(null, { cost: 0, units_per_box: 6 }, 9000, 'cajas')) === conModelo(6));
    check('«cajas»: la caja guardada gana a un número del nombre («1.5L» no es caja de 2)', json(bultoSegunModelo({ unidades: 2, seguro: false }, { cost: 0, units_per_box: 6 }, 9000, 'cajas')) === conModelo(6));
    check('«cajas»: la caja guardada gana al costo si da un costo creíble (subió el precio)', json(bultoSegunModelo({ unidades: 12, seguro: false }, { cost: 700, units_per_box: 10 }, 8400, 'cajas')) === conModelo(10));
    check('«cajas»: si el costo es el de una unidad, no', bultoSegunModelo(null, { cost: 700, units_per_box: 6 }, 710, 'cajas') === null);
    check('«cajas»: si la caja guardada no cuadra con el costo, no se inventa', bultoSegunModelo(null, { cost: 700, units_per_box: 6 }, 900, 'cajas') === null);
    check('«cajas»: sin nada con qué saber, se avisa', bultoSegunModelo(null, { cost: 0, units_per_box: 0 }, 9000, 'cajas')?.sinDato === true);

    const db = await base();
    const coca = await proveedor(db, 'Coca Cola', RUT_COCA);
    const ccu = await proveedor(db, 'CCU', RUT_CCU);
    const zf = (await save(db, 'acme', KEVIN, { supplierId: coca, modelo: { name: 'Zona franca', howToRecognize: 'ZONA FRANCA', taxMode: 'exenta' } })).modelo;
    const cajas = (await save(db, 'acme', KEVIN, { supplierId: coca, modelo: { name: 'Con IVA', howToRecognize: 'FACTURA ELECTRÓNICA', quantityUnit: 'cajas' } })).modelo;
    const ccuModelo = (await save(db, 'acme', KEVIN, { supplierId: ccu, modelo: { name: 'Normal', quantityUnit: 'unidades' } })).modelo;
    const modelos = await modelosParaLeer(db, 'acme');

    const fanta = await producto(db, 'Fanta 1.5L', { costo: 0, caja: 6 });
    const sprite = await producto(db, 'Sprite 1.5L', { costo: 700, caja: 0 });
    const kem = await producto(db, 'Kem Piña', { costo: 0, caja: 0 });
    const coca1 = await producto(db, 'Coca Cola 1L', { costo: 700, caja: 10 });
    await producto(db, 'Pap Uva 1.5L');
    await producto(db, 'Pap Pera 1.5L');

    // Zona franca: todo IVA 0, aunque la IA haya puesto 19.
    const r1 = await supplierOrderFromInvoice(db, 'acme', KEVIN, {
        proveedor: 'COCA COLA EMBONOR S.A.', rut: RUT_COCA,
        lineas: [renglon('Coca Cola 1L', 10, 700), renglon('Sprite 1.5L', 5, 700), renglon('Pap 1.5L', 1, 700)],
        modelos, modeloElegido: claveModelo(zf),
    });
    const items1 = JSON.parse((await db.execute({ sql: 'SELECT items FROM supplier_orders WHERE id = ?', args: [r1.pedidoId] })).rows[0].items);
    check('exenta: los renglones quedan con IVA 0', items1.every((i) => i.taxRate === 0 && i.costWithTax === Math.round(i.cost)), json(items1.map((i) => [i.taxRate, i.costWithTax])));
    check('exenta: se cuenta cuántos se corrigieron', r1.modeloFactura?.ivaEnCero === 2 && r1.modeloFactura.nombre === 'Zona franca', json(r1.modeloFactura));
    check('exenta: lo que quedó afuera también va con IVA 0', r1.sinEmparejar.length === 1 && r1.sinEmparejar[0].iva === 0, json(r1.sinEmparejar));
    check('exenta: el total del pedido es neto', r1.total === 10 * 700 + 5 * 700, String(r1.total));

    // La IA eligió el modelo de CCU para una factura de Coca Cola: no se aplica.
    const r2 = await supplierOrderFromInvoice(db, 'acme', KEVIN, {
        proveedor: 'COCA COLA EMBONOR S.A.', rut: RUT_COCA,
        lineas: [renglon('Coca Cola 1L', 10, 700)],
        modelos, modeloElegido: claveModelo(ccuModelo),
    });
    check('el modelo de otro proveedor no se aplica y se avisa', r2.modeloFactura === null && r2.modeloDescartado?.motivo === 'otro_proveedor', json(r2.modeloDescartado));
    const items2 = JSON.parse((await db.execute({ sql: 'SELECT items FROM supplier_orders WHERE id = ?', args: [r2.pedidoId] })).rows[0].items);
    check('y el IVA queda como se leyó', items2[0].taxRate === 19, json(items2));

    // En cajas.
    const r3 = await supplierOrderFromInvoice(db, 'acme', KEVIN, {
        proveedor: 'COCA COLA EMBONOR S.A.', rut: RUT_COCA,
        lineas: [
            renglon('Fanta 1.5L', 2, 9000),          // sin costo guardado, caja de 6 guardada → 12 a 1500
            renglon('Sprite 1.5L', 1, 8400),         // el costo da 12 y el renglón no lo dice → antes sugerencia, ahora se aplica
            renglon('Kem Piña', 3, 5000),            // sin nada con qué saber → se avisa
            renglon('Coca Cola 1L', 7, 705),         // el costo es el de una unidad → no se reparte
        ],
        modelos, modeloElegido: claveModelo(cajas),
    });
    const porProducto = Object.fromEntries(r3.items.map((i) => [i.producto, i]));
    check('cajas: con la caja guardada se pasa a unidades', porProducto['Fanta 1.5L'].cantidad === 12 && porProducto['Fanta 1.5L'].costo === 1500, json(porProducto['Fanta 1.5L']));
    check('cajas: la sugerencia por costo se aplica sola', porProducto['Sprite 1.5L'].cantidad === 12 && porProducto['Sprite 1.5L'].costo === 700 && !r3.sugerencias.length, json({ s: porProducto['Sprite 1.5L'], sug: r3.sugerencias }));
    check('cajas: la caja del producto no se pisa por el modelo', Number((await db.execute({ sql: 'SELECT units_per_box FROM products WHERE id = ?', args: [sprite] })).rows[0].units_per_box) === 0);
    check('cajas: sin dato, se avisa', r3.cajasSinDato.length === 1 && r3.cajasSinDato[0].productId === kem, json(r3.cajasSinDato));
    check('cajas: el costo de una unidad no se reparte', porProducto['Coca Cola 1L'].cantidad === 7, json(porProducto['Coca Cola 1L']));
    check('cajas: los repartidos por el modelo van marcados', r3.porCaja.filter((c) => c.porModelo).length === 2, json(r3.porCaja));

    // Sin modelo, lo mismo de siempre: Sprite queda como sugerencia.
    const r4 = await supplierOrderFromInvoice(db, 'acme', KEVIN, {
        proveedor: 'COCA COLA EMBONOR S.A.', rut: RUT_COCA,
        lineas: [renglon('Sprite 1.5L', 1, 8400)],
    });
    check('sin modelo: la sugerencia sigue siendo sugerencia', r4.sugerencias.length === 1 && r4.items.find((i) => i.producto === 'Sprite 1.5L').cantidad === 1, json(r4.sugerencias));
    check('sin modelo: no hay aviso de modelo', r4.modeloFactura === null && r4.modeloDescartado === null && r4.cajasSinDato.length === 0);

    // En unidades: aunque el costo y el nombre digan caja de 10, no se reparte.
    const r5 = await supplierOrderFromInvoice(db, 'acme', KEVIN, {
        proveedor: 'CCU', rut: RUT_CCU,
        lineas: [renglon('Coca Cola 1L 10x', 1, 7000, { empaque: '10x' })],
        modelos, modeloElegido: '',
    });
    check('unidades: un solo modelo sin «se reconoce por» se usa', r5.modeloFactura?.nombre === 'Normal', json(r5.modeloFactura));
    check('unidades: no se reparte por caja', r5.items[0].cantidad === 1 && r5.porCaja.length === 0 && r5.sugerencias.length === 0, json(r5.items));
    check('la caja de 10 ya guardada sigue igual', Number((await db.execute({ sql: 'SELECT units_per_box FROM products WHERE id = ?', args: [coca1] })).rows[0].units_per_box) === 10);

    // No se sabe de quién es: el modelo no se aplica, pero su proveedor queda sugerido.
    const r6 = await supplierOrderFromInvoice(db, 'acme', KEVIN, {
        proveedor: 'EMBOTELLADORA DEL NORTE', rut: RUT_NUEVO,
        lineas: [renglon('Fanta 1.5L', 2, 9000)],
        modelos, modeloElegido: claveModelo(cajas),
    });
    check('sin proveedor reconocido: no se aplica', r6.modeloFactura === null && r6.modeloDescartado?.motivo === 'sin_proveedor', json(r6.modeloDescartado));
    check('y se pregunta con ese proveedor marcado', r6.proveedorFactura.preguntar && r6.proveedorFactura.sugerido?.id === coca, json(r6.proveedorFactura));
    check('el pedido nace sin proveedor', (await db.execute({ sql: 'SELECT supplier_id FROM supplier_orders WHERE id = ?', args: [r6.pedidoId] })).rows[0].supplier_id === null);
    void fanta;
}

// ── 5. La factura de ejemplo ───────────────────────────────────────────────
console.log('5. La factura de ejemplo');
{
    const p = propuestaDesdeMuestra({
        nombreSugerido: 'Zona franca con un nombre larguísimo que no entra en cuarenta letras',
        comoReconocerla: 'Dice ZONA FRANCA',
        columnas: [{ encabezado: 'CÓDIGO', contiene: 'código del producto' }, { encabezado: 'CANT', contiene: '' }, { encabezado: '', contiene: '' }],
        cantidadEn: 'cajas', ivaModo: 'exenta', preciosConIva: false, noCargar: 'Envases', notas: 'ILA aparte',
        ejemplo: Array.from({ length: 9 }, (_, i) => ({ codigo: String(i), descripcion: `P${i}`, cantidad: 1, costo: 10, totalLinea: 10, empaque: '' })),
    });
    check('la propuesta arma las columnas una por línea', p.columns === 'CÓDIGO: código del producto\nCANT', json(p.columns));
    check('el nombre se corta en 40', p.name.length === 40);
    check('las reglas pasan', p.quantityUnit === 'cajas' && p.taxMode === 'exenta' && p.pricesIncludeTax === false);
    check('el ejemplo, como mucho 6', p.example.length === 6);
    check('una lectura vacía da una propuesta vacía y válida', json(propuestaDesdeMuestra(null)) === json({
        name: '', howToRecognize: '', quantityUnit: 'renglon', taxMode: 'renglon', pricesIncludeTax: false,
        columns: '', skip: '', notes: '', example: [], active: true,
        // Fase 2b (0051)
        costParts: [], quantityFormat: 'numero', knowledge: '',
    }), json(propuestaDesdeMuestra(null)));

    const db = await base();
    const coca = await proveedor(db, 'Coca Cola', RUT_COCA);
    await proveedor(db, 'CCU', RUT_CCU);
    const sinRut = await proveedor(db, 'Agrosuper');
    check('RUT ya guardado en este proveedor', (await rutDeLaMuestra(db, 'acme', coca, conPuntos(RUT_COCA))).yaGuardado === true);
    const deOtro = await rutDeLaMuestra(db, 'acme', sinRut, RUT_CCU);
    check('RUT de otro proveedor: se avisa', deOtro.deOtro?.name === 'CCU', json(deOtro));
    check('RUT nuevo: se puede guardar', (await rutDeLaMuestra(db, 'acme', sinRut, RUT_NUEVO)).guardable === true);
    check('el RUT de la empresa no cuenta', (await rutDeLaMuestra(db, 'acme', sinRut, RUT_EMPRESA)).leido === null);
    const malo = RUT_COCA.slice(0, -1) + (RUT_COCA.endsWith('1') ? '2' : '1');
    check('un RUT mal leído no cuenta', (await rutDeLaMuestra(db, 'acme', sinRut, malo)).leido === null);
}

// ── 6. Sin la migración ────────────────────────────────────────────────────
console.log('6. Sin la migración 0050');
{
    const db = await base('0050');
    const coca = await proveedor(db, 'Coca Cola', RUT_COCA);
    await producto(db, 'Coca Cola 1L', { costo: 700, caja: 10 });
    const l = await list(db, 'acme', KEVIN, { supplierId: coca });
    check('la lista dice que no está disponible', l.success && l.disponible === false && l.modelos.length === 0, json(l));
    const s = await save(db, 'acme', KEVIN, { supplierId: coca, modelo: { name: 'Con IVA' } });
    check('guardar pide la migración', !s.success && /0050/.test(s.error), json(s));
    const b = await borrar(db, 'acme', KEVIN, { id: 1 });
    check('borrar pide la migración', !b.success && /0050/.test(b.error), json(b));
    const modelos = await modelosParaLeer(db, 'acme');
    check('al leer no hay modelos', Array.isArray(modelos) && modelos.length === 0);
    const r = await supplierOrderFromInvoice(db, 'acme', KEVIN, {
        proveedor: 'Coca Cola', rut: RUT_COCA, lineas: [renglon('Coca Cola 1L', 3, 700)], modelos, modeloElegido: null,
    });
    check('la factura se carga como antes', r.success && r.items[0].cantidad === 3 && r.modeloFactura === null, json(r));
}

console.log(fallas ? `\n${fallas} FALLA(S)` : '\nTodo OK');
process.exit(fallas ? 1 : 0);
