-- Facturas por proveedor, Fase 1: el RUT del proveedor y una memoria por proveedor.
--
-- EL PEDIDO. Kevin (15-dic-2026): que el lector de facturas aprenda cada
-- proveedor y no confunda una factura con otra.
--
-- 1) suppliers.rut
--    Toda factura chilena trae impreso el RUT de quien la emite, y no se repite.
--    Hasta ahora la factura se reconocía por la primera palabra del nombre
--    impreso: «TRESMONTES LUCCHETTI SERVICIOS S.A.» no calzó con «Lucchetti» y
--    el pedido quedó suelto. Un proveedor puede facturar con más de un RUT (dos
--    razones sociales), así que se guardan separados por coma, sin puntos:
--    '96705990-0,76123456-0'. El servidor no deja que un RUT quede en dos
--    proveedores de la misma empresa.
--
-- 2) La memoria de códigos (product_supplier_aliases, migración 0023), por proveedor.
--    La 0023 la dejó única por empresa a propósito, porque en ese momento el
--    proveedor de la factura casi nunca se reconocía. El costo era el que ya
--    anotaba: si dos proveedores usan el mismo código para productos distintos,
--    gana la última corrección y la otra factura se empareja mal. Con el RUT el
--    proveedor ya se sabe, así que el código pasa a ser único dentro de cada
--    proveedor. Las equivalencias viejas sin proveedor (supplier_id NULL) quedan
--    en su propio grupo y siguen sirviendo para cualquier factura. Cada una pasa
--    a su proveedor la primera vez que se usa en una factura reconocida por RUT.
--
-- Los datos que hay cumplen la regla nueva (era más estricta la de antes), así
-- que crear los índices nuevos no puede fallar.
--
-- Al desplegar: el servidor funciona sin esta migración (sin RUT, y con la
-- memoria única por empresa como antes) y usa lo nuevo apenas existe. Conviene
-- aplicarla justo DESPUÉS del push: el código viejo dependía de los índices que
-- se borran acá (productAliasLearn y productAliasAdd usaban ON CONFLICT sobre
-- ellos), el nuevo no.
--
-- Rollback: revertir el commit y volver a los índices de la 0023 con
--   DROP INDEX idx_alias_code_prov;  DROP INDEX idx_alias_text_prov;
--   CREATE UNIQUE INDEX idx_alias_code ON product_supplier_aliases(company_id, alias_code) WHERE alias_code IS NOT NULL;
--   CREATE UNIQUE INDEX idx_alias_text ON product_supplier_aliases(company_id, alias_text) WHERE alias_text IS NOT NULL;
-- Si para entonces un mismo código quedó en dos proveedores, esos CREATE fallan:
-- antes hay que borrar uno de los dos. La columna rut queda sin usar.

ALTER TABLE suppliers ADD COLUMN rut TEXT;

DROP INDEX IF EXISTS idx_alias_code;
DROP INDEX IF EXISTS idx_alias_text;

CREATE UNIQUE INDEX IF NOT EXISTS idx_alias_code_prov
    ON product_supplier_aliases(company_id, COALESCE(supplier_id, 0), alias_code)
    WHERE alias_code IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_alias_text_prov
    ON product_supplier_aliases(company_id, COALESCE(supplier_id, 0), alias_text)
    WHERE alias_text IS NOT NULL;
