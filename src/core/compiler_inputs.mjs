import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

const MAX_BYTES = 16 * 1024 * 1024;
const object = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));

function isPackageJsonPath(file) {
  const parts = file.split('/');
  if (parts.shift() !== 'node_modules' || !file.endsWith('.json')) return false;
  if (parts.length < (parts[0].startsWith('@') ? 3 : 2)) return false;
  return parts.every(part => part && part !== '.' && part !== '..' && !/[\\:\0]/.test(part));
}

// The caller supplies immutable compiler presets for the exact commits in
// the comparison. Never resolve a missing version from the live checkout.
export async function readCompilerInputs(file) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  let data;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error('Compiler inputs must be a regular file of at most 16 MiB.');
    const chunks = [];
    for await (const chunk of handle.createReadStream({ end: MAX_BYTES, autoClose: false })) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    if (bytes.length !== stat.size) throw new Error('Compiler inputs changed while reading.');
    try {
      data = JSON.parse(bytes.toString('utf8'));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw new Error('Invalid compiler inputs. Expected a JSON document.');
    }
  } finally {
    await handle.close();
  }
  if (data?.schemaVersion !== 1 || !object(data.snapshots) || Object.keys(data).length !== 2) {
    throw new Error('Invalid compiler inputs. Expected schemaVersion 1 and snapshots keyed by commit.');
  }
  for (const [commit, files] of Object.entries(data.snapshots)) {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) || !object(files)) {
      throw new Error('Invalid compiler inputs. Each snapshot requires a full commit ID and a file map.');
    }
    for (const [name, text] of Object.entries(files)) {
      if (!isPackageJsonPath(name) || typeof text !== 'string') {
        throw new Error('Invalid compiler inputs. Only JSON file text under node_modules is supported.');
      }
    }
  }
  return data.snapshots;
}

export function compilerInputMetadata(files) {
  if (!files) return {};
  const paths = Object.keys(files).sort();
  const entries = paths.map(name => [name, files[name]]);
  return {
    compilerPresets: new Map(entries),
    compilerInputs: {
      paths,
      sha256: createHash('sha256').update(JSON.stringify(entries)).digest('hex'),
    },
  };
}
