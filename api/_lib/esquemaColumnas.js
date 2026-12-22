// Los números impresos de cada renglón y los totales del pie, como se le piden
// a la IA (Facturas Fase 2b). Los usan la lectura de facturas
// (lectorFactura.js) y la factura de ejemplo de un modelo (modelosFactura.js).
//
// Todos admiten null: una factura sin columna de flete no tiene flete, y eso es
// distinto de un flete en 0.

const NUMERO = (description) => ({ type: ['number', 'null'], description });

export const CAMPOS_RENGLON = {
    sueltas: NUMERO('Unidades sueltas cuando la cantidad viene como cajas/sueltas: "2/3" → 3, "1/0" → 0. null si la factura no escribe la cantidad así'),
    precioLista: NUMERO('Precio unitario impreso (PRECIO, PRECIO UNITARIO, P. LISTA), antes del descuento. null si no hay esa columna'),
    descuentoPct: NUMERO('Porcentaje de descuento impreso en el renglón (26,64 → 26.64). null si no hay'),
    neto: NUMERO('Total neto impreso del renglón, ya con el descuento (NETO TOTAL, VALOR, TOTAL, IMPORTE), sin IVA. null si no se lee'),
    flete: NUMERO('Flete impreso en el renglón (FLETE, FLETE TOTAL), en pesos. null si la factura no tiene esa columna'),
    ivaMonto: NUMERO('IVA impreso en el renglón, en pesos (columna I.V.A.). null si la factura no lo desglosa por renglón'),
    adicional: NUMERO('Impuesto adicional impreso en el renglón, en pesos (ILA, ADICIONAL, IMP. ESPECÍFICO). Esa columna suele ir vacía en casi todos los renglones y traer un monto en alguno: míralos todos. null si no hay o está vacío'),
};

const TOTALES = {
    lista: NUMERO('TOTAL LISTA o SUBTOTAL antes de descuentos. null si no aparece'),
    descuentos: NUMERO('TOTAL DESCUENTOS, sin signo. null si no aparece'),
    fletes: NUMERO('TOTAL FLETES. null si no aparece'),
    neto: NUMERO('NETO o TOTAL NETO, sin IVA. null si no aparece'),
    iva: NUMERO('I.V.A. 19 %, en pesos. null si no aparece'),
    adicional: NUMERO('Impuesto adicional total (I.A.B.A., ILA, IMPUESTO ESPECÍFICO), en pesos. NO es «AFECTO ADICIONAL», que es la base sobre la que se calcula. null si no aparece o está vacío'),
    total: NUMERO('TOTAL a pagar de la factura. null si no aparece'),
};

export const ESQUEMA_TOTALES = {
    type: 'object',
    description: 'Los totales impresos al pie de la factura, tal cual',
    properties: TOTALES,
    required: Object.keys(TOTALES),
    additionalProperties: false,
};
