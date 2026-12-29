# Report delivery check

This branch is an isolated consumer of the pinned checker. Its domain layer cannot import infrastructure. The baseline scans the consumer directory. A pull request compares the two revisions and applies the same error threshold.

A change that imports pricing infrastructure in the order domain should fail with SOLID-D02. Code scanning and report retention should still finish. Moving the lookup to the caller should restore the passing result without changing the order total.

Use this branch only to exercise delivery. It is separate from the product branches.
