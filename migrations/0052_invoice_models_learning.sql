-- Facturas Fase 3a (18-dic-2026): lo que Luna aprendió de la factura de ejemplo.
--
-- Kevin: que Luna no solo lea facturas, sino que las comprenda —qué es cada
-- concepto, qué impuesto paga cada producto y con qué tasa, si se recupera o es
-- costo— y que eso quede guardado en el modelo del proveedor.
--
-- `learning` es un JSON con la sesión de aprendizaje ya revisada: la operación,
-- los conceptos, los impuestos con sus tasas y fuentes, la regla de cada
-- producto, el conocimiento separado (formato del proveedor, reglas
-- comerciales, reglas tributarias generales, lo propio de la empresa), las
-- preguntas y respuestas, y el resultado de las dos validaciones. NULL en los
-- modelos de antes: siguen funcionando igual.
--
-- Solo agrega una columna que puede ser NULL: el código de antes no la lee y
-- el de ahora funciona sin ella. Se puede aplicar antes o después del push.

ALTER TABLE supplier_invoice_models ADD COLUMN learning TEXT;
