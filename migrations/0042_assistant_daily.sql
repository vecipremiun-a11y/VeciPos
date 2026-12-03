-- Asistente IA, Fase 1: la revisión diaria del negocio.
--
-- EL PEDIDO. Kevin (2-dic-2026): que el asistente no solo conteste, sino que
-- revise el negocio y avise lo importante (lo que se acaba, lo que vence, las
-- cuentas, los que deben) al abrir la app.
--
-- CÓMO FUNCIONA. No hay cron: la revisión se calcula la primera vez que el dueño
-- o un administrador abre la app en el día, y queda guardada acá para el resto
-- de las aperturas y de los usuarios. Una empresa que no entra no gasta lecturas
-- de Turso ni plata en OpenAI.
--
--   findings   JSON con los avisos. Los calcula el sistema (asistenteDiario.js);
--              la IA no aporta ninguna cifra.
--   summary    El párrafo que redacta la IA con esos avisos. NULL = todavía no se
--              escribe; '' = se intentó y no sirvió (no se vuelve a pagar).
--
-- Se guardan 90 días: el borrado va en la misma escritura.
--
-- Al desplegar: el servidor funciona sin esta tabla (muestra los avisos, sin
-- párrafo y sin guardar nada) y la usa apenas existe.
--
-- Aditivo. Rollback: revertir el commit; la tabla queda sin usar.

CREATE TABLE IF NOT EXISTS assistant_daily (
    company_id TEXT NOT NULL,
    day TEXT NOT NULL,
    findings TEXT NOT NULL,
    summary TEXT,
    reviewed_at TEXT NOT NULL,
    PRIMARY KEY (company_id, day)
);
