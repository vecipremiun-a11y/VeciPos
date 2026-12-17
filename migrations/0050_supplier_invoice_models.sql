-- Facturas por proveedor, Fase 2: los modelos de factura de cada proveedor.
--
-- EL PEDIDO. Kevin (15-dic-2026): que el lector de facturas aprenda cómo viene
-- la factura de cada proveedor y no la confunda con otra. Coca Cola factura de
-- dos formas: con IVA, y de zona franca, sin impuesto y solo en papel. Las dos
-- se cargan por foto y tienen que leerse con el menor error posible.
--
-- QUÉ ES UN MODELO. Lo que la persona confirmó de UNA factura real de ese
-- proveedor: cómo se reconoce ese tipo, qué trae cada columna, en qué viene la
-- cantidad, si lleva IVA, qué renglones no son productos y unos renglones de
-- ejemplo bien leídos. Al leer una factura nueva, la IA recibe los modelos y
-- elige el que calza. Dos reglas las aplica el servidor solo, sin depender de
-- que la IA las cumpla:
--   tax_mode      'renglon' (lo que diga cada renglón) | 'exenta' (todo IVA 0)
--   quantity_unit 'renglon' (como siempre) | 'cajas' (se pasa a unidades con la
--                 caja guardada del producto) | 'unidades' (nunca se reparte)
--
--   columns_text  las columnas, una por línea («CANT: cajas»)
--   skip_text     renglones que no son productos (envases, fletes)
--   example       JSON: hasta 6 renglones de ejemplo, bien leídos
--   sample_image  miniatura de la factura de ejemplo (data URL chico), para
--                 reconocerla en la lista. No se manda a la IA.
--
-- El nombre no se repite dentro de un proveedor: lo controla el servidor.
-- Si se borra el proveedor, sus modelos dejan de usarse (la lectura los cruza
-- con suppliers).
--
-- Al desplegar: el orden no importa. El servidor funciona sin esta tabla (no
-- hay modelos y la factura se lee como antes) y la usa apenas existe.
--
-- Aditivo puro. Rollback: revertir el commit. La tabla queda sin usar, o se
-- borra con DROP TABLE supplier_invoice_models.

CREATE TABLE IF NOT EXISTS supplier_invoice_models (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id TEXT NOT NULL,
    supplier_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    how_to_recognize TEXT,
    quantity_unit TEXT NOT NULL DEFAULT 'renglon',
    tax_mode TEXT NOT NULL DEFAULT 'renglon',
    prices_include_tax INTEGER NOT NULL DEFAULT 0,
    columns_text TEXT,
    skip_text TEXT,
    notes TEXT,
    example TEXT,
    sample_image TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    created_by INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_invoice_models_supplier ON supplier_invoice_models(company_id, supplier_id);
