-- Compra al proveedor: en qué bulto llega cada producto.
--
-- EL PEDIDO. Kevin (13-dic-2026): el pedido al proveedor sale en unidades, pero
-- al proveedor se le pide en cajas — la Coca Cola de 1 litro viene de a 10, la
-- Sprite de 1.5 en display de 6. El sistema tiene que saberlo.
--
-- LO QUE YA HABÍA. `products.units_per_box` (unidades por caja) existe desde el
-- principio; lo llenan el lector de facturas por foto y la primera unidad de
-- medida que se crea. Sigue siendo el número de la caja.
--
-- LO QUE SE AGREGA.
--   purchase_pack        Cómo se llama el bulto: 'Caja', 'Display', 'Pack',
--                        'Fardo', 'Bandeja', 'Bolsa', 'Saco'. NULL = Caja.
--                        Es para pedirle al proveedor en sus palabras.
--   purchase_min_packs   Pedido mínimo, en empaques. 0 = sin mínimo.
--
-- No es lo mismo que las unidades de medida de venta (product_presentations,
-- migración 0030): se puede comprar un display de 24 y vender packs de 6.
--
-- Al desplegar: el servidor funciona sin esta migración (guarda solo las
-- unidades y esconde el empaque y el mínimo) y la usa apenas existe.
--
-- Aditivo puro. Rollback: revertir el commit; las columnas quedan sin usar.

ALTER TABLE products ADD COLUMN purchase_pack TEXT;
ALTER TABLE products ADD COLUMN purchase_min_packs INTEGER NOT NULL DEFAULT 0;
