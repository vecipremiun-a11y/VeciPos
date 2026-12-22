import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { X, Camera, AlertTriangle, CheckCircle2, Loader2, FileWarning, BadgeCheck, FileText, ChevronDown, Sparkles } from 'lucide-react';
import { useStore } from '../store/useStore';
import { achicarImagen } from '../lib/dictado';
import { leerFacturaConIA, reloj, queHace } from '../lib/lecturaFactura';
import { formatCurrency } from '../utils/formatCurrency';
import CuadreFactura from './CuadreFactura';
import CostoAprendido, { ImpuestosDelItem } from './CostoAprendido';
import FacturaReconstruida, { VistasDelPedido } from './FacturaReconstruida';
import { toast } from '../lib/toast';
import { dataApiCall } from '../lib/dataApi';
import { formatRut } from '../utils/rutValidation';

// Foto de factura → pedido creado, sin conversación de por medio.
//
// El asistente ya sabía hacer esto, pero había que entrar a otra pantalla,
// escribir la instrucción y esperar la respuesta. Acá es un botón: se saca la
// foto y el pedido queda hecho.
//
// Lo importante de esta pantalla NO es lo que cargó — eso se ve en el pedido —
// sino lo que NO cargó. Un renglón que quedó afuera y nadie vio se descubre
// semanas después, cuando el stock no cuadra. Por eso los que quedaron afuera
// van primero, con el motivo, y la diferencia contra el total impreso en la
// factura se muestra en plata.
//
// Fase 3b: con un modelo aprendido con Luna, el costo de cada producto lleva su
// impuesto con su tasa, y lo que no cierra con el pie se muestra como duda
// (CostoAprendido) antes de pasar el pedido a compra.
//
// Fase 3d: la pantalla se centra en los productos. Arriba, cuántos se
// encontraron; el cuadre, en una línea si da; lo que identificó Luna, con su
// motivo; y lo que queda por elegir, con la sugerencia de Luna primero. Al
// engancharlo a mano entra por unidad con la caja aprendida, como los demás.
//
// Fase 3e: lo cargado se ve como en el papel —las columnas de ese proveedor, cada
// número en la suya— con el producto y el costo al lado. Un valor en una columna
// que hasta hoy venía vacía se destaca, y si un cargo nuevo no se sabe si es
// costo, se pregunta una vez.

const CargarFacturaModal = ({ archivo, onClose, onCreado }) => {
    const { activeCompanyId, currentCurrency, addItemsToSupplierOrder, setItemPackSupplierOrder } = useStore();

    const [estado, setEstado] = useState('leyendo');   // leyendo | error | listo
    const [error, setError] = useState(null);
    const [resultado, setResultado] = useState(null);
    const [vistaPrevia, setVistaPrevia] = useState(null);
    const [enlazando, setEnlazando] = useState(null);  // "posición:idProducto" en curso
    const [aplicandoCaja, setAplicandoCaja] = useState(null);  // id de producto en curso
    const [segundos, setSegundos] = useState(0);         // lo que lleva pensando la IA
    const [etapa, setEtapa] = useState(null);            // 'revision': la segunda mirada
    const [vista, setVista] = useState('factura');       // factura | productos
    const [contestando, setContestando] = useState(null); // la columna que se está confirmando

    // Evita que una respuesta que llega tarde escriba sobre una pantalla ya
    // cerrada: leer una factura tarda, y el usuario puede cerrar mientras tanto.
    //
    // Se vuelve a marcar como viva al entrar, no solo al crearse: en desarrollo
    // React monta, desmonta y vuelve a montar. Sin esta línea la ventana quedaba
    // marcada como muerta desde el primer desmonte y descartaba en silencio la
    // respuesta que sí venía en camino — el spinner giraba para siempre.
    const vivo = useRef(true);
    useEffect(() => {
        vivo.current = true;
        return () => { vivo.current = false; };
    }, []);

    // El aviso al padre va por referencia y no por dependencia del efecto: si
    // entrara como dependencia, cada render del padre volvería a dispararlo y se
    // crearía el pedido de nuevo.
    const avisar = useRef(onCreado);
    avisar.current = onCreado;

    // Este efecto crea un pedido de verdad, así que tiene que correr UNA vez y
    // nada más. En desarrollo React monta los componentes dos veces a propósito,
    // y sin este candado eso serían dos pedidos por cada foto.
    const yaMandado = useRef(false);

    // Ojo con el candado de arriba: la lectura NO se cancela al desmontar. Si se
    // cancelara, el desmonte de desarrollo mataría el único envío permitido y no
    // habría un segundo. Quien decide si el resultado se muestra es `vivo`.
    useEffect(() => {
        if (yaMandado.current) return;
        yaMandado.current = true;

        (async () => {
            try {
                // Fase 2b: la foto va más grande (2048 px) para que se lean bien
                // los números chicos de cada columna.
                const foto = await achicarImagen(archivo, 2048, 0.85);
                if (!vivo.current) return;
                setVistaPrevia(foto.dataUrl);

                // La IA piensa sin apuro, en segundo plano: esto pregunta cada
                // pocos segundos hasta que termina (ver lecturaFactura.js). Este
                // camino no toca el detector de conexión, así que tardar no manda
                // la app a offline.
                const data = await leerFacturaConIA(
                    { companyId: activeCompanyId, imagen: foto.dataUrl },
                    { onEspera: (s, e) => { if (vivo.current) { setSegundos(s); setEtapa(e || null); } }, sigue: () => vivo.current },
                );
                if (!vivo.current) return;

                if (!data) { setError('El servidor respondió algo que no se entiende.'); setEstado('error'); return; }
                if (!data.success) {
                    setError(data.message || data.error || 'No se pudo leer la factura.');
                    setResultado(data.sinEmparejar?.length ? data : null);
                    setEstado('error');
                    return;
                }
                setResultado(data);
                setEstado('listo');
                avisar.current?.(data);
            } catch (e) {
                if (!vivo.current) return;
                const porTiempo = e?.name === 'TimeoutError' || e?.name === 'AbortError';
                setError(porTiempo
                    ? 'No hubo respuesta del servidor. Revisa la conexión y vuelve a intentarlo.'
                    : 'No se pudo enviar la foto: ' + e.message);
                setEstado('error');
            }
        })();
    }, [archivo, activeCompanyId]);

    const plata = (n) => formatCurrency(n, currentCurrency);
    const sinEmparejar = resultado?.sinEmparejar || [];

    // Enganchar a mano un renglón que quedó ambiguo.
    //
    // El emparejador se niega a elegir cuando dos productos puntúan igual, y hace
    // bien: la diferencia está justo en la palabra que importa —el sabor, el
    // gramaje— y adivinar mal desajusta el stock en silencio. Pero la persona que
    // tiene la factura en la mano sí sabe cuál era, y hasta ahora tenía que
    // cerrar, entrar al pedido y buscar el producto de nuevo. Con un toque queda.
    //
    // La cantidad y el costo salen de la factura, no se vuelven a pedir: ya se
    // leyeron bien, lo único que faltaba era saber a qué producto iban.
    // "Sí, era una caja de 12": reparte el renglón del pedido. La plata no cambia.
    const aplicarCaja = async (sugerencia) => {
        if (!resultado?.pedidoId || aplicandoCaja) return;
        setAplicandoCaja(sugerencia.productId);
        const r = await setItemPackSupplierOrder(resultado.pedidoId, sugerencia.productId, sugerencia.unidades);
        if (!vivo.current) return;
        setAplicandoCaja(null);
        if (!r?.success) { toast(r?.error || 'No se pudo aplicar', 'error'); return; }
        toast(`${sugerencia.producto}: ${sugerencia.cantidadPropuesta} × ${formatCurrency(sugerencia.costoPropuesto, currentCurrency)}`, 'success');
        setResultado(prev => ({
            ...prev,
            // Sale de las sugerencias y pasa a la lista de lo ya convertido.
            sugerencias: (prev.sugerencias || []).filter(s => s.productId !== sugerencia.productId),
            porCaja: [...(prev.porCaja || []), {
                descripcion: sugerencia.descripcion, producto: sugerencia.producto,
                unidades: sugerencia.unidades, cantidad: sugerencia.cantidadPropuesta, costo: sugerencia.costoPropuesto,
            }],
            items: (prev.items || []).map(i => i.producto === sugerencia.producto
                ? { ...i, cantidad: sugerencia.cantidadPropuesta, costo: sugerencia.costoPropuesto }
                : i),
        }));
    };

    // «Esta factura es de…»: el RUT quedó guardado en el proveedor y el pedido
    // vinculado a él. Lo que se corrija desde acá se aprende para ese proveedor.
    const proveedorGuardado = (supplier) => {
        useStore.setState((st) => ({
            suppliers: (st.suppliers || []).map((x) => (Number(x.id) === Number(supplier.id) ? { ...x, rut: supplier.rut } : x)),
        }));
        setResultado((prev) => prev && ({
            ...prev,
            proveedor: supplier.name,
            supplierId: supplier.id,
            proveedorFactura: { ...prev.proveedorFactura, por: 'rut', preguntar: false },
        }));
        avisar.current?.({ pedidoId: resultado?.pedidoId });
    };

    const enlazar = async (posicion, candidato) => {
        const linea = sinEmparejar[posicion];
        if (!resultado?.pedidoId || !linea || enlazando) return;
        setEnlazando(`${posicion}:${candidato.id}`);

        const tasa = linea.iva != null ? Number(linea.iva) : (Number(candidato.taxRate) || 0);
        // Fase 3d: cómo entra ESE producto (cajas a unidades, sueltas, impuestos)
        // lo dice el servidor, con la misma regla de los que se emparejaron solos.
        const { cantidad, costo, impuestoEnCosto = 0, total: totalExacto, impuestosEnCosto, aparte } = candidato.entra || linea;
        // El IVA no se cobra sobre los otros impuestos que van en el costo.
        const impuestoUnidad = cantidad > 0 ? impuestoEnCosto / cantidad : 0;
        const costWithTax = Math.round((costo - impuestoUnidad) * (1 + tasa / 100) + impuestoUnidad);
        const r = await addItemsToSupplierOrder(resultado.pedidoId, [{
            id: candidato.id,
            name: candidato.name,
            sku: candidato.sku,
            cost: costo,
            costWithTax,
            quantity: cantidad,
            taxRate: tasa,
            // Para que vuelva a su lugar en el pedido (el orden de la factura).
            renglon: linea.renglon,
            desdeFactura: linea.descripcion,
            codigoProveedor: linea.codigo || null,
            ...(linea.dudaCosto ? { dudaCosto: linea.dudaCosto } : {}),
            // Fase 3e: el total exacto del renglón y cada concepto por separado.
            ...(totalExacto ? { total: totalExacto } : {}),
            ...(impuestosEnCosto ? { impuestosEnCosto } : {}),
            ...(aparte ? { aparte } : {}),
        }]);

        if (!vivo.current) return;
        setEnlazando(null);
        if (!r?.success) {
            toast(r?.error || 'No se pudo enganchar el producto', 'error');
            return;
        }

        // Se guarda la corrección. Esta respuesta —que "DINAMITA FH 100" es el
        // Doritos Flamin Hot— no se puede deducir de ningún lado: la sabe la
        // persona que tiene la factura en la mano. Si no se guarda, la próxima
        // factura del mismo proveedor vuelve a preguntar lo mismo.
        //
        // No se corta el flujo si falla: el producto YA quedó en el pedido, que
        // es lo que la persona pidió. Perder la memoria es molesto; perder el
        // enganche sería un error.
        const memoria = await dataApiCall('productAliasLearn', {
            companyId: activeCompanyId,
            productId: candidato.id,
            codigo: linea.codigo || null,
            texto: linea.descripcion,
            supplierId: resultado.supplierId || null,
        });

        setResultado(prev => {
            if (!prev) return prev;
            const netoNuevo = (prev.totalNeto || 0) + costo * cantidad;
            // Los impuestos que van en el costo (Fase 3b) no son parte del neto impreso.
            const impuestos = (prev.impuestosEnCosto || 0) + impuestoEnCosto;
            return {
                ...prev,
                impuestosEnCosto: impuestos,
                emparejados: (prev.emparejados || 0) + 1,
                // En su lugar según el renglón de la factura, igual que en el pedido.
                items: [...(prev.items || []), {
                    renglon: linea.renglon,
                    producto: candidato.name,
                    desdeFactura: linea.descripcion,
                    cantidad,
                    costo,
                    ...(impuestosEnCosto ? { impuestos: impuestosEnCosto } : {}),
                    ...(linea.dudaCosto ? { dudaCosto: linea.dudaCosto } : {}),
                }].sort((a, b) => (Number(a.renglon) || Infinity) - (Number(b.renglon) || Infinity)),
                // El total lo manda el servidor, que es quien recalculó el pedido.
                total: Number(r.total_amount) || prev.total,
                totalNeto: netoNuevo,
                sinEmparejar: prev.sinEmparejar.filter((_, i) => i !== posicion),
                factura: prev.factura && {
                    ...prev.factura,
                    diferencia: prev.factura.totalImpreso > 0
                        ? Math.round(prev.factura.totalImpreso - (netoNuevo - impuestos))
                        : null,
                },
            };
        });
        toast(
            memoria?.success
                ? `${candidato.name} agregado. La próxima factura lo va a reconocer solo.`
                : `${candidato.name} agregado al pedido`,
            'success'
        );
        avisar.current?.({ pedidoId: resultado.pedidoId });
    };

    // «¿El cargo logístico es parte del costo?»: se contesta una vez. Queda en el
    // modelo para las próximas facturas y se aplica a los productos de este pedido.
    const contestar = async (p, esCosto) => {
        if (contestando) return;
        setContestando(p.columna);
        const r = await dataApiCall('supplierOrderCargo', { companyId: activeCompanyId, id: resultado.pedidoId, columna: p.columna, esCosto });
        const m = r?.success && p.modeloId
            ? await dataApiCall('facturaModelo.columna', { companyId: activeCompanyId, id: p.modeloId, encabezado: p.columna, enCosto: esCosto ? 'si' : 'no' })
            : null;
        if (!vivo.current) return;
        setContestando(null);
        if (!r?.success) { toast(r?.error || 'No se pudo guardar la respuesta', 'error'); return; }
        const porRenglon = new Map((r.items || []).map((i) => [Number(i.renglon), i]));
        setResultado((prev) => prev && ({
            ...prev,
            preguntas: (prev.preguntas || []).filter((x) => x.columna !== p.columna),
            items: (prev.items || []).map((i) => {
                const n = porRenglon.get(Number(i.renglon));
                if (!n) return i;
                const { dudaCosto: _d, ...resto } = i;
                return { ...resto, costo: n.cost, ...(n.dudaCosto ? { dudaCosto: n.dudaCosto } : {}) };
            }),
            costoAprendido: prev.costoAprendido && {
                ...prev.costoAprendido,
                dudas: (prev.costoAprendido.dudas || []).filter((d) => !d.texto.includes(`«${p.nombre}»`)),
            },
        }));
        toast(m && !m.success
            ? `Listo en este pedido, pero no quedó en el modelo: ${m.error || 'inténtalo desde Proveedores → Modelos'}`
            : `«${p.nombre}» ${esCosto ? 'se sumó al costo' : 'queda fuera del costo'}${p.modeloId ? '. Las próximas facturas ya lo saben.' : '.'}`, m && !m.success ? 'info' : 'success');
        avisar.current?.({ pedidoId: resultado.pedidoId });
    };

    const conFactura = Boolean(resultado?.facturaImpresa?.columnas?.length);
    const verFactura = conFactura && vista === 'factura';

    return createPortal(
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
            <div className={`glass rounded-2xl w-full ${estado === 'listo' && conFactura ? 'max-w-5xl' : 'max-w-2xl'} max-h-[90vh] flex flex-col overflow-hidden border border-[var(--glass-border)] animate-in zoom-in-50 duration-200`}>

                <div className="p-4 border-b border-[var(--glass-border)] bg-[var(--glass-bg)] flex justify-between items-center">
                    <div className="flex items-center gap-2">
                        <Camera size={20} className="text-[var(--color-primary)]" />
                        <h2 className="text-xl font-bold text-[var(--color-text)]">Cargar factura</h2>
                    </div>
                    <button onClick={onClose} className="p-2 hover:bg-[var(--glass-bg)] rounded-lg transition-colors">
                        <X size={20} className="text-[var(--color-text-muted)]" />
                    </button>
                </div>

                <div className="flex-1 overflow-y-auto p-6 space-y-5">

                    {estado === 'leyendo' && (
                        <div className="flex flex-col items-center gap-4 py-8 text-center">
                            {vistaPrevia && (
                                <img src={vistaPrevia} alt="Factura" className="max-h-40 rounded-lg border border-[var(--glass-border)] opacity-60" />
                            )}
                            <Loader2 size={32} className="animate-spin text-[var(--color-primary)]" />
                            <div>
                                <p className="font-bold text-[var(--color-text)]">
                                    Leyendo la factura… {segundos > 0 && <span className="tabular-nums">{reloj(segundos)}</span>}
                                </p>
                                <p className="text-sm text-[var(--color-text)]">{queHace(segundos, 'leer', etapa)}</p>
                                <p className="text-sm text-[var(--color-text-muted)]">
                                    Con el modelo del proveedor copia cada número, saca el costo con lo aprendido y busca los productos en tu catálogo. Puede tardar de uno a cuatro minutos: no cierres esta ventana.
                                </p>
                            </div>
                        </div>
                    )}

                    {estado === 'error' && (
                        <div className="space-y-4">
                            <div className="flex gap-3 p-4 rounded-xl bg-red-500/10 border border-red-500/30">
                                <AlertTriangle size={20} className="text-red-400 shrink-0 mt-0.5" />
                                <div>
                                    <p className="font-bold text-red-400">No se creó ningún pedido</p>
                                    <p className="text-sm text-[var(--color-text)]">{error}</p>
                                </div>
                            </div>
                            {/* Sin pedido creado no hay dónde enganchar: van como texto. */}
                            {sinEmparejar.length > 0 && (
                                <Afuera renglones={sinEmparejar} plata={plata} />
                            )}
                            <CuadreFactura cuadre={resultado?.cuadre} plata={plata} />
                            <CostoAprendido info={resultado?.costoAprendido} plata={plata} />
                        </div>
                    )}

                    {estado === 'listo' && resultado && (
                        <div className="space-y-5">
                            <div className="flex gap-3 p-4 rounded-xl bg-green-500/10 border border-green-500/30">
                                <CheckCircle2 size={20} className="text-green-400 shrink-0 mt-0.5" />
                                <div>
                                    <p className="font-bold text-green-400">Pedido #{resultado.pedidoId} creado</p>
                                    <p className="text-sm text-[var(--color-text)]">
                                        {resultado.proveedor}
                                        {resultado.factura?.numero ? ` · Factura N° ${resultado.factura.numero}` : ''}
                                    </p>
                                    <p className="text-sm font-medium text-[var(--color-text)] mt-1">
                                        {sinEmparejar.length
                                            ? `${resultado.emparejados} de ${resultado.factura?.renglones} productos encontrados · ${sinEmparejar.length} por elegir`
                                            : `${resultado.emparejados} de ${resultado.factura?.renglones} productos encontrados`}
                                    </p>
                                </div>
                            </div>

                            <ProveedorDeLaFactura
                                info={resultado.proveedorFactura}
                                pedidoId={resultado.pedidoId}
                                onGuardado={proveedorGuardado}
                            />

                            <ModeloDeLaFactura resultado={resultado} onClose={onClose} />

                            <CuadreBreve cuadre={resultado.cuadre} plata={plata} />

                            {(resultado.preguntas || []).map((p) => (
                                <div key={p.columna} className="rounded-xl bg-amber-500/10 border border-amber-500/30 p-4 space-y-2 text-sm">
                                    <p className="font-bold text-amber-400">¿«{p.nombre}» es parte del costo de los productos?</p>
                                    <p className="text-[var(--color-text)] break-words">
                                        Esta factura trae una columna nueva, «{p.columna}», con {plata(p.monto)} en total.{p.explicacion ? ` ${p.explicacion}` : ''}
                                    </p>
                                    <div className="flex flex-wrap gap-2">
                                        <button type="button" onClick={() => contestar(p, true)} disabled={Boolean(contestando)} className="min-h-11 px-4 rounded-lg bg-[var(--color-primary)] text-black font-bold text-sm disabled:opacity-40 flex items-center gap-2">
                                            {contestando === p.columna && <Loader2 size={14} className="animate-spin" />} Sí, sumarlo al costo
                                        </button>
                                        <button type="button" onClick={() => contestar(p, false)} disabled={Boolean(contestando)} className="min-h-11 px-4 rounded-lg border border-[var(--glass-border)] text-[var(--color-text)] font-bold text-sm disabled:opacity-40">
                                            No es costo
                                        </button>
                                    </div>
                                </div>
                            ))}

                            {resultado.novedades?.length > 0 && (
                                <div className="flex gap-3 p-3 rounded-xl bg-violet-500/10 border border-violet-500/30 text-sm">
                                    <Sparkles size={16} className="text-violet-300 shrink-0 mt-0.5" />
                                    <div className="min-w-0">
                                        <p className="font-bold text-violet-300">El modelo aprendió algo nuevo de esta factura</p>
                                        {resultado.novedades.map((t) => <p key={t} className="text-[var(--color-text)] break-words">· {t}</p>)}
                                    </div>
                                </div>
                            )}

                            <CostoAprendido info={resultado.costoAprendido} plata={plata} />

                            {resultado.yaCargada && (
                                <div className="flex gap-3 p-4 rounded-xl bg-yellow-500/10 border border-yellow-500/30">
                                    <FileWarning size={20} className="text-yellow-400 shrink-0 mt-0.5" />
                                    <div className="text-sm">
                                        <p className="font-bold text-yellow-400">Ojo: esta factura ya estaba cargada</p>
                                        <p className="text-[var(--color-text)]">
                                            El pedido #{resultado.yaCargada.pedidoId} tiene el mismo número de factura.
                                            Si es la misma, borrá uno de los dos antes de pasarlo a compra.
                                        </p>
                                    </div>
                                </div>
                            )}

                            {/* Renglones donde la cantidad leída no daba el total
                                impreso y se usó la que sí lo da. Pasa en facturas con
                                dos columnas de cantidad —unidades y kilos—, donde el
                                precio puede ser por kilo o por unidad en el mismo
                                documento. Se avisa para poder mirar el papel. */}
                            {(resultado.corregidas?.length > 0) && (
                                <div className="flex gap-3 p-4 rounded-xl bg-blue-500/10 border border-blue-500/30">
                                    <FileWarning size={20} className="text-blue-400 shrink-0 mt-0.5" />
                                    <div className="text-sm min-w-0">
                                        <p className="font-bold text-blue-400">
                                            {resultado.corregidas.length === 1
                                                ? 'Se corrigió una cantidad con el total del renglón'
                                                : `Se corrigieron ${resultado.corregidas.length} cantidades con el total del renglón`}
                                        </p>
                                        <p className="text-[var(--color-text-muted)] mb-1">
                                            La cantidad leída no daba el total impreso, así que se usó la que sí lo da
                                            (suele pasar cuando el precio es por kilo). Comparalo con el papel.
                                        </p>
                                        {resultado.corregidas.map((c, idx) => (
                                            <p key={idx} className="text-[var(--color-text)] break-words">
                                                · {c.descripcion}: {c.leida} → <strong>{c.usada}</strong> (total {plata(c.totalImpreso)})
                                            </p>
                                        ))}
                                    </div>
                                </div>
                            )}

                            {/* Renglones que vinieron por caja y el sistema no pudo
                                estar seguro solo: los confirma quien tiene el papel. */}
                            {(resultado.sugerencias?.length > 0) && (
                                <div className="rounded-xl bg-amber-500/10 border border-amber-500/30 p-4 space-y-3">
                                    <p className="font-bold text-amber-400 text-sm">
                                        {resultado.sugerencias.length === 1 ? '¿Este renglón vino por caja?' : '¿Estos renglones vinieron por caja?'}
                                    </p>
                                    {resultado.sugerencias.map((s) => (
                                        <div key={s.productId} className="text-sm border-t border-amber-500/20 pt-2 first:border-0 first:pt-0">
                                            <p className="font-medium text-[var(--color-text)] break-words">{s.producto}</p>
                                            <p className="text-xs text-[var(--color-text-muted)] break-words">en la factura: {s.descripcion}</p>
                                            <p className="text-xs text-[var(--color-text-muted)] mb-2">
                                                Entró como <strong>{s.cantidadActual} × {plata(s.costoActual)}</strong>.
                                                Si es una caja de {s.unidades}, son <strong>{s.cantidadPropuesta} × {plata(s.costoPropuesto)}</strong> —
                                                la misma plata. ({s.motivo})
                                            </p>
                                            <button
                                                onClick={() => aplicarCaja(s)}
                                                disabled={!!aplicandoCaja}
                                                className="px-3 py-1.5 rounded-lg bg-amber-500/20 border border-amber-500/40 text-amber-300 text-xs font-bold disabled:opacity-50"
                                            >
                                                {aplicandoCaja === s.productId ? 'Aplicando…' : `Sí, son ${s.unidades} por caja`}
                                            </button>
                                        </div>
                                    ))}
                                </div>
                            )}

                            {/* Renglones convertidos solos: las dos pistas coincidían. */}
                            {(resultado.porCaja?.length > 0) && (conFactura || resultado.porCaja.every((c) => c.porModelo)) && (
                                <Plegable resumen={`Pasados de cajas a unidades: ${resultado.porCaja.length === 1 ? 'un renglón' : `${resultado.porCaja.length} renglones`}`}>
                                    {resultado.porCaja.map((c, idx) => (
                                        <p key={idx} className="text-[var(--color-text)] break-words">
                                            · {c.producto}: {c.cantidad} × {plata(c.costo)} ({c.unidades} por caja{c.sueltas ? ` + ${c.sueltas} sueltas` : ''})
                                        </p>
                                    ))}
                                </Plegable>
                            )}
                            {(resultado.porCaja?.length > 0) && !conFactura && !resultado.porCaja.every((c) => c.porModelo) && (
                                <div className="flex gap-3 p-4 rounded-xl bg-blue-500/10 border border-blue-500/30">
                                    <FileWarning size={20} className="text-blue-400 shrink-0 mt-0.5" />
                                    <div className="text-sm min-w-0">
                                        <p className="font-bold text-blue-400">
                                            {resultado.porCaja.length === 1 ? 'Un renglón venía por caja' : `${resultado.porCaja.length} renglones venían por caja`}
                                        </p>
                                        <p className="text-[var(--color-text-muted)] mb-1">
                                            La factura los cuenta por bulto y el local los vende por unidad. Se repartieron: misma plata, más cantidad.
                                        </p>
                                        {resultado.porCaja.map((c, idx) => (
                                            <p key={idx} className="text-[var(--color-text)] break-words">
                                                · {c.producto}: {c.cantidad} × {plata(c.costo)} ({c.unidades} por caja{c.sueltas ? ` + ${c.sueltas} sueltas` : ''})
                                            </p>
                                        ))}
                                    </div>
                                </div>
                            )}

                            {/* Lo que quedó afuera va ARRIBA de lo que entró: es lo
                                único que requiere que alguien haga algo. */}
                            {sinEmparejar.length > 0 && (
                                <Afuera renglones={sinEmparejar} plata={plata} onEnlazar={enlazar} enlazando={enlazando} />
                            )}

                            <div>
                                <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                                    <h3 className="font-bold text-[var(--color-text)]">
                                        Cargado en el pedido ({resultado.items?.length || 0})
                                    </h3>
                                    {conFactura && <VistasDelPedido vista={vista} onCambiar={setVista} />}
                                </div>
                                {verFactura && (
                                    <>
                                        <FacturaReconstruida factura={resultado.facturaImpresa} items={resultado.items} sinEmparejar={sinEmparejar} plata={plata} />
                                        <p className="text-right font-bold text-[var(--color-text)] mt-3">
                                            Total del pedido: <span className="text-[var(--color-primary)]">{plata(resultado.total)}</span>
                                        </p>
                                    </>
                                )}
                                <div className={`overflow-hidden rounded-xl border border-[var(--glass-border)] ${verFactura ? 'hidden' : ''}`}>
                                    <table className="w-full text-sm">
                                        <thead className="bg-[var(--glass-bg)]">
                                            <tr>
                                                <th className="p-3 text-left font-medium text-[var(--color-text-muted)]">Producto</th>
                                                <th className="p-3 text-center font-medium text-[var(--color-text-muted)]">Cant.</th>
                                                <th className="p-3 text-right font-medium text-[var(--color-text-muted)]">Costo</th>
                                            </tr>
                                        </thead>
                                        <tbody className="divide-y divide-[var(--glass-border)]">
                                            {(resultado.items || []).map((i, idx) => (
                                                <tr key={idx}>
                                                    <td className="p-3">
                                                        <p className="font-medium">{i.producto}</p>
                                                        {/* Cómo venía escrito en el papel: es lo único
                                                            que permite cachar un emparejamiento malo. */}
                                                        {i.desdeFactura && i.desdeFactura !== i.producto && (
                                                            <p className="text-xs text-[var(--color-text-muted)]">
                                                                en la factura: {i.desdeFactura}
                                                                {/* Que se note cuándo entró por memoria y no
                                                                    por parecido: es la señal de que corregir
                                                                    una vez sirvió. */}
                                                                {i.comoSeEmparejo?.startsWith('aprendido') && (
                                                                    <span className="text-green-400"> · {i.comoSeEmparejo}</span>
                                                                )}
                                                            </p>
                                                        )}
                                                        {i.motivoLuna && (
                                                            <p className="text-xs text-violet-300 flex items-start gap-1 break-words">
                                                                <Sparkles size={12} className="shrink-0 mt-0.5" />
                                                                <span>Lo identificó Luna: {i.motivoLuna}</span>
                                                            </p>
                                                        )}
                                                        <ImpuestosDelItem item={i} plata={plata} />
                                                    </td>
                                                    <td className="p-3 text-center font-bold">{i.cantidad}</td>
                                                    <td className="p-3 text-right">{plata(i.costo)}</td>
                                                </tr>
                                            ))}
                                        </tbody>
                                        <tfoot className="bg-[var(--glass-bg)]">
                                            <tr>
                                                {/* Los costos de arriba son netos y el total va con
                                                    IVA, igual que en el detalle del pedido. Se aclara
                                                    para que nadie intente multiplicar y no le dé. */}
                                                <td colSpan="2" className="p-3 text-right font-bold">Total del pedido (con impuestos)</td>
                                                <td className="p-3 text-right font-bold text-[var(--color-primary)]">{plata(resultado.total)}</td>
                                            </tr>
                                        </tfoot>
                                    </table>
                                </div>
                            </div>

                            {/* La diferencia contra el total impreso es el control más
                                rápido: si da cero, entró todo. */}
                            {resultado.factura?.totalImpreso > 0 && (
                                <p className={`text-sm ${resultado.factura.diferencia ? 'text-yellow-400' : 'text-[var(--color-text-muted)]'}`}>
                                    La factura dice {plata(resultado.factura.totalImpreso)} de neto.
                                    {/* Si lo que falta es el flete, la diferencia no es
                                        un renglón que quedó afuera: lo explica el cuadre. */}
                                    {resultado.factura.diferencia
                                        ? (resultado.cuadre?.fleteSinSumar
                                            ? ` El costo cargado no incluye el flete (${plata(resultado.cuadre.fletes)}).`
                                            : ` Faltan ${plata(resultado.factura.diferencia)} por lo que quedó afuera.`)
                                        : ' Cuadra con lo cargado.'}
                                    {resultado.impuestosEnCosto > 0 && ` Al costo se suman ${plata(resultado.impuestosEnCosto)} de impuestos que van en el costo de compra.`}
                                </p>
                            )}
                        </div>
                    )}
                </div>

                <div className="p-4 border-t border-[var(--glass-border)] bg-[var(--glass-bg)] flex justify-end gap-2">
                    <button
                        onClick={onClose}
                        disabled={estado === 'leyendo'}
                        className="px-6 py-2 bg-[var(--color-primary)] text-black rounded-lg font-bold hover:brightness-110 transition-all disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                        {estado === 'listo' ? 'Ver el pedido' : 'Cerrar'}
                    </button>
                </div>
            </div>
        </div>,
        document.body
    );
};

// De quién es la factura.
//
// Con el RUT ya guardado en el proveedor, una línea que lo confirma. Si el RUT
// se leyó pero no es de ningún proveedor, se pregunta UNA vez: se elige el
// proveedor, el RUT queda guardado en él y desde ahí sus facturas se reconocen
// solas, sin depender del nombre impreso.
const ProveedorDeLaFactura = ({ info, pedidoId, onGuardado }) => {
    const { suppliers, activeCompanyId } = useStore();
    const [elegido, setElegido] = useState(info?.sugerido?.id ? String(info.sugerido.id) : '');
    const [guardando, setGuardando] = useState(false);
    if (!info?.rut) return null;
    const rut = formatRut(info.rut);

    if (info.por === 'rut') {
        return (
            <p className="flex items-center gap-1.5 text-xs text-green-400">
                <BadgeCheck size={14} className="shrink-0" />
                Proveedor reconocido por su RUT {rut}
            </p>
        );
    }
    if (!info.preguntar) return null;

    const lista = [...(suppliers || [])]
        .filter((s) => s.status !== 'inactive' || String(s.id) === elegido)
        .sort((a, b) => String(a.name).localeCompare(String(b.name), 'es'));

    const guardar = async () => {
        if (!elegido || guardando) return;
        setGuardando(true);
        const r = await dataApiCall('supplierRutAgregar', {
            companyId: activeCompanyId, supplierId: Number(elegido), rut: info.rut, pedidoId,
        });
        setGuardando(false);
        if (!r?.success) { toast(r?.error || 'No se pudo guardar el RUT', 'error'); return; }
        toast(`RUT guardado en ${r.supplier.name}. Sus próximas facturas se reconocen solas.`, 'success');
        onGuardado?.(r.supplier);
    };

    return (
        <div className="rounded-xl bg-amber-500/10 border border-amber-500/30 p-4 space-y-3">
            <div className="text-sm">
                <p className="font-bold text-amber-400">
                    {info.por === 'nombre' && info.sugerido
                        ? `¿Esta factura es de ${info.sugerido.name}?`
                        : '¿De qué proveedor es esta factura?'}
                </p>
                <p className="text-[var(--color-text)] break-words">
                    RUT {rut}{info.impreso ? ` · ${info.impreso}` : ''}
                </p>
                <p className="text-xs text-[var(--color-text-muted)] mt-1">
                    Al guardarlo, las próximas facturas con este RUT se reconocen solas.
                </p>
            </div>
            <div className="flex flex-col sm:flex-row gap-2">
                <select
                    value={elegido}
                    onChange={(e) => setElegido(e.target.value)}
                    className="glass-input flex-1 min-h-11 text-sm"
                    aria-label="Proveedor de la factura"
                >
                    <option value="">Elige el proveedor…</option>
                    {lista.map((s) => (
                        <option key={s.id} value={String(s.id)}>{s.name}</option>
                    ))}
                </select>
                <button
                    onClick={guardar}
                    disabled={!elegido || guardando}
                    className="min-h-11 px-4 rounded-lg bg-[var(--color-primary)] text-black font-bold text-sm disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center gap-2"
                >
                    {guardando && <Loader2 size={14} className="animate-spin" />}
                    Guardar RUT
                </button>
            </div>
        </div>
    );
};

// Con qué modelo se leyó la factura (Facturas Fase 2).
//
// La línea verde dice que se usó el modelo del proveedor. Si la IA eligió un
// modelo que no es del proveedor reconocido, no se aplicó y se avisa: las
// cantidades y el IVA quedaron como se leyeron. Y los renglones que el modelo
// dice que vienen en cajas, pero sin saber cuántas trae cada una, se listan
// para completarlos en Cajas de compra.
const PARTE = { neto: 'neto', flete: 'flete', adicional: 'impuesto adicional' };

const ModeloDeLaFactura = ({ resultado, onClose }) => {
    const m = resultado?.modeloFactura;
    const d = resultado?.modeloDescartado;
    const sinCaja = resultado?.cajasSinDato || [];
    if (!m && !d && !sinCaja.length) return null;
    return (
        <div className="space-y-3">
            {m && (
                <p className="flex items-start gap-1.5 text-xs text-green-400">
                    <FileText size={14} className="shrink-0 mt-0.5" />
                    <span>
                        Leída con el modelo «{m.nombre}» de {m.proveedor}
                        {m.costosPorModelo > 0 && !m.conAprendizaje && m.costo?.length > 1 && ` · costo = ${m.costo.map((p) => PARTE[p]).join(' + ')}`}
                        {m.ivaEnCero > 0 && ` · IVA en 0 en ${m.ivaEnCero === 1 ? 'un renglón' : `${m.ivaEnCero} renglones`}: la factura es exenta`}
                        {m.conAprendizaje && ' · costo con lo aprendido con Luna'}
                    </span>
                </p>
            )}
            {d && (
                <div className="flex gap-3 p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-sm">
                    <AlertTriangle size={18} className="text-amber-400 shrink-0 mt-0.5" />
                    <p className="text-[var(--color-text)] break-words">
                        {d.motivo === 'otro_proveedor'
                            ? `La lectura usó el modelo «${d.nombre}» de ${d.proveedor || 'otro proveedor'}, pero esta factura es de ${resultado.proveedor}. Se cargó sin modelo: revisa las cantidades y el IVA.`
                            : `Parece una factura de ${d.proveedor || 'un proveedor con modelo'}, pero no se pudo confirmar por el RUT. Se cargó sin modelo: revisa las cantidades y el IVA.`}
                    </p>
                </div>
            )}
            {sinCaja.length > 0 && (
                <div className="flex gap-3 p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-sm">
                    <AlertTriangle size={18} className="text-amber-400 shrink-0 mt-0.5" />
                    <div className="min-w-0">
                        <p className="font-bold text-amber-400">
                            {sinCaja.length === 1 ? 'Un producto vino en cajas' : `${sinCaja.length} productos vinieron en cajas`} sin saber cuántas unidades trae cada una
                        </p>
                        <p className="text-[var(--color-text-muted)] mb-1">
                            Entraron contando cajas. Anota cuántas unidades trae la caja y la próxima factura se reparte sola.
                        </p>
                        {sinCaja.map((c) => (
                            <p key={c.productId} className="text-[var(--color-text)] break-words">· {c.producto}</p>
                        ))}
                        <Link to="/orders/cajas" onClick={onClose} className="inline-block mt-2 text-xs font-bold text-[var(--color-primary)] underline">
                            Abrir Cajas de compra
                        </Link>
                    </div>
                </div>
            )}
        </div>
    );
};

// Fase 3d: si la lectura cuadra, una línea; la tabla, plegada. Kevin, 19-dic:
// al cargar con un modelo aprendido, la pantalla «daba de nuevo una lectura
// completa, como si estuviera analizando la factura en proveedor». Lo que
// importa acá son los productos; el cuadre se abre solo si algo no da.
const CuadreBreve = ({ cuadre, plata }) => {
    if (!cuadre || cuadre.estado === 'sin_datos') return null;
    if (cuadre.estado !== 'ok') return <CuadreFactura cuadre={cuadre} plata={plata} />;
    const total = (cuadre.controles || []).find((c) => c.clave === 'total');
    return (
        <Plegable verde resumen={`La lectura cuadra con los totales de la factura${total ? ` (${plata(total.factura)})` : ''}`}>
            <CuadreFactura cuadre={cuadre} plata={plata} titulo={false} />
        </Plegable>
    );
};

const Plegable = ({ resumen, verde = false, children }) => (
    <details className="group text-xs">
        <summary className={`flex items-center gap-1.5 cursor-pointer list-none min-h-8 ${verde ? 'text-green-400' : 'text-[var(--color-text-muted)]'}`}>
            {verde ? <BadgeCheck size={14} className="shrink-0" /> : <FileWarning size={14} className="shrink-0" />}
            <span className="min-w-0 break-words">{resumen}</span>
            <ChevronDown size={14} className="shrink-0 transition-transform group-open:rotate-180" />
        </summary>
        <div className="mt-2 space-y-1">{children}</div>
    </details>
);

// Cuánto entraría al elegir: en unidades si todos los candidatos entran igual;
// si no, como viene en la factura.
const comoEntraria = (l, plata) => {
    const e = (l.candidatos || []).map((c) => c.entra);
    const igual = e.length > 0 && e.every((x) => x && x.cantidad === e[0].cantidad && x.costo === e[0].costo);
    const { cantidad, costo } = igual ? e[0] : l;
    return `${cantidad} × ${plata(costo)}`;
};

// Los renglones que no entraron, con el motivo. Sin el motivo la lista no sirve:
// no es lo mismo "no está en el catálogo" (hay que crear el producto) que "hay
// varios que le calzan" (hay que elegir).
//
// Cuando hay candidatos van como botones: el que tiene la factura adelante sabe
// cuál era, y tocarlo lo mete al pedido con la cantidad y el costo que ya se
// leyeron. `onEnlazar` viene vacío si no hay pedido al que engancharlo (cuando
// no se emparejó ni un renglón no se crea nada), y ahí quedan como texto.
const Afuera = ({ renglones, plata, onEnlazar, enlazando }) => (
    <div>
        <h3 className="font-bold text-yellow-400 mb-2 flex items-center gap-2">
            <AlertTriangle size={16} />
            Quedó afuera ({renglones.length})
        </h3>
        <div className="rounded-xl border border-yellow-500/30 bg-yellow-500/5 divide-y divide-yellow-500/20">
            {renglones.map((l, idx) => (
                <div key={`${l.descripcion}-${idx}`} className="p-3 text-sm">
                    <div className="flex justify-between gap-3">
                        <p className="font-medium text-[var(--color-text)] break-words min-w-0">{l.descripcion}</p>
                        {l.cantidad > 0 && (
                            <p className="text-[var(--color-text-muted)] whitespace-nowrap">
                                {comoEntraria(l, plata)}
                            </p>
                        )}
                    </div>
                    <p className="text-xs text-yellow-400/90 mt-0.5">{l.motivo}</p>
                    {l.motivoLuna && (
                        <p className="text-xs text-violet-300 mt-0.5 flex items-start gap-1 break-words">
                            <Sparkles size={12} className="shrink-0 mt-0.5" />
                            <span>Luna: {l.motivoLuna}</span>
                        </p>
                    )}

                    {l.candidatos?.length > 0 && (
                        onEnlazar ? (
                            <div className="mt-2">
                                <p className="text-xs text-[var(--color-text-muted)] mb-1.5">¿Cuál es?</p>
                                <div className="flex flex-wrap gap-1.5">
                                    {l.candidatos.map((c) => {
                                        const clave = `${idx}:${c.id}`;
                                        const esperando = enlazando === clave;
                                        return (
                                            <button
                                                key={c.id}
                                                onClick={() => onEnlazar(idx, c)}
                                                disabled={Boolean(enlazando)}
                                                className={`min-h-9 px-2.5 py-1.5 rounded-lg text-xs font-medium border transition-colors disabled:opacity-40 disabled:cursor-not-allowed flex items-center gap-1.5 ${c.sugerido
                                                    ? 'bg-violet-500/20 border-violet-400/60 text-violet-200 hover:bg-violet-500/30'
                                                    : 'bg-[var(--glass-bg)] border-[var(--color-primary)]/40 text-[var(--color-primary)] hover:bg-[var(--color-primary)]/20'}`}
                                            >
                                                {esperando ? <Loader2 size={12} className="animate-spin" /> : c.sugerido && <Sparkles size={12} />}
                                                {c.name}
                                            </button>
                                        );
                                    })}
                                </div>
                            </div>
                        ) : (
                            <p className="text-xs text-[var(--color-text-muted)] mt-0.5">
                                Calzan igual: {l.candidatos.map(c => c.name).join(' · ')}
                            </p>
                        )
                    )}
                </div>
            ))}
        </div>
        <p className="text-xs text-[var(--color-text-muted)] mt-2">
            Los que no tienen opciones no están en el catálogo: hay que crear el producto
            y después agregarlo desde el detalle del pedido, con “Agregar productos”.
        </p>
    </div>
);

export default CargarFacturaModal;
