# Bounded evidence

Each default head excerpt has at most 120 lines and 3,500 characters. Check `omittedFiles`, `omittedLines`, `omittedRanges`, `omittedChangeRanges`, `omittedDeletionRanges` and `structuralOmissions`. Never bridge omitted ranges, reconstruct deleted text or infer a contract from a symbol name.

When running in `bounded` mode and one missing fact would change a decision, give the operator a request for a listed `availableContext` path. For example, copy the actual `snapshotId` and use the exact available path and coordinates.

Only the operator can approve additional disclosure. For a complete analysis, start a new run with the original scope and options plus `--context /private/request.json`. With a supplied bundle, the operator who prepared it must regenerate it from that same snapshot. Never expand disclosure without approval. Changed inputs invalidate the request. The script rejects old records against the new generation.

```json
{
  "snapshotId": "<digest from prepareContext>",
  "ranges": [
    {"file":"src/caller.ts","start":4,"end":9,"reason":"Can two requests share this state while one waits?"}
  ]
}
```

The list has at most 100 paths in the target. It covers changed and affected files, their direct resolved imports (including permitted local declarations), direct importers and potential callers through analyzed pure re-export modules. Check the actual binding before relying on a caller. A module may import an unrelated export. Ordinary importers do not open their own callers for inspection. An accepted request has at most six disjoint ranges of 40 lines each, 120 lines and 12,000 bytes of line content total. Reasons are limited to 300 characters and the request to 16,384 bytes. Additional lines are supporting evidence only. If unavailable, keep the question open.
