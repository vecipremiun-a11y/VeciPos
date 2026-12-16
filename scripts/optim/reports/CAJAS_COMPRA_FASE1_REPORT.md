# Cajas de compra — Fase 1

Kevin, 13-dic-2026: VECI le armó un pedido de Coca Cola en unidades, pero al
proveedor se le pide en cajas (Coca Cola 1Lt viene de a 10, Sprite 1.5Lt en
display de 6). El sistema tiene que saber en qué bulto llega cada producto.

Plan en tres fases:

1. Ficha «Compra al proveedor» + pantalla «Cajas de compra» (esta).
2. Pedidos y VECI en cajas, y el documento para el proveedor.
3. Aprender de cada compra nueva y monto mínimo por proveedor.

## Qué se hizo

- **Migración 0048**: `products.purchase_pack` (Caja, Display, Pack, Fardo,
  Bandeja, Bolsa, Saco; NULL = Caja) y `products.purchase_min_packs` (pedido
  mínimo en empaques). Las unidades siguen en `units_per_box`, que ya existía.
- **Ficha del producto**: bloque «Compra al proveedor» con empaque, unidades y
  mínimo, debajo de «Códigos del proveedor». Si las compras sugieren otra caja,
  lo muestra con las últimas cantidades y un botón «Usar N».
- **Órdenes de Compra → Cajas de compra** (`/orders/cajas`, permiso
  `products.edit`): se elige un proveedor y se ve cada producto con la caja
  guardada o la sugerida, y sus últimas compras como prueba. Pestañas «Por
  revisar / Guardadas / Todos». Se corrige lo que no calce y se guarda todo con
  un botón. Nada se guarda solo.
- La deducción (`src/lib/cajasCompra.js`) mira las últimas 20 compras de
  `purchase_items`: la caja más grande que cubre al menos el 85% de las compras
  y casi tanto como la que mejor calza (tolera un error de tipeo, no ignora una
  compra de dos cajas).

## Medido contra la base real (solo lectura, 14-dic-2026)

| Proveedor | Productos | Con caja sugerida | Tiempo |
|---|---|---|---|
| Coca Cola | 161 | 104 | 1,2 s* |
| CCU | 168 | 82 | 0,55 s |
| Big Nort | 164 | 58 | 0,56 s |
| Carozzi | 186 | 97 | 0,56 s |

\* Primera consulta, en frío. Las cuatro mediciones son sin la migración
(prueba el camino de respaldo, que hace una consulta de más).

Coca Cola: 1Lt → 10, 2Lt → 8, 2.5Lt → 6, Lata 350 → 24, Sprite 1.5Lt → 6.
Coinciden con lo que dijo Kevin.

Leer `purchases.items` habría tardado 5,5 s solo para Coca Cola y 60 s para
toda la empresa: los renglones llevan la foto adentro. `purchase_items` responde
en ~200 ms.

## Pruebas

`node scripts/optim/test-cajas-compra.mjs`: 46 casos, todos OK.

- La deducción, con compras reales copiadas a mano.
- Sugerencias por proveedor, guardado y permisos (una cajera no puede).
- No toca stock, precio ni nombre.
- La ficha al crear y al editar, sin pisar el stock.
- Todo sin la migración 0048.

Siguen pasando `test-impuestos-producto` y `test-produccion-recetas`, que usan
`productCreate` y `productUpdate`.

## Al desplegar

El código funciona sin la migración: guarda solo las unidades y esconde el
empaque y el mínimo. Por eso da igual el orden. Salió en v4.0 junto con la 0049,
que sí tiene que ir después del push, y las dos se aplicaron juntas justo
después.

## Rollback

Revertir el commit. Las dos columnas quedan sin usar. `units_per_box` ya
existía, y lo que se haya guardado ahí lo siguen usando el lector de facturas y
las compras.
