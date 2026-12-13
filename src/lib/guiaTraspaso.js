// La guía de un traspaso en PDF (Inventario → Traspasos).
//
// Es un documento INTERNO: acompaña a la mercadería y la firman quien entrega y
// quien recibe. No es la guía de despacho electrónica del SII y lo dice abajo,
// para que nadie la confunda con un documento tributario.
//
// Recibe jsPDF y autoTable por parámetro: la pantalla los carga recién al
// descargar, así no pesan en cada visita.

import { textoCantidad } from './traspaso.js';

const fecha = (iso) => {
    if (!iso) return '—';
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString('es-CL', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
};
const plata = (n) => `$${Math.round(Number(n) || 0).toLocaleString('es-CL')}`;

/**
 * @param {object} p
 * @param {Function} p.jsPDF       constructor de jspdf
 * @param {Function} p.autoTable   jspdf-autotable
 * @param {object}   p.traspaso    fila de stock_transfers (con origen_nombre)
 * @param {Array}    p.items       renglones
 * @param {object}   p.empresaOrigen   { nombre, razonSocial, rut, direccion }
 * @param {object}   p.empresaDestino  igual, o null si el destino es externo
 * @param {boolean}  p.conCostos   mostrar costo y subtotal (solo quien puede ver costos)
 * @returns {{ doc, nombre }}
 */
export function armarGuia({ jsPDF, autoTable, traspaso: t, items, empresaOrigen, empresaDestino, conCostos = false }) {
    const doc = new jsPDF({ unit: 'mm', format: 'a4' });
    const ancho = doc.internal.pageSize.getWidth();
    const externo = !t.dest_company_id;
    const titulo = externo ? 'Comprobante de despacho' : 'Guía de traspaso';

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(16);
    doc.text(`${titulo} N° ${t.number}`, 14, 18);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    doc.text(`Enviado: ${fecha(t.sent_at)}${t.sent_by_name ? ` · por ${t.sent_by_name}` : ''}`, 14, 24);
    const estado = t.status === 'cancelled' ? 'ANULADO' : t.status === 'received' ? `Recibido: ${fecha(t.received_at)}${t.received_by_name ? ` · por ${t.received_by_name}` : ''}` : (externo ? 'Despachado' : 'En camino');
    doc.text(estado, 14, 29);

    // Desde / Hacia, en dos columnas.
    const bloque = (x, etiqueta, lineas) => {
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(10);
        doc.text(etiqueta, x, 39);
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(9);
        let y = 44;
        for (const l of lineas.filter(Boolean)) {
            for (const parte of doc.splitTextToSize(l, ancho / 2 - 20)) { doc.text(parte, x, y); y += 4.5; }
        }
        return y;
    };
    const o = empresaOrigen || {};
    const yDesde = bloque(14, 'Desde', [o.nombre || t.origen_nombre, o.razonSocial && o.razonSocial !== o.nombre ? o.razonSocial : null, o.rut ? `RUT ${o.rut}` : null, o.direccion]);
    const d = empresaDestino || {};
    const yHacia = bloque(ancho / 2 + 4, 'Hacia', externo
        ? [t.dest_name, t.dest_rut ? `RUT ${t.dest_rut}` : null, t.dest_address]
        : [d.nombre || t.dest_name, d.razonSocial && d.razonSocial !== d.nombre ? d.razonSocial : null, d.rut ? `RUT ${d.rut}` : null, d.direccion]);
    let y = Math.max(yDesde, yHacia) + 2;
    if (t.notes) {
        const lineas = doc.splitTextToSize(`Nota: ${t.notes}`, ancho - 28);
        doc.text(lineas, 14, y);
        y += lineas.length * 4.5 + 1;
    }

    const recibido = t.status === 'received';
    const cabecera = ['#', 'Código', 'Producto', 'Cantidad'];
    if (recibido) cabecera.push('Recibido');
    if (conCostos) cabecera.push('Costo', 'Subtotal');
    const filas = items.map((it, i) => {
        const caja = it.presentation_name ? { cantidad: it.presentation_qty, nombre: it.presentation_name } : null;
        const fila = [i + 1, it.sku || '—', it.product_name, textoCantidad(it.quantity, it.unit, caja)];
        if (recibido) fila.push(textoCantidad(it.received_qty, it.unit));
        if (conCostos) fila.push(plata(it.cost), plata(Number(it.quantity) * Number(it.cost)));
        return fila;
    });
    const pie = ['', '', `${items.length} ${items.length === 1 ? 'producto' : 'productos'}`, textoCantidad(t.total_units, 'Und')];
    if (recibido) pie.push('');
    if (conCostos) pie.push('', plata(t.total_cost));

    autoTable(doc, {
        startY: y + 2,
        head: [cabecera],
        body: filas,
        foot: [pie],
        styles: { fontSize: 8.5, cellPadding: 1.8 },
        headStyles: { fillColor: [40, 40, 48] },
        footStyles: { fillColor: [235, 235, 240], textColor: 20, fontStyle: 'bold' },
        columnStyles: { 0: { cellWidth: 8 }, 1: { cellWidth: 28 } },
        margin: { left: 14, right: 14 },
    });

    // Firmas.
    let yf = (doc.lastAutoTable?.finalY || y) + 22;
    if (yf > doc.internal.pageSize.getHeight() - 30) { doc.addPage(); yf = 40; }
    doc.setDrawColor(120);
    doc.line(14, yf, 84, yf);
    doc.line(ancho - 84, yf, ancho - 14, yf);
    doc.setFontSize(8.5);
    doc.text('Entrega: nombre, RUT y firma', 14, yf + 4.5);
    doc.text('Recibe: nombre, RUT y firma', ancho - 84, yf + 4.5);

    doc.setFontSize(7.5);
    doc.setTextColor(110);
    doc.text('Documento interno de POSVECI. No reemplaza la guía de despacho electrónica del SII.', 14, doc.internal.pageSize.getHeight() - 10);
    doc.setTextColor(0);

    return { doc, nombre: `${externo ? 'Despacho' : 'Traspaso'}-${t.number}.pdf` };
}
