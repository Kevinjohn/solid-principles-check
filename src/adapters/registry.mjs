import path from 'node:path';

export class AdapterRegistry {
  #adapters = [];
  #fallback = null;

  register(adapter) {
    if (adapter.isFallback) {
      this.#fallback = adapter;
      return this;
    }
    this.#adapters.push(adapter);
    return this;
  }

  canAnalyzeFile(relPath) {
    const ext = path.extname(relPath).toLowerCase();
    for (const adapter of this.#adapters) {
      if (adapter.extensions.includes(ext)) return true;
    }
    if (this.#fallback && typeof this.#fallback.canHandleExtension === 'function') {
      return this.#fallback.canHandleExtension(ext);
    }
    return false;
  }

  resolveForFile(relPath) {
    const ext = path.extname(relPath).toLowerCase();
    for (const adapter of this.#adapters) {
      if (adapter.extensions.includes(ext)) {
        return adapter;
      }
    }
    if (!this.#fallback) {
      throw new Error(`No adapter registered for extension "${ext}" and no fallback adapter configured.`);
    }
    return this.#fallback;
  }

  // The current compiler-input format describes a single project per snapshot.
  get project() {
    return this.listAdapters().find(adapter => adapter.project)?.project;
  }

  listAdapters() {
    return [...this.#adapters, ...(this.#fallback ? [this.#fallback] : [])];
  }
}
