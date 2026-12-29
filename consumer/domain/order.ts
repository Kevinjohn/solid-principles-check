import { unitPrice } from '../infra/prices.js';

export function orderTotal(quantity: number, sku: string) {
  return quantity * unitPrice(sku);
}
