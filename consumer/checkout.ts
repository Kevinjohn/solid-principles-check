import { orderTotal } from './domain/order.js';
import { unitPrice } from './infra/prices.js';

export function quotedOrderTotal(quantity: number, sku: string) {
  return orderTotal(quantity, unitPrice(sku));
}
