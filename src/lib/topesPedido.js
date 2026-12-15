// Cuántos productos trae la lista de Realizar Pedido (Pedidos a Proveedores).
// Lo usan el servidor (productsForOrder, api/_lib/reportActions.js) y la
// pantalla (src/pages/Orders.jsx), que con esto sabe si la lista vino cortada.

// Con un proveedor elegido: todos sus productos. El más grande hoy tiene 186.
export const TOPE_PEDIDO_PROVEEDOR = 1000;

// Buscando por nombre o SKU sin proveedor: los primeros 100 (de menos a más stock).
export const TOPE_PEDIDO_BUSQUEDA = 100;
