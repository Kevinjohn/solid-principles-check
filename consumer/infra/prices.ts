const prices = new Map([['pen', 125], ['notebook', 325]]);

export function unitPrice(sku: string) {
  const price = prices.get(sku);
  if (price === undefined) throw new Error('Unlisted product');
  return price;
}
