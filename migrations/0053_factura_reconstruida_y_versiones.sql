-- Facturas Fase 3e (21-dic-2026): la factura columna por columna.
--
-- Kevin, con la factura 2390512 de Coca Cola: el modelo tiene que conocer TODAS
-- las columnas de la factura de un proveedor, aunque en la de ejemplo vinieran
-- vacías, y al cargar una factura hay que verla tal como está en el papel.
--
--   · supplier_order_invoices: la factura de cada pedido, reconstruida con las
--     columnas de ese proveedor (un JSON con encabezados, celdas y resumen).
--     Aparte de supplier_orders para que la lista de pedidos no la arrastre:
--     se lee por su llave, una fila, al abrir el pedido. `model_id`: con qué
--     modelo se leyó, para mostrar la última en «Modelos de factura».
--
--   · supplier_invoice_model_history: cómo era lo aprendido ANTES de cada
--     cambio (volver a enseñarlo, una columna nueva que trajo una factura, una
--     confirmación a mano). Nada de lo aprendido se pisa sin dejar copia.
--
-- Aditivo puro: el código de antes no las toca y el de ahora funciona sin ellas
-- (la factura no queda guardada y no hay historial). Se puede aplicar antes o
-- después del push. Rollback: revertir el commit; las tablas quedan sin usar.

CREATE TABLE IF NOT EXISTS supplier_order_invoices (
    order_id INTEGER PRIMARY KEY,
    company_id TEXT NOT NULL,
    model_id INTEGER,
    data TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_order_invoices_model ON supplier_order_invoices(company_id, model_id);

CREATE TABLE IF NOT EXISTS supplier_invoice_model_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id TEXT NOT NULL,
    model_id INTEGER NOT NULL,
    version INTEGER NOT NULL,
    change_text TEXT NOT NULL,
    learning TEXT,
    columns_text TEXT,
    created_by INTEGER,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_invoice_model_history ON supplier_invoice_model_history(company_id, model_id);
