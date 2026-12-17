// Foto de factura → pedido a proveedor, de una sola vez.
//
// Es el mismo trabajo que ya hace el Asistente conversando, pero sin
// conversación: un botón en Pedidos Realizados, una foto, y el pedido queda
// creado. Va aparte del chat porque acá NO hay ida y vuelta — el prompt es
// fijo, se llama al modelo una sola vez y se ejecuta lo que devuelve.
//
// Qué NO hace: adivinar lo que no pudo emparejar. Los renglones que no
// encuentran producto en el catálogo vuelven en `sinEmparejar` con el motivo, y
// la pantalla los muestra. Con la factura de Vastus de prueba, 7 de 12 quedaron
// afuera —5 por ambigüedad real del catálogo (Maruchan Carne vs Carne Asada) y
// 2 por productos no cargados—. Crear el pedido y callarse eso dejaría al
// usuario con menos de la mitad de la factura sin enterarse.

import { createClient } from '@libsql/client';
import OpenAI from 'openai';
import { getSession, isCompanyMember } from '../_lib/guard.js';
import { ritmoExcedido, tieneAppIA, puedeUsarIA, estadoCupo, registrarConsumo, tienePermiso, CUPO_MENSUAL } from '../_lib/aiGuards.js';
import { supplierOrderFromInvoice } from '../_lib/purchaseActions.js';
import {
    modelosParaLeer, bloqueDeModelos, esquemaConModelo,
    ESQUEMA_MUESTRA, INSTRUCCIONES_MUESTRA, propuestaDesdeMuestra, rutDeLaMuestra,
} from '../_lib/modelosFactura.js';

const MODELO = 'gpt-5.6-luna';

let _turso = null;
function getTurso() {
    if (_turso) return _turso;
    const url = process.env.VITE_TURSO_DATABASE_URL;
    const authToken = process.env.VITE_TURSO_AUTH_TOKEN;
    if (!url || !authToken) throw new Error('Faltan variables Turso');
    _turso = createClient({ url, authToken });
    return _turso;
}

let _openai = null;
function getOpenAI() {
    if (_openai) return _openai;
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) throw new Error('Falta OPENAI_API_KEY');
    _openai = new OpenAI({ apiKey });
    return _openai;
}

// Se pide el resultado con forma fija en vez de texto libre: no hay una persona
// leyendo la respuesta, la consume el código.
const ESQUEMA = {
    type: 'object',
    properties: {
        proveedor: { type: 'string', description: 'Nombre del proveedor que emite la factura' },
        // El RUT es lo que dice con certeza de quién es la factura: el nombre
        // impreso rara vez calza con el que tiene guardado el proveedor.
        rutEmisor: { type: 'string', description: 'RUT del proveedor que EMITE la factura, tal cual está impreso. "" si no se lee' },
        numeroFactura: { type: 'string', description: 'Número o folio del documento' },
        fecha: { type: 'string', description: 'Fecha de emisión en AAAA-MM-DD, o "" si no se lee' },
        totalNeto: { type: 'number', description: 'Total neto impreso, 0 si no aparece' },
        lineas: {
            type: 'array',
            description: 'Un renglón por producto comprado, en el MISMO orden en que aparecen en la factura, de arriba hacia abajo',
            items: {
                type: 'object',
                properties: {
                    // El código del proveedor es el dato más valioso del renglón:
                    // no cambia aunque cambien el nombre, el gramaje o la
                    // abreviatura, así que una vez que se aprende a qué producto
                    // corresponde, esa factura entra sola para siempre.
                    codigo: { type: ['string', 'null'], description: 'El código del proveedor de la columna Código, tal cual. null si la factura no trae esa columna' },
                    descripcion: { type: 'string', description: 'El texto del producto TAL CUAL figura en la factura' },
                    cantidad: { type: 'number', description: 'La cantidad que, multiplicada por el costo, da el total impreso del renglón. Si el precio es por kilo, son los KILOS; si es por unidad, son las unidades' },
                    costo: { type: 'number', description: 'Costo unitario SIN IVA, con el descuento ya aplicado si el total del renglón lo tiene' },
                    // El total impreso es el único dato del renglón que no
                    // depende de interpretar columnas: con él se verifica —y se
                    // corrige— la cantidad del lado del servidor.
                    totalLinea: { type: 'number', description: 'El total impreso del renglón (columna VALOR, TOTAL o IMPORTE), sin IVA. 0 si no aparece' },
                    // Cómo viene armado el bulto, TAL CUAL lo dice el renglón: es
                    // lo que permite darse cuenta de que "1" es una caja.
                    empaque: { type: 'string', description: 'El armado del bulto tal como aparece en el texto del renglón: "12x5u", "20x3", "1*6*5", "10 unid". Vacío si el renglón no lo dice' },
                    iva: { type: 'number', description: 'Porcentaje de IVA del renglón: 19 si paga, 0 si es exento o la factura no lleva IVA' },
                },
                required: ['codigo', 'descripcion', 'cantidad', 'costo', 'totalLinea', 'empaque', 'iva'],
                additionalProperties: false,
            },
        },
    },
    required: ['proveedor', 'rutEmisor', 'numeroFactura', 'fecha', 'totalNeto', 'lineas'],
    additionalProperties: false,
};

const INSTRUCCIONES = [
    'Leé esta factura de compra de un comercio chileno y devolvé sus datos.',
    '',
    'Transcribí lo que ves, sin corregir ni completar. Si un dato está borroso, dejalo vacío en vez de suponerlo.',
    'RUT: en `rutEmisor` va el RUT de QUIEN EMITE la factura, el proveedor. Está arriba, en el recuadro de "FACTURA ELECTRÓNICA N°" o junto a su razón social. NO es el RUT del cliente (Señor(es), Cliente, Receptor): ese es el de este comercio. Copialo con su dígito verificador; si no se lee entero, dejalo vacío.',
    'Si la factura trae una columna de código de producto, copiala EXACTA en `codigo`. Es lo que después permite reconocer el producto sin depender del nombre.',
    'La descripción va tal cual está impresa, con sus abreviaturas: no la expandas ni la corrijas. "DINAMITA FH 100" se transcribe así, no como "Doritos Dinamita Flamin Hot".',
    'Devolvé los renglones en el MISMO orden en que están impresos, de arriba hacia abajo, sin agruparlos ni ordenarlos: quien revisa el pedido lo va siguiendo con la factura en la mano.',
    'Los renglones sin cantidad ni precio son formulario en blanco, NO compras: no los incluyas. Un talonario preimpreso puede traer decenas de líneas vacías.',
    'No incluyas renglones que no son productos: fletes, "distribución y logística", redondeos.',
    'Si un renglón trae descuento, fijate si el TOTAL de esa línea ya lo tiene aplicado. El costo unitario que devuelvas tiene que ser el que, multiplicado por la cantidad, da ese total.',
    '',
    'CANTIDAD: el total impreso del renglón manda. Hay facturas con DOS columnas de cantidad —unidades (UNI, CAJ, BULTOS) y kilos—, y el precio puede ser por kilo o por unidad según el producto, en la misma factura.',
    'Antes de responder cada renglón, hacé la cuenta: cantidad × costo tiene que dar el total impreso. Si no da, probá con la otra columna.',
    'Ejemplo real: "UNI 2 · KILOS 20,290 · PRECIO 3.451 · VALOR 70.021". Ahí el precio es por kilo: cantidad = 20,29 (no 2), porque 20,29 × 3.451 = 70.021. Dos líneas más abajo, "UNI 56 · KILOS 2,8 · PRECIO 110 · VALOR 6.160" se cobra por unidad: cantidad = 56, porque 56 × 110 = 6.160.',
    'Copiá siempre el total impreso del renglón en `totalLinea`, tal como está, sin IVA.',
    '',
    'EMPAQUE: muchos renglones dicen "1" porque cuentan CAJAS, y el armado está escrito en el nombre: "Salchicha Sureña Refrigerado Vacio 12x5u" es una caja con 12 paquetes de 5. Copiá esa parte tal cual en `empaque` ("12x5u", "20x3", "1*6*5", "10 unid"). Si el renglón no lo dice, dejalo vacío. No lo conviertas ni lo interpretes: de eso se encarga el sistema con el costo que ya tiene guardado.',
    '',
    'IVA: el costo que devolvés es SIEMPRE el neto, sin IVA — es el precio de costo del producto, y el impuesto se suma aparte.',
    'Si el documento es EXENTO, o el renglón dice exento / E / sin IVA, poné `iva: 0`. No pongas 19 por costumbre.',
    'Si la factura cobra IVA pero no lo desglosa por renglón, poné 19 (el general en Chile) salvo que el documento diga otra tasa.',
    'Si los precios impresos ya vinieran CON IVA (lo dice el documento), descontalo para devolver el neto: costo = precio ÷ 1,19.',
].join('\n');

export default async function handler(req, res) {
    if (req.method !== 'POST') {
        return res.status(405).json({ success: false, error: 'Method not allowed' });
    }

    const session = getSession(req);
    if (!session) return res.status(401).json({ success: false, error: 'No autenticado' });

    try {
        const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
        const { companyId, imagen, modo, supplierId } = body;
        if (!companyId) return res.status(400).json({ success: false, error: 'Falta companyId' });
        if (!imagen) return res.status(400).json({ success: false, error: 'Falta la imagen de la factura' });

        const turso = getTurso();
        if (!(await isCompanyMember(turso, session.uid, companyId))) {
            return res.status(403).json({ success: false, error: 'Sin acceso a esta empresa' });
        }

        // Los mismos candados que el chat, y en el mismo orden: cuesta plata
        // igual, así que se protege igual.
        if (await ritmoExcedido(turso, companyId)) {
            return res.status(429).json({ success: false, error: 'RITMO', message: 'Muchas cargas seguidas. Esperá un momento.' });
        }
        if (!(await puedeUsarIA(turso, session.uid, companyId))) {
            return res.status(403).json({
                success: false, error: 'SIN_ROL',
                message: 'No tenés habilitada la carga de facturas con IA. El dueño puede activarla desde Roles.',
            });
        }
        if (!(await tieneAppIA(turso, companyId))) {
            return res.status(403).json({
                success: false, error: 'SIN_APP',
                message: 'Leer facturas por foto es parte del Asistente IA. Activalo desde el Marketplace.',
            });
        }
        const cupo = await estadoCupo(turso, companyId);
        if (cupo.agotado) {
            return res.status(200).json({
                success: false, error: 'CUPO',
                message: `Llegaste a las ${CUPO_MENSUAL.toLocaleString('es-CL')} consultas del mes. Se renueva el 1º.`,
            });
        }

        // Una factura de EJEMPLO para armar el modelo de un proveedor (Fase 2):
        // no crea pedido, devuelve lo que entendió para que la persona lo revise.
        if (modo === 'modelo') return await leerMuestra(res, turso, session, companyId, supplierId, imagen);

        // Los modelos de factura guardados (migración 0050): la IA elige el que
        // calza y el servidor verifica que sea del proveedor de la factura. Sin
        // modelos, la lectura es exactamente la de antes.
        let modelos = [];
        try { modelos = await modelosParaLeer(turso, companyId); }
        catch (e) { console.error('[ai/factura-pedido] modelos', e.message); }

        // ── Leer la factura ──────────────────────────────────────────────
        const openai = getOpenAI();
        const r = await openai.responses.create({
            model: MODELO,
            instructions: INSTRUCCIONES + bloqueDeModelos(modelos),
            input: [{
                role: 'user',
                content: [
                    { type: 'input_text', text: 'Leé esta factura.' },
                    { type: 'input_image', image_url: imagen, detail: 'auto' },
                ],
            }],
            text: { format: { type: 'json_schema', name: 'factura', schema: esquemaConModelo(ESQUEMA, modelos), strict: true } },
        });

        // Se cobra apenas la lectura vuelve, antes de mirar qué trajo. Una foto
        // que no era factura igual se pagó en OpenAI; si solo se descontara
        // cuando sale bien, mandar fotos cualquiera saldría gratis y además no
        // contaría para el tope por minuto, que se calcula sobre esta misma tabla.
        const uso = {
            input: r.usage?.input_tokens || 0,
            output: r.usage?.output_tokens || 0,
            cached: r.usage?.input_tokens_details?.cached_tokens || 0,
        };
        await registrarConsumo(turso, { companyId, userId: session.uid, kind: 'foto', uso });

        let leido;
        try { leido = JSON.parse(r.output_text); }
        catch { return res.status(200).json({ success: false, error: 'No pude leer la factura. Probá con una foto más nítida.' }); }

        if (!leido?.lineas?.length) {
            return res.status(200).json({
                success: false,
                error: 'No encontré productos en esa imagen. ¿Es una factura de compra?',
            });
        }

        // ── ¿Esta factura ya se cargó? ───────────────────────────────────
        //
        // Se avisa en vez de bloquear: puede haber dos documentos con el mismo
        // número de proveedores distintos, y el dueño sabrá.
        let yaCargada = null;
        if (leido.numeroFactura) {
            const dup = await turso.execute({
                sql: `SELECT id, created_at FROM supplier_orders
                      WHERE company_id = ? AND invoice_number = ? LIMIT 1`,
                args: [companyId, String(leido.numeroFactura)],
            });
            if (dup.rows[0]) yaCargada = { pedidoId: Number(dup.rows[0].id), fecha: dup.rows[0].created_at };
        }

        // ── Emparejar y crear ────────────────────────────────────────────
        const resultado = await supplierOrderFromInvoice(turso, companyId, session, {
            proveedor: leido.proveedor,
            rut: leido.rutEmisor || null,
            lineas: leido.lineas,
            numeroFactura: leido.numeroFactura,
            modelos,
            modeloElegido: leido.modelo || null,
        });

        if (!resultado.success) {
            return res.status(200).json({
                success: false,
                error: resultado.error,
                leido: { proveedor: leido.proveedor, numeroFactura: leido.numeroFactura, renglones: leido.lineas.length },
                sinEmparejar: resultado.sinEmparejar || [],
            });
        }

        // El neto impreso contra el neto de lo que entró: si no coinciden, algo
        // quedó afuera y conviene decirlo con números, no solo con una lista.
        // Se compara neto contra neto — el total del pedido va con IVA.
        const diferencia = leido.totalNeto > 0 ? Math.round(leido.totalNeto - resultado.totalNeto) : null;

        return res.status(200).json({
            success: true,
            ...resultado,
            factura: {
                numero: leido.numeroFactura || null,
                fecha: leido.fecha || null,
                proveedor: leido.proveedor,
                renglones: leido.lineas.length,
                totalImpreso: leido.totalNeto || null,
                diferencia,
            },
            yaCargada,
        });
    } catch (e) {
        console.error('[ai/factura-pedido]', e);
        return res.status(500).json({ success: false, error: 'Error leyendo la factura: ' + e.message });
    }
}

// Factura de ejemplo → propuesta de modelo (Facturas Fase 2).
//
// Lee la foto para describir cómo está armada —columnas, en qué viene la
// cantidad, si lleva IVA, unos renglones de ejemplo— y lo devuelve sin guardar
// nada: el modelo lo guarda la persona después de revisarlo, desde la ficha del
// proveedor. También dice si el RUT impreso ya es de este proveedor o de otro,
// para no armar el modelo con la factura equivocada.
async function leerMuestra(res, turso, session, companyId, supplierId, imagen) {
    if (!(await tienePermiso(turso, session.uid, companyId, 'suppliers.edit'))) {
        return res.status(403).json({ success: false, error: 'Tu usuario no puede editar proveedores. Pídeselo al dueño.' });
    }
    const prov = (await turso.execute({
        sql: 'SELECT id, name FROM suppliers WHERE id = ? AND company_id = ?',
        args: [Number(supplierId), companyId],
    })).rows[0];
    if (!prov) return res.status(400).json({ success: false, error: 'Ese proveedor no es de esta empresa' });

    const r = await getOpenAI().responses.create({
        model: MODELO,
        instructions: INSTRUCCIONES_MUESTRA,
        input: [{
            role: 'user',
            content: [
                { type: 'input_text', text: `Factura de ejemplo del proveedor «${prov.name}».` },
                { type: 'input_image', image_url: imagen, detail: 'auto' },
            ],
        }],
        text: { format: { type: 'json_schema', name: 'modelo_factura', schema: ESQUEMA_MUESTRA, strict: true } },
    });
    // Se cobra igual que una factura: es una lectura de foto.
    await registrarConsumo(turso, {
        companyId, userId: session.uid, kind: 'foto',
        uso: {
            input: r.usage?.input_tokens || 0,
            output: r.usage?.output_tokens || 0,
            cached: r.usage?.input_tokens_details?.cached_tokens || 0,
        },
    });

    let leido;
    try { leido = JSON.parse(r.output_text); }
    catch { return res.status(200).json({ success: false, error: 'No pude leer la factura. Prueba con una foto más nítida.' }); }
    if (!leido?.columnas?.length && !leido?.ejemplo?.length) {
        return res.status(200).json({ success: false, error: 'No encontré una tabla de productos en esa imagen. ¿Es una factura?' });
    }

    return res.status(200).json({
        success: true,
        propuesta: propuestaDesdeMuestra(leido),
        tipoDocumento: leido.tipoDocumento || null,
        proveedorImpreso: leido.proveedor || null,
        rut: await rutDeLaMuestra(turso, companyId, prov.id, leido.rutEmisor),
    });
}
