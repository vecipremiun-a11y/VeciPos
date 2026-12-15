// Lo que el Asistente IA puede ver (Kevin, 2-dic-2026: "que tenga acceso a casi toda
// la información, desde que inició la empresa, y responda 100% seguro").
//
// Se prueban TODOS los temas con todas sus agrupaciones, filtros y órdenes; que
// nunca aparezca un dato de otra empresa ni uno vedado (RUT, teléfono, banco…); y
// las cifras de los casos que antes contestaba mal: ventas de hoy con muchas
// boletas, cajas de un día, asistencia, el día de Chile contra el de UTC.
//
// Contra una base local con las migraciones. No toca ninguna base real ni OpenAI.
//
//   node scripts/optim/test-asistente-consultas.mjs

import { createClient } from '@libsql/client';
import { readFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TEMAS, catalogoDeTemas, consultar, fichaProducto, verDocumento, trabajoDelDia, porPagar, ventasPorDatafono } from '../../api/_lib/asistenteConsultas.js';
import { definirHerramientas, ejecutarHerramienta, instrucciones } from '../../api/ai/consultar.js';

let fallas = 0;
const check = (l, ok, extra = '') => {
    console.log(`${ok ? '  OK  ' : ' FALLA'} ${l}${!ok && extra !== '' ? ' -> ' + extra : ''}`);
    if (!ok) fallas++;
};
const dir = mkdtempSync(join(tmpdir(), 'consultas-'));
const abrir = async (nombre) => {
    const db = createClient({ url: `file:${join(dir, nombre).split(String.fromCharCode(92)).join('/')}` });
    for (const f of readdirSync('migrations').filter((x) => /^\d{4}_.*\.sql$/.test(x)).sort()) {
        for (const s of readFileSync(join('migrations', f), 'utf8').replace(/--[^\n]*/g, '').split(/;\s*(?:\n|$)/).map((x) => x.trim()).filter(Boolean)) {
            try { await db.execute(s); } catch (e) { if (!/duplicate column|already exists/i.test(e.message)) throw e; }
        }
    }
    return db;
};
const TZ = 'America/Santiago';
const bases = [];

try {
    // ══ 1. Todos los temas, todas las formas de pedirlos, dos empresas ══
    const todo = await abrir('todo.db'); bases.push(todo);
    const tablas = (await todo.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")).rows.map((x) => x.name);
    const EMPRESAS = [['acme', 1], ['otra', 2]];
    await todo.execute('PRAGMA foreign_keys = OFF');
    for (const tabla of tablas) {
        const cols = (await todo.execute(`PRAGMA table_info(${tabla})`)).rows;
        for (const [emp, id] of EMPRESAS) {
            const valores = cols.map((c) => {
                if (c.name === 'company_id') return emp;
                if (c.name === 'id' && /INT/i.test(c.type)) return id;
                if (tabla === 'companies' && c.name === 'id') return emp;
                if (/_id$|^product_id$|^user_id$/.test(c.name)) return id;
                if (/^(recorded_at|opening_time|closing_time|date|sale_date|created_at|start_time|end_time|payment_due_date)$/.test(c.name) && !['attendance_records', 'hourly_sales_stats', 'vendor_daily_performance', 'purchases'].includes(tabla)) return '2026-11-20T15:30:00.000Z';
                if (/(date|_at|^day|start|end|period_start|until)$|^date$|^day$/.test(c.name)) return '2026-11-20';
                if (/INT|REAL|BOOL|NUM/i.test(c.type)) return 1;
                return `${emp}_${c.name}`;
            });
            try {
                await todo.execute({ sql: `INSERT INTO ${tabla} (${cols.map((c) => c.name).join(',')}) VALUES (${cols.map(() => '?').join(',')})`, args: valores });
            } catch { /* alguna tabla con una regla propia: no hace falta para esta prueba */ }
        }
    }
    const sinFilas = [];
    const errores = [];
    const fugas = [];
    const vedados = [];
    let pedidos = 0;
    const pedir = async (p) => {
        pedidos++;
        let r;
        try { r = await consultar(todo, 'acme', { desde: null, hasta: null, agrupar: [], filtros: [], ordenar: null, ascendente: false, limite: null, ...p }, { tz: TZ }); } catch (e) { r = { error: e.message }; }
        if (r.error) errores.push(`${JSON.stringify(p)}: ${r.error}`);
        const j = JSON.stringify(r);
        if (/otra_/.test(j)) fugas.push(JSON.stringify(p));
        if (/acme_(rut|phone|email|address|password|labor_pin|pay_bank|xml|caf_xml|api_|certif|client_phone|account_number|user_rut|delivery_address|lat|lng)/.test(j)) vedados.push(`${JSON.stringify(p)} ${j.slice(0, 300)}`);
        return r;
    };
    // Los que tienen una condición fija que los datos genéricos no cumplen.
    await todo.execute("UPDATE sales SET status = 'completed', summary = 'x', payment_method = 'Crédito', total = 500, amount_paid = 0");
    for (const [emp, id, est, sum] of [['acme', 11, 'cancelled', 'x'], ['acme', 12, 'completed', 'Abono de Cliente: acme_x'], ['otra', 13, 'cancelled', 'x'], ['otra', 14, 'completed', 'Abono de Cliente: otra_x']]) {
        await todo.execute({ sql: "INSERT INTO sales (id, date, total, summary, status, company_id, client_name, payment_method) VALUES (?, '2026-11-20T15:30:00Z', 100, ?, ?, ?, ?, 'Efectivo')", args: [id, sum, est, emp, `${emp}_cliente`] });
    }
    await todo.execute('UPDATE attendance_records SET is_corrected = 0, voided_at = NULL');
    await todo.execute("UPDATE business_expenses SET status = 'paid'");

    for (const [tema, x] of Object.entries(TEMAS)) {
        const r = await pedir({ tema });
        if (!(r.totales?.registros > 0)) sinFilas.push(tema);
        await pedir({ tema, desde: '2026-11-01', hasta: '2026-11-30' });
        await pedir({ tema, desde: '2026-11-20' });
        for (const [k, c] of Object.entries(x.campos)) {
            await pedir({ tema, ordenar: k });
            await pedir({ tema, filtros: [{ campo: k, operador: c.tipo === 'n' ? 'mayor_igual' : 'contiene', valor: c.tipo === 'n' ? '0' : 'acmé cliente' }] });
            await pedir({ tema, filtros: [{ campo: k, operador: 'vacio', valor: null }] });
            if (c.tipo === 't') await pedir({ tema, agrupar: [k] });
        }
        for (const m of Object.keys(x.metricas)) {
            const g = Object.keys(x.campos).find((k) => x.campos[k].tipo === 't') || (x.fecha ? 'mes' : null);
            if (g) await pedir({ tema, agrupar: [g], ordenar: m });
        }
        if (x.fecha) {
            for (const d of ['dia', 'semana', 'mes', 'anio', 'dia_semana', ...(x.fecha[1] === 'utc' ? ['hora'] : [])]) await pedir({ tema, agrupar: [d], desde: '2026-01-01', hasta: '2026-12-31' });
            const txt = Object.keys(x.campos).find((k) => x.campos[k].tipo === 't');
            if (txt) await pedir({ tema, agrupar: ['mes', txt] });
        }
    }
    check(`${Object.keys(TEMAS).length} temas, ${pedidos} formas de pedirlos: ninguna da error`, errores.length === 0, errores.slice(0, 5).join('\n      '));
    check('todos los temas devuelven sus datos', sinFilas.length === 0, sinFilas.join(', '));
    check('ninguna muestra datos de otra empresa', fugas.length === 0, fugas.slice(0, 3).join(' | '));
    check('ninguna muestra RUT, teléfono, correo, dirección, banco, PIN ni XML', vedados.length === 0, vedados.slice(0, 3).join('\n'));

    // ══ 2. Lo que se rechaza ══
    const mal = async (p) => (await consultar(todo, 'acme', { desde: null, hasta: null, agrupar: [], filtros: [], ordenar: null, ascendente: false, limite: null, ...p }, { tz: TZ })).error;
    check('tema inventado', /No existe el tema/.test(await mal({ tema: 'users' })));
    check('campo inventado', /no tiene el campo/.test(await mal({ tema: 'personal', filtros: [{ campo: 'password', operador: 'igual', valor: 'x' }] })));
    check('SQL en el orden', /No se puede ordenar/.test(await mal({ tema: 'productos', ordenar: 'p.id; DROP TABLE products' })));
    check('SQL en la agrupación', /no tiene el campo/.test(await mal({ tema: 'productos', agrupar: ['1; DELETE FROM sales'] })));
    check('SQL en la fecha', /AAAA-MM-DD/.test(await mal({ tema: 'ventas', desde: "2026-01-01' OR 1=1" })));
    check('SQL en el valor de un filtro: se busca como texto', (await consultar(todo, 'acme', { tema: 'clientes', desde: null, hasta: null, agrupar: [], filtros: [{ campo: 'cliente', operador: 'igual', valor: "' OR '1'='1" }], ordenar: null, ascendente: false, limite: null }, { tz: TZ })).totales.registros === 0);
    check('fechas al revés', /posterior/.test(await mal({ tema: 'ventas', desde: '2026-12-02', hasta: '2026-12-01' })));
    check('agrupar por hora donde no hay hora', /no guarda la hora/.test(await mal({ tema: 'ventas', agrupar: ['hora'] })));

    // ══ 3. Las cifras ══
    const db = await abrir('cifras.db'); bases.push(db);
    const q = (sql, args = []) => db.execute({ sql, args });
    const c = (tema, o = {}) => consultar(db, 'acme', { tema, desde: null, hasta: null, agrupar: [], filtros: [], ordenar: null, ascendente: false, limite: null, ...o }, { tz: TZ });
    await q("INSERT INTO companies (id, name, created_at) VALUES ('acme', 'Acme', '2024-03-01'), ('otra', 'Otra', '2024-03-01')");
    await q("INSERT INTO users (id, username, password, name, role, company_id, has_labor_profile, labor_position, labor_status, rut, labor_pin) VALUES (1,'k','x','Kevin','user','acme',0,NULL,'active','1-9','1234'), (2,'m','x','Mayra','user','acme',1,'Cajera','active','2-7','5678'), (3,'j','x','José Ñuñez','user','acme',1,'Reponedor','active',NULL,NULL), (4,'p','x','Pedro','user','acme',1,'Panadero','active',NULL,NULL), (5,'v','x','Vero','user','acme',1,'Cajera','active',NULL,NULL)");
    await q("INSERT INTO user_companies VALUES (1,'acme','owner'),(2,'acme','Caja')");

    // "¿Cuánto vendí hoy?" con 120 boletas: antes la IA veía 28.
    await q("INSERT INTO sales_daily_summary (company_id, day, total_sales, total_orders) VALUES ('acme','2026-12-02',856800,120), ('acme','2024-03-15',100000,20), ('otra','2026-12-02',999,1)");
    const items = JSON.stringify([1, 2, 3].map((i) => ({ id: i, name: `Producto ${i}`, price: 1190, quantity: 2 })));
    for (let i = 0; i < 120; i++) await q("INSERT INTO sales (date,total,summary,items,payment_method,status,user_id,company_id) VALUES (?,7140,'3 productos',?,?,'completed',2,'acme')", [`2026-12-02T${String(12 + (i % 10)).padStart(2, '0')}:15:00.000Z`, items, i % 3 ? 'Efectivo' : 'Tarjeta']);
    await q("INSERT INTO sales (date,total,summary,items,payment_method,status,user_id,company_id) VALUES ('2026-12-02T15:00:00Z',50000,'Abono de Cliente: Pedro','[]','Efectivo','completed',2,'acme'), ('2026-12-02T15:00:00Z',77777,'x','[]','Efectivo','cancelled',2,'acme')");
    let r = await c('ventas', { desde: '2026-12-02', hasta: '2026-12-02' });
    check('¿cuánto vendí hoy? $856.800 en 120 boletas', r.totales.total === 856800 && r.totales.boletas === 120, JSON.stringify(r.totales));
    check('ticket promedio $7.140', r.totales.ticket_promedio === 7140);
    r = await c('boletas', { desde: '2026-12-02', hasta: '2026-12-02' });
    check('boletas: total exacto aunque muestre solo 30', r.totales.total === 856800 && r.totales.boletas === 120 && r.filas.length === 30 && r.mostrando === '30 de 120', `${JSON.stringify(r.totales)} ${r.mostrando}`);
    r = await c('boletas', { desde: '2026-12-02', hasta: '2026-12-02', agrupar: ['medio_pago'] });
    check('por medio de pago: 80 en efectivo y 40 con tarjeta', JSON.stringify(r.filas.map((x) => [x.medio_pago, x.boletas])) === '[["Efectivo",80],["Tarjeta",40]]', JSON.stringify(r.filas));
    r = await c('abonos', { desde: '2026-12-02', hasta: '2026-12-02' });
    check('el abono va aparte, no como venta', r.totales.monto === 50000 && r.totales.abonos === 1);
    r = await c('boletas_anuladas');
    check('la anulada va aparte', r.totales.total === 77777 && r.totales.boletas === 1);
    r = await c('ventas', { desde: null, agrupar: ['anio'] });
    check('desde que empezó la empresa: 2024 y 2026', JSON.stringify(r.filas.map((x) => [x.anio, x.total])) === '[["2024",100000],["2026",856800]]' && r.totales.primer_dia === '2024-03-15', JSON.stringify(r));

    // El día es el de Chile, en horario de verano (-3) y de invierno (-4).
    await q("INSERT INTO sales (date,total,summary,items,payment_method,status,user_id,company_id) VALUES ('2026-12-02T02:30:00Z',10,'x','[]','Efectivo','completed',2,'acme'), ('2026-12-03T02:59:00Z',20,'x','[]','Efectivo','completed',2,'acme'), ('2026-12-03T03:01:00Z',40,'x','[]','Efectivo','completed',2,'acme'), ('2026-07-11T03:30:00Z',80,'x','[]','Efectivo','completed',2,'acme'), ('2026-07-11T04:30:00Z',160,'x','[]','Efectivo','completed',2,'acme')");
    const dia = async (d) => (await c('boletas', { desde: d, hasta: d })).totales;
    check('23:30 del 1-dic (verano) cuenta el 1', (await dia('2026-12-01')).total === 10, JSON.stringify(await dia('2026-12-01')));
    check('23:59 del 2-dic cuenta el 2', (await dia('2026-12-02')).total === 856820);
    check('00:01 del 3-dic cuenta el 3', (await dia('2026-12-03')).total === 40);
    check('23:30 del 10-jul (invierno) cuenta el 10', (await dia('2026-07-10')).total === 80);
    check('00:30 del 11-jul cuenta el 11', (await dia('2026-07-11')).total === 160);
    r = await c('boletas', { desde: '2026-07-11', hasta: '2026-07-11' });
    check('y la hora que muestra es la de Chile', r.filas[0].hora === '00:30', r.filas[0].hora);

    // Cajas de un solo día: antes no encontraba nada.
    await q("INSERT INTO cash_registers (id,user_id,opening_amount,opening_time,closing_time,status,final_amount,difference,company_id) VALUES (1,2,50000,'2026-12-01T12:00:00.000Z','2026-12-02T01:30:00.000Z','closed',300000,-5000,'acme'), (2,1,30000,'2026-12-02T12:00:00.000Z',NULL,'open',NULL,NULL,'acme'), (3,9,1,'2026-12-01T12:00:00.000Z',NULL,'open',NULL,NULL,'otra')");
    r = await c('cajas', { desde: '2026-12-01', hasta: '2026-12-01' });
    check('cajas de ayer: la de Mayra, con $5.000 de faltante', r.totales.cajas === 1 && r.filas[0].cajero === 'Mayra' && r.filas[0].diferencia === -5000, JSON.stringify(r));
    check('abrió a las 09:00 y cerró a las 22:30 del mismo día', r.filas[0].abre === '2026-12-01 09:00:00' && r.filas[0].cierra === '2026-12-01 22:30:00', `${r.filas[0].abre} ${r.filas[0].cierra}`);
    await q("INSERT INTO cash_movements (register_id,type,amount,reason,date,company_id) VALUES (1,'OUT',15000,'Pan','2026-12-01T18:00:00Z','acme'), (1,'IN',2000,'Sencillo','2026-12-01T18:00:00Z','acme')");
    r = await c('movimientos_caja', { desde: '2026-12-01', hasta: '2026-12-01' });
    check('movimientos de caja del día', r.totales.retiros === 15000 && r.totales.ingresos === 2000 && r.filas.every((f) => f.cajero === 'Mayra'), JSON.stringify(r));
    await q("INSERT INTO inventory_losses (company_id,product_id,product_name,quantity,total_loss,reason,created_at) VALUES ('acme',1,'Yogur',2,900,'Vencido','2026-12-01T18:00:00Z')");
    await q("INSERT INTO sale_returns (company_id,sale_id,user_id,reason,items,total,created_at) VALUES ('acme',1,2,'Malo','[]',1190,'2026-12-01T18:00:00Z')");
    await q("INSERT INTO stock_adjustments (company_id,product_id,user_name,old_stock,new_stock,difference,reason,created_at) VALUES ('acme',1,'Kevin',5,3,-2,'manual','2026-12-01 18:00:00')");
    for (const [tema, m, v] of [['mermas', 'perdida', 900], ['devoluciones', 'total', 1190], ['ajustes_stock', 'ajustes', 1]]) {
        r = await c(tema, { desde: '2026-12-01', hasta: '2026-12-01' });
        check(`${tema} de un solo día`, r.totales[m] === v, JSON.stringify(r.totales));
    }

    // ══ 4. Personal ══
    const HOY = '2026-12-02';
    await q("INSERT INTO work_shifts (company_id,user_id,shift_date,start_time,end_time,notes,created_at) VALUES ('acme',2,'2026-12-02','2026-12-02T12:00:00.000Z','2026-12-02T21:00:00.000Z',NULL,'x'), ('acme',3,'2026-12-02','2026-12-02T14:00:00','2026-12-02T22:00:00',NULL,'x'), ('acme',4,'2026-12-02','2026-12-02T00:00:00','2026-12-02T00:00:00','LIBRE','x'), ('acme',5,'2026-12-02','2026-12-02T12:00:00.000Z','2026-12-02T21:00:00.000Z',NULL,'x')");
    await q("INSERT INTO attendance_records (company_id,user_id,type,recorded_at,date,source,created_at,is_corrected,seq) VALUES ('acme',2,'entry','2026-12-02T11:58:00.000Z','2026-12-02','kiosk','x',0,1), ('acme',3,'entry','2026-12-02T16:00:00.000Z','2026-12-02','kiosk','x',1,2)");
    await q("INSERT INTO labor_absences (company_id,user_id,absence_date,type,status,created_at) VALUES ('acme',5,'2026-12-02','medical','approved','x')");
    const t = await trabajoDelDia(db, 'acme', { fecha: null }, { tz: TZ, hoy: HOY });
    const de = (n) => t.personas.find((p) => p.persona === n);
    check('quiénes vienen hoy: Mayra y José', JSON.stringify(t.con_turno) === '["José Ñuñez","Mayra"]', JSON.stringify(t.con_turno));
    check('turno en hora de Chile, venga en UTC o local', de('Mayra').turno === '09:00 a 18:00' && de('José Ñuñez').turno === '14:00 a 22:00', JSON.stringify(t.personas));
    check('ya llegó: Mayra a las 08:58 (la marca corregida de José no cuenta)', JSON.stringify(t.ya_marcaron_entrada) === '["Mayra"]' && de('Mayra').marcas[0] === 'entró 08:58');
    check('Pedro libre y Vero con licencia: no vienen', de('Pedro').turno === 'libre' && !de('Pedro').viene && de('Vero').ausencia === 'licencia médica' && !de('Vero').viene);
    check('un día sin turnos: lo dice', /no hay turnos/.test((await trabajoDelDia(db, 'acme', { fecha: '2026-12-25' }, { tz: TZ, hoy: HOY })).nota));
    r = await c('marcas', { agrupar: ['persona'] });
    check('asistencia: las entradas ya no dan cero', r.filas[0].persona === 'Mayra' && r.filas[0].entradas === 1, JSON.stringify(r.filas));
    r = await c('personal', { filtros: [{ campo: 'persona', operador: 'contiene', valor: 'NUNEZ jose' }] });
    check('busca sin tildes, mayúsculas ni orden', r.filas.length === 1 && r.filas[0].persona === 'José Ñuñez', JSON.stringify(r.filas));

    // ══ 5. Productos, documentos, por pagar ══
    await q("INSERT INTO products (id,name,price,stock,category,sku,cost,tax_rate,unit,supplier,company_id) VALUES (1,'Yogur',450,40,'Lácteos','111',280,19,'Und','Soprole','acme'), (2,'Pan',1800,-5,'Panes','222',0,19,'Kg',NULL,'acme'), (3,'De otra',1,1,'x','111',1,19,'Und',NULL,'otra')");
    r = await c('productos');
    check('inventario: 2 productos, $11.200 al costo, 1 sin stock, 1 sin costo', r.totales.productos === 2 && r.totales.valor_al_costo === 11200 && r.totales.sin_stock === 1 && r.totales.sin_costo === 1, JSON.stringify(r.totales));
    await q("INSERT INTO product_daily_profit (company_id,product_id,day,total_quantity,total_revenue,total_cost,total_profit) VALUES ('acme',1,'2026-12-01',10,4500,2800,981), ('acme',1,'2026-10-01',4,1800,1120,392)");
    r = await c('utilidad', { desde: '2026-12-01', hasta: '2026-12-31', agrupar: ['producto'] });
    check('utilidad por producto', r.filas[0].producto === 'Yogur' && r.filas[0].utilidad === 981 && r.filas[0].unidades === 10, JSON.stringify(r.filas));

    // Filtro por proveedor resuelto en el índice (13-dic-2026: leía el catálogo
    // entero con sus fotos y una pregunta de VECI pasaba los 60 s de Vercel).
    // Tiene que seguir sin importar mayúsculas ni tildes, y sin mezclar empresas.
    await q("INSERT INTO products (id,name,price,stock,category,sku,cost,tax_rate,unit,supplier,company_id) VALUES (4,'Fanta',900,3,'Bebidas','444',600,19,'Und','Coca Cola','acme'), (5,'Sprite',900,0,'Bebidas','555',600,19,'Und','Coca Cola','acme'), (6,'Coca de otra',1,9,'x','666',1,19,'Und','Coca Cola','otra')");
    r = await c('productos', { filtros: [{ campo: 'proveedor', operador: 'igual', valor: 'COCA cóla' }] });
    check('proveedor igual: sin mayúsculas ni tildes, solo esta empresa', r.totales.productos === 2 && r.filas.map((x) => x.producto).sort().join() === 'Fanta,Sprite' && r.totales.unidades === 3, JSON.stringify(r.totales));
    r = await c('productos', { filtros: [{ campo: 'proveedor', operador: 'contiene', valor: 'cola' }, { campo: 'stock', operador: 'mayor', valor: 0 }] });
    check('proveedor contiene + stock: solo Fanta', r.filas.length === 1 && r.filas[0].producto === 'Fanta', JSON.stringify(r.filas));
    r = await c('productos', { filtros: [{ campo: 'proveedor', operador: 'distinto', valor: 'Coca Cola' }] });
    check('proveedor distinto: Yogur y Pan (el sin proveedor cuenta)', r.totales.productos === 2, JSON.stringify(r.totales));
    await q("INSERT INTO product_daily_profit (company_id,product_id,day,total_quantity,total_revenue,total_cost,total_profit) VALUES ('acme',4,'2026-12-02',7,6300,4200,1094), ('otra',6,'2026-12-02',50,50,50,0)");
    r = await c('utilidad', { desde: '2026-12-01', hasta: '2026-12-31', agrupar: ['producto'], filtros: [{ campo: 'proveedor', operador: 'igual', valor: 'Coca Cola' }] });
    check('utilidad por producto de un proveedor: solo Fanta, 7 unidades', r.filas.length === 1 && r.filas[0].producto === 'Fanta' && r.filas[0].unidades === 7, JSON.stringify(r.filas));
    await q('DELETE FROM product_daily_profit WHERE product_id IN (4, 6)');
    await q('DELETE FROM products WHERE id IN (4, 5, 6)');

    // Qué productos cuadraron en un control (Kevin, 11-dic-2026: VECI veía la
    // cabecera «30 contados» y lo leía como 30 cuadrados). Renglones del Reporte
    // real: Coca Cola 591 14→13, Benedictino 11→21, Coca Cola 1Lt 255→33, más uno
    // que cuadra. El control de la otra empresa se llama igual y no debe aparecer.
    await q("INSERT INTO inventory_controls (id, company_id, user_id, user_name, name, type, status, total_products, counted_products, started_at, created_at) VALUES (50, 'acme', 1, 'Kevin', 'General', 'general', 'completed', 4378, 4, '2026-12-11T18:29:00.000Z', '2026-12-11T18:29:00.000Z'), (51, 'otra', 1, 'X', 'General', 'general', 'completed', 10, 1, '2026-12-11T18:29:00.000Z', '2026-12-11T18:29:00.000Z')");
    await q(`INSERT INTO inventory_control_items (control_id, product_id, product_name, product_sku, system_stock, counted_stock, difference, cost, counted_at) VALUES
        (50, 1, 'Coca Cola 591cc', '7801610000571', 14, 13, -1, 1083, '2026-12-11T18:30:00.000Z'),
        (50, 2, 'Benedictino Sin Gas 500cc', '7802820441000', 11, 21, 10, 636, '2026-12-11T18:31:00.000Z'),
        (50, 3, 'Coca Cola 1Lt', '7801610001042', 255, 33, -222, 833, '2026-12-11T18:32:00.000Z'),
        (50, 4, 'Agua Cuadrada', '1', 5, 5, 0, 500, '2026-12-11T18:33:00.000Z'),
        (51, 9, 'De otra', '9', 1, 7, 6, 1000, '2026-12-11T18:33:00.000Z')`);
    r = await c('conteos', { filtros: [{ campo: 'control', operador: 'igual', valor: 'General' }] });
    check('conteo: 4 contados, 1 cuadrado, 2 faltantes, 1 sobrante (sin la otra empresa)',
        r.totales.contados === 4 && r.totales.cuadrados === 1 && r.totales.faltantes === 2 && r.totales.sobrantes === 1, JSON.stringify(r.totales));
    check('conteo: falta $185.009 y sobra $6.360, como el Reporte',
        r.totales.valor_faltante === 1083 + 222 * 833 && r.totales.valor_sobrante === 6360 && r.totales.valor_descuadre === 1083 + 222 * 833 + 6360, JSON.stringify(r.totales));
    r = await c('conteos', { filtros: [{ campo: 'resultado', operador: 'igual', valor: 'Cuadrado' }] });
    check('conteo: los cuadrados por nombre', r.filas.length === 1 && r.filas[0].producto === 'Agua Cuadrada' && r.filas[0].stock_real === 5, JSON.stringify(r.filas));
    r = await c('conteos', { agrupar: ['resultado'] });
    check('conteo: agrupado por resultado', JSON.stringify(r.filas.map((x) => [x.resultado, x.contados]).sort()) === '[["Cuadrado",1],["Faltante",2],["Sobrante",1]]', JSON.stringify(r.filas));
    r = await c('conteos', { desde: '2026-12-11', hasta: '2026-12-11', ordenar: 'valor_diferencia', ascendente: true });
    check('conteo: del día, el peor faltante primero', r.filas[0].producto === 'Coca Cola 1Lt' && r.filas[0].valor_diferencia === -184926 && r.filas.length === 4, JSON.stringify(r.filas.map((x) => x.producto)));
    const f = await fichaProducto(db, 'acme', { productoId: 1 }, { hoy: HOY });
    check('ficha: 10 en 30 días, 14 desde el inicio, con la primera y la última venta', f.ventas.unidades_30_dias === 10 && f.ventas.unidades_desde_el_inicio === 14 && f.ventas.primera_venta === '2026-10-01' && f.ventas.ultima_venta === '2026-12-01', JSON.stringify(f.ventas));
    check('ficha de un producto de otra empresa: no', Boolean((await fichaProducto(db, 'acme', { productoId: 3 }, { hoy: HOY })).error));
    const bol = await verDocumento(db, 'acme', { tipo: 'boleta', numero: 1 }, { tz: TZ });
    check('ver boleta: productos, vendedor y su devolución', bol.items.length === 3 && bol.vendedor === 'Mayra' && bol.devoluciones[0].total === 1190, JSON.stringify(bol).slice(0, 300));
    check('boleta que no existe', /No existe/.test((await verDocumento(db, 'acme', { tipo: 'boleta', numero: 999999 }, { tz: TZ })).error));
    await q("INSERT INTO purchases (id,supplier_name,invoice_number,date,total,items,is_credit,status,amount_paid,expiry_date,company_id) VALUES (1,'CCU','9','2026-11-04',90000,'[]',1,'partial',30000,'2026-11-30','acme')");
    await q("INSERT INTO recurring_expenses (company_id,description,amount,start_date,due_day,active,created_at,updated_at) VALUES ('acme','Luz',48000,'2026-01-01',4,1,'2026-12-01','x')");
    await q("INSERT INTO finance_funds (id,company_id,name,active,created_at,updated_at) VALUES (1,'acme','Caja chica',1,'x','x')");
    await q("INSERT INTO finance_fund_movements (company_id,fund_id,kind,amount,movement_date,created_at) VALUES ('acme',1,'deposit',100000,'2026-12-01','x')");
    const pp = await porPagar(db, 'acme', { hoy: HOY });
    check('por pagar: la luz, la factura vencida y el saldo del fondo', pp.total_cuentas === 48000 && pp.total_facturas === 60000 && pp.facturas[0].vencida === true && pp.fondos[0].saldo === 100000, JSON.stringify(pp));

    // ══ 6. Herramientas ══
    const ctx = { turso: db, companyId: 'acme', session: { uid: 1 }, tz: TZ, hoy: HOY, moneda: 'CLP', ahora: new Date('2026-12-02T20:08:00Z'), empresa: 'Acme', rubro: null, registrada: '2024-03-01', primeraVenta: '2024-03-15', usuario: 'Kevin', rol: 'owner' };
    const defs = definirHerramientas();
    check('todas con esquema estricto y completo', defs.every((d) => d.strict && d.parameters.additionalProperties === false && JSON.stringify(Object.keys(d.parameters.properties)) === JSON.stringify(d.parameters.required)));
    check('herramienta inventada: se rechaza', /no disponible/.test((await ejecutarHerramienta(ctx, 'borrarTodo', {})).error) && /no disponible/.test((await ejecutarHerramienta(ctx, 'constructor', {})).error));
    check('buscarProducto', (await ejecutarHerramienta(ctx, 'buscarProducto', { buscar: 'yogúr' })).datos[0].name === 'Yogur');
    check('costoHistorico y productosDetenidos corren', !(await ejecutarHerramienta(ctx, 'costoHistorico', { buscar: 'yogur' })).error && !(await ejecutarHerramienta(ctx, 'productosDetenidos', { desde: '2026-09-01' })).error);
    check('revisión del día: el dueño sí', Array.isArray((await ejecutarHerramienta(ctx, 'revisionDelDia', {})).avisos));
    check('revisión del día: otro rol no', /solo para el dueño/.test((await ejecutarHerramienta({ ...ctx, session: { uid: 2 } }, 'revisionDelDia', {})).error));
    const guia = instrucciones(ctx);
    check('sabe con quién habla, de qué negocio, la fecha y desde cuándo', /Acme/.test(guia) && /Kevin, dueño/.test(guia) && /2026-12-02\), son las 17:08/.test(guia) && /2024-03-01/.test(guia), guia.slice(0, 500));

    // ══ 7. Por datáfono (Kevin, 4-dic-2026: «¿cuánto fue por máquina TU y cuánto por Compraquí?») ══
    const dat = await abrir('datafono.db'); bases.push(dat);
    const d = (sql) => dat.execute(sql);
    await d('PRAGMA foreign_keys = OFF');
    await d("INSERT INTO payment_terminals (id, company_id, name, is_active) VALUES (1,'acme','Máquina TU',1),(2,'acme','Compraquí',1),(3,'otra','Máquina TU',1)");
    const venta = (id, fecha, total, medio, det, extra = {}) => dat.execute({
        sql: 'INSERT INTO sales (id, date, total, items, payment_method, payment_details, status, summary, company_id) VALUES (?,?,?,?,?,?,?,?,?)',
        args: [id, fecha, total, '[]', medio, typeof det === 'string' ? det : JSON.stringify(det), extra.estado || 'completed', extra.resumen || 'Venta', extra.empresa || 'acme'],
    });
    await venta(1, '2026-12-04T15:00:00.000Z', 10000, 'Tarjeta', { terminal: 'Máquina TU' });
    await venta(2, '2026-12-04T16:00:00.000Z', 5000, 'Tarjeta', { terminal: 2 });   // venta vieja: el id
    await venta(3, '2026-12-04T17:00:00.000Z', 10000, 'Mixto', { mixedPayments: [{ method: 'Efectivo', amount: 3000 }, { method: 'Tarjeta', amount: 7000, terminal: 'Compraquí' }] });
    await venta(4, '2026-12-04T18:00:00.000Z', 4000, 'Tarjeta', { terminal: 'Máquina TU' }, { resumen: 'Abono de Cliente Juan' });
    await venta(5, '2026-12-04T19:00:00.000Z', 99999, 'Tarjeta', { terminal: 'Máquina TU' }, { estado: 'cancelled' });
    await venta(6, '2026-12-04T20:00:00.000Z', 2500, 'Tarjeta', {});
    await venta(7, '2026-12-05T02:00:00.000Z', 1500, 'Tarjeta', { terminal: 'Máquina TU' });   // 23:00 del 4 en Chile
    await venta(8, '2026-12-04T02:30:00.000Z', 8000, 'Tarjeta', { terminal: 'Máquina TU' });   // 23:30 del 3 en Chile
    await venta(9, '2026-12-04T15:00:00.000Z', 70000, 'Tarjeta', { terminal: 'Máquina TU' }, { empresa: 'otra' });
    await venta(10, '2026-12-04T21:00:00.000Z', 1000, 'Tarjeta', '{malo');
    await venta(11, '2026-12-04T21:30:00.000Z', 3000, 'Efectivo', {});
    await d("INSERT INTO preorders (id, company_id, client_name, due_date, due_time, status) VALUES (1,'acme','Ana','2026-12-06','10:00','pending'),(2,'acme','Luis','2026-12-06','10:00','canceled')");
    await d("INSERT INTO preorder_payments (preorder_id, amount, method, terminal_id, created_at) VALUES (1, 6000, 'Tarjeta', 1, '2026-12-04 16:00:00'), (2, 9000, 'Tarjeta', 1, '2026-12-04 16:00:00'), (1, 2000, 'Efectivo', NULL, '2026-12-04 16:00:00')");
    const pd = await ventasPorDatafono(dat, 'acme', { desde: null, hasta: null }, { tz: TZ, hoy: '2026-12-04' });
    const maq = (n) => pd.por_datafono.find((g) => g.datafono === n) || {};
    check('por datáfono: Máquina TU = boleta + abono + encargo + la de las 23:00', maq('Máquina TU').total === 21500 && maq('Máquina TU').operaciones === 4 && maq('Máquina TU').boletas === 11500 && maq('Máquina TU').abonos_de_clientes === 4000 && maq('Máquina TU').encargos === 6000, JSON.stringify(maq('Máquina TU')));
    check('Compraquí = la del id viejo + la parte con tarjeta del pago mixto', maq('Compraquí').total === 12000 && maq('Compraquí').operaciones === 2, JSON.stringify(maq('Compraquí')));
    check('sin datáfono (y el JSON roto) aparte; nada de anuladas, otra empresa, efectivo ni del día 3', maq('Sin datáfono marcado').total === 3500 && pd.total_tarjeta === 37000 && pd.operaciones === 8 && pd.por_datafono[0].datafono === 'Máquina TU', JSON.stringify(pd));
    check('el día 3 tiene solo la de las 23:30', (await ventasPorDatafono(dat, 'acme', { desde: '2026-12-03', hasta: '2026-12-03' }, { tz: TZ, hoy: '2026-12-04' })).total_tarjeta === 8000);
    check('fechas al revés o más de un año: lo dice', /posterior/.test((await ventasPorDatafono(dat, 'acme', { desde: '2026-12-05', hasta: '2026-12-01' }, { tz: TZ, hoy: '2026-12-04' })).error) && /un año/.test((await ventasPorDatafono(dat, 'acme', { desde: '2024-01-01', hasta: '2026-12-01' }, { tz: TZ, hoy: '2026-12-04' })).error));
    check('VECI la tiene como herramienta', defs.some((x) => x.name === 'ventasPorDatafono') && /ventasPorDatafono/.test(guia) && (await ejecutarHerramienta({ ...ctx, turso: dat, hoy: '2026-12-04' }, 'ventasPorDatafono', { desde: null, hasta: null })).total_tarjeta === 37000);

    const largo = JSON.stringify(defs).length + guia.length;
    console.log(`      (catálogo de temas: ${catalogoDeTemas().length} caracteres; herramientas + guía: ${largo}, unos ${Math.round(largo / 3.6)} tokens)`);
} finally {
    for (const b of bases) b.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows la suelta después */ }
}
console.log(fallas ? `\n${fallas} FALLA(S)` : '\nTodo OK');
process.exit(fallas ? 1 : 0);
