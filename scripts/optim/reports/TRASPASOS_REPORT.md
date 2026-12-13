# Traspasos de mercadería — Fases 1 a 4 (12-dic-2026)

## Qué pidió Kevin

Un módulo en Inventario para armar una lista de productos «como una factura o
un pedido» y mandarla a otra sucursal, descontando del stock. Decisiones del
12-dic-2026:

1. Entre sucursales de la misma cuenta, y también a un destino externo (otra
   persona o negocio), con su documento.
2. Dos etapas: Enviado → Recibido.
3. Por ahora solo sucursales; una bodega aparte, más adelante.
4. Mismo RUT: es una sola empresa con varias sucursales.
5. Si el producto no existe en la sucursal que recibe, se crea solo.

## Medido antes de diseñar (producción, solo lectura)

- Ninguna cuenta tenía sucursales enlazadas hasta que Kevin creó «veci 2».
- Empresa principal: 4.379 productos; 4.697 lotes activos en 2.135 productos
  (4.521 con vencimiento); 430 con stock negativo; modo «ajuste de inventario»
  encendido; tienda MiniVeci activa; el SKU es código de barras en 4.219.
- El SII de POSVECI no emite guía de despacho (DTE 52).

## Qué se hizo

| Pieza | Archivo |
|---|---|
| Tablas y permisos | `migrations/0047_stock_transfers.sql` |
| Servidor | `api/_lib/transferActions.js` (`traspaso.*` en `api/data/actions.js`) |
| Pantalla | `src/pages/Traspasos.jsx`, ruta `/inventory/traspasos`, menú Inventario |
| Cuentas de la lista | `src/lib/traspaso.js` |
| Guía en PDF | `src/lib/guiaTraspaso.js` |
| Permisos y módulo | `src/constants/permissions.js`, `src/constants/modules.js`, `api/_lib/permissions.js`, `api/start-trial.js` |
| Historial del producto | `src/pages/ProductProfile.jsx` (3 motivos nuevos) |

Reglas que copian a la venta: se descuenta lo que sale (no un stock fijo),
lotes en orden de vencimiento, sin el modo ajuste no se manda más de lo que hay,
todo en una transacción, `updated_at` en productos y lotes. Clave del navegador
contra el doble envío (como las compras desde la 0031).

De paso: `controlBulk` (cuadre de VECI) ahora también marca `updated_at`.

## Pruebas

- `scripts/optim/test-traspasos.mjs`: servidor contra base local con todas las
  migraciones (permisos, otra cuenta, stock insuficiente, carrera con una venta,
  falla a mitad, doble envío, lotes, cajas, Kg, recibir con diferencias, crear
  productos y categorías, unidad distinta, anular). 300 productos: enviar
  ~150-600 ms y recibir creándolos todos ~350-1.050 ms, en base local.
- `scripts/optim/test-traspaso-lista.mjs`: cuentas de la lista y la guía en PDF.
- Capturas a 390 px con el servidor simulado: Nuevo, Confirmar y Recibir, sin
  desborde horizontal.

## No toca

Venta, checkout, caja, SII, impresión térmica, núcleo del sync offline. A la
tienda se le avisa con las funciones que ya existían (`_moverStockLocal`,
`sincronizarCompraConTienda`).

## Rollback

Revertir el commit. Las tablas de la 0047 quedan sin usar (o
`DROP TABLE stock_transfer_items; DROP TABLE stock_transfers;`). Los permisos
nuevos sin pantalla no hacen nada.

## Pendiente

- Aplicar la 0047 en las dos bases (con permiso de Kevin).
- VECI: leer traspasos y preparar uno (Fase 5).
- Guía de despacho electrónica del SII (DTE 52): toca el SII, solo si Kevin lo pide.
- Bodega como sucursal aparte (Kevin: «luego lo vemos»).
