// Cuentas de la lista de un traspaso (src/lib/traspaso.js) y la guía en PDF
// (src/lib/guiaTraspaso.js). Sin pantalla ni base: solo la lógica.
//
//   node scripts/optim/test-traspaso-lista.mjs

import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import {
    agregar, cajaDe, unidadesDe, problemaDe, quedaDe, totales, paraEnviar, estadoDe, textoCantidad,
} from '../../src/lib/traspaso.js';
import { armarGuia } from '../../src/lib/guiaTraspaso.js';

let fallas = 0;
const check = (l, ok, extra = '') => {
    console.log(`${ok ? '  OK  ' : ' FALLA'} ${l}${!ok && extra !== '' ? ' -> ' + extra : ''}`);
    if (!ok) fallas++;
};

const coca = { id: 1, name: 'Coca Cola 3L', sku: '780001', unit: 'Und', cost: 2000, stock: 20, cajas: [] };
const agua = { id: 5, name: 'Agua 1,5L', sku: '780005', unit: 'Und', cost: 300, stock: 50, cajas: [{ id: 9, nombre: 'Caja 12', unidades: 12 }] };
const papa = { id: 2, name: 'Papa', sku: '200002', unit: 'Kg', cost: 700, stock: 1.2, cajas: [] };

let l = agregar([], coca);
l = agregar(l, coca);
check('escanear dos veces suma en el mismo renglón', l.length === 1 && l[0].cantidad === '2');
l = agregar(l, agua, { cajaId: 9 });
l = agregar(l, agua);
check('el mismo producto por caja y por unidad son dos renglones', l.length === 3 && cajaDe(l[1])?.unidades === 12 && cajaDe(l[2]) === null);
l = l.map((x) => (x.productId === 5 && x.cajaId === 9 ? { ...x, cantidad: '2' } : x));
check('2 cajas de 12 = 24 unidades', unidadesDe(l[1]) === 24);
l = agregar(l, papa, { cantidad: 2.5 });
check('por kilo acepta decimales y la coma', unidadesDe({ ...l[3], cantidad: '1,25' }) === 1.25 && problemaDe({ ...l[3], cantidad: '1,25' }) === null);
check('queda negativo si se manda más de lo que hay (1,2 − 2,5 = −1,3)', quedaDe(l[3]) === -1.3);
check('por unidad no acepta decimales', problemaDe({ ...l[0], cantidad: '1.5' }) === 'Va por unidad: sin decimales');
check('las cajas van enteras', problemaDe({ ...l[1], cantidad: '1,5' }) === 'Las cajas van en números enteros');
check('cantidad vacía o cero', problemaDe({ ...l[0], cantidad: '' }) === 'Falta la cantidad' && problemaDe({ ...l[0], cantidad: '0' }) === 'Falta la cantidad');
const t = totales(l);
check('totales: 4 renglones, 2 + 24 + 1 + 2,5 = 29,5 u., costo 4.000 + 7.200 + 300 + 1.750 = $13.250', t.productos === 4 && t.unidades === 29.5 && t.costo === 13250, JSON.stringify(t));
check('un renglón con la cantidad mal escrita no suma', totales([{ ...l[0], cantidad: 'abc' }, l[1]]).unidades === 24);
check('ni uno por unidad con decimales (el botón de enviar tampoco se habilita)', totales([{ ...l[0], cantidad: '1.5' }, l[1]]).unidades === 24);
check('al servidor van las cajas como cajas', JSON.stringify(paraEnviar(l)) === '[{"productId":1,"cantidad":2,"presentacionId":null},{"productId":5,"cantidad":2,"presentacionId":9},{"productId":5,"cantidad":1,"presentacionId":null},{"productId":2,"cantidad":2.5,"presentacionId":null}]', JSON.stringify(paraEnviar(l)));

check('estados', [
    estadoDe({ status: 'sent', dest_company_id: 'x' }).texto, estadoDe({ status: 'sent', dest_company_id: null }).texto,
    estadoDe({ status: 'received', has_differences: 0 }).texto, estadoDe({ status: 'received', has_differences: 1 }).texto,
    estadoDe({ status: 'cancelled' }).texto,
].join('|') === 'En camino|Despachado|Recibido|Recibido con diferencias|Anulado');
check('cantidades para leer', textoCantidad(2.5, 'Kg') === '2,5 kg' && textoCantidad(24, 'Und', { cantidad: 2, nombre: 'Caja 12' }) === '2 × Caja 12 (24)' && textoCantidad(1500, 'Und') === '1.500');

// ── Guía en PDF ──
const traspaso = {
    id: 1, number: 7, company_id: 'principal', dest_company_id: 'veci2', dest_name: 'Bodega Centro', status: 'received',
    sent_at: '2026-12-12T15:00:00Z', sent_by_name: 'Kevin', received_at: '2026-12-12T18:00:00Z', received_by_name: 'Ana',
    notes: 'Para el fin de semana', total_units: 38.5, total_cost: 32950, items_count: 3, origen_nombre: 'Empresa Principal',
};
const items = [
    { sku: '780001', product_name: 'Coca Cola 3L', unit: 'Und', quantity: 12, cost: 2000, received_qty: 12 },
    { sku: '200002', product_name: 'Papa', unit: 'Kg', quantity: 2.5, cost: 700, received_qty: 2.5 },
    { sku: '780005', product_name: 'Agua 1,5L', unit: 'Und', quantity: 24, cost: 300, received_qty: 20, presentation_name: 'Caja 12', presentation_qty: 2 },
];
const textoDe = (doc) => {
    const crudo = doc.output();
    return [...crudo.matchAll(/\((.*?)\) Tj/g)].map((m) => m[1]).join(' ');
};
let g = armarGuia({ jsPDF, autoTable, traspaso, items, empresaOrigen: { nombre: 'Empresa Principal', rut: '76.123.456-7' }, empresaDestino: { nombre: 'Bodega Centro' }, conCostos: true });
let txt = textoDe(g.doc);
check('guía de sucursal: título, número y nombre del archivo', /Gu.a de traspaso N. 7/.test(txt) && g.nombre === 'Traspaso-7.pdf', txt.slice(0, 120));
check('lleva el RUT del origen, el destino, la nota y la columna Recibido', /RUT 76.123.456-7/.test(txt) && /Bodega Centro/.test(txt) && /Para el fin de semana/.test(txt) && /Recibido/.test(txt));
check('con costos: subtotal y total', /\$24\.000/.test(txt) && /\$32\.950/.test(txt));
check('dice que no reemplaza la guía del SII', /No reemplaza la gu.a de despacho electr.nica del SII/.test(txt));
g = armarGuia({ jsPDF, autoTable, traspaso: { ...traspaso, dest_company_id: null, dest_name: 'Restorán Don Pepe', dest_rut: '11111111-1', status: 'sent' }, items, empresaOrigen: { nombre: 'Empresa Principal' }, empresaDestino: null, conCostos: false });
txt = textoDe(g.doc);
check('externo: «Comprobante de despacho», con el RUT del destino y sin costos', /Comprobante de despacho N. 7/.test(txt) && /RUT 11111111-1/.test(txt) && !/\$24\.000/.test(txt) && g.nombre === 'Despacho-7.pdf');

console.log(fallas ? `\n${fallas} FALLA(S)` : '\nTodo OK');
process.exit(fallas ? 1 : 0);
