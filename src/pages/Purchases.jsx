import React, { useState, useEffect, useRef } from 'react';
import { useStore } from '../store/useStore';
import { Search, Plus, Save, Trash2, ShoppingCart, PackagePlus, Edit, X, ArrowLeft, Paperclip, ScanBarcode, Layers } from 'lucide-react';
import ProductModal from '../components/ProductModal';
import EscalaCompraEditor from '../components/EscalaCompraEditor';
import { usePermissions } from '../hooks/usePermissions';
import AsyncButton from '../components/AsyncButton';
import { toast } from '../lib/toast';
import { reportCall } from '../lib/dataApi';
import { paraLaCompra, totalesDeCompra } from '../lib/pedidoFactura';
import { formatCurrency } from '../utils/formatCurrency';
import { aInputLocal, deInputLocal, finDelDia, resumenOferta } from '../lib/ofertas';
import SaleDe from '../components/finance/SaleDe';
import { useSaleDe, paraServidor, revisarSaleDe } from '../lib/saleDe';

/**
 * El botón de "Precios" de un renglón: muestra si el producto tiene escala de
 * mayoreo o cajas que revisar con el costo nuevo, y si ya se revisaron.
 */
function BotonPreciosRenglon({ item, contexto, cajas, onAbrir }) {
    const tieneEscala = Array.isArray(contexto?.priceRanges) && contexto.priceRanges.length > 0;
    const tieneCajas = cajas.length > 0;
    const revisado = !!item.cambiosPrecios;
    if (!tieneEscala && !tieneCajas && !revisado) return null;
    const costoCambio = contexto?.costoAnterior > 0 && Math.abs(Number(item.cost) - Number(contexto.costoAnterior)) >= 0.5;
    const etiqueta = [tieneEscala && 'escala', tieneCajas && `${cajas.length} ${cajas.length === 1 ? 'caja' : 'cajas'}`].filter(Boolean).join(' · ');
    // Lo que de verdad se va a aplicar al guardar, no un "Revisado" genérico: en la
    // compra #1788 un renglón decía "Revisado" con solo la oferta adentro, y la
    // escala que se creía borrada siguió viva. Así se ve antes de guardar.
    const cp = item.cambiosPrecios || {};
    const nCajas = (cp.presentaciones?.length || 0) + (cp.nuevas?.length || 0);
    const aplicara = [
        cp.oferta && (cp.oferta.activa ? `oferta ${formatCurrency(cp.oferta.precio, useStore.getState().currentCurrency)}` : 'sin oferta'),
        Array.isArray(cp.priceRanges) && (cp.priceRanges.length ? `escala ${cp.priceRanges.length} ${cp.priceRanges.length === 1 ? 'tramo' : 'tramos'}` : 'escala borrada'),
        nCajas > 0 && `${nCajas} ${nCajas === 1 ? 'caja' : 'cajas'}`,
    ].filter(Boolean).join(' · ');
    return (
        <button
            type="button"
            onClick={onAbrir}
            title={revisado ? `Al guardar la compra se aplica: ${aplicara || 'nada'}${tieneEscala && !Array.isArray(cp.priceRanges) ? ' (la escala queda como está)' : ''}` : 'Revisar escala y cajas con el costo nuevo'}
            className={`px-2 py-1 rounded-md text-[11px] font-bold border flex items-center gap-1 whitespace-nowrap ${revisado
                ? 'bg-green-500/15 border-green-500/40 text-green-400'
                : costoCambio
                    ? 'bg-amber-500/15 border-amber-500/40 text-amber-400'
                    : 'bg-[var(--glass-bg)] border-[var(--glass-border)] text-[var(--color-text-muted)]'}`}
        >
            <Layers size={13} /> {revisado ? (aplicara || 'Revisado') : etiqueta}
        </button>
    );
}

// ── Borrador de la compra ────────────────────────────────────────────────
//
// Una factura larga se carga de a poco, y salir a otro menú a mitad de camino
// la perdía entera: al volver, Compras arrancaba vacía. Ahora lo que se está
// cargando (renglones, proveedor, número, el producto a medio cargar) se guarda
// solo en este equipo mientras se escribe, y vuelve al entrar de nuevo —
// también tras recargar o cerrar la app—. Se borra al guardar la compra o con
// "Descartar".
//
// Es por equipo y por usuario/empresa: no viaja al servidor ni lo ve otra caja.
// Las fotos no se guardan (pesan y localStorage es chico); el comprobante
// adjunto tampoco.
const claveDeBorrador = (companyId, userId) => `posveci:borradorCompra:${companyId || 'sin'}:${userId || 'sin'}`;
const nuevaClaveCompra = () => ((typeof crypto !== 'undefined' && crypto.randomUUID)
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.floor(Math.random() * 1e9)}`);
const sinFoto = (o) => {
    if (!o || typeof o !== 'object') return o;
    const { image, ...resto } = o;
    return typeof image === 'string' && image.startsWith('http') ? o : resto;
};
function leerBorrador(clave) {
    try {
        // "Pasar a Compra" desde un pedido manda: el usuario eligió cargar ese.
        if (sessionStorage.getItem('compraDesdePedido')) return null;
        const b = JSON.parse(localStorage.getItem(clave) || 'null');
        return b && b.v === 1 ? b : null;
    } catch {
        return null;
    }
}
const ENTRADA_VACIA = { cost: '', price: '', quantity: '1', total: '', margin: '', sku: '', tax: 0, expiryDate: '', batchNumber: '' };
const cabeceraVacia = () => ({
    supplierId: '', invoiceNumber: '', date: new Date().toISOString().split('T')[0],
    isCredit: false, creditDays: '', expiryDate: '', deposit: '', paymentMethod: 'Efectivo', observation: '', document: null,
});

const Purchases = () => {
    const { products, suppliers, addPurchase, addProduct, searchProductsForDropdown, fetchProductImage, activeCompanyId, setSupplierOrderStatus, productPresentations, currentUser, reglasOferta } = useStore();
    const claveBorrador = claveDeBorrador(activeCompanyId, currentUser?.id);
    const [borrador] = useState(() => leerBorrador(claveBorrador));
    // Aviso de "se recuperó la compra": solo si de verdad había algo cargado.
    const [recuperada, setRecuperada] = useState(() => !!(borrador?.invoiceItems?.length || borrador?.selectedProduct));

    // Lo que hace falta para revisar los precios de cada renglón: la escala de
    // mayoreo actual, el costo de antes de esta compra y los códigos con que el
    // proveedor nombra al producto. Se trae una vez por producto.
    const [contextoPrecios, setContextoPrecios] = useState({});
    const cajasDe = (productId) => (productPresentations || []).filter(p => String(p.product_id) === String(productId));
    const { can } = usePermissions();
    const [isProductModalOpen, setIsProductModalOpen] = useState(false);
    const [isMobileDetailsOpen, setIsMobileDetailsOpen] = useState(false);
    const [showCameraScanner, setShowCameraScanner] = useState(false);
    const scannerRef = useRef(null);
    const scannerContainerId = 'purchases-barcode-scanner';

    useEffect(() => {
        if (!showCameraScanner) return;
        let scanner = null;
        (async () => {
            const { Html5Qrcode } = await import('html5-qrcode');
            scanner = new Html5Qrcode(scannerContainerId);
            scannerRef.current = scanner;
            await scanner.start(
                { facingMode: 'environment' },
                { fps: 10, qrbox: { width: 250, height: 150 } },
                (decoded) => {
                    setSearchTerm(decoded);
                    setShowCameraScanner(false);
                },
                () => {}
            );
        })().catch(() => {});
        return () => {
            if (scanner && scanner.isScanning) scanner.stop().catch(() => {});
            scannerRef.current = null;
        };
    }, [showCameraScanner]);

    // Left Column: Product Entry
    const [searchTerm, setSearchTerm] = useState(() => borrador?.searchTerm || '');
    const [selectedProduct, setSelectedProduct] = useState(() => borrador?.selectedProduct || null);
    // Escala y cajas revisadas para el renglón que se está cargando en el panel.
    // Viajan con el renglón al agregarlo y se aplican al guardar la compra.
    const [cambiosForm, setCambiosForm] = useState(() => borrador?.cambiosForm || null);
    // Cada vez que se elige (o se vuelve a elegir) un producto, el editor de
    // escala arranca de cero: sin esto, elegir el mismo producto otra vez
    // conservaba los tramos a medio cargar de antes.
    const [sesionEditor, setSesionEditor] = useState(0);
    // Esta pantalla arma DOS vistas (celular y escritorio) y esconde una con CSS.
    // Los campos controlados no sufren, pero el editor de escala guarda su propio
    // estado: montado en las dos, la copia escondida —que no vio los cambios—
    // avisaba "sin cambios" cada vez que se tocaba el costo, y la compra salía sin
    // la escala editada. Se encontró revisando la compra #1788 (16-oct-2026) y se
    // reprodujo en la vista celular. Ahora el editor vive en una sola vista.
    // 64rem = el `lg` de Tailwind, el mismo corte que esconde una u otra.
    const [esEscritorio, setEsEscritorio] = useState(() => typeof window !== 'undefined' && !!window.matchMedia?.('(min-width: 64rem)').matches);
    useEffect(() => {
        const mq = window.matchMedia?.('(min-width: 64rem)');
        if (!mq) return undefined;
        const h = (e) => setEsEscritorio(e.matches);
        mq.addEventListener('change', h);
        return () => mq.removeEventListener('change', h);
    }, []);
    // Oferta del producto puesta desde la compra: { activa, precio }, o null si
    // no se tocó. Como la escala, se aplica recién al guardar la compra.
    const [ofertaForm, setOfertaForm] = useState(() => borrador?.ofertaForm || null);
    // Clave de la compra (migración 0031): una por compra en curso, guardada con
    // el borrador. Los reintentos —también después de salir y volver— mandan la
    // misma, y el servidor no la duplica. Se renueva al guardar o descartar.
    const claveCompra = useRef(borrador?.claveCompra || nuevaClaveCompra());
    // De qué cuenta de Fondos sale lo que se paga al guardar (Fondos, Fase 2): al
    // contado, el total; a crédito, el abono inicial. Se vuelve a pedir después de
    // cada compra (la caja pudo cerrarse entremedio).
    const [vueltaSaleDe, setVueltaSaleDe] = useState(0);
    const opcionesSaleDe = useSaleDe(activeCompanyId, vueltaSaleDe + 1);
    const [saleDe, setSaleDe] = useState('fuera');
    useEffect(() => {
        if (!opcionesSaleDe.cargando) setSaleDe(opcionesSaleDe.porDefecto);
    }, [opcionesSaleDe.cargando, opcionesSaleDe.porDefecto]);
    const [entryForm, setEntryForm] = useState(() => borrador?.entryForm || ENTRADA_VACIA);

    // Right Column: Invoice Details
    const [invoiceData, setInvoiceData] = useState(() => (borrador?.invoiceData
        ? { ...cabeceraVacia(), ...borrador.invoiceData, document: null }
        : cabeceraVacia()));
    const [invoiceItems, setInvoiceItems] = useState(() => (Array.isArray(borrador?.invoiceItems) ? borrador.invoiceItems : []));

    // Contexto de precios de los productos nuevos en la factura (escala, costo
    // anterior, códigos del proveedor). Una consulta por tanda, no por renglón.
    useEffect(() => {
        const faltan = [...new Set([...invoiceItems.map(i => i.id), selectedProduct?.id].filter(id => id && !contextoPrecios[String(id)]))];
        if (!faltan.length || !activeCompanyId) return;
        let vivo = true;
        reportCall(activeCompanyId, 'productosParaCompra', { ids: faltan })
            .then(rows => {
                if (!vivo || !Array.isArray(rows)) return;
                setContextoPrecios(prev => {
                    const n = { ...prev };
                    for (const p of rows) {
                        let escala = [];
                        try { escala = p.price_ranges ? (typeof p.price_ranges === 'string' ? JSON.parse(p.price_ranges) : p.price_ranges) : []; } catch { escala = []; }
                        n[String(p.id)] = {
                            priceRanges: Array.isArray(escala) ? escala : [],
                            costoAnterior: Number(p.cost) || 0,
                            codigos: p.codigos_proveedor || '',
                            enOferta: p.is_offer === 1 || p.is_offer === true,
                            precioOferta: Number(p.offer_price) || 0,
                            unidad: p.unit || 'Und',
                            unitsPerBox: Number(p.units_per_box) || 0,
                        };
                    }
                    return n;
                });
            })
            .catch(() => { /* sin contexto el renglón sigue funcionando; solo no ofrece revisar precios */ });
        return () => { vivo = false; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [invoiceItems, selectedProduct, activeCompanyId]);

    // Derived
    // Derived
    const [filteredProducts, setFilteredProducts] = useState([]);

    // Precarga desde "Pasar a Compra" (Pedidos Realizados). Trae proveedor,
    // productos, cantidades y costos ya cargados: al recibir la mercadería solo
    // hay que revisar precios y guardar, en vez de tipear la factura entera.
    const [desdePedido, setDesdePedido] = useState(() => borrador?.desdePedido || null);

    // Guardado automático del borrador (ver arriba). Sin nada cargado, se borra.
    // Si cambió la empresa o el usuario con la pantalla abierta, lo que hay en
    // pantalla es de la anterior: no se escribe en la clave de la nueva.
    const claveInicial = useRef(claveBorrador);
    useEffect(() => {
        if (claveBorrador !== claveInicial.current) return;
        try {
            if (!invoiceItems.length && !selectedProduct) {
                localStorage.removeItem(claveBorrador);
                return;
            }
            localStorage.setItem(claveBorrador, JSON.stringify({
                v: 1,
                guardado: Date.now(),
                invoiceItems: invoiceItems.map(sinFoto),
                invoiceData: { ...invoiceData, document: null },
                desdePedido,
                selectedProduct: sinFoto(selectedProduct),
                searchTerm: selectedProduct ? searchTerm : '',
                entryForm, cambiosForm, ofertaForm,
                claveCompra: claveCompra.current,
            }));
        } catch { /* sin espacio o almacenamiento bloqueado: se sigue sin borrador */ }
    }, [claveBorrador, invoiceItems, invoiceData, desdePedido, selectedProduct, searchTerm, entryForm, cambiosForm, ofertaForm]);

    const descartarBorrador = () => {
        if (invoiceItems.length && !window.confirm(`¿Descartar la compra en curso (${invoiceItems.length} ${invoiceItems.length === 1 ? 'producto' : 'productos'})?`)) return;
        setInvoiceItems([]);
        setInvoiceData(cabeceraVacia());
        setDesdePedido(null);
        setSelectedProduct(null);
        setSearchTerm('');
        setEntryForm(ENTRADA_VACIA);
        setCambiosForm(null);
        setOfertaForm(null);
        claveCompra.current = nuevaClaveCompra();
        setRecuperada(false);
    };
    const avisoRecuperada = recuperada && (invoiceItems.length > 0 || selectedProduct) ? (
        <div className="mb-4 px-3 py-2 rounded-lg bg-amber-500/10 border border-amber-500/40 text-xs text-amber-400 flex flex-wrap items-center gap-2">
            <span className="flex-1 min-w-[12rem]">
                Se recuperó la compra que estabas cargando{invoiceItems.length ? ` (${invoiceItems.length} ${invoiceItems.length === 1 ? 'producto' : 'productos'})` : ''}.
            </span>
            <button type="button" onClick={() => setRecuperada(false)} className="px-2 py-1 rounded-md font-bold border border-amber-500/40">Seguir</button>
            <button type="button" onClick={descartarBorrador} className="px-2 py-1 rounded-md font-bold border border-red-500/40 text-red-400">Descartar</button>
        </div>
    ) : null;
    // Renglones de la factura que no llegaron al inventario. Se muestran en un
    // cuadro que hay que cerrar a mano: es mercadería pagada que el sistema no
    // contó, y antes eso pasaba sin un solo aviso.
    const [avisoSinAplicar, setAvisoSinAplicar] = useState(null);
    // Facturas Fase 3b: una compra con costos en duda no se guarda sin que
    // alguien diga que los revisó con la factura en la mano.
    const conDuda = invoiceItems.filter(i => i.dudaCosto);
    const [dudasRevisadas, setDudasRevisadas] = useState(false);
    // Sin dudas en pantalla, la marca se borra: no vale para la compra siguiente.
    useEffect(() => { if (!conDuda.length) setDudasRevisadas(false); }, [conDuda.length]);
    const avisoDudas = conDuda.length > 0 ? (
        <div className="mb-4 px-3 py-3 rounded-lg bg-amber-500/10 border border-amber-500/40 text-xs space-y-2">
            <p className="font-bold text-amber-400">
                {conDuda.length === 1 ? 'Un producto tiene el costo en duda' : `${conDuda.length} productos tienen el costo en duda`}
            </p>
            {conDuda.map((i, n) => (
                <p key={n} className="text-[var(--color-text)] break-words">· <strong>{i.name}</strong>: {i.dudaCosto}</p>
            ))}
            <label className="flex items-start gap-2 text-[var(--color-text)] cursor-pointer">
                <input
                    type="checkbox"
                    checked={dudasRevisadas}
                    onChange={(e) => setDudasRevisadas(e.target.checked)}
                    className="mt-0.5 w-5 h-5 shrink-0"
                />
                <span>Revisé estos costos con la factura en la mano (o los corregí con «Editar»)</span>
            </label>
        </div>
    ) : null;
    useEffect(() => {
        let raw;
        try { raw = sessionStorage.getItem('compraDesdePedido'); } catch { return; }
        if (!raw) return;
        // Se consume una sola vez: si no, volver a Compras recargaría el pedido
        // encima de una factura que el usuario ya empezó.
        try { sessionStorage.removeItem('compraDesdePedido'); } catch { /* noop */ }

        let datos;
        try { datos = JSON.parse(raw); } catch { return; }
        if (!datos?.items?.length) return;

        // Con el número de la factura de la que nació el pedido, si vino de una foto.
        setInvoiceData(prev => ({ ...prev, supplierId: String(datos.supplierId ?? ''), ...(datos.invoiceNumber ? { invoiceNumber: String(datos.invoiceNumber) } : {}) }));
        setDesdePedido({ orderId: datos.orderId, supplierName: datos.supplierName });

        // El pedido guarda el costo con el que se pidió pero no el precio de
        // venta; se trae el actual de cada producto para poder revisar el margen.
        (async () => {
            let precios = {};
            let falloPrecios = false;
            try {
                const rows = await reportCall(activeCompanyId, 'productsByIds', {
                    ids: datos.items.map(i => i.id).filter(Boolean),
                });
                if (Array.isArray(rows)) precios = Object.fromEntries(rows.map(p => [String(p.id), p]));
                else falloPrecios = true;
            } catch {
                // Sin aviso, los precios quedaban en 0 y parecía que el producto
                // no tenía precio de venta cargado.
                falloPrecios = true;
            }

            setInvoiceItems(datos.items.map(i => {
                const actual = precios[String(i.id)] || {};
                const cantidad = parseFloat(i.quantity) || 0;
                const costo = parseFloat(i.cost) || 0;
                return {
                    id: i.id,
                    name: i.name,
                    sku: i.sku || actual.sku || '',
                    quantity: cantidad,
                    cost: costo,
                    price: parseFloat(actual.price) || 0,
                    tax: parseFloat(i.taxRate ?? actual.tax_rate) || 0,
                    total: cantidad * costo,
                    expiryDate: null,
                    batchNumber: null,
                    codigoProveedor: i.codigoProveedor || null,
                    // Facturas Fase 3b: el costo de ese renglón quedó con duda al
                    // leer la factura. Editar el producto la saca.
                    ...(i.dudaCosto ? { dudaCosto: String(i.dudaCosto) } : {}),
                    // Fase 3e: el impuesto adicional que va dentro del costo (no lleva
                    // IVA) y lo que se paga aparte, para que el total sea el de la factura.
                    ...paraLaCompra(i),
                };
            }));
            if (falloPrecios) {
                toast(`Pedido #${datos.orderId} cargado (${datos.items.length} productos), pero no se pudieron traer los precios de venta: quedan en 0 y hay que completarlos.`, 'error');
            } else {
                toast(`Pedido #${datos.orderId} cargado: ${datos.items.length} productos. Revisá precios y guardá.`, 'success');
            }
        })();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    useEffect(() => {
        const search = async () => {
            if (searchTerm && !selectedProduct) {
                const results = await searchProductsForDropdown(searchTerm);
                setFilteredProducts(results);
            } else {
                setFilteredProducts([]);
            }
        };

        const timeoutId = setTimeout(search, 300);
        return () => clearTimeout(timeoutId);
    }, [searchTerm, selectedProduct, searchProductsForDropdown]);

    const handleSelectProduct = (product) => {
        setSelectedProduct(product);
        setCambiosForm(null);
        setOfertaForm(null);
        setSesionEditor(n => n + 1);
        setSearchTerm(product.name);

        // La búsqueda ya no trae la foto (pesaba de más). Se pide solo la del
        // producto elegido, que es la única que se muestra en esta pantalla.
        if (product.has_image && !product.image) {
            fetchProductImage(product.id).then(img => {
                if (img) setSelectedProduct(prev => (prev?.id === product.id ? { ...prev, image: img } : prev));
            });
        }

        // Calculate margin if possible using tax
        let margin = '';
        const taxRate = parseFloat(product.tax_rate) || 0;

        if (product.price && product.cost > 0) {
            const netPrice = parseFloat(product.price) / (1 + taxRate / 100);
            margin = (((netPrice - product.cost) / product.cost) * 100).toFixed(2);
        }

        setTrioFijados(['cost', 'quantity']);
        setEntryForm({
            cost: product.cost || '',
            price: product.price || '',
            quantity: '1',
            // Arranca coherente: costo × 1.
            total: product.cost ? String(Math.round(product.cost * 100) / 100) : '',
            margin: margin,
            sku: product.sku || '',
            tax: taxRate,
            expiryDate: '',
            batchNumber: ''
        });
    };

    // ── Costo · Cantidad · Total, ligados entre sí ──────────────────────────
    //
    // costo × cantidad = total, así que con dos sale el tercero. Se recalcula EL
    // QUE HACE MÁS RATO QUE NO SE TOCA (mandan los dos últimos editados), igual
    // que en Pedidos. Sirve para el caso real de recibir mercadería: la factura
    // del proveedor trae el total de la línea y los kilos, y de ahí sale el costo.
    //
    // El IVA, la utilidad y el precio de venta NO entran en este juego: siguen
    // dependiendo solo del costo, tal como estaban.
    const TRIO = ['cost', 'quantity', 'total'];
    const [trioFijados, setTrioFijados] = useState(['cost', 'quantity']);
    const trioCalculado = TRIO.find(c => !trioFijados.includes(c));

    // El precio de venta sale del costo. Se extrae para poder aplicarlo también
    // cuando el costo se DEDUCE del total en vez de escribirse a mano.
    const precioDesdeCosto = (cost, margin, tax) => {
        if (!(cost > 0) || !margin) return null;
        return (cost * (1 + margin / 100) * (1 + tax / 100)).toFixed(0);
    };

    const cambiarTrio = (campo, valor) => {
        const fijados = [campo, ...trioFijados.filter(c => c !== campo)].slice(0, 2);
        setTrioFijados(fijados);
        const aCalcular = TRIO.find(c => !fijados.includes(c));

        setEntryForm(prev => {
            const next = { ...prev, [campo]: valor };
            const c = parseFloat(next.cost) || 0;
            const q = parseFloat(next.quantity) || 0;
            const t = parseFloat(next.total) || 0;

            if (aCalcular === 'total') {
                next.total = c && q ? String(Math.round(c * q * 100) / 100) : '';
            } else if (aCalcular === 'quantity') {
                // 3 decimales: la mercadería por peso se recibe en gramos.
                next.quantity = t && c > 0 ? String(Math.round((t / c) * 1000) / 1000) : '';
            } else {
                next.cost = t && q > 0 ? String(Math.round((t / q) * 100) / 100) : '';
            }

            // El precio se rehace solo si el costo cambió de verdad (escrito o
            // deducido). Si no, se respeta el que haya puesto el usuario.
            if (next.cost !== prev.cost) {
                const p = precioDesdeCosto(parseFloat(next.cost) || 0,
                    parseFloat(next.margin) || 0, parseFloat(next.tax) || 0);
                if (p !== null) next.price = p;
            }
            return next;
        });
    };

    // Marca cuál de los tres está calculando el sistema, para no adivinar.
    const ChipTrio = ({ campo }) => trioCalculado === campo ? (
        <span className="ml-1 px-1 py-px rounded bg-[var(--color-primary)]/20 text-[var(--color-primary)] text-[9px] font-bold align-middle">
            se calcula
        </span>
    ) : null;

    const handleEntryChange = (e) => {
        const { name, value } = e.target;

        if (name === 'cost' || name === 'quantity' || name === 'total') {
            cambiarTrio(name, value);
        } else if (name === 'price') {
            const price = parseFloat(value) || 0;
            const cost = parseFloat(entryForm.cost) || 0;
            const tax = parseFloat(entryForm.tax) || 0;

            if (cost > 0 && price > 0) {
                const netPrice = price / (1 + tax / 100);
                const newMargin = ((netPrice - cost) / cost) * 100;
                setEntryForm(prev => ({ ...prev, [name]: value, margin: newMargin.toFixed(2) }));
            } else {
                setEntryForm(prev => ({ ...prev, [name]: value }));
            }
        } else if (name === 'tax') {
            const tax = parseFloat(value) || 0;
            const cost = parseFloat(entryForm.cost) || 0;
            const margin = parseFloat(entryForm.margin) || 0;

            if (cost > 0) {
                const netPrice = cost * (1 + margin / 100);
                const finalPrice = netPrice * (1 + tax / 100);
                setEntryForm(prev => ({ ...prev, [name]: value, price: finalPrice.toFixed(0) }));
            } else {
                setEntryForm(prev => ({ ...prev, [name]: value }));
            }
        } else if (name === 'margin') {
            const margin = parseFloat(value) || 0;
            const cost = parseFloat(entryForm.cost) || 0;
            const tax = parseFloat(entryForm.tax) || 0;

            if (cost > 0) {
                const netPrice = cost * (1 + margin / 100);
                const finalPrice = netPrice * (1 + tax / 100);
                setEntryForm(prev => ({ ...prev, [name]: value, price: finalPrice.toFixed(0) }));
            } else {
                setEntryForm(prev => ({ ...prev, [name]: value }));
            }
        } else {
            setEntryForm(prev => ({ ...prev, [name]: value }));
        }
    };

    const handleAddToInvoice = (e) => {
        e.preventDefault();
        if (!selectedProduct) return;
        if (ofertaForm?.activa && ofertaForm.modo === 'fecha' && !(ofertaForm.hasta && new Date(ofertaForm.hasta).getTime() > Date.now())) {
            alert('Elegí una fecha y hora futura para la oferta, o desactivá "Por fecha".');
            return;
        }
        if (ofertaForm?.activa && ofertaForm.modo === 'cantidad' && !(Number(ofertaForm.unidades) > 0)) {
            alert('Poné cuántas unidades van en oferta, o desactivá "Por cantidad".');
            return;
        }
        if (ofertaForm?.activa && !(Number(ofertaForm.precio) > 0 && Number(ofertaForm.precio) < (parseFloat(entryForm.price) || 0))) {
            alert('El precio de oferta tiene que ser mayor que 0 y menor que el precio de venta.');
            return;
        }
        if (cambiosForm?.invalidas) {
            alert(typeof cambiosForm.invalidas === 'string'
                ? cambiosForm.invalidas
                : 'Revisá las cajas: a una le falta el precio.');
            return;
        }

        const newItem = {
            id: selectedProduct.id,
            name: selectedProduct.name,
            sku: entryForm.sku,
            quantity: parseFloat(entryForm.quantity),
            cost: parseFloat(entryForm.cost),
            price: parseFloat(entryForm.price),
            tax: parseFloat(entryForm.tax),
            total: parseFloat(entryForm.quantity) * parseFloat(entryForm.cost),
            image: selectedProduct.image,
            expiryDate: entryForm.expiryDate || null,
            batchNumber: entryForm.batchNumber || null,
            codigoProveedor: (entryForm.codigoProveedor || '').trim() || null,
            // Lo que venía de la factura sigue con el renglón al editarlo.
            ...(entryForm.impuestoUnidad > 0 && parseFloat(entryForm.cost) >= entryForm.impuestoUnidad ? { impuestoUnidad: entryForm.impuestoUnidad } : {}),
            ...(entryForm.aparteUnidad > 0 ? { aparteUnidad: entryForm.aparteUnidad } : {}),
            ...(entryForm.deFactura ? { deFactura: entryForm.deFactura } : {}),
            ...((cambiosForm || ofertaForm) ? {
                cambiosPrecios: {
                    ...(cambiosForm ? { priceRanges: cambiosForm.priceRanges, presentaciones: cambiosForm.presentaciones || [], nuevas: cambiosForm.nuevas || [] } : {}),
                    ...(ofertaForm ? {
                        oferta: {
                            activa: !!ofertaForm.activa, precio: Number(ofertaForm.precio) || 0,
                            // Reglas (migración 0033): hasta cuándo y cuántas unidades.
                            // Una sola regla (o ninguna: permanente).
                            hasta: ofertaForm.activa && ofertaForm.modo === 'fecha' ? deInputLocal(ofertaForm.hasta) : null,
                            unidades: ofertaForm.activa && ofertaForm.modo === 'cantidad' && Number(ofertaForm.unidades) > 0 ? Number(ofertaForm.unidades) : null,
                        },
                    } : {}),
                },
            } : {}),
        };

        setInvoiceItems([...invoiceItems, newItem]);

        // Reset Left
        setSelectedProduct(null);
        setCambiosForm(null);
        setOfertaForm(null);
        setSearchTerm('');
        setEntryForm({ cost: '', price: '', quantity: '1', total: '', margin: '', sku: '', tax: 0, expiryDate: '', batchNumber: '' });
        setTrioFijados(['cost', 'quantity']);
    };

    const handleRemoveItem = (index) => {
        setInvoiceItems(invoiceItems.filter((_, i) => i !== index));
    };

    const handleEditItem = (index) => {
        const itemToEdit = invoiceItems[index];

        const productForEdit = {
            id: itemToEdit.id,
            name: itemToEdit.name,
            sku: itemToEdit.sku,
            image: itemToEdit.image,
            cost: itemToEdit.cost,
            price: itemToEdit.price,
            tax_rate: itemToEdit.tax,
        };
        const { oferta: ofertaGuardada, ...cambiosEscala } = itemToEdit.cambiosPrecios || {};
        setCambiosForm(Object.keys(cambiosEscala).length ? cambiosEscala : null);
        setOfertaForm(ofertaGuardada || null);
        setSesionEditor(n => n + 1);

        let margin = '';
        if (itemToEdit.price && itemToEdit.cost > 0) {
            const netPrice = itemToEdit.price / (1 + itemToEdit.tax / 100);
            margin = (((netPrice - itemToEdit.cost) / itemToEdit.cost) * 100).toFixed(2);
        }

        setSelectedProduct(productForEdit);
        // We set searchTerm to the name so it fills the input, 
        // but we might want to avoid triggering a new search or just let it be.
        setSearchTerm(itemToEdit.name);

        setEntryForm({
            sku: itemToEdit.sku,
            cost: itemToEdit.cost,
            price: itemToEdit.price,
            quantity: itemToEdit.quantity,
            // El total de la línea que se está editando, para que el trío
            // costo/cantidad/total arranque coherente.
            total: String(Math.round((itemToEdit.cost || 0) * (itemToEdit.quantity || 0) * 100) / 100),
            margin: margin,
            tax: itemToEdit.tax,
            expiryDate: itemToEdit.expiryDate || '',
            batchNumber: itemToEdit.batchNumber || '',
            codigoProveedor: itemToEdit.codigoProveedor || '',
            impuestoUnidad: itemToEdit.impuestoUnidad || 0,
            aparteUnidad: itemToEdit.aparteUnidad || 0,
            deFactura: itemToEdit.deFactura || null,
        });
        setTrioFijados(['cost', 'quantity']);

        // Remove from list so it doesn't duplicate when re-added
        handleRemoveItem(index);
    };

    const handleSavePurchase = async () => {
        if (!invoiceData.supplierId) {
            alert('Por favor selecciona un proveedor.');
            return;
        }
        if (invoiceItems.length === 0) {
            alert('Agrega productos a la compra.');
            return;
        }
        if (conDuda.length && !dudasRevisadas) {
            toast('Hay costos en duda: revísalos con la factura y marca que los revisaste antes de guardar.', 'error');
            return;
        }

        const supplier = suppliers.find(s => s.id === parseInt(invoiceData.supplierId));

        if (pagadoAlGuardar > 0 && opcionesSaleDe.requerido && !saleDe) {
            toast('Elige de dónde sale la plata de la compra (campo «Sale de»).', 'error');
            return;
        }
        const { falta: faltaSaleDe } = revisarSaleDe(opcionesSaleDe, saleDe, { metodo: medioSaleDe, monto: pagadoAlGuardar });
        if (faltaSaleDe) {
            toast(faltaSaleDe, 'error');
            return;
        }

        // Convert document file to base64 if exists
        let documentBase64 = null;
        if (invoiceData.document) {
            try {
                documentBase64 = await new Promise((resolve, reject) => {
                    const reader = new FileReader();
                    reader.onload = () => resolve(reader.result);
                    reader.onerror = reject;
                    reader.readAsDataURL(invoiceData.document);
                });
            } catch (err) {
                console.error('Error converting document to base64:', err);
            }
        }

        const purchase = {
            supplierId: parseInt(invoiceData.supplierId),
            supplierName: supplier ? supplier.name : 'Unknown',
            invoiceNumber: invoiceData.invoiceNumber,
            date: invoiceData.date,
            total: totalesDeCompra(invoiceItems).total,
            items: invoiceItems,
            isCredit: invoiceData.isCredit,
            creditDays: invoiceData.creditDays ? parseInt(invoiceData.creditDays) : null,
            expiryDate: invoiceData.expiryDate,
            deposit: invoiceData.deposit ? parseFloat(invoiceData.deposit) : 0,
            paymentMethod: invoiceData.paymentMethod,
            observation: invoiceData.observation || null,
            document: documentBase64,
            // La misma clave en cada reintento de ESTA compra: si un intento
            // anterior sí entró, el servidor contesta con esa y no la duplica.
            claveCliente: claveCompra.current,
            saleDe: paraServidor(saleDe),
        };

        // `addPurchase` devuelve un OBJETO, siempre. Acá se leía como si fuera
        // un booleano —`if (success)`— así que una compra fallida entraba por la
        // rama del éxito y la pantalla decía "Compra guardada correctamente" con
        // la compra sin guardar. Hay que mirar el campo, no el objeto.
        const res = await addPurchase(purchase);
        if (res?.success) {
            // La compra quedó: la próxima empieza con clave nueva.
            claveCompra.current = nuevaClaveCompra();
            setRecuperada(false);
            if (res.repetida) {
                toast(`Esta compra ya se había guardado (#${res.purchaseId}) en el intento anterior: no se duplicó.`, 'success');
            }
            // Renglones que no llegaron a ningún inventario: el producto ya no
            // existe, o el renglón nunca quedó emparejado. Se avisa fuerte, no
            // con un mensajito que se va solo: es mercadería que se pagó y que
            // el sistema no va a contar.
            if (res.itemsSinAplicar?.length) setAvisoSinAplicar(res.itemsSinAplicar);
            // Cajas que no se aplicaron o no se pudieron crear (sin precio,
            // código de barras repetido…). La compra igual quedó
            // guardada; se avisa para corregirlas en la ficha.
            if (res.preciosNoAplicados?.length) {
                toast(`Compra guardada, pero ${res.preciosNoAplicados.length} caja(s) no se aplicaron: ${res.preciosNoAplicados.map(n => `${n.producto} (${n.presentacion}: ${n.motivo})`).join(' · ')}. Revisalas en la ficha del producto.`, 'error');
            }
            // Códigos del proveedor que ya eran de OTRO producto: no se movieron.
            if (res.codigosEnConflicto?.length) {
                toast(`Estos códigos ya estaban en otro producto y no se movieron: ${res.codigosEnConflicto.map(c => `${c.codigo} (es de ${c.yaEsDe})`).join(', ')}. Si están mal, corregilos en la ficha del producto.`, 'error');
            }
            // El costo de estos productos ya cambió: el contexto guardado quedó viejo.
            setContextoPrecios({});
            // Si la compra vino de un pedido, ese pedido ya está recibido: se
            // marca para que no siga figurando como pendiente ni se pueda pasar
            // a compra por segunda vez.
            if (desdePedido?.orderId) {
                const r = await setSupplierOrderStatus(desdePedido.orderId, 'received');
                if (r?.success) {
                    toast(`Compra guardada. El pedido #${desdePedido.orderId} quedó como recibido.`, 'success');
                } else {
                    toast(`Compra guardada, pero el pedido #${desdePedido.orderId} sigue pendiente: marcalo a mano.`, 'error');
                }
                setDesdePedido(null);
            } else if (!res.repetida) {
                toast('Compra guardada correctamente', 'success');
            }
            setInvoiceItems([]);
            setInvoiceData({ ...invoiceData, invoiceNumber: '', observation: '', document: null });
            setVueltaSaleDe(v => v + 1);
        } else if (res?._network) {
            // Sin respuesta no quiere decir que no se guardó: el servidor puede
            // haber terminado igual. Reintentar es seguro (misma clave).
            toast('No llegó la respuesta del servidor. Puede que la compra se haya guardado igual: volvé a apretar Guardar — no se va a duplicar.', 'error');
        } else {
            toast(res?.error ? `No se pudo guardar la compra: ${res.error}` : 'No se pudo guardar la compra', 'error');
        }
    };

    const handleCancel = () => {
        setSelectedProduct(null);
        setCambiosForm(null);
        setOfertaForm(null);
        setSearchTerm('');
        setEntryForm({ cost: '', price: '', quantity: '1', total: '', margin: '', sku: '', tax: 0, expiryDate: '', batchNumber: '' });
        setTrioFijados(['cost', 'quantity']);
    };

    const handleSaveNewProduct = async (productData) => {
        await addProduct(productData);
        // Optionally auto-select the new product if needed, 
        // by finding it in the updated product list (might need a smarter way or just let user search it)
        // For now, just close modal and maybe set search term
        setSearchTerm(productData.name);
        setIsProductModalOpen(false);
    };

    // El IVA no se cobra sobre el impuesto adicional que va dentro del costo (ver pedidoFactura.js).
    const { subtotal, impuestos: impuestosEnCosto, aparte: pagadoAparte, iva: taxAmount, total: totalAmount } = totalesDeCompra(invoiceItems);
    const otrosDeLaFactura = [['Impuesto adicional', impuestosEnCosto], ['Otros cobros', pagadoAparte]].filter(([, m]) => m > 0);
    const redondo = (n) => n.toLocaleString(undefined, { maximumFractionDigits: 0 });
    // Lo que se paga al guardar: al contado, todo; a crédito, el abono inicial.
    const pagadoAlGuardar = invoiceData.isCredit ? (parseFloat(invoiceData.deposit) || 0) : totalAmount;
    // Al contado, el método filtra las cuentas; el abono de una compra a crédito no
    // pide método, así que ahí se ofrecen todas.
    const medioSaleDe = invoiceData.isCredit ? null : invoiceData.paymentMethod;

    // Código del proveedor + escala y cajas del producto que se está cargando.
    // Va en el mismo panel que costo y precio de venta (celular y escritorio).
    const contextoSeleccionado = selectedProduct ? contextoPrecios[String(selectedProduct.id)] : null;
    const campoCodigoProveedor = selectedProduct ? (
            <div>
                <label className="block text-xs text-[var(--color-text-muted)] mb-1">Código proveedor</label>
                {/* Si ya tiene uno guardado, se ve de fondo. Al guardar la compra se aprende. */}
                <input
                    type="text"
                    name="codigoProveedor"
                    value={entryForm.codigoProveedor || ''}
                    onChange={handleEntryChange}
                    placeholder={contextoSeleccionado?.codigos || ''}
                    className="glass-input w-full text-sm font-mono"
                />
            </div>
    ) : null;
    // Oferta: lo que ya tiene el producto, o lo que se cambió en esta compra.
    const reglaActual = selectedProduct ? reglasOferta?.[String(selectedProduct.id)] : null;
    const ofertaActual = ofertaForm ?? {
        activa: !!(contextoSeleccionado?.enOferta),
        precio: Number(contextoSeleccionado?.precioOferta) || '',
        hasta: aInputLocal(reglaActual && !reglaActual.apagada ? reglaActual.hasta : null),
        unidades: reglaActual && !reglaActual.apagada && reglaActual.limite ? String(reglaActual.limite) : '',
        modo: reglaActual && !reglaActual.apagada ? (reglaActual.hasta ? 'fecha' : (reglaActual.limite ? 'cantidad' : '')) : '',
    };
    const precioVentaForm = parseFloat(entryForm.price) || 0;
    const precioOfertaNum = Number(ofertaActual.precio) || 0;
    const ofertaMala = ofertaActual.activa && !(precioOfertaNum > 0 && precioOfertaNum < precioVentaForm);
    const campoOferta = selectedProduct ? (
            <div className={`rounded-xl border p-3 ${ofertaActual.activa ? 'border-[var(--color-primary)]/50 bg-[var(--color-primary)]/5' : 'border-[var(--glass-border)] bg-[var(--glass-bg)]'}`}>
                <div className="flex items-center gap-3">
                    <button
                        type="button"
                        role="switch"
                        aria-checked={ofertaActual.activa}
                        onClick={() => setOfertaForm({ ...ofertaActual, activa: !ofertaActual.activa })}
                        className={`w-11 h-6 shrink-0 rounded-full flex items-center p-1 transition-all ${ofertaActual.activa ? 'bg-[var(--color-primary)]' : 'bg-gray-500'}`}
                    >
                        <span className={`w-4 h-4 bg-white rounded-full shadow transition-all ${ofertaActual.activa ? 'translate-x-5' : 'translate-x-0'}`} />
                    </button>
                    <span className="text-sm font-bold text-[var(--color-text)] flex-1">Oferta</span>
                    {ofertaActual.activa && (
                        <input
                            type="number"
                            inputMode="numeric"
                            value={ofertaActual.precio}
                            onChange={(e) => setOfertaForm({ ...ofertaActual, precio: e.target.value })}
                            placeholder="Precio oferta"
                            className={`glass-input w-32 !py-1.5 !px-2 text-sm font-bold ${ofertaMala && precioOfertaNum > 0 ? '!border-red-500/70' : ''}`}
                        />
                    )}
                </div>
                {ofertaActual.activa && precioOfertaNum > 0 && (
                    <p className={`text-[11px] mt-1.5 ${ofertaMala ? 'text-red-400' : 'text-[var(--color-text-muted)]'}`}>
                        {ofertaMala
                            ? 'Tiene que ser menor que el precio de venta.'
                            : `${Math.round((1 - precioOfertaNum / precioVentaForm) * 100)}% menos que ${formatCurrency(precioVentaForm, useStore.getState().currentCurrency)}`}
                    </p>
                )}
                {/* Regla: por fecha O por cantidad, una sola. Sin ninguna, permanente. */}
                {ofertaActual.activa && (
                    <div className="mt-2 pt-2 border-t border-[var(--glass-border)] space-y-2">
                        <div className="grid grid-cols-2 gap-2">
                            {[['fecha', 'Por fecha'], ['cantidad', 'Por cantidad']].map(([modo, label]) => {
                                const activo = ofertaActual.modo === modo;
                                return (
                                    <button key={modo} type="button"
                                        onClick={() => setOfertaForm({
                                            ...ofertaActual,
                                            modo: activo ? '' : modo,
                                            hasta: modo === 'fecha' && !activo && !ofertaActual.hasta ? aInputLocal(finDelDia(7)) : ofertaActual.hasta,
                                        })}
                                        className={`flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg border text-xs font-bold ${activo
                                            ? 'border-[var(--color-primary)] bg-[var(--color-primary)]/15 text-[var(--color-primary)]'
                                            : 'border-[var(--glass-border)] text-[var(--color-text-muted)]'}`}>
                                        {label}
                                        <span className={`w-7 h-3.5 rounded-full flex items-center p-0.5 ${activo ? 'bg-[var(--color-primary)]' : 'bg-gray-500'}`}>
                                            <span className={`w-2.5 h-2.5 bg-white rounded-full transition-all ${activo ? 'translate-x-3.5' : ''}`} />
                                        </span>
                                    </button>
                                );
                            })}
                        </div>
                        {!ofertaActual.modo && (
                            <p className="text-[11px] text-[var(--color-text-muted)]">Oferta permanente: queda hasta que la apagues.</p>
                        )}
                        {ofertaActual.modo === 'fecha' && (
                            <div className="space-y-1.5">
                                <div className="flex flex-wrap gap-1.5">
                                    {[['Hoy', 0], ['3 días', 3], ['7 días', 7]].map(([label, dias]) => (
                                        <button key={label} type="button"
                                            onClick={() => setOfertaForm({ ...ofertaActual, hasta: aInputLocal(finDelDia(dias)) })}
                                            className={`px-2 py-0.5 rounded-md text-[11px] font-bold border ${ofertaActual.hasta === aInputLocal(finDelDia(dias))
                                                ? 'border-[var(--color-primary)] bg-[var(--color-primary)]/15 text-[var(--color-primary)]'
                                                : 'border-[var(--glass-border)] text-[var(--color-text-muted)]'}`}>
                                            {label}
                                        </button>
                                    ))}
                                </div>
                                <input type="datetime-local" value={ofertaActual.hasta || ''}
                                    onChange={(e) => setOfertaForm({ ...ofertaActual, hasta: e.target.value })}
                                    className="glass-input w-full !py-1.5 !px-2 text-xs" aria-label="Oferta hasta" />
                            </div>
                        )}
                        {ofertaActual.modo === 'cantidad' && (
                            <input type="number" min="1" step="any" inputMode="decimal" value={ofertaActual.unidades || ''}
                                onChange={(e) => setOfertaForm({ ...ofertaActual, unidades: e.target.value })}
                                placeholder="Unidades en oferta, ej: 10" className="glass-input w-full !py-1.5 !px-2 text-xs" aria-label="Unidades en oferta" />
                        )}
                        {resumenOferta(reglaActual) && (
                            <p className="text-[11px] text-[var(--color-text-muted)]">Ahora: {resumenOferta(reglaActual)}</p>
                        )}
                    </div>
                )}
            </div>
    ) : null;
    const seccionPreciosCompra = selectedProduct ? (
            <EscalaCompraEditor
                key={`${selectedProduct.id}-${sesionEditor}-${contextoSeleccionado ? 'ctx' : 'sin'}`}
                costo={parseFloat(entryForm.cost) || 0}
                iva={parseFloat(entryForm.tax) || 0}
                contexto={contextoSeleccionado}
                presentaciones={cajasDe(selectedProduct.id)}
                valor={cambiosForm}
                onChange={setCambiosForm}
                currentCurrency={useStore.getState().currentCurrency}
                // Cajas y bandejas solo para lo que se vende por unidad (igual que la ficha).
                permiteCajas={(selectedProduct.unit || contextoSeleccionado?.unidad || 'Und') === 'Und'}
                precioUnidad={parseFloat(entryForm.price) || 0}
            />
    ) : null;

    return (
        <>
            {/* Mobile View */}
            <div className="lg:hidden min-h-screen pb-24">
                {/* Mobile Header */}
                <div className="flex items-center gap-3 mb-4">
                    <h1 className="text-xl font-bold text-[var(--color-text)]">Compras</h1>
                </div>
                {avisoRecuperada}
                {avisoDudas}

                {/* Mobile Product Entry */}
                <div className="glass-card">
                    <h2 className="text-lg font-bold text-[var(--color-text)] mb-4">Agregar Producto</h2>

                    {/* Search */}
                    <div className="relative mb-4 flex gap-2">
                        <button
                            onClick={() => setShowCameraScanner(true)}
                            className="lg:hidden glass p-3 rounded-xl text-[var(--color-primary)] border border-[var(--glass-border)]"
                            title="Escanear código"
                        >
                            <ScanBarcode size={20} />
                        </button>
                        <div className="relative flex-1">
                            <input
                                type="text"
                                placeholder="Buscar producto..."
                                value={searchTerm}
                                onChange={(e) => setSearchTerm(e.target.value)}
                                className="glass-input w-full"
                            />
                            {searchTerm && !selectedProduct && filteredProducts.length > 0 && (
                                <div className="absolute top-full left-0 right-0 mt-1 bg-[var(--color-surface)] border border-[var(--glass-border)] rounded-lg shadow-xl z-50 max-h-60 overflow-y-auto">
                                    {filteredProducts.map(product => (
                                        <button
                                            key={product.id}
                                            onClick={() => handleSelectProduct(product)}
                                            className="w-full text-left p-3 hover:bg-[var(--glass-bg)] border-b border-[var(--glass-border)] last:border-0"
                                        >
                                            <div className="text-[var(--color-text)] font-medium text-sm">{product.name}</div>
                                            <div className="text-xs text-[var(--color-text-muted)]">{product.sku}</div>
                                        </button>
                                    ))}
                                </div>
                            )}
                        </div>
                        {can('products.create') && (
                            <button
                                onClick={() => setIsProductModalOpen(true)}
                                className="glass p-3 rounded-xl text-[var(--color-primary)] border border-[var(--glass-border)]"
                            >
                                <PackagePlus size={20} />
                            </button>
                        )}
                    </div>

                    {selectedProduct ? (
                        <form onSubmit={handleAddToInvoice} className="space-y-3">
                            {/* Selected Product Display */}
                            <div className="bg-[var(--glass-bg)] p-3 rounded-lg border border-[var(--glass-border)] flex gap-3 items-center">
                                <div className="w-14 h-14 bg-[var(--glass-bg)] rounded-md overflow-hidden flex-shrink-0 border border-[var(--glass-border)] flex items-center justify-center">
                                    {selectedProduct.image ? (
                                        <img src={selectedProduct.image} alt={selectedProduct.name} className="w-full h-full object-cover" />
                                    ) : (
                                        <div className="text-[10px] text-[var(--color-text-muted)] text-center">Sin Imagen</div>
                                    )}
                                </div>
                                <div>
                                    <span className="text-[var(--color-primary)] font-bold text-sm line-clamp-2">{selectedProduct.name}</span>
                                    <div className="text-xs text-[var(--color-text-muted)]">{entryForm.sku}</div>
                                </div>
                            </div>

                            {/* Primero el código del proveedor (es lo que se lee en la factura), al lado el SKU. */}
                            <div className="grid grid-cols-2 gap-3">
                                {campoCodigoProveedor}
                                <div>
                                    <label className="block text-xs text-[var(--color-text-muted)] mb-1">SKU / Código</label>
                                    <input type="text" name="sku" value={entryForm.sku} onChange={handleEntryChange} className="glass-input w-full text-sm" />
                                </div>
                            </div>

                            {/* Costo e IVA */}
                            <div className="grid grid-cols-2 gap-3">
                                <div>
                                    <label className="block text-xs text-[var(--color-text-muted)] mb-1">Costo ($)<ChipTrio campo="cost" /></label>
                                    <input type="number" name="cost" value={entryForm.cost} onChange={handleEntryChange} className="glass-input w-full text-sm" required min="0" step="0.01" />
                                </div>
                                <div>
                                    <label className="block text-xs text-[var(--color-text-muted)] mb-1">IVA</label>
                                    <select name="tax" value={entryForm.tax} onChange={handleEntryChange} className="glass-input w-full text-sm">
                                        <option value="0">Exento (0%)</option>
                                        <option value="19">IVA (19%)</option>
                                    </select>
                                </div>
                            </div>

                            {/* Utilidad y precio de venta */}
                            <div className="grid grid-cols-2 gap-3">
                                <div>
                                    <label className="block text-xs text-[var(--color-text-muted)] mb-1">Utilidad (%)</label>
                                    <input type="number" name="margin" value={entryForm.margin} onChange={handleEntryChange} className="glass-input w-full text-sm" />
                                </div>
                                <div>
                                    <label className="block text-xs text-[var(--color-text-muted)] mb-1">Precio Venta ($)</label>
                                    <input type="number" name="price" value={entryForm.price} onChange={handleEntryChange} className="glass-input w-full text-sm" />
                                </div>
                            </div>

                            {campoOferta}
                            {!esEscritorio && seccionPreciosCompra}

                            {/* Quantity */}
                            <div>
                                <label className="block text-xs text-[var(--color-text-muted)] mb-1">Cantidad a ingresar<ChipTrio campo="quantity" /></label>
                                <input type="number" name="quantity" value={entryForm.quantity} onChange={handleEntryChange} className="glass-input w-full text-sm font-bold" min="0.001" step="any" />
                            </div>

                            {/* Batch and Expiry */}
                            <div className="grid grid-cols-2 gap-3">
                                <div>
                                    <label className="block text-xs text-[var(--color-text-muted)] mb-1"># Lote</label>
                                    <input type="text" name="batchNumber" value={entryForm.batchNumber || ''} onChange={handleEntryChange} className="glass-input w-full text-sm" placeholder="# de lote" />
                                </div>
                                <div>
                                    <label className="block text-xs text-[var(--color-text-muted)] mb-1">Fecha de Vencimiento</label>
                                    <input type="date" name="expiryDate" value={entryForm.expiryDate || ''} onChange={handleEntryChange} className="glass-input w-full text-sm" />
                                </div>
                            </div>

                            {/* Total de esta línea: costo × cantidad. Es lo que se le
                                paga al proveedor por este producto, y sirve para
                                contrastarlo contra la factura que trae. Va acá, al
                                final, como último dato antes de agregar a la factura. */}
                            <div>
                                <label className="block text-xs text-[var(--color-text-muted)] mb-1">
                                    Total del costo
                                    <ChipTrio campo="total" />
                                </label>
                                <input
                                    type="number"
                                    name="total"
                                    inputMode="decimal"
                                    value={entryForm.total}
                                    onChange={handleEntryChange}
                                    min="0"
                                    step="any"
                                    className="glass-input w-full text-base font-bold text-[var(--color-primary)]"
                                    placeholder="0"
                                />
                                <p className="text-[10px] text-[var(--color-text-muted)] mt-1">
                                    Editá dos de: costo, cantidad y total. El otro se calcula.
                                </p>
                            </div>

                            {/* Action Buttons */}
                            <div className="flex gap-2 pt-2">
                                <button type="button" onClick={handleCancel} className="flex-1 py-3 bg-white/10 hover:bg-white/20 text-[var(--color-text)] rounded-lg text-sm">
                                    Cancelar
                                </button>
                                <button type="submit" className="flex-1 py-3 btn-primary flex items-center justify-center gap-2 text-sm">
                                    <Plus size={18} /> Agregar a Factura
                                </button>
                            </div>
                        </form>
                    ) : (
                        <div className="flex flex-col items-center justify-center py-10 text-[var(--color-text-muted)] border border-dashed border-[var(--glass-border)] rounded-xl">
                            <Search size={28} className="mb-2 opacity-50" />
                            <p className="text-sm">Busca y selecciona un producto</p>
                        </div>
                    )}
                </div>

                {/* Fixed Bottom Button */}
                <div className="fixed bottom-0 left-0 right-0 p-4 bg-[var(--color-surface)]/95 backdrop-blur-md border-t border-[var(--glass-border)] z-40">
                    <button
                        onClick={() => setIsMobileDetailsOpen(true)}
                        className="w-full py-4 btn-primary text-base font-bold flex items-center justify-center gap-2"
                    >
                        <ShoppingCart size={20} />
                        Detalles de Compra {invoiceItems.length > 0 && `(${invoiceItems.length})`}
                    </button>
                </div>
            </div>

            {/* Mobile Details Modal */}
            {isMobileDetailsOpen && (
                <div className="lg:hidden fixed inset-0 bg-[var(--color-surface)] z-50 overflow-y-auto">
                    {/* Modal Header */}
                    <div className="sticky top-0 bg-[var(--color-surface)] border-b border-[var(--glass-border)] p-4 flex items-center gap-3 z-10">
                        <button onClick={() => setIsMobileDetailsOpen(false)} className="text-[var(--color-primary)]">
                            <ArrowLeft size={24} />
                        </button>
                        <h2 className="text-lg font-bold text-[var(--color-text)]">Detalles de la Compra</h2>
                    </div>

                    {/* pb generoso: el pie fijo mide ~160 px y con pb-32 (128 px) las
                        últimas filas quedaban tapadas. Suma el alto de la barra de Android. */}
                    <div className="p-4 pb-[calc(11rem+env(safe-area-inset-bottom))] space-y-4">
                        {/* Invoice Info Card */}
                        <div className="glass-card space-y-4">
                            <div>
                                <label className="block text-sm font-bold text-[var(--color-text)] mb-2">Proveedor</label>
                                <select value={invoiceData.supplierId} onChange={(e) => setInvoiceData({ ...invoiceData, supplierId: e.target.value })} className="glass-input w-full">
                                    <option value="">Seleccionar Proveedor...</option>
                                    {suppliers.map(s => (<option key={s.id} value={s.id}>{s.name}</option>))}
                                </select>
                            </div>
                            <div>
                                <label className="block text-xs text-[var(--color-text-muted)] mb-1">N° Factura</label>
                                <input type="text" value={invoiceData.invoiceNumber} onChange={(e) => setInvoiceData({ ...invoiceData, invoiceNumber: e.target.value })} className="glass-input w-full" placeholder="#12345" />
                            </div>
                            <div>
                                <label className="block text-xs text-[var(--color-text-muted)] mb-1">Método de Pago</label>
                                <select value={invoiceData.paymentMethod} onChange={(e) => setInvoiceData({ ...invoiceData, paymentMethod: e.target.value })} className="glass-input w-full">
                                    <option value="Efectivo">Efectivo / Cash</option>
                                    <option value="Tarjeta">Tarjeta</option>
                                    <option value="Transferencia">Transferencia</option>
                                </select>
                            </div>
                            {(!invoiceData.isCredit || pagadoAlGuardar > 0) && (
                                <SaleDe
                                    opciones={opcionesSaleDe} value={saleDe} onChange={setSaleDe}
                                    metodo={medioSaleDe} monto={pagadoAlGuardar}
                                    labelClassName="block text-xs text-[var(--color-text-muted)] mb-1"
                                    selectClassName="glass-input w-full"
                                />
                            )}
                            <div>
                                <label className="block text-xs text-[var(--color-text-muted)] mb-1">Comprobante (opcional)</label>
                                <label className="flex items-center gap-2 p-3 bg-[var(--color-surface)] border border-dashed border-[var(--glass-border)] rounded-lg cursor-pointer">
                                    <Paperclip size={16} className="text-[var(--color-text-muted)]" />
                                    <span className="text-sm text-[var(--color-text-muted)] truncate flex-1">
                                        {invoiceData.document ? invoiceData.document.name : 'Adjuntar imagen o documento'}
                                    </span>
                                    {invoiceData.document && (
                                        <button type="button" onClick={(e) => { e.preventDefault(); setInvoiceData({ ...invoiceData, document: null }); }} className="text-red-400">
                                            <X size={16} />
                                        </button>
                                    )}
                                    <input
                                        type="file"
                                        accept="image/*,.pdf"
                                        onChange={(e) => setInvoiceData({ ...invoiceData, document: e.target.files?.[0] || null })}
                                        className="hidden"
                                    />
                                </label>
                            </div>
                            <div>
                                <label className="block text-xs text-[var(--color-text-muted)] mb-1">Observación (opcional)</label>
                                <textarea
                                    value={invoiceData.observation}
                                    onChange={(e) => setInvoiceData({ ...invoiceData, observation: e.target.value })}
                                    placeholder="Notas de la compra..."
                                    className="glass-input w-full resize-none h-16 text-sm"
                                />
                            </div>
                        </div>

                        {/* Items - Mobile
                            En vez de una tabla de 5 columnas: en un teléfono al nombre le
                            quedaban ~90 px y "Arroz Perseguido Largo Fino 1kg" se veía como
                            "Arroz Perseguido …". Ahora cada producto es una ficha: el nombre
                            ocupa el ancho y puede saltar de línea, y debajo van los datos. */}
                        <div className="glass-card p-0 overflow-hidden">
                            <div className="bg-[var(--glass-bg)] text-[var(--color-text-muted)] text-[10px] uppercase font-bold px-3 py-2 tracking-wider">
                                Productos {invoiceItems.length > 0 && `(${invoiceItems.length})`}
                            </div>
                            <div className="divide-y divide-[var(--glass-border)]">
                                {invoiceItems.length === 0 ? (
                                    <div className="text-center py-8 text-[var(--color-text-muted)] text-sm">No hay productos en la factura.</div>
                                ) : (
                                    invoiceItems.map((item, index) => (
                                        <div key={index} className="px-3 py-3 flex gap-3">
                                            <div className="min-w-0 flex-1">
                                                <p className="text-sm font-medium text-[var(--color-text)] leading-snug break-words">{item.name}</p>
                                                {item.dudaCosto && <p className="text-[11px] text-amber-400">Costo en duda</p>}
                                                <p className="text-[11px] text-[var(--color-text-muted)] mt-0.5 break-all">
                                                    {(item.codigoProveedor || contextoPrecios[String(item.id)]?.codigos)
                                                        ? <><span className="text-[var(--color-text)] font-mono">{item.codigoProveedor || contextoPrecios[String(item.id)].codigos}</span> · </>
                                                        : null}
                                                    {item.sku}
                                                </p>
                                                <div className="mt-1">
                                                    <BotonPreciosRenglon
                                                        item={item}
                                                        contexto={contextoPrecios[String(item.id)]}
                                                        cajas={cajasDe(item.id)}
                                                        onAbrir={() => { handleEditItem(index); setIsMobileDetailsOpen(false); }}
                                                    />
                                                </div>
                                                <p className="text-xs text-[var(--color-text-muted)] mt-1">
                                                    {item.quantity} × ${item.cost.toLocaleString()} · IVA {item.tax}%
                                                </p>
                                            </div>
                                            <div className="flex flex-col items-end justify-between shrink-0">
                                                <span className="text-sm font-bold text-[var(--color-primary)] whitespace-nowrap">
                                                    ${item.total.toLocaleString(undefined, { maximumFractionDigits: 0 })}
                                                </span>
                                                <div className="flex gap-1 mt-2">
                                                    <button onClick={() => { handleEditItem(index); setIsMobileDetailsOpen(false); }} className="p-1.5 text-blue-400"><Edit size={16} /></button>
                                                    <button onClick={() => handleRemoveItem(index)} className="p-1.5 text-red-400"><Trash2 size={16} /></button>
                                                </div>
                                            </div>
                                        </div>
                                    ))
                                )}
                            </div>
                        </div>
                    </div>

                    {/* Fixed Footer with Totals
                        Llevaba `bg-[var(--glass-bg)]`, que es rgba(255,255,255,0.05): casi
                        transparente y sin z-index, así que la lista se veía POR DEBAJO del
                        pie y parecía montada encima de los totales. Ahora es opaco, va por
                        encima, y los totales van en dos líneas en vez de cuatro apiladas
                        (menos alto = menos tapa). El padding inferior respeta la barra de
                        navegación de Android. */}
                    <div className="fixed bottom-0 left-0 right-0 z-50 bg-[var(--color-surface)] border-t border-[var(--glass-border)] px-4 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))]">
                        <div className="flex items-center justify-between text-xs mb-1.5">
                            <span className="text-[var(--color-text-muted)]">Subtotal ${subtotal.toLocaleString()}{otrosDeLaFactura.map(([n, m]) => ` · ${n} $${redondo(m)}`).join('')}</span>
                            <span className="text-green-400 whitespace-nowrap">IVA 19% ${taxAmount.toLocaleString(undefined, { maximumFractionDigits: 0 })}</span>
                        </div>
                        <div className="flex items-baseline justify-between mb-3">
                            <span className="text-xs text-[var(--color-text-muted)]">Total Factura</span>
                            <span className="text-2xl font-bold text-[var(--color-primary)] leading-none">${totalAmount.toLocaleString(undefined, { maximumFractionDigits: 2 })}</span>
                        </div>
                        {can('purchases.create') && (
                            <AsyncButton
                                onClick={handleSavePurchase}
                                icon={<Save size={20} />}
                                loadingText="Guardando…"
                                className="w-full py-4 btn-primary flex items-center justify-center gap-2 text-base font-bold"
                            >
                                Guardar Compra
                            </AsyncButton>
                        )}
                    </div>
                </div>
            )}

            {/* Desktop View */}
            <div className="hidden lg:grid h-[calc(100vh-6rem)] grid-cols-12 gap-6">
                {/* Left Column: Product Entry (4 cols) */}
                <div className="col-span-4 glass-card h-full flex flex-col">
                    <h2 className="text-xl font-bold text-[var(--color-text)] mb-4 border-b border-[var(--glass-border)] pb-2">Agregar Producto</h2>

                    {/* Search */}
                    <div className="relative mb-6 flex gap-2">
                        <div className="relative flex-1">
                            <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--color-text-muted)]" size={18} />
                            <input
                                type="text"
                                placeholder="Buscar producto por nombre o código..."
                                value={searchTerm}
                                onChange={(e) => setSearchTerm(e.target.value)}
                                className="glass-input w-full !pl-10"
                            />
                            {searchTerm && !selectedProduct && filteredProducts.length > 0 && (
                                <div className="absolute top-full left-0 right-0 mt-1 bg-[var(--color-surface)] dark:bg-[#1a1c2e] border border-[var(--glass-border)] rounded-lg shadow-xl z-50 max-h-[400px] overflow-y-auto custom-scrollbar">
                                    {filteredProducts.map(product => (
                                        <button
                                            key={product.id}
                                            onClick={() => handleSelectProduct(product)}
                                            className="w-full text-left p-3 hover:bg-[var(--glass-bg)] flex justify-between items-center transition-colors border-b border-[var(--glass-border)] last:border-0"
                                        >
                                            <div>
                                                <div className="text-[var(--color-text)] font-medium">{product.name}</div>
                                                <div className="text-xs text-[var(--color-text-muted)]">{product.sku}</div>
                                            </div>
                                            <div className="text-[var(--color-primary)] font-bold">
                                                Stock: {product.stock}
                                            </div>
                                        </button>
                                    ))}
                                </div>
                            )}
                        </div>
                        {can('products.create') && (
                            <button
                                onClick={() => setIsProductModalOpen(true)}
                                className="glass p-3 rounded-xl hover:bg-[var(--color-surface-hover)] text-[var(--color-primary)] border border-[var(--glass-border)]"
                                title="Crear Nuevo Producto"
                            >
                                <PackagePlus size={24} />
                            </button>
                        )}
                    </div>

                    {/* Form */}
                    <form onSubmit={handleAddToInvoice} className="space-y-4 flex-1 overflow-y-auto pr-2 custom-scrollbar">
                        {selectedProduct ? (
                            <>
                                <div className="bg-[var(--glass-bg)] p-3 rounded-lg mb-4 border border-[var(--glass-border)] flex gap-3 items-center">
                                    {/* Image Display */}
                                    <div className="w-16 h-16 bg-[var(--glass-bg)] rounded-md overflow-hidden flex-shrink-0 border border-[var(--glass-border)] flex items-center justify-center">
                                        {selectedProduct.image ? (
                                            <img src={selectedProduct.image} alt={selectedProduct.name} className="w-full h-full object-cover" />
                                        ) : (
                                            <div className="text-xs text-[var(--color-text-muted)] text-center p-1 leading-tight">Sin Imagen</div>
                                        )}
                                    </div>

                                    <div>
                                        <span className="text-lg text-[var(--color-primary)] font-bold leading-tight line-clamp-2">
                                            {selectedProduct.name}
                                        </span>
                                    </div>
                                </div>

                                {/* Primero el código del proveedor (es lo que se lee en la factura), al lado el SKU. */}
                                <div className="grid grid-cols-2 gap-4">
                                    {campoCodigoProveedor}
                                    <div>
                                        <label className="block text-xs text-[var(--color-text-muted)] mb-1">SKU / Código</label>
                                        <input
                                            type="text"
                                            name="sku"
                                            value={entryForm.sku}
                                            onChange={handleEntryChange}
                                            className="glass-input w-full"
                                            required
                                        />
                                    </div>
                                </div>

                                <div className="grid grid-cols-2 gap-4">
                                    <div>
                                        <label className="block text-xs text-[var(--color-text-muted)] mb-1">Costo ($)<ChipTrio campo="cost" /></label>
                                        <input
                                            type="number"
                                            name="cost"
                                            value={entryForm.cost}
                                            onChange={handleEntryChange}
                                            className="glass-input w-full"
                                            required
                                            min="0"
                                            step="0.01"
                                        />
                                    </div>
                                    <div>
                                        <label className="block text-xs text-[var(--color-text-muted)] mb-1">IVA (%)</label>
                                        <select
                                            name="tax"
                                            value={entryForm.tax}
                                            onChange={handleEntryChange}
                                            className="glass-input w-full"
                                        >
                                            <option value="0">Exento (0%)</option>
                                            <option value="19">IVA (19%)</option>
                                        </select>

                                    </div>
                                </div>

                                <div className="grid grid-cols-2 gap-4">
                                    <div>
                                        <label className="block text-xs text-[var(--color-text-muted)] mb-1">Utilidad (%)</label>
                                        <input
                                            type="number"
                                            name="margin"
                                            value={entryForm.margin}
                                            onChange={handleEntryChange}
                                            className="glass-input w-full"
                                        />
                                    </div>
                                    <div>
                                        <label className="block text-xs text-[var(--color-text-muted)] mb-1">Precio Venta ($)</label>
                                        <input
                                            type="number"
                                            name="price"
                                            value={entryForm.price}
                                            onChange={handleEntryChange}
                                            className="glass-input w-full"
                                            required
                                            min="0"
                                            step="0.01"
                                        />
                                    </div>
                                </div>

                                {campoOferta}
                                {esEscritorio && seccionPreciosCompra}

                                <div>
                                    <label className="block text-xs text-[var(--color-text-muted)] mb-1">Cantidad a ingresar<ChipTrio campo="quantity" /></label>
                                    <input
                                        type="number"
                                        name="quantity"
                                        value={entryForm.quantity}
                                        onChange={handleEntryChange}
                                        className="glass-input w-full text-lg font-bold"
                                        required
                                        min="0.001"
                                        step="any"
                                    />
                                </div>

                                <div className="grid grid-cols-2 gap-4">
                                    <div>
                                        <label className="block text-xs text-[var(--color-text-muted)] mb-1"># Lote</label>
                                        <input
                                            type="text"
                                            name="batchNumber"
                                            value={entryForm.batchNumber || ''}
                                            onChange={handleEntryChange}
                                            className="glass-input w-full"
                                            placeholder="# de lote"
                                        />
                                    </div>
                                    <div>
                                        <label className="block text-xs text-[var(--color-text-muted)] mb-1">Fecha de Vencimiento</label>
                                        <input
                                            type="date"
                                            name="expiryDate"
                                            value={entryForm.expiryDate || ''}
                                            onChange={handleEntryChange}
                                            className="glass-input w-full"
                                        />
                                    </div>
                                </div>

                                {/* Total de esta línea: costo × cantidad. Es lo que se le
                                    paga al proveedor por este producto y permite
                                    contrastarlo con la factura que trae. */}
                                <div>
                                    <label className="block text-xs text-[var(--color-text-muted)] mb-1">
                                        Total del costo
                                        <ChipTrio campo="total" />
                                    </label>
                                    <input
                                        type="number"
                                        name="total"
                                        value={entryForm.total}
                                        onChange={handleEntryChange}
                                        min="0"
                                        step="any"
                                        className="glass-input w-full text-lg font-bold text-[var(--color-primary)]"
                                        placeholder="0"
                                    />
                                    <p className="text-[10px] text-[var(--color-text-muted)] mt-1">
                                        Editá dos de: costo, cantidad y total. El otro se calcula.
                                    </p>
                                </div>

                                <div className="flex gap-2 mt-4">
                                    <button
                                        type="button"
                                        onClick={handleCancel}
                                        className="px-4 py-3 bg-white/10 hover:bg-white/20 text-[var(--color-text)] rounded-lg transition-colors flex-1"
                                    >
                                        Cancelar
                                    </button>
                                    <button
                                        type="submit"
                                        className="btn-primary py-3 flex items-center justify-center gap-2 flex-1"
                                    >
                                        <Plus size={20} /> Agregar a Factura
                                    </button>
                                </div>
                            </>
                        ) : (
                            <div className="flex flex-col items-center justify-center h-48 text-[var(--color-text-muted)] border border-dashed border-[var(--glass-border)] rounded-xl">
                                <Search size={32} className="mb-2 opacity-50" />
                                <p>Busca y selecciona un producto</p>
                            </div>
                        )}
                    </form>
                </div>

                {/* Right Column: Invoice Details (8 cols) */}
                <div className="col-span-12 lg:col-span-8 h-full flex flex-col gap-4">
                    {/* Header Info */}
                    <div className="glass-card p-4">
                        <h2 className="text-lg font-bold text-[var(--color-text)] mb-4 flex items-center gap-2">
                            <ShoppingCart size={20} className="text-[var(--color-primary)]" />
                            Detalles de la Compra
                        </h2>
                        {avisoRecuperada}
                        {avisoDudas}
                        {desdePedido && (
                            <div className="mb-4 px-3 py-2 rounded-lg bg-[var(--color-primary)]/10 border border-[var(--color-primary)]/40 text-xs text-[var(--color-primary)] flex items-center gap-2">
                                <PackagePlus size={14} />
                                Cargado desde el <strong>pedido #{desdePedido.orderId}</strong> a {desdePedido.supplierName}.
                                Revisá cantidades y precios antes de guardar.
                            </div>
                        )}
                        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                            <div>
                                <label className="block text-xs text-[var(--color-text-muted)] mb-1">Proveedor</label>
                                <select
                                    value={invoiceData.supplierId}
                                    onChange={(e) => setInvoiceData({ ...invoiceData, supplierId: e.target.value })}
                                    className="glass-input w-full"
                                >
                                    <option value="">Seleccionar Proveedor...</option>
                                    {suppliers.map(s => (
                                        <option key={s.id} value={s.id} className="bg-gray-200 text-gray-800 dark:bg-gray-900 dark:text-gray-200">{s.name}</option>
                                    ))}
                                </select>
                            </div>
                            <div>
                                <label className="block text-xs text-[var(--color-text-muted)] mb-1">N° Factura</label>
                                <input
                                    type="text"
                                    value={invoiceData.invoiceNumber}
                                    onChange={(e) => setInvoiceData({ ...invoiceData, invoiceNumber: e.target.value })}
                                    className="glass-input w-full"
                                    placeholder="#12345"
                                />
                            </div>
                            <div>
                                <label className="block text-xs text-[var(--color-text-muted)] mb-1">Fecha</label>
                                <input
                                    type="date"
                                    value={invoiceData.date}
                                    onChange={(e) => setInvoiceData({ ...invoiceData, date: e.target.value })}
                                    className="glass-input w-full"
                                />
                            </div>
                        </div>
                        {/* Payment Details */}
                        <div className="mt-4 pt-4 border-t border-[var(--glass-border)]">
                            <div className="flex items-center gap-4 mb-4">
                                <label className="flex items-center cursor-pointer gap-2">
                                    <div className="relative">
                                        <input
                                            type="checkbox"
                                            className="sr-only p-2"
                                            checked={invoiceData.isCredit}
                                            onChange={(e) => setInvoiceData({ ...invoiceData, isCredit: e.target.checked })}
                                        />
                                        <div className={`w-10 h-6 rounded-full transition-colors ${invoiceData.isCredit ? 'bg-[var(--color-primary)]' : 'bg-gray-600'}`}></div>
                                        <div className={`absolute left-1 top-1 bg-white w-4 h-4 rounded-full transition-transform ${invoiceData.isCredit ? 'translate-x-4' : 'translate-x-0'}`}></div>
                                    </div>
                                    <span className="text-[var(--color-text)] font-medium">¿Compra a Crédito?</span>
                                </label>
                            </div>

                            {invoiceData.isCredit ? (
                                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                                    <div>
                                        <label className="block text-xs text-[var(--color-text-muted)] mb-1">Días de Plazo</label>
                                        <input
                                            type="number"
                                            value={invoiceData.creditDays}
                                            onChange={(e) => {
                                                const days = parseInt(e.target.value) || 0;
                                                const newDate = new Date(invoiceData.date);
                                                newDate.setDate(newDate.getDate() + days);
                                                setInvoiceData({
                                                    ...invoiceData,
                                                    creditDays: e.target.value,
                                                    expiryDate: newDate.toISOString().split('T')[0]
                                                });
                                            }}
                                            className="glass-input w-full"
                                            placeholder="#"
                                        />
                                    </div>
                                    <div>
                                        <label className="block text-xs text-[var(--color-text-muted)] mb-1">Fecha de Caducidad</label>
                                        <input
                                            type="date"
                                            value={invoiceData.expiryDate}
                                            onChange={(e) => setInvoiceData({ ...invoiceData, expiryDate: e.target.value })}
                                            className="glass-input w-full"
                                        />
                                    </div>
                                    <div>
                                        <label className="block text-xs text-[var(--color-text-muted)] mb-1">Abono Inicial ($)</label>
                                        <input
                                            type="number"
                                            value={invoiceData.deposit}
                                            onChange={(e) => setInvoiceData({ ...invoiceData, deposit: e.target.value })}
                                            className="glass-input w-full"
                                            placeholder="0.00"
                                        />
                                    </div>
                                </div>
                            ) : (
                                <div className="flex gap-4 items-end">
                                    <div className="flex-1">
                                        <label className="block text-xs text-[var(--color-text-muted)] mb-1">Método de Pago</label>
                                        <select
                                            value={invoiceData.paymentMethod}
                                            onChange={(e) => setInvoiceData({ ...invoiceData, paymentMethod: e.target.value })}
                                            className="glass-input w-full"
                                        >
                                            <option value="Efectivo">Efectivo in Cash</option>
                                            <option value="Tarjeta">Tarjeta Débito/Crédito</option>
                                            <option value="Transferencia">Transferencia Bancaria</option>
                                        </select>
                                    </div>
                                    {/* Al contado también sale plata de algún lado (Kevin, 7-dic-2026):
                                        el selector va al lado del método, con cualquier método y aunque
                                        todavía no haya productos. */}
                                    <SaleDe
                                        opciones={opcionesSaleDe} value={saleDe} onChange={setSaleDe}
                                        metodo={medioSaleDe} monto={pagadoAlGuardar}
                                        className="flex-1 min-w-0"
                                        labelClassName="block text-xs text-[var(--color-text-muted)] mb-1"
                                        selectClassName="glass-input w-full"
                                    />
                                    <div>
                                        <label className="block text-xs text-[var(--color-text-muted)] mb-1">Comprobante</label>
                                        <label className="flex items-center gap-2 px-4 py-2.5 bg-[var(--color-surface)] border border-dashed border-[var(--glass-border)] rounded-lg cursor-pointer hover:bg-white/5 transition-colors">
                                            <Paperclip size={18} className="text-[var(--color-text-muted)]" />
                                            <span className="text-sm text-[var(--color-text-muted)] truncate max-w-[150px]">
                                                {invoiceData.document ? invoiceData.document.name : 'Adjuntar'}
                                            </span>
                                            <input
                                                type="file"
                                                accept="image/*,.pdf"
                                                onChange={(e) => setInvoiceData({ ...invoiceData, document: e.target.files?.[0] || null })}
                                                className="hidden"
                                            />
                                        </label>
                                    </div>
                                    {invoiceData.document && (
                                        <button
                                            onClick={() => setInvoiceData({ ...invoiceData, document: null })}
                                            className="p-2.5 text-red-400 hover:bg-red-500/10 rounded-lg transition-colors"
                                            title="Quitar documento"
                                        >
                                            <X size={18} />
                                        </button>
                                    )}
                                </div>
                            )}
                            {invoiceData.isCredit && pagadoAlGuardar > 0 && (
                                <SaleDe
                                    opciones={opcionesSaleDe} value={saleDe} onChange={setSaleDe}
                                    label="El abono inicial sale de"
                                    monto={pagadoAlGuardar}
                                    className="mt-4 max-w-md"
                                    labelClassName="block text-xs text-[var(--color-text-muted)] mb-1"
                                    selectClassName="glass-input w-full"
                                />
                            )}
                        </div>
                    </div>

                    {/* Items Table */}
                    <div className="glass-card flex-1 overflow-hidden flex flex-col p-0">
                        <div className="overflow-x-auto flex-1 custom-scrollbar">
                            <table className="w-full text-left">
                                <thead className="bg-[var(--glass-bg)] text-[var(--color-text-muted)] text-xs uppercase font-semibold sticky top-0 backdrop-blur-md">
                                    <tr>
                                        {/* Primero el código del proveedor: es el que se lee en la
                                            factura de papel, así se encuentra el renglón de un vistazo. */}
                                        <th className="px-4 py-3">Cód. prov.</th>
                                        <th className="px-4 py-3">SKU</th>
                                        <th className="px-4 py-3">Producto</th>
                                        <th className="px-4 py-3 text-right">Cant.</th>
                                        <th className="px-4 py-3 text-right">Costo U.</th>
                                        <th className="px-4 py-3 text-center">IVA</th>
                                        <th className="px-4 py-3 text-right">Subtotal</th>
                                        <th className="px-4 py-3 text-center">Acción</th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-[var(--glass-border)]">
                                    {invoiceItems.length === 0 ? (
                                        <tr>
                                            <td colSpan="8" className="text-center py-10 text-[var(--color-text-muted)]">
                                                No hay productos en la factura.
                                            </td>
                                        </tr>
                                    ) : (
                                        invoiceItems.map((item, index) => (
                                            <tr key={index} className="hover:bg-[var(--glass-bg)] transition-colors">
                                                <td className="px-4 py-3 text-[var(--color-text)] text-sm font-mono">
                                                    {item.codigoProveedor || contextoPrecios[String(item.id)]?.codigos || <span className="text-[var(--color-text-muted)]">—</span>}
                                                </td>
                                                <td className="px-4 py-3 text-[var(--color-text-muted)] text-sm">{item.sku}</td>
                                                <td className="px-4 py-3 text-[var(--color-text)] font-medium">
                                                    {item.name}
                                                    {item.dudaCosto && <p className="text-xs text-amber-400 font-normal">Costo en duda</p>}
                                                    <div className="mt-1">
                                                        <BotonPreciosRenglon
                                                            item={item}
                                                            contexto={contextoPrecios[String(item.id)]}
                                                            cajas={cajasDe(item.id)}
                                                            onAbrir={() => handleEditItem(index)}
                                                        />
                                                    </div>
                                                </td>
                                                <td className="px-4 py-3 text-right text-[var(--color-text-muted)]">{item.quantity}</td>
                                                <td className="px-4 py-3 text-right text-[var(--color-text-muted)]">${item.cost.toLocaleString()}</td>
                                                <td className="px-4 py-3 text-center text-[var(--color-text-muted)]">{item.tax}%</td>
                                                <td className="px-4 py-3 text-right font-bold text-[var(--color-primary)]">
                                                    ${item.total.toLocaleString(undefined, { maximumFractionDigits: 0 })}
                                                </td>
                                                <td className="px-4 py-3 text-center flex justify-center gap-2">
                                                    <button
                                                        onClick={() => handleEditItem(index)}
                                                        className="p-1 hover:bg-[var(--color-surface-hover)] rounded text-blue-400 hover:text-blue-300 transition-colors"
                                                        title="Editar"
                                                    >
                                                        <Edit size={16} />
                                                    </button>
                                                    <button
                                                        onClick={() => handleRemoveItem(index)}
                                                        className="p-1 hover:bg-[var(--color-surface-hover)] rounded text-red-400 hover:text-red-300 transition-colors"
                                                        title="Eliminar"
                                                    >
                                                        <Trash2 size={16} />
                                                    </button>
                                                </td>
                                            </tr>
                                        ))
                                    )}
                                </tbody>
                            </table>
                        </div>

                        {/* Footer Totals */}
                        <div className="bg-[var(--glass-bg)] p-4 border-t border-[var(--glass-border)]">
                            {/* Observation Row */}
                            <div className="mb-4">
                                <label className="block text-xs text-[var(--color-text-muted)] mb-1">Observación de la compra (opcional)</label>
                                <textarea
                                    value={invoiceData.observation}
                                    onChange={(e) => setInvoiceData({ ...invoiceData, observation: e.target.value })}
                                    placeholder="Notas adicionales sobre la compra..."
                                    className="glass-input w-full resize-none h-16 text-sm"
                                />
                            </div>
                            {/* Totals Row */}
                            <div className="flex justify-between items-center gap-4">
                                <div>
                                    <span className="text-[var(--color-text-muted)] text-sm">Items: {invoiceItems.length}</span>
                                </div>
                                <div className="flex items-center gap-6">
                                    <div className="text-right">
                                        <div className="text-xs text-[var(--color-text-muted)]">Subtotal (Neto): ${subtotal.toLocaleString()}</div>
                                        {otrosDeLaFactura.map(([n, m]) => <div key={n} className="text-xs text-[var(--color-text-muted)]">{n}: ${redondo(m)}</div>)}
                                        <div className="text-xs text-green-400">Total IVA: ${taxAmount.toLocaleString(undefined, { maximumFractionDigits: 0 })}</div>
                                        <div className="text-sm text-[var(--color-text-muted)] mt-1">Total Factura</div>
                                        <div className="text-3xl font-bold text-[var(--color-text)] neon-text">
                                            ${totalAmount.toLocaleString(undefined, { maximumFractionDigits: 2 })}
                                        </div>
                                    </div>
                                    {can('purchases.create') && (
                                        <AsyncButton
                                            onClick={handleSavePurchase}
                                            icon={<Save size={20} />}
                                            loadingText="Guardando…"
                                            className="btn-primary py-3 px-8 flex items-center gap-2 shadow-lg hover:shadow-[0_0_20px_rgba(0,240,255,0.4)] transition-all"
                                        >
                                            Guardar Compra
                                        </AsyncButton>
                                    )}
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
            </div>

            {/* ProductModal - shared by both views */}
            <ProductModal
                isOpen={isProductModalOpen}
                onClose={() => setIsProductModalOpen(false)}
                onSave={handleSaveNewProduct}
            />

            {showCameraScanner && (
                <div className="fixed inset-0 bg-black/70 z-[200] flex items-center justify-center p-4">
                    <div className="bg-[var(--color-surface)] rounded-2xl w-full max-w-sm overflow-hidden">
                        <div className="flex items-center justify-between p-4 border-b border-[var(--glass-border)]">
                            <h3 className="font-bold text-[var(--color-text)]">Escanear Código</h3>
                            <button onClick={() => setShowCameraScanner(false)} className="text-[var(--color-text-muted)]">
                                <X size={20} />
                            </button>
                        </div>
                        <div id={scannerContainerId} className="w-full" />
                    </div>
                </div>
            )}

            {/* Renglones que NO llegaron al inventario.
                Va como cuadro que hay que cerrar a mano y no como mensajito que
                se desvanece: es mercadería que se pagó y que el sistema no
                contó. Antes esto pasaba en silencio — la compra decía "listo",
                se creaba un lote colgado de un producto inexistente y el stock
                no llegaba a ningún lado. */}
            {avisoSinAplicar?.length > 0 && (
                <div className="fixed inset-0 bg-black/70 z-[210] flex items-center justify-center p-4">
                    <div className="bg-[var(--color-surface)] border border-amber-500/50 rounded-2xl w-full max-w-lg overflow-hidden max-h-[90vh] flex flex-col">
                        <div className="p-4 border-b border-[var(--glass-border)]">
                            <h3 className="font-bold text-amber-400 text-lg">
                                La compra se guardó, pero {avisoSinAplicar.length}{' '}
                                {avisoSinAplicar.length === 1 ? 'producto no entró' : 'productos no entraron'} al inventario
                            </h3>
                            <p className="text-xs text-[var(--color-text-muted)] mt-1">
                                Esa mercadería está pagada pero el sistema no la va a contar. Revisá
                                estos renglones y cargalos a mano, o corregí el producto y volvé a
                                cargar la factura.
                            </p>
                        </div>
                        <div className="max-h-72 overflow-y-auto divide-y divide-[var(--glass-border)]">
                            {avisoSinAplicar.map((i, n) => (
                                <div key={`${i.id}-${n}`} className="p-3">
                                    <div className="font-semibold text-[var(--color-text)] text-sm">
                                        {i.name}
                                        {i.quantity != null && (
                                            <span className="text-[var(--color-text-muted)] font-normal"> · {i.quantity} unidades</span>
                                        )}
                                    </div>
                                    <div className="text-xs text-amber-400 mt-0.5">{i.motivo}</div>
                                    {i.sku && <div className="text-[10px] text-[var(--color-text-muted)] font-mono mt-0.5">SKU {i.sku}</div>}
                                </div>
                            ))}
                        </div>
                        <div className="p-4 border-t border-[var(--glass-border)]">
                            <button
                                onClick={() => setAvisoSinAplicar(null)}
                                className="w-full py-2.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-white font-bold text-sm"
                            >
                                Entendido
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </>
    );
};

export default Purchases;


