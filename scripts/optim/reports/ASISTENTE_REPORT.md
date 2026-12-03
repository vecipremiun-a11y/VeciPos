# Súper asistente — Fase 1: la revisión diaria

**Fecha:** 2-dic-2026 · **Estado:** hecho en local, sin subir · **Migración:** 0042 (sin aplicar)

## Qué pidió Kevin

Que el Asistente IA no solo conteste: que conozca el negocio, recuerde, recomiende según los movimientos y avise. Plan en 4 fases:

1. Revisión diaria y avisos al abrir la app (esta).
2. Memoria del negocio, recordatorios y conversaciones guardadas.
3. Recomendaciones que aprenden («Me sirve / No me sirve»).
4. Avisos con la app cerrada (Firebase).

Decisiones de Kevin:
- Lo ven el **dueño y los administradores**.
- Va **dentro de la App Asistente IA**, sin cobro aparte.

## Cómo quedó

Tarjeta arriba del Dashboard: saludo, un párrafo de la IA y los avisos. Cada aviso se abre para ver el detalle y lleva a su pantalla. Se puede ocultar por hoy y pedir «Revisar de nuevo».

| Aviso | Cuándo aparece |
|---|---|
| Ventas | El último día con ventas, contra el mismo día de las 4 semanas anteriores, con las horas en que cayó |
| Se están por acabar | Vendidos 5 o más de los últimos 14 días y con stock para 2 días o menos; con el último proveedor |
| Agotados | Vendidos 8 o más de 28 días, sin stock y sin ventas en los 2 últimos días abiertos |
| Dejaron de venderse | Vendidos 12 o más de 28 días, con stock y sin ventas en los 4 últimos días abiertos |
| Lotes | Vencidos hace 7 días o menos, o que vencen en 7 días |
| Cuentas | Las mismas de Vencimientos en Administración, que vencen en 3 días o ya vencieron |
| Facturas de proveedor | A crédito, con saldo, que vencen en 3 días o vencidas hace 60 o menos |
| Deudores | Ventas a crédito vencidas |
| Caja abierta / descuadre | Abierta desde antes de hoy; cierres con $1.000 o más de diferencia |
| Subió el costo | La última compra (7 días) subió entre 3% y 60% y el precio sigue igual |
| Bajo el costo | Productos con pérdida en el último día con ventas |
| Sin costo | Cuántos productos vendidos no tienen costo |
| Vacaciones | Solicitudes por responder y quién sale en 3 días |

## Decisiones técnicas

- **Las cifras no las hace la IA.** Salen de `api/_lib/asistenteDiario.js`. La IA (`api/ai/resumen.js`) solo redacta; si el párrafo trae un número que no está en los avisos, se descarta y quedan los avisos.
- **Sin cron.** La revisión se calcula la primera vez que se abre la app en el día y se guarda en `assistant_daily` (una fila por empresa y día, 90 días). Quien no entra no gasta.
- **La tarjeta no espera a OpenAI.** Los avisos aparecen de inmediato; el párrafo llega después.
- **No descuenta del cupo** de 2.000 consultas: se registra en `ai_usage` con 0 créditos, para ver el costo real.
- **Vencimientos: una sola regla.** El armado de obligaciones salió de `financeBootstrap` a `obligacionesPendientes`, que usan la pantalla y la revisión.
- **Cada regla corre por separado:** si una falla, las demás salen igual.
- **Sin la 0042** la tarjeta muestra los avisos, no guarda y no llama a la IA.

## Mediciones

Base local simulada (4.360 productos, 400 distintos por día, 200 ventas diarias, un año). **No es producción.**

| | |
|---|---|
| Filas por revisión | 20.532; techo 41.064 (contando índice + tabla) |
| Al mes, por empresa que entra todos los días | 1,23 M como techo (límite del plan: 2.500 M) |
| Un refresco del Dashboard, para comparar | unas 1.243 filas, cada 60 s |
| Párrafo de la IA | 3 a 4 s, unos US$ 0,0004 a 0,0005 |

Ninguna consulta recorre una tabla entera ni lee `sales` más allá de los créditos abiertos (lo comprueba la prueba con EXPLAIN QUERY PLAN).

## Pruebas

- `node scripts/optim/test-asistente-hoy.mjs`: cada aviso y sus falsos positivos, candados, guardado, cifras inventadas, planes de consulta.
- `node scripts/optim/medir-asistente.mjs`: la medición de arriba.
- Los dos endpoints con sesión firmada y base local, y la tarjeta en Chrome (PC y celular de 360 px).
- `test-pagar-cuenta.mjs`: se le fijó la fecha de alta de la cuenta; fallaba desde el 1-dic por depender del día en que se corre.

## Límites conocidos

- El párrafo se revisa por número, no por sentido: podría usar bien un número en la frase equivocada. El dato exacto está siempre en el aviso.
- Solo ve lo ingresado. Sin costos o sin compras registradas, esas reglas no avisan (por eso existe «sin costo»).
- Falta verla con datos reales.

## Rollback

Revertir el commit. La tabla `assistant_daily` queda sin usar.

---

# Súper asistente — Fase 1b: que conteste bien y que haga cosas

**Fecha:** 2-dic-2026 · **Estado:** hecho en local, sin subir · **Migración:** ninguna nueva

## Qué pidió Kevin

Corregir las respuestas malas, acceso a casi toda la información desde que empezó la empresa, y que haga los procesos conversando: crear y borrar productos, pedidos, pasar a compra, ingresar la compra y registrar pagos de clientes, siempre con un «¿estás seguro?».

## Fallas que tenía

| Falla | Causa |
|---|---|
| «¿Cuánto vendí hoy?» mal | Mandaba las boletas enteras y se cortaban a los 24.000 caracteres: con 120, la IA veía 28 |
| Cajas, mermas, devoluciones o ajustes de un día: nada | Comparaba una fecha suelta con una marca de tiempo en UTC |
| Asistencia siempre en cero | Buscaba `in`/`out`; se guarda `entry`/`exit` |
| Se perdía | Veía 6 mensajes; ahora 16 (y la propuesta pendiente) |
| El cambio de precio no llegaba a la tienda ni al POS | Usaba una acción propia; ahora va por la edición normal, solo con lo que cambió |

## Cómo quedó

- **`api/_lib/asistenteConsultas.js`**: una herramienta, 47 temas (ventas, utilidad, boletas, cajas, compras, gastos, personal, encargos, documentos, auditoría…) con período, agrupación y filtros. El modelo no escribe SQL; los totales los suma la base; el día es el de la empresa, con cambio de hora.
- **`api/_lib/asistenteAcciones.js`**: PREPARA. Valida, pide lo que falta y arma la propuesta. No escribe.
- **`src/lib/asistenteEjecutar.js`**: ejecuta lo confirmado con las MISMAS funciones de las pantallas (`addProduct`, `addPurchase`, `registerClientPayment`…). No toca venta, SII, impresión ni sync offline.
- **Confirmación:** botón, o un «sí» corto en el chat (no gasta consulta). «Sí, pero…» va a la IA.
- **Permisos:** los mismos de cada pantalla, en el servidor y en la pantalla.
- **Control del mensaje:** si la IA nombra un número de 100 o más que no está en la propuesta, se le hace corregir; si insiste, se muestra un texto fijo. Nació de una prueba real: dijo $1.600 y la propuesta llevaba $1.500.
- **Abonos:** el reparto se recalcula al confirmar; si la deuda cambió, no se registra.
- **Compras:** llevan clave propia (no se duplican) y se rechaza una factura ya ingresada del mismo proveedor.

## Pruebas

- `test-asistente-consultas.mjs`: los 47 temas, 1.561 formas de pedirlos, con dos empresas: sin errores, sin fugas y sin datos vedados; cifras y horas exactas.
- `test-asistente-acciones.mjs`: preparar no escribe; permisos; confirmar deja lo mismo que la pantalla.
- La pantalla en Chrome (PC y celular), 27 comprobaciones.
- La IA real contra una base local: 22 mensajes. Todas las cifras revisadas a mano calzaron.

## Costo

12.000 a 14.000 tokens de entrada por consulta (82-90% en caché): US$ 0,0008 a 0,0010. Las 2.000 del mes: unos US$ 2.

## Límites

- Utilidad por producto: sale de `product_daily_profit`. Si a una empresa se le limpió, llega hasta donde haya (el asistente dice desde qué día). `detalle_boletas` tiene la historia completa.
- `productos` agrupado (valor del inventario) recorre las fichas con su foto: 0,4 s en local con 4.360. En producción no está medido; corta a los 25 s. Un índice lo baja a 0,02 s, pero encarece cada descuento de stock de una venta: se descartó.
- No crea categorías, no borra compras, no vende ni anula boletas.
- La IA puede elegir mal el tema; las cifras que recibe son exactas.

## Rollback

Revertir el commit. No hay cambios de esquema.

---

# Súper asistente — Fase 2: que se acuerde

**Fecha:** 2-dic-2026 · **Estado:** hecho en local, sin subir · **Migración:** 0043 (sin aplicar)

## Qué pidió Kevin

Un asistente que conozca el negocio y le haga acordar las cosas. Hasta la Fase 1b olvidaba todo al salir de la pantalla.

Dos preguntas quedaron sin respuesta y se decidieron así (avisado a Kevin):
- La memoria es **de la sucursal**, no de cada usuario.
- La IA **pregunta antes de anotar**: muestra la tarjeta y guarda con un «sí».

## Cómo quedó

| Parte | De quién es | Cómo se usa |
|---|---|---|
| **Memoria del negocio** | De la sucursal. La escriben el dueño o un administrador; la usan todos los que usan el asistente. | «Acuérdate de que Coca-Cola viene los martes». Máximo 50 notas de 280 caracteres. Van en las instrucciones de cada consulta. |
| **Recordatorios** | De la persona que los pidió. | «Recuérdame el viernes a las 10 pagar la luz», «todos los lunes hacer el pedido». Diario, semanal o mensual. |
| **Conversaciones** | De la persona; nadie más las ve. | Se guardan solas. Al volver el mismo día sigue la misma; otro día parte una nueva y la anterior queda en la lista. Las 30 últimas. |

- **En el chat**, cuatro herramientas que solo PREPARAN (anotar, olvidarNota, recordar, quitarRecordatorio) y una lectura (misRecordatorios). La tarjeta muestra el día de la semana para revisar la fecha que calculó la IA.
- **Si la persona cuenta algo que sirve para siempre**, la IA puede ofrecer anotarlo: como mucho una vez por conversación, y nunca si ya dijo que no.
- **En la pantalla**: cuatro botones arriba (nueva conversación, conversaciones, recordatorios con el número de los de hoy, memoria) y una ventana con tres pestañas. En el teléfono ocupa la pantalla entera.
- **En el Dashboard**, la tarjeta muestra los recordatorios de hoy y los atrasados, con «Hecho» y «Mañana».
- **Al marcar uno que se repite**, pasa a la próxima vez. Se cuenta desde el primer día: uno de los lunes pospuesto al martes vuelve el lunes; uno del 31 vuelve el 31 después de febrero.
- **Sin la 0043** no se rompe nada: no hay memoria, no se guarda y la ventana dice que se activa con la actualización.

## Decisiones técnicas

- **Archivo nuevo** `api/_lib/asistenteMemoria.js`, con las herramientas de la IA y las acciones `asistente.*` de la pantalla.
- **La conversación se guarda entera cada vez**, de a un envío por vez para que uno viejo no pise a uno nuevo.
  - Sin las fotos, que pesan megas.
  - Lo que solo se abrió para mirar no se vuelve a guardar.
  - Una respuesta que llega después de cambiar de conversación se descarta.
- **La propuesta sin confirmar no se guarda.** Al volver, los datos pudieron cambiar.
- **Retomada otro día**, la IA recibe un aviso: lo dicho esos días puede estar desactualizado.
- **Control del mensaje, ajustado.** Ahora también acepta las cifras que devolvieron las lecturas en esa vuelta, y no mira los años.
  - Con la IA real, «anótalo, y ¿cuánto pan vendí ayer?» perdía la respuesta detrás del texto fijo.
  - Una cifra que no sale de ninguna parte sigue saltando.
- **El despacho** de `asistente.*` usa `hasOwn`.

## Pruebas

- `node scripts/optim/test-asistente-memoria.mjs`, 79 comprobaciones:
  - las fechas que se repiten;
  - preparar no escribe;
  - quién puede escribir la memoria;
  - que nadie toque lo de otro, ni de otra empresa;
  - el tope de 30 conversaciones y de 50 notas;
  - el control del mensaje;
  - todo sin la 0043.
- **En el navegador**, con las acciones reales sobre una base local: 44 comprobaciones.
  - Guardar, volver, recargar, abrir otra, borrar.
  - Recordatorios y memoria desde el chat y desde la ventana.
  - La tarjeta del Dashboard.
  - 360 px sin desborde y botones de 44 px.
  - Sin la 0043.
- **La IA real contra una base local, 8 mensajes, todo bien:**
  - anotó y usó la nota en otra conversación sin consultar;
  - armó los recordatorios con el día correcto;
  - listó los pendientes;
  - marcó uno hecho;
  - ofreció anotar algo dicho al pasar;
  - olvidó una nota.
- **Lo de antes sigue igual:** las pruebas de Fase 1 y 1b, las demás del sistema, eslint y el build.

## Costo y lecturas

- **Tokens:** iguales a la Fase 1b, 12.000 a 14.000 de entrada por consulta, unos US$ 0,0008 a 0,0010.
  - Las notas se suman al prompt; 50 notas llenas serían unos 3.500 tokens más, casi todos en caché.
- **Turso:** por consulta, las notas (hasta 50 filas). Por guardado, unas 35 filas, y hay unos dos por pregunta.
  - Medido a mano, no en producción.

## Límites

- Los recordatorios no suenan con la app cerrada: eso es la Fase 4.
- La memoria no se ordena ni se agrupa: es una lista. Con 50 llena, hay que borrar para anotar.
- La conversación guardada no tiene las fotos.

## Rollback

Revertir el commit. Las tablas quedan sin usar.
