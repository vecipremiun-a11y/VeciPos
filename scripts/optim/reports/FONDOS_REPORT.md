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

# Fase 2: cada pago sale de una cuenta (7-dic-2026)

Kevin ya empezó a cuadrar y fue a pagar una factura vencida de Ñuble ($97.840)
con plata de Fondos: «no veo cómo hacer que se descuente». Después pidió
terminar la fase: «las compras igual tienen que tener pagos desde fondo; revisa
bien dónde se necesita para que cada movimiento del negocio cuadre».

## Dónde se movía plata sin que Fondos lo supiera

Revisado pantalla por pantalla:

| Movimiento | Antes | Ahora |
|---|---|---|
| Pagar una factura de proveedor (total, de varias o abono) | no tocaba Fondos | **Sale de** |
| Compra al contado | no tocaba Fondos | **Sale de** (el total) |
| Abono inicial de una compra a crédito | no tocaba Fondos y la factura seguía mostrando el total como deuda | **Sale de** y ya cuenta como pagado |
| Adelanto de sueldo | no tocaba Fondos | **Sale de** |
| Retiro e ingreso de caja | — | **No se tocan:** la caja es aparte (ver más abajo) |
| Abono de cliente por transferencia o tarjeta | quedaba en «sin cuenta» / «sin datáfono» | se elige la cuenta o el datáfono, como en el cobro del POS |
| Cobro del repartidor con transferencia o tarjeta (venta a crédito, encargo) | no aparecía en ninguna parte | aparece en «Para revisar» |

Lo que ya cuadraba y no se tocó:

- **Cobros en efectivo (abonos, encargos, rendición del repartidor):** entran a la
  caja abierta y vuelven a Fondos con lo que se cuenta al cerrar. Es lo que dijo
  Kevin: no hace falta mandarlos directo a Fondos.
- **Devoluciones:** salen de la caja como retiro (eso ya existía).
- **Gastos y cuentas mensuales:** ya tenían «Sale de» (Fase 1).
- **Sueldos:** no hay pantalla de pago de liquidación en uso (la acción existe, ninguna
  pantalla la llama): se pagan desde Cuentas mensuales o Gastos, que ya tienen «Sale de».

## «Sale de»

Las opciones son:

- **Efectivo de fondos**, cada cuenta de transferencias y los fondos a mano (caja
  chica…). Un datáfono no: su plata llega con el depósito.
- **De mi caja abierta**, si quien paga tiene una: queda como retiro de esa caja,
  con el motivo de la factura, y el cierre no sale corto. Fondos no se toca, porque el
  efectivo entra a Fondos por lo que se cuenta al cerrar.
- **Fuera de los fondos:** como antes.

Si la empresa ya cuadró, **hay que elegir** (el botón espera). Si tiene fondos pero no
ha cuadrado, queda «Fuera de los fondos». Si no usa fondos, el campo no aparece.

El pago y su salida van en el **mismo batch**: quedan los dos o ninguno. Una cuenta
que no sirve (desactivada, un datáfono, de otra empresa) se rechaza **antes** de
guardar la compra o el adelanto.

La salida queda **ligada** (`finance_fund_movements.subtype` + `detail`):

- `purchase` → `{ compra: id }`: si se borra la compra, deja de descontarse;
- `advance` → `{ adelanto: id }`: igual con el adelanto;
- `from_register` / `to_register` → `{ caja: id }`: retiro e ingreso de caja. Solo
  los dejó la 3.7; desde la 3.8 la caja ya no crea movimientos en Fondos.

En Fondos se leen así: «Pago factura #4521 · Ñuble», «Abono inicial factura #F-100
· Ñuble», «Compra factura #F-101 · Ñuble», «Adelanto de sueldo · Ana Pérez». Se pueden quitar de Fondos (por si se eligió
mal la cuenta). La factura o el adelanto no cambian, y la confirmación lo dice.

**No hizo falta migración:** todo usa columnas de la 0045.

### Según el medio de pago, y sin pagar con más de lo que hay (Kevin, 8-dic-2026)

«Si pongo pago en efectivo, ¿cómo es posible que me deje seleccionar cuentas
bancarias?» y «si una cuenta no tiene fondos suficientes, no debería dejar hacer el
pago».

| Medio | Se ofrece |
|---|---|
| Efectivo | Efectivo de fondos, de mi caja abierta, fuera |
| Transferencia, tarjeta, débito, crédito, cheque | Las cuentas de banco, fuera |
| Sin medio (adelanto, abono de compra a crédito) u otro que no se reconoce | Todo |

- Un **fondo a mano** (caja chica, capital…) se ofrece con cualquier medio: no se sabe
  si es efectivo o banco.
- Al cambiar el medio, si lo elegido ya no corresponde, se vuelve a elegir.
- Cada opción muestra **su saldo**. La que no alcanza para el monto dice «no alcanza»
  y no se puede elegir. Si se elige primero y después se sube el monto, sale el aviso
  en rojo y el botón no deja guardar.
- **El servidor lo revisa otra vez al guardar** (dos personas pagando a la vez, una
  pantalla abierta hace rato): factura, compra, abono inicial, adelanto, gasto y
  «Pagar». Y «de mi caja» no saca más de lo que hay en
  la caja (apertura + ventas en efectivo + ingresos − retiros).
- Una cuenta automática que todavía **no se cuadra** no se revisa: su saldo no se sabe.
- Al editar un gasto que ya había salido de la misma cuenta, se revisa solo lo que
  sale de más: corregir la nota de un gasto viejo no se bloquea porque hoy la cuenta
  esté corta.
- **Una cajera no ve los saldos** (solo quien puede ver los fondos), y el error del
  servidor no dice cuánto tiene la cuenta.
- Compras muestra «Sale de» también al contado, con cualquier medio y desde que se
  abre la pantalla.

### La caja es aparte (Kevin, 8-dic-2026, después de subir la 3.7)

«La caja trabaja normal: si hay un retiro de dinero, es obvio que solo sacó de su
caja, y fue en efectivo; ellos no manejan más dinero que el de su caja. Cuando
cierran, ese dinero se va a Fondos.»

- **Ingreso y Retiro de la caja ya no preguntan por una cuenta.** La pantalla
  (`CashStatusWidget.jsx`) y `addCashMovement` vuelven a ser los de la 3.6.
- **El servidor ignora la cuenta** si la manda la app 3.7: el movimiento se anota
  en la caja y Fondos no se entera.
- **Cuadra igual:** lo que sale a medio turno ya no está al cerrar, y el cierre
  (`final_amount`) es lo único que devuelve efectivo a Fondos.
- **Lo que sí sigue:** «De mi caja abierta» al pagar una factura, una compra o un
  adelanto. Es la caja pagando en efectivo: queda como retiro de la caja y Fondos
  no se toca.
- Si alguien alcanzó a ligar un retiro o ingreso a una cuenta con la 3.7, se ve en
  Fondos como «Desde la caja» o «A la caja» y se puede quitar desde ahí.

## Archivos

- `api/_lib/saleDeFondos.js` (nuevo):
  - `prepararSalida` revisa lo elegido;
  - `consultasDeSalida` devuelve las consultas para el batch del pago;
  - `borrarSalidasLigadas`.
- `api/_lib/purchaseActions.js`:
  - `invoicePayFull` / `invoicePayPartial` con `saleDe` (y `amount`);
  - `purchaseCreate` con `saleDe` y `amount_paid` = abono inicial;
  - `purchaseDelete` limpia lo ligado.
- `api/_lib/personalActions.js`: `advanceCreate` / `advanceDelete`.
- `api/_lib/registerActions.js`: `cashMovementAdd` como en la 3.6 (ignora `fondoId`).
- `api/data/actions.js`: `clientRegisterPayment` con `detalle` (`bankAccountId` o
  `terminalId`). El texto «Banco - Titular» lo arma el servidor desde la ficha.
- `api/_lib/financeActions.js`: `finance.fundsOptions`:
  - los nombres para cualquiera de la empresa; los saldos (y lo que hay en mi caja)
    solo para quien puede ver los fondos;
  - si ya cuadró, crea la cuenta de un banco agregado después;
  - `expenseSave` / `expensePay` revisan el saldo de la cuenta.
- `api/_lib/fondosCuentas.js`: lo cobrado por el repartidor va a los avisos, y
  textos de los tipos nuevos. `saldosAhora`, `saldoDeCuenta`, `faltaSaldo` y
  `NOMBRE_CUENTA_SQL`.
- `api/_lib/registerActions.js`: `efectivoEnCaja` (lo que hay en una caja abierta).
- `src/pages/Administration.jsx`: «Pagar» y Registrar gasto filtran por medio y
  frenan la cuenta que no alcanza.
- Pantallas:
  - `src/components/finance/SaleDe.jsx` + `src/lib/saleDe.js`;
  - Facturas (`Invoices.jsx`), donde además el modal ahora mira la respuesta y,
    en el celular, se desplaza;
  - Compras, en el celular y en el computador;
  - Nuevo adelanto;
  - Realizar abono (`ClientPaymentModal.jsx`): en el celular ahora baja hasta
    «Confirmar Abono»;
  - Fondos: textos y confirmaciones.

## Medido

- **«Sale de» al abrir** (`fundsOptions`, con la empresa cuadrada y 2.000
  movimientos): 1,6 ms de mediana y 2,2 ms la primera vez.
- **Con saldos** (8-dic), base local con una semana de ventas (7.000, de ellas 2.100
  con tarjeta o transferencia) y 300 movimientos:

  | | Consultas | Filas devueltas | Mediana |
  |---|---|---|---|
  | `fundsOptions` con saldos (dueño) | 18 | 2.436 | 54 ms |
  | `fundsOptions` sin saldos (cajera, como antes) | 8 | 8 | 4 ms |
  | Abrir la pestaña Fondos | 11 | 2.427 | 46 ms |

  Abrir «Sale de» con saldos cuesta lo mismo que abrir la pestaña Fondos: lee las
  ventas con tarjeta y transferencia desde la última cuadratura. Al guardar un pago
  desde una cuenta se lee otra vez.
- **Fondos del mes:** la misma base de 30.303 ventas que en la Fase 1.

  | | Antes | Después |
  |---|---|---|
  | Noviembre, en frío | 196 ms | 93 ms |
  | Diciembre | 69 ms | 59 ms |

  Es lo mismo: varía entre corridas. La consulta nueva de envíos es de un mes y de
  una sola empresa.

## Pruebas

**`test-fondos-fase2.mjs`: 69 de 69.** Corren contra la base local, con las funciones
reales del servidor:

- factura vencida: abono desde una cuenta y el resto desde el efectivo;
- volver a pagarla no saca plata otra vez;
- abono inicial pagado y descontado;
- al contado; «fuera»; sin elegir (la IA, pantallas viejas) como antes;
- datáfono, cuenta de otra empresa o «de mi caja» sin caja: rechazados, sin dejar
  nada a medias;
- «de mi caja» con caja abierta: retiro de la caja con el motivo de la factura;
- adelanto, y borrarlo;
- retiro e ingreso de caja: solo la caja, aunque la app 3.7 mande una cuenta;
- abono por transferencia a Hilda y con tarjeta en TU; cuenta de otra empresa
  rechazada; efectivo a la caja abierta;
- lo cobrado por el repartidor en «Para revisar»;
- borrar la compra;
- los saldos del mes calzan con la suma a mano;
- quitar de Fondos un pago no des-paga la factura;
- un banco agregado después de cuadrar se puede elegir de inmediato;
- saldos: cada cuenta trae el suyo; la cajera, ninguno;
- no alcanza: compra al contado, abono inicial, abono y pago total de factura,
  adelanto, «de mi caja» con menos de lo que hay, gasto nuevo,
  gasto que sube y «Pagar» un pendiente. Todos rechazados sin dejar nada a medias;
  editar la nota de un gasto con la cuenta corta, permitido.

**Siguen pasando:**

- `test-fondos` (76);
- `test-compra-stock`;
- `test-pagar-cuenta`;
- `test-veci`;
- los tres `test-asistente-*`;
- `test-caja-offline`;
- `test-cierre-autorizado`;
- `test-impuestos-producto`;
- `test-caja-precio-libre`.

**En Chrome**, con las pantallas reales a 390 y 1280 px, servidor contra una base
local:

- **Facturas → Cuentas por Pagar → Pagar Todo** (Ñuble, $97.840): el botón espera la
  cuenta; desde Kevin, la factura queda pagada y Kevin baja a 202.160.
- **Abono a Hilda y con tarjeta en Compraquí:** sin cuenta o sin datáfono, el botón
  espera. Si no hay caja abierta, sale un aviso al elegir efectivo.
- **Adelanto desde el efectivo.**
- **Compra al contado desde Hilda.**
- **Fondos:** el detalle se lee bien.
- **Según el medio y el saldo (8-dic):**
  - Facturas: en efectivo, Efectivo de fondos · $480.000 y la caja ($20.000, no
    alcanza para $97.840); con transferencia o cheque, Hilda ($0, no alcanza) y Kevin.
    Al pasar de transferencia a efectivo con Kevin elegido, se vuelve a elegir.
  - Compras: igual, y «Sale de» al contado aunque no haya productos.
  - «Pagar» una cuenta: Efectivo muestra solo el efectivo; Transferencia, los bancos.
    Con un monto mayor que el saldo, aviso en rojo y el botón no deja pagar.

La consola quedó limpia.

## Lo que queda

- **Compras a crédito con abono inicial anteriores a hoy:** se guardaron con lo
  pagado en 0, así que Facturas las muestra debiendo el total. Hay que ver cuántas son
  en producción antes de corregirlas.
- **El método de pago y la observación del modal de Facturas** nunca se guardaron. Es
  así desde antes y no se tocó.
- Lo que cobra el repartidor por transferencia no dice a qué cuenta llegó: queda en
  «Para revisar».
- El modal de Compras en el celular no tiene «¿Compra a crédito?». Es así desde antes.
- **Fase 3:** cuadratura diaria con alertas.
- Integrar el depósito con la pantalla de Conciliación.

## Rollback

- **Fase 1:** revertir el commit. La migración es aditiva: las columnas y la tabla
  quedan sin usar, y Fondos vuelve a los fondos a mano.
- **Fase 2:** revertir sus commits.
  - Los pagos ya hechos quedan como movimientos de Fondos con su texto, y se pueden
    quitar uno por uno desde Fondos.
  - Las pantallas vuelven a no preguntar.
  - No hay migración que deshacer.
