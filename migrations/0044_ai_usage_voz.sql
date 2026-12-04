-- VECI por voz (OpenAI Realtime): medir lo que cuesta un minuto de conversación.
--
-- EL PEDIDO. Kevin (3-dic-2026): VECI conversa por texto y por voz con Realtime, y
-- el cobro de la voz se decide con lo que se mida. Para eso hacen falta dos datos
-- que ai_usage no tenía:
--
--   seconds   Segundos de voz de esa fila (kind = 'voz'). Con esto sale el costo
--             por minuto (SUM(cost_usd) / SUM(seconds) * 60) y el tope del mes
--             (VOZ_MINUTOS_MES en api/_lib/aiGuards.js).
--   detail    JSON con el modelo y los tokens de audio y de imagen. Los totales
--             siguen en input_tokens / cached_tokens / output_tokens, como siempre.
--
-- Al desplegar: el servidor guarda el consumo igual sin estas columnas (sin los dos
-- datos nuevos) y las usa apenas existen.
--
-- Aditivo. Rollback: revertir el commit; las columnas quedan sin usar.

ALTER TABLE ai_usage ADD COLUMN seconds REAL;
ALTER TABLE ai_usage ADD COLUMN detail TEXT;
