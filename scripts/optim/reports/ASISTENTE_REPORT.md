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
