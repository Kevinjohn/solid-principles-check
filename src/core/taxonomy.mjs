/**
 * Shared architectural concern classification and anti-dogma allowlists
 * consumed by language adapters and SOLID rules.
 */

const CONCERN_RULES = [
  {
    bucket: 'db',
    exact: [
      'pg',
      'postgres',
      'mysql',
      'mysql2',
      'sqlite',
      'sqlite3',
      'better-sqlite3',
      'knex',
      'drizzle-orm',
      'prisma',
      'mongoose',
      'mongodb',
      'typeorm',
      'sequelize',
      'ioredis',
      'redis',
      'kysely',
      'mikro-orm',
      '@adonisjs/lucid',
      '@aws-sdk/client-dynamodb',
      '@libsql/client',
      '@neondatabase/serverless',
      '@supabase/supabase-js',
    ],
    prefixes: ['@prisma/'],
  },
  {
    bucket: 'http',
    exact: [
      'http',
      'node:http',
      'https',
      'node:https',
      'http2',
      'node:http2',
      'net',
      'node:net',
      'tls',
      'node:tls',
      'dgram',
      'node:dgram',
      'axios',
      'got',
      'undici',
      'node-fetch',
      'ky',
      'express',
      'fastify',
      'koa',
      'hono',
      'ws',
      'socket.io',
      '@adonisjs/core/http',
      'stripe',
      'twilio',
    ],
    prefixes: [],
  },
  {
    bucket: 'fs',
    exact: [
      'fs',
      'node:fs',
      'fs/promises',
      'node:fs/promises',
      'fs-extra',
      'chokidar',
      'graceful-fs',
      '@aws-sdk/client-s3',
      '@google-cloud/storage',
    ],
    prefixes: [],
  },
  {
    bucket: 'ui',
    exact: [
      'react',
      'react-dom',
      'vue',
      'svelte',
      'solid-js',
      'preact',
      'next',
      'edge.js',
      'ejs',
      'handlebars',
      'pug',
    ],
    prefixes: ['@inertiajs/'],
  },
  {
    bucket: 'queue',
    exact: ['bull', 'bullmq', 'amqplib', 'kafkajs', 'nats', '@aws-sdk/client-sqs', '@google-cloud/pubsub'],
    prefixes: [],
  },
  {
    bucket: 'mail',
    exact: ['nodemailer', 'resend', 'postmark', '@aws-sdk/client-ses', '@adonisjs/mail'],
    prefixes: ['@sendgrid/'],
  },
  {
    bucket: 'process',
    exact: ['child_process', 'node:child_process', 'worker_threads', 'node:worker_threads', 'cluster', 'node:cluster'],
    prefixes: [],
  },
];

export const VOLATILE_CONCERN_BUCKETS = new Set(['db', 'http', 'fs', 'queue', 'mail', 'process']);

export const STANDARD_RUNTIME_ENV_KEYS = new Set([
  'NODE_ENV',
  'NO_COLOR',
  'FORCE_COLOR',
  'TERM',
  'CI',
  'DEBUG',
  'TZ',
  'TMPDIR',
  'HOME',
  'PATH',
]);

export const PURE_VALUE_OBJECT_NAMES = new Set([
  'Date',
  'Map',
  'Set',
  'WeakMap',
  'WeakSet',
  'RegExp',
  'URL',
  'URLSearchParams',
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'URIError',
  'AggregateError',
  'Promise',
  'Array',
  'Object',
  'Function',
  'Buffer',
  'Int8Array',
  'Uint8Array',
  'Uint8ClampedArray',
  'Int16Array',
  'Uint16Array',
  'Int32Array',
  'Uint32Array',
  'Float32Array',
  'Float64Array',
  'BigInt64Array',
  'BigUint64Array',
  'DataView',
  'ArrayBuffer',
  'SharedArrayBuffer',
  'TextEncoder',
  'TextDecoder',
  'AbortController',
  'EventTarget',
  'CustomEvent',
  'Event',
  'Headers',
  'FormData',
  'Blob',
  'File',
  'ReadableStream',
  'WritableStream',
  'TransformStream',
  'Proxy',
  'FinalizationRegistry',
  'WeakRef',
  'Window',
  'Document',
  'Node',
  'Element',
  'HTMLElement',
  'SVGElement',
  'MathMLElement',
  'HTMLInputElement',
  'HTMLFormElement',
  'HTMLAnchorElement',
  'HTMLButtonElement',
  'HTMLCanvasElement',
  'Response',
  'Request',
]);

export const LIFECYCLE_HOOK_NAMES = new Set([
  'dispose',
  'close',
  'destroy',
  'init',
  'initialize',
  'start',
  'stop',
  'boot',
  'ready',
  'shutdown',
  'teardown',
  'cleanup',
  'onInit',
  'onDestroy',
  'onMount',
  'onUnmount',
  'beforeEach',
  'afterEach',
]);

export function classifyConcernBucket(specifier) {
  if (!specifier || specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('#')) {
    return null;
  }
  const lower = specifier.toLowerCase();
  for (const rule of CONCERN_RULES) {
    for (const exact of rule.exact) {
      if (lower === exact || lower.startsWith(`${exact}/`)) {
        return rule.bucket;
      }
    }
    for (const prefix of rule.prefixes) {
      if (lower.startsWith(prefix)) {
        return rule.bucket;
      }
    }
  }
  return null;
}

export function isNoopClassName(name) {
  return /^(?:Noop|NoOp|Null|Dummy|Stub|Fake|Empty|Silent|Mock)/i.test(name ?? '');
}

export function isOptionsLikeTypeName(name) {
  return /(?:Options|Opts|Config|Configuration|Props|Params|Parameters|Input|Init|Settings|Args|Arguments|Meta|Metadata|Payload|Dto|DTO|Record|Row|Entity|Schema|State|Event)$/u.test(
    name ?? '',
  );
}

export function isErrorOrValueClassName(name) {
  if (!name) return true;
  const trimmed = String(name).trim();
  if (PURE_VALUE_OBJECT_NAMES.has(trimmed)) return true;

  // Handle dotted expressions like `errors.E_BAD_CSRF_TOKEN` or `shieldErrors.E_FOO`
  const segments = trimmed.split('.');
  const leaf = segments[segments.length - 1] ?? trimmed;
  const namespace = segments.length > 1 ? segments[segments.length - 2] : '';

  if (PURE_VALUE_OBJECT_NAMES.has(leaf)) return true;
  if (/^E_[A-Z0-9_]+$/.test(leaf)) return true;
  if (/(?:Errors?|Exceptions?)$/i.test(namespace)) return true;

  return /(?:Error|Exception|Event|Result|Option|Dto|DTO|Id|Uuid|Money|Range|Span|Duration|Timestamp|Token|Key|Paginator|Request|Response|Header|Cookie)$/u.test(
    leaf,
  );
}

export function isErrorVariableName(name) {
  return /^(?:e|err|error|ex|exc|exception|cause|failure|fault)$/i.test(String(name ?? '').trim());
}

export function isFactoryOrBuilderName(name) {
  const n = name ?? '';
  return (
    /(?:Factory|Builder|Provider|Container|Registry|Composer|Module|Bootstrap|Wiring)$/i.test(n) ||
    /^(?:create|build|make|open|start|connect|wire)[A-Z]/.test(n)
  );
}

export function isInfraAdapterClassName(name) {
  return /(?:Repository|Repo|Adapter|Gateway|Client|Store|Dao|DAO|Driver|Connector|Transport|Sender|Mailer|Publisher|Consumer|Storage)$/i.test(
    name ?? '',
  );
}

const BOUNDARY_OR_INFRA_PATH_RE =
  /(?:^|\/)(?:controllers?|routes?|http|api|infra|infrastructure|adapters?|repositories?|clients?|drivers?|commands?|config|env|start|providers?|middleware|pages|components?|hooks?|ui|views?|reporters?|review|cli|e2e|bin|scripts|tests?|__tests__|fixtures|examples?|public|database|seeders?|migrations?|listeners?|workers?)\//i;

const BOUNDARY_BASENAME_RE =
  /(?:^|\/)(?:[^/]*(?:config|env|client|adapter|provider|controller|router|route|middleware|bootstrap|cli|handler|repository|repo|gateway|driver|transport|store|fetcher|worker)\.[^.]+|use[A-Z][^/]*\.[^.]+|configure\.[^.]+|[^/]+\.[jt]sx)$/i;

/**
 * Returns true when a file sits outside explicit boundary/infra/config/UI layers
 * so SOLID-D05 catches ambient env/fetch/singleton leaks in both layered (domain/, services/)
 * and feature-organized (src/billing/pricing.ts) business modules.
 */
export function isDomainOrServicePath(relPath) {
  const p = String(relPath ?? '');
  if (BOUNDARY_OR_INFRA_PATH_RE.test(p)) return false;
  if (BOUNDARY_BASENAME_RE.test(p)) return false;
  return true;
}

export function isCallbackOrHookTypeName(name) {
  return /(?:Callbacks?|Hooks?|Listeners?|Handlers?|Events?|Observers?)$/u.test(name ?? '');
}

export const CONCRETE_PROVIDER_LITERALS = new Set([
  'sqlite',
  'sqlite3',
  'better-sqlite3',
  'pg',
  'postgres',
  'postgresql',
  'mysql',
  'mysql2',
  'mariadb',
  'mssql',
  'mongodb',
  'mongo',
  'redis',
  'ioredis',
  'dynamodb',
  's3',
  'gcs',
  'r2',
  'stripe',
  'paypal',
  'braintree',
  'sendgrid',
  'postmark',
  'ses',
  'resend',
  'smtp',
  'mailgun',
  'twilio',
  'kafka',
  'rabbitmq',
  'sqs',
  'pubsub',
]);

export const BUILTIN_ERROR_KEYS = new Set(['message', 'stack', 'code', 'cause', 'name', 'status', 'statusCode', 'errors']);

export const AMBIENT_SINGLETON_PACKAGES = [
  'next/headers',
  'next/cache',
  'next/navigation',
  '$env/dynamic/private',
  '$env/dynamic/public',
  '$env/static/private',
  '$env/static/public',
  '@adonisjs/lucid/services/db',
  '@adonisjs/core/services/app',
  '@adonisjs/core/services/logger',
  '@adonisjs/mail/services/main',
  '@adonisjs/core/services/hash',
  'firebase/app',
  'firebase-admin/app',
];

export function isAmbientSingletonSpecifier(specifier) {
  if (!specifier) return false;
  const lower = specifier.toLowerCase();
  if (lower.startsWith('#start/env')) return true;
  return AMBIENT_SINGLETON_PACKAGES.some((pkg) => lower === pkg || lower.startsWith(`${pkg}/`));
}
