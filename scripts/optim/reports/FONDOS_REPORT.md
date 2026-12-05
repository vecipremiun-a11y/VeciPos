# Fondos v2: dónde está la plata del negocio (Fase 1)

Kevin, 4-dic-2026: «fondos debería ser el total de todas las ventas, y llevar el
control, sin errores». Decidido con él:

- **Efectivo:** la apertura de cada caja sale del efectivo de fondos y el cierre
  vuelve completo, con lo que contó la cajera.
- **Por mes:** del 1 al último día. Lo que queda pasa al mes siguiente.
- **Comisión del datáfono:** se usa la que tiene configurada. Si no tiene, la
  diferencia al registrar el depósito queda como gasto.
- **Faltantes de caja:** solo se muestran.
- **Cuadrar sin código:** cualquiera puede cuadrar cuando quiera y empezar desde
  ese momento.
- **Plata de afuera:** se puede ingresar capital o un préstamo sin cuadrar.
- **Número de la cuenta en el cobro:** Kevin dijo que sí (ver «El cobro», más
  abajo).

## Qué hace

| Cuenta | Entra | Sale |
|---|---|---|
| Efectivo | lo contado al cerrar cada caja | el sencillo de cada apertura |
| Cuenta X (banco) | transferencias a esa cuenta (ventas, parte de mixtos, abonos, encargos) | — |
| Datáfono X (por cobrar) | ventas con tarjeta de esa máquina (igual que Conciliación) | el depósito, cuando llega |
| Caja chica… | lo de siempre, a mano | — |

Todas las cuentas tienen además estos movimientos:

- **Ingresar plata:** capital, préstamo u otro ingreso. No es venta.
- **Sacar plata:** retiro del dueño, pago de préstamo u otra salida.
- **Mover entre cuentas.**
- **Gastos pagados desde la cuenta.** El «Sale de» de Gastos y de Pagar ahora
  ofrece Efectivo y cada cuenta, y «Fuera de los fondos».

**Llegó plata del datáfono:** se elige el datáfono, la cuenta donde llegó, los
días de venta que cubre (o la parte de un día) y el monto exacto. Las ventas
salen de lo por cobrar y lo que llegó entra a la cuenta. La diferencia va a
Gastos (categoría «Comisiones», sin fondo), junto a la comisión configurada para
comparar. Recuerda en qué cuenta deposita cada máquina y, si hay más de una, no
supone ninguna.

**Cuadrar fondos:** fecha y hora (puede ser un día anterior). Para cada cuenta se
ve «El sistema dice» y se anota «Yo cuento». Una cuenta vacía no se cuadra.

- La primera vez crea las cuentas automáticas.
- Cada cuadratura es un punto de partida y no borra nada: la diferencia queda
  como «Descuadre» de esa fecha.
- Una cuenta automática que nunca se cuadró parte en cero y se marca
  «Sin cuadrar».
- Se puede deshacer una cuadratura.

**El mes:** Inicio + Entró − Salió ± Descuadre = Quedó, por cuenta, con
subtotales Disponible / Por cobrar / Total. Tocando una cuenta se ve su detalle
(tarjeta y transferencias agrupadas por día).

**Para revisar:**

- transferencias sin cuenta;
- ventas con tarjeta sin datáfono;
- cajas abiertas;
- cierres sin monto contado;
- diferencias al cerrar caja, por cajera.

**VECI:** `porPagar` ahora dice cuánto hay en cada cuenta y lo por cobrar.

## Cómo está hecho

- **`api/_lib/fondosCuentas.js`:** el cálculo. **No se escribe nada en la venta
  ni en el cierre:** se leen `cash_registers`, `sales` (tarjeta, transferencia y
  mixto) y `preorder_payments`. El efectivo entra solo por el cierre, porque las
  ventas en efectivo ya están en lo contado.
- **Matching de transferencias:** por `bankAccountId` / `accountId` si existe; si
  no, por el texto «Banco - Titular» que guarda el cobro.
- **Datáfono:** por nombre, o por número en ventas viejas.
- **Movimientos y pagos a mano:** si se anotaron el mismo día, cuentan desde la
  hora en que se anotaron; si se anotaron con fecha atrasada, al final de ese
  día.
- **El descuadre se recalcula siempre**, así que la cuenta cierra aunque después
  suba una venta sin conexión.
- **Migración `0045_fondos_cuentas.sql`** (aditiva):
  - `finance_funds.kind` / `source_id`;
  - `finance_fund_movements.subtype` / `group_id` / `detail`;
  - tabla `finance_fund_counts`.

  Sin ella, Fondos se ve como antes.
- **`api/_lib/financeActions.js`:**
  - `fundsStatement`, `fundsAt`, `fundCount`, `fundCountDelete`, `fundTransfer`,
    `fundTerminalPending`, `fundTerminalDeposit`;
  - `fundMovementAdd` ahora lleva tipo;
  - `fundMovementDelete` borra el grupo completo: las dos filas de un traspaso,
    o las dos filas de un depósito más su comisión.
- **Permisos:** ver requiere `finance.view` o administrar; cuadrar y mover
  requiere `finance.manage`.
- **Pantalla `src/components/finance/FondosPanel.jsx`:**
  - en el celular, una tarjeta por cuenta con «Quedó» a la vista;
  - desde 640 px, la tabla;
  - en Administración, el refresco después de guardar ya no desmonta la pestaña.

## Medido

Base local con 30.303 ventas (10.000 al mes, 3 meses), 273 cajas y 2 cuentas.
La primera cuadratura fue el 1-nov.

- La consulta de ventas entra por `idx_sales_company_payment_date`, un índice que
  ya existe en producción (en 0000). Solo recorre tarjeta, transferencia y mixto
  del rango, no todas las ventas.
- Las cajas se leen completas (sin índice por fecha): son pocas.

| Pedido | Tiempo |
|---|---|
| Fondos de noviembre | 116 ms (frío) |
| Fondos de diciembre (lee desde la cuadratura del 1-nov) | 64 ms |
| Saldos para cuadrar | 33 ms |
| Pendientes de un datáfono | 65 ms |

Solo se calcula al abrir la pestaña Fondos (y cuando VECI pregunta), no en cada
carga de Administración. Si una cuenta lleva meses sin cuadrarse, se leen las
ventas desde esa cuadratura.

## Pruebas

**`test-fondos.mjs`: 76 de 76** (con el número de cuenta también en un mixto).

- Horas de Chile y bordes de mes.
- Primera cuadratura y cuentas creadas.
- Efectivo por aperturas y cierres; la caja anterior a cuadrar no suma.
- Tarjeta por nombre y por número; transferencia por texto y por número.
- Mixtos, abonos y encargos; los anulados no cuentan.
- Datáfono: depósito, comisión en Gastos, no cobrar dos veces el mismo día.
- Traspaso; segunda cuadratura con descuadre; cuenta «sin cuadrar» que arranca
  al cuadrarla.
- Diciembre parte con lo de noviembre.
- Deshacer y borrar.
- Permisos.
- Dos cuentas del mismo banco se distinguen.
- Sin la migración 0045, todo sigue como antes.

**Sin cambios:** `test-pagar-cuenta`, `test-asistente-consultas`, `test-veci`,
`test-asistente-acciones`, `test-asistente-memoria`.

**En Chrome** (pantalla real, servidor contra una base local, 390 y 1280 px):

- cuadrar el 1-dic;
- el mes;
- el detalle;
- el depósito de la Máquina TU (comisión $4.000, que fue a Gastos);
- capital;
- traspaso;
- «Sale de» sin datáfonos.

Las cifras de la pantalla calzaron con las del servidor y la consola quedó
limpia.

## El cobro (`PaymentModal.jsx`, zona protegida, aprobado por Kevin)

Al elegir la cuenta de una transferencia se guarda, además del texto de siempre
(`observations` en el pago simple, `mixedPayments[].account` en el mixto), su
número: `bankAccountId` y `accountId`.

- No cambia nada de lo que ya se guardaba ni la venta principal: `POS.jsx` pasa
  `paymentData` entero a `addSale`, que no se tocó.
- El selector ahora usa el número como valor, así que dos cuentas del mismo
  banco y titular ya se distinguen al cobrar.
- El número solo se agrega si calza con el texto elegido, porque
  `observations` también es el cuadro de notas de los otros medios.
- Las ventas de antes del cambio se siguen leyendo por el texto.

**Probado en Chrome:**

- transferencia a la segunda cuenta de Kevin: `bankAccountId: 2` con el mismo
  texto de antes;
- pago mixto con transferencia a Hilda: `accountId: 3`;
- efectivo: sin número;
- la consola quedó limpia.

## Pendiente

- **Fase 2:**
  - de dónde salió el pago de una factura de proveedor (`invoicePayFull` /
    `invoicePayPartial` no guardan fondo) y las compras al contado;
  - integrar el depósito con la pantalla de Conciliación.
- **Fase 3:** cuadratura diaria con alertas.

## Rollback

Revertir el commit. La migración es aditiva: las columnas y la tabla quedan sin
usar, y Fondos vuelve a los fondos a mano.
