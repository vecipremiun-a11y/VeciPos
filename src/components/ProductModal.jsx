import React, { useState, useEffect, useRef } from 'react';
import { X, ArrowLeft, Trash2, Plus, Bell, ScanBarcode, Truck, Sparkles, Package } from 'lucide-react';
import PresentacionModal from './PresentacionModal';
import OtrosImpuestos from './OtrosImpuestos';
import ProduccionFicha from './produccion/ProduccionFicha';
import { useProduccionFicha } from './produccion/useProduccionFicha';
import { plataFina } from '../lib/produccion';
import { toast } from '../lib/toast';
import { impuestosExtra, costoBase, costoConImpuestos, precioDesdeMargen, margenDesdePrecio } from '../lib/impuestosProducto';
import { cn } from '../lib/utils';
import { useStore } from '../store/useStore';
import { usePermissions } from '../hooks/usePermissions';
import { compressImage, validateImage } from '../lib/imageCompression';
import { formatCurrency } from '../utils/formatCurrency';
import { desdeSiguiente, puedeAgregarTramo, encadenarHasta, erroresEscala, primerErrorEscala } from '../utils/escalaTramos';
import { aInputLocal, deInputLocal, finDelDia, resumenOferta } from '../lib/ofertas';
import { EMPAQUES } from '../lib/cajasCompra';
import { dataApiCall } from '../lib/dataApi';

const ProductModal = ({ isOpen, onClose, onSave, productToEdit, isInline = false }) => {
    const { categories, suppliers, currentCurrency, taxRates, fetchAlertSettings, hasModule, fetchProductAliases, presentacionesDe, deletePresentation, productPresentations, reglasOferta, activeCompanyId } = useStore();
    // Unidades de medida (Caja, Display…): "nueva" o la presentación que se edita.
    // Se guardan al instante desde su propia ventana, no con el botón Guardar.
    const [presentacionEditando, setPresentacionEditando] = useState(null);
    // Lo que tenía la ficha al abrirse (normalizado): al guardar se manda solo lo distinto.
    const inicialRef = useRef(null);
    void productPresentations; // suscripción: la lista se redibuja al agregar o borrar
    // Sin módulo Pedidos (Medium+) no se pueden crear productos con encargo
    const canPreorders = hasModule('preorders');
    const { can } = usePermissions();
    const [showSkuScanner, setShowSkuScanner] = useState(false);

    // Producción: insumo y receta (migración 0038). Se carga aparte y viaja con
    // Guardar como `_produccion`, solo si cambió. Sin el permiso ni se pide.
    const veProduccion = can('recetas.view');
    const produccion = useProduccionFicha(productToEdit?.id || null, (isOpen || isInline) && veProduccion, activeCompanyId);

    // Códigos con los que el proveedor nombra este producto en sus facturas.
    // Se editan como el resto del formulario —nada se guarda hasta apretar
    // Guardar— así que se llevan en memoria y se mandan juntos al final.
    const [codigos, setCodigos] = useState([]);
    const [codigosBorrados, setCodigosBorrados] = useState([]);
    const [nuevoCodigo, setNuevoCodigo] = useState('');

    // Compra al proveedor (migración 0048): empaque, unidades y mínimo. Se leen
    // aparte al abrir, porque las listas de productos no los traen, junto con la
    // caja que sugieren las compras. `disponible` es false sin la migración.
    const [compraInfo, setCompraInfo] = useState({ disponible: true, sugerida: null });
    const compraTocadaRef = useRef(false);
    const skuScannerRef = useRef(null);
    const skuScannerContainerId = 'sku-barcode-reader';

    // Camera barcode scanner for SKU
    useEffect(() => {
        if (!showSkuScanner) return;
        let html5QrCode = null;

        const startScanner = async () => {
            const { Html5Qrcode } = await import('html5-qrcode');
            html5QrCode = new Html5Qrcode(skuScannerContainerId);
            skuScannerRef.current = html5QrCode;

            try {
                await html5QrCode.start(
                    { facingMode: 'environment' },
                    { fps: 10, qrbox: { width: 280, height: 150 }, aspectRatio: 1.0 },
                    (decodedText) => {
                        html5QrCode.stop().catch(() => {});
                        skuScannerRef.current = null;
                        setShowSkuScanner(false);
                        setFormData(prev => ({ ...prev, sku: decodedText }));
                    },
                    () => {}
                );
            } catch (err) {
                console.error('Error starting SKU scanner:', err);
                setShowSkuScanner(false);
            }
        };

        startScanner();

        return () => {
            if (skuScannerRef.current) {
                skuScannerRef.current.stop().catch(() => {});
                skuScannerRef.current = null;
            }
        };
    }, [showSkuScanner]);

    const [formData, setFormData] = useState({
        name: '',
        price: '',
        stock: '',
        unit: 'Und',
        category: '',
        sku: '',
        image: '',
        cost: '',
        supplier: '',
        tax_rate: 0,
        extra_taxes: [],
        is_offer: false,
        offer_price: '',
        price_ranges: [],
        sale_mode: 'sale_only',
        allow_item_notes: false,
        preorder_unit: '',
        preorder_billing_unit: 'unit',
        preorder_price_per_kg: '',
        preorder_gram_per_unit: '',
        preorder_use_base_price: true,
        units_per_box: '',
        purchase_pack: '',
        purchase_min_packs: ''
    });
    const [marginPercentage, setMarginPercentage] = useState('');
    const [alertConfig, setAlertConfig] = useState({
        is_active: false,
        min_stock: 5,
        critical_stock: 2,
        priority: 'normal',
        notify_system: true,
        notify_whatsapp: false,
        cooldown_hours: 6
    });

    useEffect(() => {
        if (productToEdit) {
            const regla = reglasOferta?.[String(productToEdit.id)];
            const viva = regla && !regla.apagada;
            const inicial = {
                ...productToEdit,
                extra_taxes: impuestosExtra(productToEdit.extra_taxes),
                unit: productToEdit.unit || 'Und',
                price_ranges: productToEdit.price_ranges || [],
                preorder_billing_unit: productToEdit.preorder_billing_unit || 'unit',
                preorder_price_per_kg: productToEdit.preorder_billing_unit === 'kg' ? (productToEdit.preorder_price_per_kg || '') : '',
                preorder_gram_per_unit: productToEdit.preorder_gram_per_unit || '',
                preorder_use_base_price: productToEdit.preorder_use_base_price !== undefined ? (productToEdit.preorder_use_base_price === 1) : true,
                is_offer: productToEdit.is_offer === 1 || productToEdit.is_offer === true,
                offer_price: productToEdit.offer_price || '',
                // Reglas de la oferta (migración 0033): una sola, o ninguna (permanente).
                oferta_modo: viva ? (regla.hasta ? 'fecha' : (regla.limite ? 'cantidad' : '')) : '',
                oferta_hasta: aInputLocal(viva ? regla.hasta : null),
                // Lo que QUEDA en oferta, no lo que se puso al principio: si había
                // 80 y se vendieron 30, dice 50.
                oferta_unidades: viva && regla.limite ? String(Math.max(0, Number(regla.limite) - (Number(regla.vendidas) || 0))) : '',
            };
            setFormData(inicial);
            inicialRef.current = armarDatos(inicial);

            // Calculate initial margin %
            if (productToEdit.price && productToEdit.cost) {
                const margin = margenDesdePrecio(productToEdit.price, productToEdit.cost, productToEdit.tax_rate, productToEdit.extra_taxes);
                if (margin !== null) setMarginPercentage(margin.toFixed(2));
            }
        } else {
            inicialRef.current = null;
            setFormData({ name: '', price: '', stock: '', unit: 'Und', category: '', sku: '', image: '', cost: '', supplier: '', tax_rate: 0, extra_taxes: [], is_offer: false, offer_price: '', sale_mode: 'sale_only', allow_item_notes: false, preorder_unit: '', preorder_billing_unit: 'unit', preorder_price_per_kg: '', preorder_gram_per_unit: '', preorder_use_base_price: true, units_per_box: '', purchase_pack: '', purchase_min_packs: '' });
            setMarginPercentage('');
            setAlertConfig({ is_active: false, min_stock: 5, critical_stock: 2, priority: 'normal', notify_system: true, notify_whatsapp: false, cooldown_hours: 6 });
        }
    }, [productToEdit, isOpen]);

    // Los códigos de proveedor ya guardados (los escritos a mano y los que el
    // sistema aprendió solo al corregir facturas).
    useEffect(() => {
        if (!isOpen) return;
        setNuevoCodigo('');
        setCodigosBorrados([]);
        if (!productToEdit?.id) { setCodigos([]); return; }
        let vigente = true;
        fetchProductAliases(productToEdit.id).then((filas) => {
            if (vigente) setCodigos(filas || []);
        });
        return () => { vigente = false; };
    }, [productToEdit, isOpen, fetchProductAliases]);

    // Compra al proveedor: lo guardado (las listas no traen el empaque ni el
    // mínimo, y la caja puede haber cambiado en otra caja) y lo que dicen las
    // compras. Se ajusta también lo "inicial": si no, Guardar lo vería como un
    // cambio que nadie hizo.
    useEffect(() => {
        if (!isOpen && !isInline) return;
        compraTocadaRef.current = false;
        setCompraInfo({ disponible: true, sugerida: null });
        if (!productToEdit?.id || !activeCompanyId) return;
        let vigente = true;
        dataApiCall('cajas.ficha', { companyId: activeCompanyId, productId: productToEdit.id }).then((r) => {
            if (!vigente || !r?.success) return;
            setCompraInfo({ disponible: r.disponible !== false, sugerida: r.sugerida || null });
            if (compraTocadaRef.current) return;
            const { unidades, empaque, minimo } = r.compra || {};
            if (inicialRef.current) {
                inicialRef.current = {
                    ...inicialRef.current,
                    units_per_box: unidades || 0,
                    purchase_pack: empaque || null,
                    purchase_min_packs: minimo || 0,
                };
            }
            setFormData((prev) => ({
                ...prev,
                units_per_box: unidades || '',
                purchase_pack: empaque || '',
                purchase_min_packs: minimo || '',
            }));
        });
        return () => { vigente = false; };
    }, [productToEdit, isOpen, isInline, activeCompanyId]);

    const cambiarCompra = (e) => {
        compraTocadaRef.current = true;
        handleChange(e);
    };

    // Load alert settings when editing a product
    useEffect(() => {
        if (productToEdit?.id && isOpen) {
            fetchAlertSettings(productToEdit.id).then(settings => {
                if (settings) {
                    setAlertConfig({
                        is_active: !!settings.is_active,
                        min_stock: settings.min_stock ?? 5,
                        critical_stock: settings.critical_stock ?? 2,
                        priority: settings.priority || 'normal',
                        notify_system: !!settings.notify_system,
                        notify_whatsapp: !!settings.notify_whatsapp,
                        cooldown_hours: settings.cooldown_hours ?? 6
                    });
                }
            });
        }
    }, [productToEdit?.id, isOpen]);

    const handleChange = (e) => {
        const { name, value } = e.target;

        // Auto-calculate Margin if Price changes (keeping Cost constant)
        if (name === 'price') {
            const price = parseFloat(value);
            const cost = parseFloat(formData.cost); // Use current state cost

            if (!isNaN(price) && !isNaN(cost) && cost > 0) {
                const margin = margenDesdePrecio(price, cost, formData.tax_rate, formData.extra_taxes);
                setMarginPercentage(margin.toFixed(2));
            }
        }

        setFormData(prev => {
            const newData = { ...prev, [name]: value };

            // Auto-calculate Price if Tax Rate Changes (keeping Cost and Margin constant)
            if (name === 'tax_rate') {
                const cost = parseFloat(prev.cost);
                // We need the current margin. Since marginPercentage is state, we can use it.
                // However, marginPercentage might be empty string.
                // If we have cost and price, we can calculate current margin?
                // Or just use the marginPercentage state if valid.

                // Let's rely on cost and existing margin logic.
                // If we have cost and a valid margin, we recalculate price.
                if (cost > 0 && marginPercentage && !isNaN(parseFloat(marginPercentage))) {
                    newData.price = precioDesdeMargen(cost, marginPercentage, value, prev.extra_taxes).toFixed(2);
                }
            }
            return newData;
        });
    };

    const handleMarginChange = (e) => {
        const margin = e.target.value;
        setMarginPercentage(margin);

        const cost = parseFloat(formData.cost);
        if (cost > 0 && margin !== '') {
            const finalPrice = precioDesdeMargen(cost, margin, formData.tax_rate, formData.extra_taxes);

            setFormData(prev => ({ ...prev, price: finalPrice.toFixed(2) }));
        }
    };

    // Igual que al cambiar el IVA: se mantiene la utilidad y se mueve el precio.
    const cambiarOtrosImpuestos = (lista) => {
        setFormData(prev => {
            const next = { ...prev, extra_taxes: lista };
            const cost = parseFloat(prev.cost);
            if (cost > 0 && marginPercentage && !isNaN(parseFloat(marginPercentage))) {
                next.price = precioDesdeMargen(cost, marginPercentage, prev.tax_rate, lista).toFixed(2);
            }
            return next;
        });
    };

    const toNum = (v) => parseFloat(String(v).replace(',', '.')) || 0;

    // "Usar como costo" de la receta. `neto` ya viene sin el IVA de este producto:
    // así la fila "Costo + IVA" muestra el costo de la receta tal cual.
    //
    // El precio de venta NO se mueve solo: un precio que cambia sin que nadie lo
    // escriba se cobra desde la próxima venta. Se recalcula la utilidad contra el
    // precio que ya había; si todavía no hay precio y sí utilidad, se calcula el precio.
    const usarCostoReceta = (neto, porUnidad) => {
        const costo = Math.round(neto * 100) / 100;
        if (!(costo > 0)) return;
        const precio = toNum(formData.price);
        setFormData(prev => {
            const next = { ...prev, cost: String(costo) };
            if (!(precio > 0) && marginPercentage !== '' && !isNaN(parseFloat(marginPercentage))) {
                next.price = precioDesdeMargen(costo, marginPercentage, prev.tax_rate, prev.extra_taxes).toFixed(2);
            }
            return next;
        });
        if (precio > 0) {
            const margen = margenDesdePrecio(precio, costo, formData.tax_rate, formData.extra_taxes);
            if (margen !== null) setMarginPercentage(margen.toFixed(2));
        }
        toast(`Costo actualizado a ${plataFina(costo, currentCurrency)} (con IVA, ${plataFina(porUnidad, currentCurrency)}). Se guarda con Guardar.`, 'success');
    };

    const agregarCodigo = () => {
        const limpio = nuevoCodigo.trim();
        if (!limpio) return;
        // Comparación sin distinguir mayúsculas: el mismo código escrito de dos
        // formas es el mismo código, y el servidor lo guardaría una sola vez.
        const yaEsta = codigos.some(
            (c) => (c.alias_code || '').toLowerCase() === limpio.toLowerCase()
        );
        if (yaEsta) { setNuevoCodigo(''); return; }
        setCodigos((prev) => [{ alias_code: limpio, source: 'manual', nuevo: true }, ...prev]);
        setNuevoCodigo('');
    };

    const quitarCodigo = (indice) => {
        const c = codigos[indice];
        // Si ya estaba guardado hay que borrarlo en el servidor; si se acaba de
        // escribir, alcanza con sacarlo de la lista.
        if (c?.id) setCodigosBorrados((prev) => [...prev, c.id]);
        setCodigos((prev) => prev.filter((_, i) => i !== indice));
    };

    // Lo que se guarda, normalizado (números como números, tramos sin filas vacías,
    // reglas de la oferta según el modo). Se usa para lo que había al abrir y para
    // lo que hay al guardar: así la comparación no ve cambios falsos ("300" vs 300).
    const armarDatos = (fd) => {
        const d = {
            ...fd,
            // Las filas sin precio no son tramos: no se guardan.
            price_ranges: (fd.price_ranges || []).filter(t => Number(t.price) > 0),
            // Reglas de la oferta: sin oferta, no hay reglas.
            offer_until: fd.is_offer && fd.oferta_modo === 'fecha' ? deInputLocal(fd.oferta_hasta) : null,
            offer_units_limit: fd.is_offer && fd.oferta_modo === 'cantidad' && Number(fd.oferta_unidades) > 0
                ? Number(fd.oferta_unidades) : null,
            price: toNum(fd.price),
            cost: toNum(fd.cost),
            stock: Math.round(toNum(fd.stock) * 1000) / 1000,
            tax_rate: toNum(fd.tax_rate),
            extra_taxes: impuestosExtra(fd.extra_taxes),
            offer_price: toNum(fd.offer_price),
            units_per_box: parseInt(fd.units_per_box) || 0,
            purchase_pack: fd.purchase_pack || null,
            purchase_min_packs: parseInt(fd.purchase_min_packs) || 0,
            is_offer: !!fd.is_offer,
        };
        // Sin módulo Pedidos: nunca guardar productos en modo encargo
        if (!canPreorders) d.sale_mode = 'sale_only';
        return d;
    };

    const handleSubmit = (e) => {
        e.preventDefault();
        // Tramos que se pisan o mal armados: la misma cantidad tendría dos precios.
        const errorEscala = primerErrorEscala(formData.price_ranges || []);
        if (errorEscala) { alert(errorEscala); return; }
        if (formData.is_offer && formData.oferta_modo === 'fecha') {
            if (!formData.oferta_hasta) { alert('Elegí hasta qué fecha y hora vale la oferta, o desactivá "Por fecha".'); return; }
            if (new Date(formData.oferta_hasta).getTime() <= Date.now()) {
                alert('La fecha de fin de la oferta ya pasó: elegí una fecha futura.');
                return;
            }
        }
        if (formData.is_offer && formData.oferta_modo === 'cantidad' && !(Number(formData.oferta_unidades) > 0)) {
            alert('Poné cuántas unidades van en oferta, o desactivá "Por cantidad".');
            return;
        }
        const completo = armarDatos(formData);
        let dataToSave = completo;

        // Editar: SOLO lo que cambió. Antes se reescribía todo con lo que había al
        // abrir la ficha, stock incluido: si se vendía mientras se editaba, al
        // guardar el stock volvía al número viejo. Lo que no se tocó, no viaja.
        if (productToEdit && inicialRef.current) {
            const antes = inicialRef.current;
            const igual = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
            const SOLO_PANTALLA = ['oferta_modo', 'oferta_hasta', 'oferta_unidades'];
            const cambios = {};
            for (const k of Object.keys(completo)) {
                if (k.startsWith('_') || SOLO_PANTALLA.includes(k)) continue;
                if (!igual(completo[k], antes[k])) cambios[k] = completo[k];
            }
            // La oferta viaja entera si se tocó algo de ella: el servidor necesita
            // saber si está prendida y a qué precio para guardar sus reglas.
            const unidadesTocadas = completo.oferta_modo === 'cantidad'
                && (antes.oferta_modo !== 'cantidad' || String(completo.oferta_unidades) !== String(antes.oferta_unidades));
            const ofertaTocada = ['is_offer', 'offer_price', 'offer_until', 'offer_units_limit'].some(k => k in cambios)
                || completo.oferta_modo !== antes.oferta_modo || unidadesTocadas;
            if (ofertaTocada) {
                Object.assign(cambios, {
                    is_offer: completo.is_offer, offer_price: completo.offer_price,
                    offer_until: completo.offer_until, offer_units_limit: completo.offer_units_limit,
                    // "Quedan N" desde que se guarda, aunque N sea igual a la cantidad de antes.
                    ...(unidadesTocadas ? { offer_reiniciar: true } : {}),
                });
            }
            dataToSave = { ...cambios, _parcial: true };
        }
        // Insumo y receta: solo si cambiaron (el servidor los guarda en su tabla).
        const prod = veProduccion ? produccion.paraGuardar() : undefined;
        if (prod !== undefined) dataToSave._produccion = prod;

        // Save alert settings in background (needs product ID, so we pass alertConfig for the caller to handle)
        dataToSave._alertConfig = alertConfig;

        // Los códigos de proveedor se aplican después de guardar el producto: si
        // es nuevo, recién ahí existe el id al que atarlos. Ver el store.
        const idProveedor = suppliers.find((sup) => sup.name === formData.supplier)?.id || null;
        dataToSave._codigosProveedor = {
            agregar: codigos.filter((c) => c.nuevo).map((c) => ({ codigo: c.alias_code, supplierId: idProveedor })),
            borrar: codigosBorrados,
        };

        onSave(dataToSave);
    };
    const erroresTramos = erroresEscala(formData.price_ranges || []);
    const otrosImpuestos = impuestosExtra(formData.extra_taxes);
    const ivaProducto = toNum(formData.tax_rate);
    const hayCosto = toNum(formData.cost) > 0;
    const tasaEnLista = (taxRates || []).some(t => t && toNum(t.rate) === ivaProducto);

    if (!isOpen && !isInline) return null;

    const content = (
        <div className={cn(
            "w-full relative",
            isInline ? "bg-[#1a1a3d] p-6 rounded-xl border border-white/10" : "glass-card max-w-4xl my-auto animate-[float_0.5s_ease-out]"
        )}>
            <div className="flex items-center justify-between mb-6 border-b border-white/10 pb-4">
                <div className="flex items-center gap-4">
                    <button
                        onClick={onClose}
                        className="flex items-center gap-2 text-[var(--color-text-muted)] hover:text-white transition-colors"
                    >
                        {isInline ? <ArrowLeft size={24} /> : <X size={24} />}
                        {isInline && <span className="text-sm font-bold uppercase tracking-wider">Volver</span>}
                    </button>
                    <h2 className="text-2xl font-bold neon-text">
                        {productToEdit ? 'Editar Producto' : 'Nuevo Producto'}
                    </h2>
                </div>

                {/* Sale Mode Selector moved to Header — solo con módulo Pedidos (Medium+) */}
                {canPreorders && (
                <div className="flex bg-black/40 rounded-lg p-1 border border-white/10">
                    {[
                        { value: 'sale_only', label: 'Solo Venta', emoji: '🛒' },
                        { value: 'preorder_only', label: 'Solo Encargo', emoji: '📋' },
                        { value: 'both', label: 'Ambos', emoji: '🔄' }
                    ].map(opt => (
                        <button
                            key={opt.value}
                            type="button"
                            onClick={() => setFormData(prev => ({ ...prev, sale_mode: opt.value }))}
                            className={cn(
                                "py-1.5 px-3 rounded-md text-xs font-bold transition-all flex items-center gap-2",
                                formData.sale_mode === opt.value
                                    ? "bg-[var(--color-primary)] text-black shadow-lg"
                                    : "text-gray-400 hover:text-white hover:bg-white/5"
                            )}
                        >
                            <span>{opt.emoji}</span>
                            <span className="hidden sm:inline">{opt.label}</span>
                        </button>
                    ))}
                </div>
                )}
            </div>

            <form onSubmit={handleSubmit} className="grid grid-cols-1 md:grid-cols-2 gap-8">
                {/* LEFT COLUMN: Product Details */}
                <div className="space-y-4">
                    <h3 className="text-lg font-semibold text-[var(--color-text)] mb-4 flex items-center gap-2">
                        <span className="w-1 h-6 bg-[var(--color-primary)] rounded-full"></span>
                        Detalles del Producto
                    </h3>

                    <div>
                        <label className="block text-sm text-[var(--color-text-muted)] mb-1">Nombre del Producto</label>
                        <input
                            type="text"
                            name="name"
                            value={formData.name || ''}
                            onChange={handleChange}
                            className="glass-input w-full"
                            required
                        />
                    </div>

                    <div className="grid grid-cols-2 gap-4">
                        <div>
                            <label className="block text-sm text-[var(--color-text-muted)] mb-1">Categoría</label>
                            <select
                                name="category"
                                value={formData.category || ''}
                                onChange={handleChange}
                                className="glass-input w-full"
                                required
                            >
                                <option value="" className="bg-gray-900">Seleccionar...</option>
                                {categories && categories.map(cat => (
                                    <option key={cat.id} value={cat.name} className="bg-gray-900">
                                        {cat.name}
                                    </option>
                                ))}
                            </select>
                        </div>
                        <div>
                            <label className="block text-sm text-[var(--color-text-muted)] mb-1">Proveedor</label>
                            <select
                                name="supplier"
                                value={formData.supplier || ''}
                                onChange={handleChange}
                                className="glass-input w-full"
                            >
                                <option value="" className="bg-gray-900">Seleccionar...</option>
                                {suppliers && suppliers.map(sup => (
                                    <option key={sup.id} value={sup.name} className="bg-gray-900">
                                        {sup.name}
                                    </option>
                                ))}
                            </select>
                        </div>
                    </div>

                    <div className="grid grid-cols-2 gap-4">
                        <div>
                            <label className="block text-sm text-[var(--color-text-muted)] mb-1">SKU / Código</label>
                            <div className="flex gap-2">
                                <input
                                    type="text"
                                    name="sku"
                                    value={formData.sku || ''}
                                    onChange={handleChange}
                                    className="glass-input w-full"
                                    required
                                />
                                <button
                                    type="button"
                                    onClick={() => setShowSkuScanner(true)}
                                    className="lg:hidden w-10 h-10 shrink-0 rounded-xl bg-[var(--color-primary)]/10 border border-[var(--color-primary)]/30 flex items-center justify-center text-[var(--color-primary)] hover:bg-[var(--color-primary)]/20 active:scale-95 transition-all"
                                    title="Escanear código de barras"
                                >
                                    <ScanBarcode size={18} />
                                </button>
                            </div>
                        </div>
                    </div>

                    {/* Códigos del proveedor.
                        No es lo mismo que el SKU: el SKU es cómo llamás vos al
                        producto; esto es cómo lo llama el proveedor en SU factura.
                        Escribirlo acá hace que la próxima factura entre sola. */}
                    <div className="rounded-xl border border-white/10 bg-white/5 p-3">
                        <div className="flex items-center gap-2 mb-1">
                            <Truck size={15} className="text-[var(--color-primary)]" />
                            <span className="text-sm font-medium text-[var(--color-text-soft)]">Códigos del proveedor</span>
                        </div>
                        <p className="text-[11px] text-gray-500 mb-3 leading-relaxed">
                            El código con el que el proveedor nombra este producto en su factura.
                            Cargándolo acá, sus próximas facturas se emparejan solas.
                        </p>

                        <div className="flex gap-2">
                            <input
                                type="text"
                                value={nuevoCodigo}
                                onChange={(e) => setNuevoCodigo(e.target.value)}
                                onKeyDown={(e) => {
                                    // Enter agrega el código; sin esto mandaría el formulario entero.
                                    if (e.key === 'Enter') { e.preventDefault(); agregarCodigo(); }
                                }}
                                placeholder="Ej: 390065281"
                                className="glass-input w-full text-sm"
                            />
                            <button
                                type="button"
                                onClick={agregarCodigo}
                                disabled={!nuevoCodigo.trim()}
                                className="shrink-0 px-3 rounded-xl bg-[var(--color-primary)]/15 border border-[var(--color-primary)]/40 text-[var(--color-primary)] hover:bg-[var(--color-primary)]/25 disabled:opacity-40 transition-colors"
                                title="Agregar código"
                            >
                                <Plus size={18} />
                            </button>
                        </div>

                        {codigos.length > 0 && (
                            <div className="flex flex-wrap gap-2 mt-3">
                                {codigos.map((c, i) => (
                                    <span
                                        key={c.id || `nuevo-${i}`}
                                        className={cn(
                                            "inline-flex items-center gap-1.5 pl-2.5 pr-1 py-1 rounded-lg text-xs border",
                                            c.alias_code
                                                ? "bg-[var(--color-primary)]/10 border-[var(--color-primary)]/30 text-[var(--color-text)]"
                                                : "bg-white/5 border-white/10 text-[var(--color-text-muted)]"
                                        )}
                                        title={c.supplier_name ? `Proveedor: ${c.supplier_name}` : undefined}
                                    >
                                        {/* Los que aprendió el sistema solo van marcados, para que se
                                            note la diferencia con los que alguien escribió a mano. */}
                                        {c.source === 'aprendido' && (
                                            <Sparkles size={11} className="text-amber-400 shrink-0" title="Aprendido de una factura" />
                                        )}
                                        <span className="font-mono">{c.alias_code || c.alias_text}</span>
                                        <button
                                            type="button"
                                            onClick={() => quitarCodigo(i)}
                                            className="p-0.5 rounded hover:bg-red-500/20 text-[var(--color-text-muted)] hover:text-red-400 transition-colors"
                                            title="Quitar"
                                        >
                                            <X size={12} />
                                        </button>
                                    </span>
                                ))}
                            </div>
                        )}
                    </div>

                    {/* Compra al proveedor (migración 0048): en qué bulto llega.
                        No es la venta por caja (eso son las unidades de medida):
                        se puede comprar un display de 24 y vender packs de 6. */}
                    {(() => {
                        const empaque = formData.purchase_pack || 'Caja';
                        const sug = compraInfo.sugerida;
                        const mostrarSugerencia = sug && Number(sug.unidades) !== (parseInt(formData.units_per_box) || 0);
                        return (
                            <div className="rounded-xl border border-white/10 bg-white/5 p-3">
                                <div className="flex items-center gap-2 mb-3">
                                    <Package size={15} className="text-[var(--color-primary)]" />
                                    <span className="text-sm font-medium text-[var(--color-text-soft)]">Compra al proveedor</span>
                                </div>
                                <div className={cn('grid gap-3', compraInfo.disponible ? 'grid-cols-2 sm:grid-cols-3' : 'grid-cols-1')}>
                                    {compraInfo.disponible && (
                                        <div>
                                            <label className="block text-xs text-[var(--color-text-muted)] mb-1">Empaque</label>
                                            <select
                                                name="purchase_pack"
                                                value={formData.purchase_pack || ''}
                                                onChange={cambiarCompra}
                                                className="glass-input w-full text-sm"
                                            >
                                                {EMPAQUES.map((e) => (
                                                    <option key={e} value={e === 'Caja' ? '' : e} className="bg-gray-900">{e}</option>
                                                ))}
                                            </select>
                                        </div>
                                    )}
                                    <div>
                                        <label className="block text-xs text-[var(--color-text-muted)] mb-1">Unidades por {empaque.toLowerCase()}</label>
                                        <input
                                            type="number"
                                            inputMode="numeric"
                                            min="0"
                                            step="1"
                                            name="units_per_box"
                                            value={formData.units_per_box || ''}
                                            onChange={cambiarCompra}
                                            placeholder="Ej: 10"
                                            className="glass-input w-full text-sm"
                                        />
                                    </div>
                                    {compraInfo.disponible && (
                                        <div>
                                            <label className="block text-xs text-[var(--color-text-muted)] mb-1">Mínimo de {empaque.toLowerCase()}s</label>
                                            <input
                                                type="number"
                                                inputMode="numeric"
                                                min="0"
                                                step="1"
                                                name="purchase_min_packs"
                                                value={formData.purchase_min_packs || ''}
                                                onChange={cambiarCompra}
                                                placeholder="Ej: 2"
                                                className="glass-input w-full text-sm"
                                            />
                                        </div>
                                    )}
                                </div>
                                {mostrarSugerencia && (
                                    <div className="mt-3 flex items-center justify-between gap-3 rounded-lg bg-amber-500/10 border border-amber-500/20 px-3 py-2">
                                        <span className="text-xs text-[var(--color-text-soft)] leading-snug">
                                            Tus últimas compras: {sug.ultimas.join(', ')}. Sugiere {empaque.toLowerCase()} de <b>{sug.unidades}</b>.
                                        </span>
                                        <button
                                            type="button"
                                            onClick={() => cambiarCompra({ target: { name: 'units_per_box', value: String(sug.unidades) } })}
                                            className="shrink-0 px-3 py-1.5 rounded-lg text-xs font-bold bg-amber-500/20 text-amber-300 hover:bg-amber-500/30 transition-colors"
                                        >
                                            Usar {sug.unidades}
                                        </button>
                                    </div>
                                )}
                            </div>
                        );
                    })()}

                    {/* Camera Scanner Modal for SKU */}
                    {showSkuScanner && (
                        <div className="fixed inset-0 z-[9999] bg-black/80 flex items-center justify-center p-4" onClick={() => setShowSkuScanner(false)}>
                            <div className="bg-[var(--color-surface)] rounded-2xl w-full max-w-sm overflow-hidden" onClick={e => e.stopPropagation()}>
                                <div className="flex items-center justify-between p-4 border-b border-[var(--glass-border)]">
                                    <h3 className="font-bold text-[var(--color-text)] flex items-center gap-2">
                                        <ScanBarcode size={20} className="text-[var(--color-primary)]" />
                                        Escanear SKU
                                    </h3>
                                    <button type="button" onClick={() => setShowSkuScanner(false)} className="p-1 rounded-lg hover:bg-[var(--glass-bg)] text-[var(--color-text-muted)]">
                                        <X size={20} />
                                    </button>
                                </div>
                                <div className="p-4">
                                    <div id={skuScannerContainerId} className="w-full rounded-xl overflow-hidden" />
                                    <p className="text-center text-xs text-[var(--color-text-muted)] mt-3">Apunta la cámara al código de barras</p>
                                </div>
                            </div>
                        </div>
                    )}

                    <div className="grid grid-cols-2 gap-4">
                        <div>
                            <label className="block text-sm text-[var(--color-text-muted)] mb-1">Stock Actual</label>
                            <input
                                type="number"
                                step="any"
                                name="stock"
                                // `??` y no `||`: con `||` un stock 0 se mostraba vacío
                                // al volver a abrir la ficha, y "Guardar" pedía rellenarlo.
                                value={formData.stock ?? ''}
                                onChange={handleChange}
                                className="glass-input w-full"
                                required
                            />
                        </div>
                        <div>
                            <label className="block text-sm text-[var(--color-text-muted)] mb-1">Unidad Medida</label>
                            <select
                                name="unit"
                                value={formData.unit || 'Und'}
                                onChange={handleChange}
                                className="glass-input w-full"
                            >
                                <option value="Und" className="bg-gray-900">Und (Unidad)</option>
                                <option value="Kg" className="bg-gray-900">Kg (Kilogramo)</option>
                                <option value="Caja" className="bg-gray-900">Caja</option>
                                <option value="Lt" className="bg-gray-900">Lt (Litro)</option>
                                <option value="Mt" className="bg-gray-900">Mt (Metro)</option>
                            </select>
                        </div>
                    </div>

                    {/* Unidades de medida: vender el mismo producto por Caja, Display o
                        Pack. Reemplaza al viejo "Unidades por Caja", que era solo un
                        número de referencia y no servía para vender. El stock sigue en
                        unidades. Por ahora solo para productos por unidad. */}
                    {(formData.unit === 'Und' || !formData.unit) && (
                        <div className="rounded-xl p-4 border border-[var(--glass-border)] bg-[var(--glass-bg)] space-y-3">
                            <div>
                                <p className="text-sm font-bold text-[var(--color-text)] flex items-center gap-2">
                                    <Package size={16} className="text-[var(--color-primary)]" /> Unidades de medida
                                </p>
                                <p className="text-xs text-[var(--color-text-muted)] mt-0.5">
                                    Se vende por unidad. Agregá una caja, display o pack para venderlo también así:
                                    en el POS se elige en el carrito o se escanea su código.
                                </p>
                            </div>

                            {productToEdit?.id ? (
                                <>
                                    {presentacionesDe(productToEdit.id).map(pres => (
                                        <div key={pres.id} className="flex items-center gap-2 p-2.5 rounded-lg border border-[var(--glass-border)] bg-[var(--color-surface)]">
                                            <div className="min-w-0 flex-1">
                                                <p className="text-sm font-bold text-[var(--color-text)] truncate">
                                                    {pres.name} <span className="font-normal text-[var(--color-text-muted)]">· {Number(pres.units)} und</span>
                                                </p>
                                                <p className="text-xs text-[var(--color-text-muted)] truncate">
                                                    {formatCurrency(pres.price, currentCurrency)}
                                                    {pres.barcode ? ` · ${pres.barcode}` : ' · sin código'}
                                                    {' · '}{Math.floor((Number(formData.stock) || 0) / Number(pres.units))} armadas
                                                </p>
                                            </div>
                                            <button type="button" onClick={() => setPresentacionEditando(pres)}
                                                className="px-2.5 py-1.5 rounded-lg text-xs font-bold border border-[var(--glass-border)] text-[var(--color-text)] hover:bg-[var(--color-surface-hover)]">
                                                Editar
                                            </button>
                                            <button type="button" title="Borrar"
                                                onClick={async () => {
                                                    if (!window.confirm(`¿Borrar "${pres.name}" de ${Number(pres.units)} und? El producto se sigue vendiendo por unidad.`)) return;
                                                    const r = await deletePresentation(pres.id);
                                                    if (!r?.success) alert(r?.error || 'No se pudo borrar');
                                                }}
                                                className="p-1.5 rounded-lg text-red-400 hover:bg-red-500/10">
                                                <Trash2 size={16} />
                                            </button>
                                        </div>
                                    ))}
                                    <button type="button" onClick={() => setPresentacionEditando('nueva')}
                                        className="w-full py-2.5 rounded-lg border border-dashed border-[var(--color-primary)]/50 text-[var(--color-primary)] text-sm font-bold flex items-center justify-center gap-1.5 hover:bg-[var(--color-primary)]/10">
                                        <Plus size={16} /> Agregar unidad de medida
                                    </button>
                                </>
                            ) : (
                                <p className="text-xs text-[var(--color-text-muted)] italic">
                                    Guardá el producto primero; después vas a poder agregarle cajas o displays.
                                </p>
                            )}
                        </div>
                    )}

                    <PresentacionModal
                        isOpen={!!presentacionEditando}
                        onClose={() => setPresentacionEditando(null)}
                        product={productToEdit?.id ? {
                            id: productToEdit.id,
                            name: formData.name,
                            cost: formData.cost,
                            tax_rate: formData.tax_rate,
                            extra_taxes: otrosImpuestos,
                            stock: formData.stock,
                            price: formData.price,
                        } : null}
                        presentation={presentacionEditando === 'nueva' ? null : presentacionEditando}
                    />

                    {/* Producción: si es insumo (cuánto trae) y su receta si se fabrica.
                        Va antes de Precios a propósito: la receta da el costo, y el
                        costo da el precio. */}
                    {veProduccion && (
                        <ProduccionFicha
                            productId={productToEdit?.id || null}
                            nombre={formData.name}
                            unidad={formData.unit}
                            costo={toNum(formData.cost)}
                            iva={ivaProducto}
                            extras={otrosImpuestos}
                            moneda={currentCurrency}
                            produccion={produccion}
                            onUsarCosto={usarCostoReceta}
                            companyId={activeCompanyId}
                        />
                    )}

                    <div>
                        <label className="block text-sm text-[var(--color-text-muted)] mb-1">Imagen (URL o Archivo)</label>
                        <div className="flex flex-col gap-2">
                            <div className="flex gap-2">
                                <input
                                    type="text"
                                    name="image"
                                    placeholder="https://..."
                                    value={formData.image || ''}
                                    onChange={handleChange}
                                    className="glass-input flex-1"
                                />
                                <label className="cursor-pointer bg-white/10 hover:bg-white/20 p-2 rounded-lg transition-colors flex items-center justify-center border border-white/10">
                                    <span className="text-xs">Subir</span>
                                    <input
                                        type="file"
                                        accept="image/*"
                                        onChange={async (e) => {
                                            const file = e.target.files[0];
                                            if (!file) return;
                                            // Reset para permitir re-seleccionar el mismo archivo
                                            e.target.value = '';

                                            // Validar imagen
                                            const validation = validateImage(file);
                                            if (!validation.valid) {
                                                alert(validation.error);
                                                return;
                                            }

                                            try {
                                                console.log('📸 Comprimiendo imagen...', { name: file.name, type: file.type, size: file.size });
                                                console.time('⏱️ Compresión');

                                                // Comprimir imagen (max 200KB, 800x800px)
                                                const compressedBase64 = await compressImage(file, 200, 800, 800);

                                                console.timeEnd('⏱️ Compresión');

                                                // Guardar en el formulario
                                                setFormData(prev => ({
                                                    ...prev,
                                                    image: compressedBase64
                                                }));

                                                console.log('✅ Imagen comprimida y lista');

                                            } catch (error) {
                                                console.error('❌ Error al comprimir imagen:', error);
                                                alert('Error al procesar la imagen. Intenta con otra.');
                                            }
                                        }}
                                        className="hidden"
                                    />
                                </label>
                            </div>

                            {formData.image && (
                                <div className="mt-2 text-center bg-black/20 rounded-lg p-2 border border-white/5 h-32 flex items-center justify-center">
                                    <img src={formData.image} alt="Preview" className="max-h-full max-w-full object-contain rounded shadow-lg" />
                                </div>
                            )}
                        </div>
                    </div>
                </div>

                {/* RIGHT COLUMN: Pricing & Review */}
                <div className="space-y-4 bg-white/5 p-6 rounded-2xl border border-white/5 h-fit">
                    <h3 className="text-lg font-semibold text-[var(--color-text)] mb-4 flex items-center gap-2">
                        <span className="w-1 h-6 bg-green-400 rounded-full"></span>
                        Precios y Margen
                    </h3>

                    <div className="grid grid-cols-2 gap-4">
                        <div>
                            <label className="block text-sm text-[var(--color-text-muted)] mb-1">Costo ($)</label>
                            <input
                                type="number"
                                step="0.01"
                                name="cost"
                                value={formData.cost || ''}
                                onChange={handleChange}
                                className="glass-input w-full"
                                placeholder="0.00"
                            />
                        </div>
                        <div>
                            <label className="block text-sm text-[var(--color-text-muted)] mb-1">Utilidad (%)</label>
                            <input
                                type="number"
                                step="any"
                                value={marginPercentage}
                                onChange={handleMarginChange}
                                className="glass-input w-full text-green-400 font-bold"
                                placeholder="30"
                            />
                        </div>
                    </div>

                    {/* items-end: en un celular el rótulo de la derecha puede ocupar dos renglones. */}
                    <div className="grid grid-cols-2 gap-4 items-end">
                        <div>
                            <label className="block text-sm text-[var(--color-text-muted)] mb-1">Impuesto / IVA</label>
                            <select
                                name="tax_rate"
                                value={formData.tax_rate || 0}
                                onChange={handleChange}
                                className="glass-input w-full"
                            >
                                {/* Si la tasa del producto no está en la lista, el navegador
                                    mostraría la primera opción (IVA 19%) mientras por debajo se
                                    calcula y se guarda otra: un producto nuevo quedaba con 0%. */}
                                {!tasaEnLista && (
                                    <option value={ivaProducto} className="bg-gray-900">
                                        {ivaProducto > 0 ? `Otra tasa (${ivaProducto}%)` : 'Sin impuesto (0%)'}
                                    </option>
                                )}
                                {taxRates && taxRates.length > 0 && (
                                    taxRates.map((tax, index) => {
                                        if (!tax) return null;
                                        const rate = tax.rate !== undefined && tax.rate !== null ? tax.rate : 0;
                                        const name = tax.name || 'Impuesto';
                                        return (
                                            <option key={tax.id || index} value={rate} className="bg-gray-900">
                                                {name} ({rate}%)
                                            </option>
                                        );
                                    })
                                )}
                            </select>
                        </div>
                        <div>
                            <label className="block text-sm text-[var(--color-text-muted)] mb-1">Costo + IVA ({ivaProducto}%)</label>
                            <div data-prueba="costo-con-iva" className="min-h-[42px] flex items-center rounded-lg border border-dashed border-[var(--glass-border)] px-3 py-2 font-mono font-bold text-[var(--color-text)]">
                                {hayCosto ? formatCurrency(costoConImpuestos(formData.cost, ivaProducto), currentCurrency) : '—'}
                            </div>
                        </div>
                    </div>

                    <OtrosImpuestos
                        extras={otrosImpuestos}
                        costo={formData.cost}
                        iva={ivaProducto}
                        onChange={cambiarOtrosImpuestos}
                    />

                    {/* El costo con todos los impuestos ya está en la última fila de impuestos. */}
                    <div className="text-right space-y-2">
                        <div>
                            <label className="block text-xs text-gray-500 mb-1">Precio Neto Calc.</label>
                            <div data-prueba="precio-neto" className="text-lg font-mono text-[var(--color-text-soft)]">
                                {formatCurrency(costoBase(formData.cost, otrosImpuestos) * (1 + (parseFloat(marginPercentage || 0)) / 100), currentCurrency)}
                            </div>
                        </div>
                    </div>

                    <div className="my-6 border-t border-white/10"></div>

                    <div className="bg-black/20 p-4 rounded-xl border border-white/10 shadow-inner">
                        <label className="block text-sm text-[var(--color-primary)] font-bold mb-2 text-center uppercase tracking-wider">Precio Venta Final</label>
                        <div className="relative">
                            <span className="absolute left-4 top-1/2 -translate-y-1/2 text-gray-500 text-xl font-bold">$</span>
                            <input
                                type="number"
                                step="0.01"
                                name="price"
                                value={formData.price}
                                onChange={handleChange}
                                style={{ fontSize: '42px' }}
                                className="glass-input w-full font-bold text-center !pl-8 text-[var(--color-text)] h-16"
                                required
                            />
                        </div>
                        <p className="text-center text-xs text-gray-500 mt-2">{otrosImpuestos.length > 0 ? 'IVA y otros impuestos incluidos' : 'IVA Incluido'}</p>
                    </div>

                    {/* OFFER SECTION */}
                    <div className={`p-4 rounded-xl border transition-all duration-300 ${formData.is_offer ? 'bg-[var(--color-primary)]/10 border-[var(--color-primary)]' : 'bg-white/5 border-white/10'}`}>
                        <div className="flex justify-between items-center mb-2">
                            <label className="text-[var(--color-text)] font-bold flex items-center gap-2">
                                En Oferta
                                {formData.is_offer && <span className="text-[10px] bg-[var(--color-primary)] text-black px-2 py-0.5 rounded-full font-bold animate-pulse">ACTIVO</span>}
                            </label>
                            <button
                                type="button"
                                onClick={() => setFormData(prev => ({ ...prev, is_offer: !prev.is_offer }))}
                                className={`w-12 h-6 rounded-full flex items-center p-1 transition-all duration-300 ${formData.is_offer ? 'bg-[var(--color-primary)]' : 'bg-gray-600'}`}
                            >
                                <div className={`w-4 h-4 bg-white rounded-full shadow-md transition-all duration-300 ${formData.is_offer ? 'translate-x-6' : 'translate-x-0'}`} />
                            </button>
                        </div>

                        {formData.is_offer && (
                            <div className="mt-4 animate-in slide-in-from-top-2 fade-in duration-300">
                                <label className="block text-sm text-[var(--color-primary)] font-bold mb-1">Precio Oferta</label>
                                <div className="flex items-center gap-2">
                                    <span className="text-[var(--color-primary)] font-bold text-xl shrink-0">$</span>
                                    <input
                                        type="number"
                                        step="0.01"
                                        name="offer_price"
                                        value={formData.offer_price}
                                        onChange={handleChange}
                                        className="glass-input w-full text-xl font-bold text-[var(--color-primary)] border-[var(--color-primary)]/50 focus:border-[var(--color-primary)]"
                                        placeholder="0.00"
                                    />
                                </div>
                                <div className="text-right mt-2 text-xs text-[var(--color-text-muted)]">
                                    Precio Normal: <span className="line-through text-red-400 decoration-red-400">${formData.price}</span>
                                </div>

                                {/* Regla de la oferta: por fecha O por cantidad, una sola. Sin
                                    ninguna, la oferta es permanente: queda hasta apagarla a mano. */}
                                <div className="mt-3 pt-3 border-t border-[var(--color-primary)]/30 space-y-3">
                                    <div className="grid grid-cols-2 gap-2">
                                        {[['fecha', 'Por fecha'], ['cantidad', 'Por cantidad']].map(([modo, label]) => {
                                            const activo = formData.oferta_modo === modo;
                                            return (
                                                <button key={modo} type="button"
                                                    onClick={() => setFormData(prev => ({
                                                        ...prev,
                                                        oferta_modo: prev.oferta_modo === modo ? '' : modo,
                                                        // Al activar "Por fecha" sin fecha cargada, propone 7 días.
                                                        oferta_hasta: modo === 'fecha' && prev.oferta_modo !== 'fecha' && !prev.oferta_hasta ? aInputLocal(finDelDia(7)) : prev.oferta_hasta,
                                                    }))}
                                                    className={`flex items-center justify-between gap-2 px-3 py-2 rounded-lg border text-sm font-bold transition-all ${activo
                                                        ? 'border-[var(--color-primary)] bg-[var(--color-primary)]/15 text-[var(--color-primary)]'
                                                        : 'border-[var(--glass-border)] text-[var(--color-text-muted)]'}`}>
                                                    {label}
                                                    <span className={`w-8 h-4 rounded-full flex items-center p-0.5 transition-all ${activo ? 'bg-[var(--color-primary)]' : 'bg-gray-500'}`}>
                                                        <span className={`w-3 h-3 bg-white rounded-full transition-all ${activo ? 'translate-x-4' : ''}`} />
                                                    </span>
                                                </button>
                                            );
                                        })}
                                    </div>
                                    {!formData.oferta_modo && (
                                        <p className="text-[11px] text-[var(--color-text-muted)]">
                                            Oferta permanente: queda hasta que la apagues.
                                        </p>
                                    )}
                                    {formData.oferta_modo === 'fecha' && (
                                        <div>
                                            <div className="flex flex-wrap gap-1.5 mb-2">
                                                {[['Hoy', 0], ['3 días', 3], ['7 días', 7]].map(([label, dias]) => (
                                                    <button key={label} type="button"
                                                        onClick={() => setFormData(prev => ({ ...prev, oferta_hasta: aInputLocal(finDelDia(dias)) }))}
                                                        className={`px-2.5 py-1 rounded-lg text-xs font-bold border ${formData.oferta_hasta === aInputLocal(finDelDia(dias))
                                                            ? 'border-[var(--color-primary)] bg-[var(--color-primary)]/15 text-[var(--color-primary)]'
                                                            : 'border-[var(--glass-border)] text-[var(--color-text-muted)]'}`}>
                                                        {label}
                                                    </button>
                                                ))}
                                            </div>
                                            <input type="datetime-local" value={formData.oferta_hasta || ''}
                                                onChange={e => setFormData(prev => ({ ...prev, oferta_hasta: e.target.value }))}
                                                className="glass-input w-full text-sm" />
                                            <p className="text-[11px] text-[var(--color-text-muted)] mt-1">A esa hora se apaga sola, acá y en la tienda.</p>
                                        </div>
                                    )}
                                    {formData.oferta_modo === 'cantidad' && (
                                        <div>
                                            <input type="number" min="1" step="any" inputMode="decimal" value={formData.oferta_unidades || ''}
                                                onChange={e => setFormData(prev => ({ ...prev, oferta_unidades: e.target.value }))}
                                                placeholder="Unidades en oferta, ej: 10" className="glass-input w-full text-sm" />
                                            <p className="text-[11px] text-[var(--color-text-muted)] mt-1">
                                                {inicialRef.current?.oferta_modo === 'cantidad'
                                                    ? 'Las que QUEDAN a precio de oferta, en el local y en la web. Si no lo cambiás, sigue contando sola.'
                                                    : 'Las primeras que se vendan, en el local y en la web, van a precio de oferta; al llegar, se apaga sola.'}
                                            </p>
                                        </div>
                                    )}
                                    {productToEdit?.id && resumenOferta(reglasOferta?.[String(productToEdit.id)]) && (
                                        <p className="text-xs font-bold text-[var(--color-primary)]">
                                            Ahora: {resumenOferta(reglasOferta?.[String(productToEdit.id)])}
                                        </p>
                                    )}
                                </div>
                            </div>
                        )}
                    </div>

                    {/* SCALE GROUP ID */}
                    <div className="mt-4 bg-black/20 p-4 rounded-xl border border-white/10">
                        <label className="block text-sm font-medium text-[var(--color-text-soft)] mb-1">
                            ID Grupo de Escala (Opcional)
                        </label>
                        <div className="flex gap-2">
                            <input
                                type="text"
                                name="scale_group_id"
                                value={formData.scale_group_id || ''}
                                onChange={handleChange}
                                placeholder="Ej: LIMPIADOR-500ML"
                                className="glass-input w-full"
                            />
                        </div>
                        <p className="text-[10px] text-gray-500 mt-1">
                            Productos con el mismo ID sumarán sus cantidades para aplicar el precio mayorista.
                        </p>
                    </div>

                    {/* ALERT SETTINGS SECTION */}
                    {can('alerts.manage') && (
                    <div className={`mt-4 p-4 rounded-xl border transition-all duration-300 ${alertConfig.is_active ? 'bg-amber-500/10 border-amber-500/30' : 'bg-black/20 border-white/10'}`}>
                        <div className="flex justify-between items-center mb-2">
                            <label className="text-[var(--color-text)] font-bold flex items-center gap-2">
                                <Bell size={16} className={alertConfig.is_active ? 'text-amber-400' : 'text-gray-500'} />
                                Alerta de Stock
                                {alertConfig.is_active && <span className="text-[10px] bg-amber-500 text-black px-2 py-0.5 rounded-full font-bold">ACTIVO</span>}
                            </label>
                            <button
                                type="button"
                                onClick={() => setAlertConfig(prev => ({ ...prev, is_active: !prev.is_active }))}
                                className={`w-12 h-6 rounded-full flex items-center p-1 transition-all duration-300 ${alertConfig.is_active ? 'bg-amber-500' : 'bg-gray-600'}`}
                            >
                                <div className={`w-4 h-4 bg-white rounded-full shadow-md transition-all duration-300 ${alertConfig.is_active ? 'translate-x-6' : 'translate-x-0'}`} />
                            </button>
                        </div>

                        {alertConfig.is_active && (
                            <div className="mt-3 space-y-3 animate-in slide-in-from-top-2 fade-in duration-300">
                                <div className="grid grid-cols-2 gap-3">
                                    <div>
                                        <label className="block text-xs text-amber-400 mb-1">Stock Mínimo</label>
                                        <input
                                            type="number"
                                            value={alertConfig.min_stock}
                                            onChange={(e) => setAlertConfig(prev => ({ ...prev, min_stock: e.target.value }))}
                                            className="glass-input w-full text-sm"
                                            min="0"
                                            step="1"
                                        />
                                        <p className="text-[10px] text-gray-500 mt-0.5">Alerta baja</p>
                                    </div>
                                    <div>
                                        <label className="block text-xs text-red-400 mb-1">Stock Crítico</label>
                                        <input
                                            type="number"
                                            value={alertConfig.critical_stock}
                                            onChange={(e) => setAlertConfig(prev => ({ ...prev, critical_stock: e.target.value }))}
                                            className="glass-input w-full text-sm"
                                            min="0"
                                            step="1"
                                        />
                                        <p className="text-[10px] text-gray-500 mt-0.5">Alerta crítica</p>
                                    </div>
                                </div>

                                <div>
                                    <label className="block text-xs text-[var(--color-text-muted)] mb-1">Prioridad</label>
                                    <select
                                        value={alertConfig.priority}
                                        onChange={(e) => setAlertConfig(prev => ({ ...prev, priority: e.target.value }))}
                                        className="glass-input w-full text-sm"
                                    >
                                        <option value="normal" className="bg-gray-900">Normal</option>
                                        <option value="important" className="bg-gray-900">Importante</option>
                                        <option value="critical" className="bg-gray-900">Crítico</option>
                                    </select>
                                </div>

                                <div className="grid grid-cols-2 gap-3">
                                    <div className="flex items-center gap-2">
                                        <input
                                            type="checkbox"
                                            checked={alertConfig.notify_system}
                                            onChange={(e) => setAlertConfig(prev => ({ ...prev, notify_system: e.target.checked }))}
                                            className="w-4 h-4 accent-amber-500"
                                        />
                                        <span className="text-xs text-[var(--color-text-soft)]">Notificación sistema</span>
                                    </div>
                                    <div className="flex items-center gap-2">
                                        <input
                                            type="checkbox"
                                            checked={alertConfig.notify_whatsapp}
                                            onChange={(e) => setAlertConfig(prev => ({ ...prev, notify_whatsapp: e.target.checked }))}
                                            className="w-4 h-4 accent-green-500"
                                        />
                                        <span className="text-xs text-[var(--color-text-soft)]">WhatsApp</span>
                                    </div>
                                </div>

                                <div>
                                    <label className="block text-xs text-[var(--color-text-muted)] mb-1">Cooldown (horas)</label>
                                    <input
                                        type="number"
                                        value={alertConfig.cooldown_hours}
                                        onChange={(e) => setAlertConfig(prev => ({ ...prev, cooldown_hours: e.target.value }))}
                                        className="glass-input w-full text-sm"
                                        min="1"
                                        max="168"
                                    />
                                    <p className="text-[10px] text-gray-500 mt-0.5">Tiempo mínimo entre alertas repetidas</p>
                                </div>
                            </div>
                        )}
                    </div>
                    )}

                    {/* AVAILABILITY / PREORDERS SECTION (Only shows specific options if enabled) */}
                    {canPreorders && (formData.sale_mode === 'preorder_only' || formData.sale_mode === 'both') && (
                        <div className="mt-6 border-t border-white/10 pt-6">
                            <h3 className="text-lg font-semibold text-[var(--color-text)] mb-4 flex items-center gap-2">
                                <span className="w-1 h-6 bg-orange-400 rounded-full"></span>
                                Configuración de Encargos
                            </h3>

                            <div className="space-y-4">
                                {/* Se solicita en */}
                                <div>
                                    <label className="block text-sm text-[var(--color-text-muted)] mb-1">Se solicita en (producción)</label>
                                    <select
                                        name="preorder_unit"
                                        value={formData.preorder_unit || ''}
                                        onChange={handleChange}
                                        className="glass-input w-full"
                                    >
                                        <option value="" className="bg-gray-900">Usar unidad normal ({formData.unit || 'Und'})</option>
                                        <option value="Und" className="bg-gray-900">Unidades</option>
                                        <option value="Kg" className="bg-gray-900">Kg</option>
                                        <option value="Docena" className="bg-gray-900">Docena</option>
                                        <option value="Bandeja" className="bg-gray-900">Bandeja</option>
                                        <option value="Porción" className="bg-gray-900">Porción</option>
                                    </select>
                                    <p className="text-[10px] text-gray-500 mt-1">Cómo el cliente pide el producto (ej: "10 unidades").</p>
                                </div>

                                {/* Se cobra en */}
                                <div>
                                    <label className="block text-sm text-[var(--color-text-muted)] mb-1">Se cobra en (al entregar)</label>
                                    <div className="flex gap-2 mb-2">
                                        {[{ value: 'unit', label: 'Por unidad' }, { value: 'kg', label: 'Por kilo' }].map(opt => (
                                            <button
                                                key={opt.value}
                                                type="button"
                                                onClick={() => setFormData(prev => ({ ...prev, preorder_billing_unit: opt.value }))}
                                                className={cn("flex-1 py-2 rounded-xl text-sm font-bold transition-all border",
                                                    formData.preorder_billing_unit === opt.value
                                                        ? "bg-orange-400/20 text-orange-300 border-orange-400/50"
                                                        : "bg-black/20 text-[var(--color-text-muted)] border-white/10 hover:border-orange-400/30"
                                                )}
                                            >
                                                {opt.label}
                                            </button>
                                        ))}
                                    </div>
                                    <p className="text-[10px] text-gray-500">
                                        {formData.preorder_billing_unit === 'kg'
                                            ? "Se pesará el producto al momento de la entrega para cobrar el valor exacto."
                                            : "Se cobrará según la cantidad solicitada."}
                                    </p>
                                </div>

                                {/* Precio Base vs Especial */}
                                <div className="bg-black/20 p-3 rounded-xl border border-white/10 space-y-3">
                                    <div className="flex justify-between items-center">
                                        <div>
                                            <label className="text-[var(--color-text)] font-bold text-sm">Usar precio de venta</label>
                                            <p className="text-[10px] text-gray-500">
                                                Reutilizar el precio normal ({formatCurrency(
                                                    (formData.is_offer && formData.offer_price > 0) ? parseFloat(formData.offer_price) : parseFloat(formData.price || 0),
                                                    currentCurrency
                                                )})
                                            </p>
                                        </div>
                                        <button
                                            type="button"
                                            onClick={() => setFormData(prev => ({ ...prev, preorder_use_base_price: !prev.preorder_use_base_price }))}
                                            className={`w-12 h-6 rounded-full flex items-center p-1 transition-all duration-300 ${formData.preorder_use_base_price ? 'bg-green-500' : 'bg-gray-600'}`}
                                        >
                                            <div className={`w-4 h-4 bg-white rounded-full shadow-md transition-all duration-300 ${formData.preorder_use_base_price ? 'translate-x-6' : 'translate-x-0'}`} />
                                        </button>
                                    </div>

                                    {!formData.preorder_use_base_price && (
                                        <div className="animate-in slide-in-from-top-2 pt-2 border-t border-white/10">
                                            <label className="block text-sm text-[var(--color-text-muted)] mb-1">
                                                Precio especial para encargo ({formData.preorder_billing_unit === 'kg' ? '$/kg' : '$/unidad'})
                                            </label>
                                            <div className="relative">
                                                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500 font-bold">$</span>
                                                <input
                                                    type="number"
                                                    name="preorder_price_per_kg"
                                                    value={formData.preorder_price_per_kg}
                                                    onChange={handleChange}
                                                    placeholder="0"
                                                    className="glass-input w-full !pl-8"
                                                />
                                            </div>
                                        </div>
                                    )}
                                </div>

                                {/* Peso aproximado (Only if Request=Unit AND Billing=Kg) */}
                                {(formData.preorder_billing_unit === 'kg' && (!formData.preorder_unit || formData.preorder_unit === 'Und')) && (
                                    <div className="animate-in slide-in-from-top-2">
                                        <label className="block text-sm text-[var(--color-text-muted)] mb-1">⚖️ Peso aproximado por unidad (gramos)</label>
                                        <div className="relative">
                                            <input
                                                type="number"
                                                name="preorder_gram_per_unit"
                                                value={formData.preorder_gram_per_unit}
                                                onChange={handleChange}
                                                placeholder="Ej: 110"
                                                className="glass-input w-full pr-8"
                                            />
                                            <span className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-500 text-sm">g</span>
                                        </div>
                                        <p className="text-[10px] text-orange-400 mt-1">Necesario para calcular el total aproximado (unidades × peso).</p>
                                    </div>
                                )}

                                {/* Allow Item Notes */}
                                <div className="flex justify-between items-center bg-black/20 p-3 rounded-xl border border-white/10">
                                    <div>
                                        <label className="text-[var(--color-text)] font-bold text-sm">Permitir notas por item</label>
                                        <p className="text-[10px] text-gray-500">Ej: "sin sal", "rebanado grueso"</p>
                                    </div>
                                    <button
                                        type="button"
                                        onClick={() => setFormData(prev => ({ ...prev, allow_item_notes: !prev.allow_item_notes }))}
                                        className={`w-12 h-6 rounded-full flex items-center p-1 transition-all duration-300 ${formData.allow_item_notes ? 'bg-orange-400' : 'bg-gray-600'}`}
                                    >
                                        <div className={`w-4 h-4 bg-white rounded-full shadow-md transition-all duration-300 ${formData.allow_item_notes ? 'translate-x-6' : 'translate-x-0'}`} />
                                    </button>
                                </div>
                            </div>
                        </div>
                    )}

                    {/* PRICE RANGES SECTION (Wholesale) */}
                    <div className="mt-6 border-t border-white/10 pt-6">
                        <div className="flex items-center justify-between mb-4">
                            <h3 className="text-lg font-semibold text-[var(--color-text)] flex items-center gap-2">
                                <span className="w-1 h-6 bg-purple-500 rounded-full"></span>
                                Precios por Escala (Mayoreo)
                            </h3>
                            <button
                                type="button"
                                disabled={!puedeAgregarTramo(formData.price_ranges || [])}
                                title={puedeAgregarTramo(formData.price_ranges || []) ? undefined : 'Para otro tramo, poné "hasta" en el último'}
                                onClick={() => {
                                    // "Desde" automático: 2 el primero (1 es la venta normal), o el "hasta" anterior + 1.
                                    setFormData(prev => ({
                                        ...prev,
                                        price_ranges: [
                                            ...(prev.price_ranges || []),
                                            { min: desdeSiguiente(prev.price_ranges || []), max: '', margin: '', price: '' }
                                        ]
                                    }));
                                }}
                                className="flex items-center gap-2 px-3 py-1.5 bg-purple-500/20 hover:bg-purple-500/30 text-purple-300 rounded-lg text-sm transition-colors border border-purple-500/30 disabled:opacity-40"
                            >
                                <Plus size={16} />
                                Agregar Rango
                            </button>
                        </div>

                        <div className="space-y-3">
                            {(formData.price_ranges || []).map((range, index) => (
                                <div key={index} className="grid grid-cols-12 gap-2 items-center bg-black/20 p-3 rounded-xl border border-white/5 hover:border-white/10 transition-colors">
                                    {/* Range */}
                                    <div className="col-span-4 flex items-center gap-2">
                                        <div className="flex-1">
                                            <label className="text-[10px] text-gray-500 block mb-0.5">Min</label>
                                            <input
                                                type="number"
                                                value={range.min}
                                                onChange={(e) => {
                                                    const newRanges = [...(formData.price_ranges || [])];
                                                    newRanges[index] = { ...newRanges[index], min: e.target.value };
                                                    setFormData(prev => ({ ...prev, price_ranges: newRanges }));
                                                }}
                                                className="glass-input w-full py-1 px-2 text-sm"
                                                placeholder="1"
                                            />
                                        </div>
                                        <span className="text-gray-600 mt-4">-</span>
                                        <div className="flex-1">
                                            <label className="text-[10px] text-gray-500 block mb-0.5">Máx</label>
                                            <input
                                                type="number"
                                                value={range.max}
                                                onChange={(e) => {
                                                    // El "desde" del tramo siguiente sigue a este "hasta".
                                                    const newRanges = encadenarHasta(formData.price_ranges || [], index, e.target.value);
                                                    setFormData(prev => ({ ...prev, price_ranges: newRanges }));
                                                }}
                                                className="glass-input w-full py-1 px-2 text-sm"
                                                placeholder="∞"
                                            />
                                        </div>
                                    </div>

                                    {/* Margin */}
                                    <div className="col-span-3">
                                        <label className="text-[10px] text-gray-500 block mb-0.5">Utilidad %</label>
                                        <div className="relative">
                                            <input
                                                type="number"
                                                step="any"
                                                value={range.margin}
                                                onChange={(e) => {
                                                    const val = e.target.value;
                                                    const newRanges = [...(formData.price_ranges || [])];
                                                    const cost = parseFloat(formData.cost);

                                                    let price = '';
                                                    if (cost > 0 && val !== '') {
                                                        price = precioDesdeMargen(cost, val, formData.tax_rate, otrosImpuestos).toFixed(2);
                                                    }

                                                    newRanges[index] = { ...newRanges[index], margin: val, price: price };
                                                    setFormData(prev => ({ ...prev, price_ranges: newRanges }));
                                                }}
                                                className="glass-input w-full py-1 px-2 text-sm text-green-400 font-bold pr-6"
                                                placeholder="30"
                                            />
                                            <span className="absolute right-2 top-1/2 -translate-y-1/2 text-xs text-gray-500">%</span>
                                        </div>
                                    </div>

                                    {/* Price */}
                                    <div className="col-span-4">
                                        <label className="text-[10px] text-gray-500 block mb-0.5">Precio Final (con IVA)</label>
                                        <div className="relative">
                                            <span className="absolute left-2 top-1/2 -translate-y-1/2 text-xs text-gray-500">$</span>
                                            <input
                                                type="number"
                                                step="0.01"
                                                value={range.price}
                                                onChange={(e) => {
                                                    const val = e.target.value;
                                                    const newRanges = [...(formData.price_ranges || [])];
                                                    const cost = parseFloat(formData.cost);

                                                    let margin = '';
                                                    if (cost > 0 && val !== '') {
                                                        margin = margenDesdePrecio(val, cost, formData.tax_rate, otrosImpuestos).toFixed(2);
                                                    }

                                                    newRanges[index] = { ...newRanges[index], price: val, margin: margin };
                                                    setFormData(prev => ({ ...prev, price_ranges: newRanges }));
                                                }}
                                                className="glass-input w-full py-1 px-2 text-sm !pl-5 font-bold text-[var(--color-text)]"
                                                placeholder="0.00"
                                            />
                                        </div>
                                    </div>

                                    {/* Delete */}
                                    <div className="col-span-1 flex items-end justify-center pb-1">
                                        <button
                                            type="button"
                                            onClick={() => {
                                                const newRanges = (formData.price_ranges || []).filter((_, i) => i !== index);
                                                setFormData(prev => ({ ...prev, price_ranges: newRanges }));
                                            }}
                                            className="text-red-400 hover:text-red-300 hover:bg-red-400/10 p-1.5 rounded-lg transition-colors"
                                        >
                                            <Trash2 size={16} />
                                        </button>
                                    </div>
                                    {erroresTramos[index] && (
                                        <p className="col-span-12 text-xs text-red-400">{erroresTramos[index]}</p>
                                    )}
                                </div>
                            ))}
                            {(formData.price_ranges || []).length === 0 && (
                                <div className="text-center py-6 text-gray-600 text-sm border border-dashed border-white/5 rounded-xl">
                                    No hay precios mayoristas configurados
                                </div>
                            )}
                        </div>
                    </div>

                    <div className="pt-4 flex gap-3 justify-end mt-8">
                        <button
                            type="button"
                            onClick={onClose}
                            className="px-6 py-3 rounded-xl hover:bg-white/10 text-[var(--color-text)] transition-colors"
                        >
                            Cancelar
                        </button>
                        <button
                            type="submit"
                            className="btn-primary py-3 px-8 text-lg shadow-lg hover:shadow-[0_0_20px_rgba(0,240,255,0.4)] transition-all"
                        >
                            Guardar
                        </button>
                    </div>
                </div>
            </form>
        </div>
    );

    if (isInline) return content;

    return (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4 overflow-y-auto">
            {content}
        </div>
    );
};

export default ProductModal;
