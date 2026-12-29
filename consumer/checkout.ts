import { orderTotal } from './domain/order.js';

export function quotedOrderTotal(quantity: number, sku: string) {
  return orderTotal(quantity, sku);
}
