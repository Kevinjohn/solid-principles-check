# Read-only fork check

This branch is an isolated consumer of the pinned checker. Keep the workflow, prices and policy unchanged throughout the experiment. No installation or build of the consumer is needed.

1. In an independently owned fork, create a branch from this exact upstream branch, `checks/fork-baseline`. Change only `consumer/domain/order.ts` to the first example below. Open a draft pull request back to `checks/fork-baseline`.
2. Wait for the failed run. Check the token permissions in the job log, the job summary and all three files in `consumer-reports`. Expect exit 1 and one SOLID-D02 at line 1. Save the head SHA and run link before the next change.
3. On the same branch replace the file with the second example. Expect a passing comparison with exit 0 and no active findings. Verify the corrected head in the report and inspect the summary and retained files again. Both comparisons use the initial clean baseline. The second need not credit a resolution.
4. Neither run should post a comment, create a preparation bundle or upload to code scanning. Close the draft without merging after review.

## Introduce the dependency

```ts
import { unitPrice } from '../infra/prices.js';

export function orderTotal(quantity: number, sku: string) {
  return quantity * unitPrice(sku);
}
```

## Keep the lookup in the caller

```ts
export function orderTotal(quantity: number, price: number) {
  return quantity * price;
}
```
