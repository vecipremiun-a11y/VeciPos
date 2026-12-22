# Facturas Fase 3e — La estructura completa de cada factura

21-dic-2026. Pedido por Kevin con la factura 2390512 de Coca Cola.

## El problema, medido

| | Antes (v4.6, pedido #98) | Factura |
|---|---|---|
| Total | $70.224 | $71.774 |
| Coca Cola Zero lata 350 | $715,67 | $780,67 con el impuesto |

La factura de ejemplo traía la columna «Adicional» **vacía**. El modelo guardó
solo el IVA como impuesto y anotó «esta factura no cobra impuesto adicional». La
2390512 trajo $1.560 en esa columna. El lector lo copió bien; el costo lo dejó
afuera porque el modelo no sabía qué era.

## Qué cambia

1. **Se aprende la estructura, no solo los valores.** Luna dice de cada columna
   y de cada recuadro del resumen, también de los vacíos: qué dato trae, qué
   función cumple, si va en el costo y con qué fuente. Lo guarda `learning.columnas`
   y `learning.pie`.
2. **Los modelos que ya existen funcionan sin volver a enseñarlos.** La función de
   cada columna se deduce de su encabezado (`src/lib/columnasFactura.js`).
3. **La factura se reconstruye tal cual**: columnas de ese proveedor, cada número
   en la suya, y el resumen. Se ve al cargarla, en el detalle del pedido y en el
   modelo. Queda guardada con el pedido (tabla `supplier_order_invoices`).
4. **Un impuesto impreso en el renglón va a su producto** aunque el modelo no lo
   conociera. Se comprueba contra el resumen: suma de la columna = impuesto; base
   («AFECTO ADICIONAL») = neto de los que lo pagan; base × tasa = impuesto.
5. **Una columna nueva no se pierde.** Se conserva en su lugar. Si no se explica
   con su nombre y los totales, Luna la estudia (solo texto, ~7 s). Si no puede
   afirmar que sea costo, se pregunta una vez; mientras tanto va aparte y se paga.
6. **Cada concepto por separado** en el pedido y en la compra: neto, flete, IVA,
   impuesto adicional, otros cargos y costo (`src/lib/pedidoFactura.js`). El IVA ya
   no se cobra sobre el impuesto adicional. El total es el de la factura.
7. **Historial.** Antes de cada cambio queda copia entera de lo aprendido (tabla
   `supplier_invoice_model_history`). Volver a enseñar un modelo no borra las
   columnas opcionales que la factura nueva no trae.
8. **Pantalla «Estructura de la factura»** en Modelos, con el estado de cada
   columna (detectada, interpretada, investigada, verificada, por confirmar). En
   impuestos y cargos se puede confirmar si son costo.

## Pruebas en vivo (OpenAI real, catálogo real, sin escribir en la base)

| Prueba | Resultado | Tiempo |
|---|---|---|
| A · enseñar la de ejemplo (Adicional vacía) | 9 columnas; Adicional guardada como impuesto, vacía, investigada; validado | 208 s |
| B · 2390512 con el modelo de hoy | 7 de 7, $780,67, total $71.774 (2 corridas) | 81 y 96 s |
| B · 2390512 con el modelo enseñado en A | igual | 101 s |
| C · la de ejemplo, cargada | 8 de 8, $51.782, sin dudas, columna vacía visible | 85 s |
| D · abarrotes inventada, 4 columnas | modelo propio de 4, validado; se arma con 4 | 80 y 29 s |
| E · inventada, con «Cargo Logístico» | en su lugar, Luna la reconoce como costo, total $43.903 | 53 s |
| Zona Franca (regresión) | sus 7 columnas, costos iguales a la Fase 3d | 114 s |

La carga de la 2390512 tardaba 63 s: ahora son unos 20 a 30 s más, por copiar
todas las celdas.

## Pruebas automáticas

`test-facturas-fase3e.mjs`: 92, en 9 s. Las demás suites de facturas y compras
siguen pasando. Las que arman una base se aceleraron (`PRAGMA synchronous=OFF` en
bases descartables): las diez juntas bajan de más de 100 s a unos 25 s.

## Qué no se probó

- Las pantallas se vieron en navegador (escritorio y ancho de celular) con datos
  de prueba; no en un teléfono de verdad ni con una carga en producción.
- D y E son facturas inventadas para la prueba.

## Decisiones

- El impuesto adicional entra al costo y se marca «por confirmar» (igual que en
  la 3c/3d) hasta que Kevin diga si la empresa lo recupera. Se confirma en Modelos
  → Estructura de la factura.
- El pedido habla de Next.js y TypeScript: POSVECI es React con Vite y
  JavaScript, y se mantuvo así.
- La lectura de las APK viejas (sin segundo plano) no cambia.

## Desplegar y volver atrás

- Migración **0053** (dos tablas nuevas, nada se modifica). El código funciona sin
  ella: no guarda la factura ni el historial. Se puede aplicar antes o después.
- Rollback: revertir el commit. Los modelos guardados siguen sirviendo con el
  código de antes; las dos tablas quedan sin usar.
