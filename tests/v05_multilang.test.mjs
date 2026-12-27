import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkSolid } from '../src/index.mjs';

test('v0.5 multi-language: Python catches cycles, layers, mixed concerns, bloated Protocol, bool flags, ambient env, stubs, and ignores tests/docstrings', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-py-'));
  try {
    await fs.mkdir(path.join(dir, 'src/domain'), { recursive: true });
    await fs.mkdir(path.join(dir, 'src/infra'), { recursive: true });
    await fs.writeFile(
      path.join(dir, 'solid.config.json'),
      JSON.stringify({
        layers: [
          { name: 'domain', include: ['src/domain/**'], disallow: ['infra'] },
          { name: 'infra', include: ['src/infra/**'] },
        ],
      }),
    );

    // Cycle + layer violation + mixed concerns + ambient env + bool flags + Protocol + stub
    await fs.writeFile(
      path.join(dir, 'src/domain/billing.py'),
      `"""
import fake_not_real
os.environ['IGNORED_IN_DOCSTRING']
"""
import os
import sqlalchemy
import fastapi
import boto3
from .ledger import record_entry
from ..infra.stripe_client import charge

class AccountPort(Protocol):
    def m1(self): ...
    def m2(self): ...
    def m3(self): ...
    def m4(self): ...
    def m5(self): ...
    def m6(self): ...
    def m7(self): ...
    def m8(self): ...
    def m9(self): ...
    def m10(self): ...

def process_order(order_id: str, dry_run: bool = False, notify: bool = True):
    api_key = os.environ["BILLING_KEY"]
    return record_entry(order_id, api_key)

class ReadOnlyRepo:
    def delete(self, id: str):
        raise NotImplementedError("read only")
`,
    );
    await fs.writeFile(
      path.join(dir, 'src/domain/ledger.py'),
      `from .billing import process_order
def record_entry(order_id: str, key: str):
    return (order_id, key)
`,
    );
    await fs.writeFile(
      path.join(dir, 'src/infra/stripe_client.py'),
      `def charge(amount: int):
    return amount
`,
    );
    // Test file must be skipped by isTestFilePath
    await fs.writeFile(
      path.join(dir, 'src/domain/test_billing.py'),
      `import os
from ..infra.stripe_client import charge
def test_stub():
    os.environ["TEST_ONLY"]
    raise NotImplementedError("test")
`,
    );

    const result = await checkSolid({ repoRoot: dir, scanAll: true });
    const ruleIds = new Set(result.findings.map((f) => f.ruleId));

    assert.ok(ruleIds.has('SOLID-D01'), `Expected Python cycle SOLID-D01, got ${[...ruleIds]}`);
    assert.ok(ruleIds.has('SOLID-D02'), `Expected Python layer SOLID-D02, got ${[...ruleIds]}`);
    assert.ok(ruleIds.has('SOLID-S02'), `Expected Python mixed concerns SOLID-S02, got ${[...ruleIds]}`);
    assert.ok(ruleIds.has('SOLID-I03'), `Expected Python bloated Protocol SOLID-I03, got ${[...ruleIds]}`);
    assert.ok(ruleIds.has('SOLID-I05'), `Expected Python bool-flag SOLID-I05, got ${[...ruleIds]}`);
    assert.ok(ruleIds.has('SOLID-D05'), `Expected Python ambient env SOLID-D05, got ${[...ruleIds]}`);
    assert.ok(ruleIds.has('SOLID-L01'), `Expected Python stub SOLID-L01, got ${[...ruleIds]}`);
    assert.equal(
      result.findings.some((f) => f.file.endsWith('test_billing.py')),
      false,
      'test_billing.py must be excluded as a test file',
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('v0.5 multi-language: Go (go.mod layers, bloated interface, provider switch, ambient env) and excludes _test.go', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-go-'));
  try {
    await fs.mkdir(path.join(dir, 'internal/domain'), { recursive: true });
    await fs.mkdir(path.join(dir, 'internal/infra'), { recursive: true });
    await fs.writeFile(path.join(dir, 'go.mod'), 'module github.com/acme/shop\n\ngo 1.23\n');
    await fs.writeFile(
      path.join(dir, 'solid.config.json'),
      JSON.stringify({
        layers: [
          { name: 'domain', include: ['internal/domain/**'], disallow: ['infra'] },
          { name: 'infra', include: ['internal/infra/**'] },
        ],
      }),
    );

    await fs.writeFile(
      path.join(dir, 'internal/infra/db.go'),
      `package infra
func Connect() string { return "ok" }
`,
    );
    await fs.writeFile(
      path.join(dir, 'internal/domain/orders.go'),
      `package domain

import (
	"os"
	"github.com/acme/shop/internal/infra"
)

type OrderStore interface {
	Find(id string) string
	List() []string
	Create(id string) error
	Update(id string) error
	Delete(id string) error
	Archive(id string) error
	Restore(id string) error
	Count() int
	ExportCsv() string
	PurgeOld() error
}

func SelectDriver(driver string) string {
	_ = infra.Connect()
	_ = os.Getenv("DB_DSN")
	switch driver {
	case "postgres":
		return "pg"
	case "mysql":
		return "my"
	case "sqlite":
		return "sq"
	}
	return ""
}
`,
    );
    await fs.writeFile(
      path.join(dir, 'internal/domain/orders_test.go'),
      `package domain
import "github.com/acme/shop/internal/infra"
func TestOrders() { _ = infra.Connect() }
`,
    );

    const result = await checkSolid({ repoRoot: dir, scanAll: true });
    const ruleIds = new Set(result.findings.map((f) => f.ruleId));

    assert.ok(ruleIds.has('SOLID-D02'), `Expected Go layer violation SOLID-D02, got ${[...ruleIds]}`);
    assert.ok(ruleIds.has('SOLID-I03'), `Expected Go bloated interface SOLID-I03, got ${[...ruleIds]}`);
    assert.ok(ruleIds.has('SOLID-O03'), `Expected Go provider switch SOLID-O03, got ${[...ruleIds]}`);
    assert.ok(ruleIds.has('SOLID-D05'), `Expected Go os.Getenv SOLID-D05, got ${[...ruleIds]}`);
    assert.equal(
      result.findings.some((f) => f.file.endsWith('_test.go')),
      false,
      'Go _test.go files must be excluded',
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('v0.5 multi-language: Rust, Swift, PHP PSR-4, and Ruby structural & graph analysis', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'solid-polyglot-'));
  try {
    // Rust cycle + bloated trait + env::var + unimplemented!()
    await fs.mkdir(path.join(dir, 'src/domain'), { recursive: true });
    await fs.writeFile(
      path.join(dir, 'src/domain/a.rs'),
      `use crate::domain::b::ping;
use std::env;
pub trait MegaPort {
    fn a(&self);
    fn b(&self);
    fn c(&self);
    fn d(&self);
    fn e(&self);
    fn f(&self);
    fn g(&self);
    fn h(&self);
    fn i(&self);
    fn j(&self);
}
pub fn run() {
    let _ = env::var("SECRET");
    ping();
    unimplemented!();
}
`,
    );
    await fs.writeFile(
      path.join(dir, 'src/domain/b.rs'),
      `use crate::domain::a::run;
pub fn ping() { run(); }
`,
    );

    // Swift protocol + ProcessInfo env + Tests.swift ignored
    await fs.mkdir(path.join(dir, 'services'), { recursive: true });
    await fs.writeFile(
      path.join(dir, 'services/Client.swift'),
      `import Foundation
public protocol SyncEngine {
    func s1()
    func s2()
    func s3()
    func s4()
    func s5()
    func s6()
    func s7()
    func s8()
    func s9()
    func s10()
}
public func loadToken() -> String? {
    return ProcessInfo.processInfo.environment["API_TOKEN"]
}
`,
    );
    await fs.writeFile(
      path.join(dir, 'services/ClientTests.swift'),
      `import Foundation
func testEnv() { _ = ProcessInfo.processInfo.environment["TEST"] }
`,
    );

    // Ruby cycle
    await fs.mkdir(path.join(dir, 'lib'), { recursive: true });
    await fs.writeFile(path.join(dir, 'lib/x.rb'), `require_relative 'y'\ndef x; y; end\n`);
    await fs.writeFile(path.join(dir, 'lib/y.rb'), `require_relative 'x'\ndef y; x; end\n`);

    // PHP PSR-4 layer check
    await fs.mkdir(path.join(dir, 'php/Domain'), { recursive: true });
    await fs.mkdir(path.join(dir, 'php/Infra'), { recursive: true });
    await fs.writeFile(
      path.join(dir, 'composer.json'),
      JSON.stringify({ autoload: { 'psr-4': { 'App\\': 'php/' } } }),
    );
    await fs.writeFile(path.join(dir, 'php/Infra/Db.php'), `<?php\nnamespace App\\Infra;\nclass Db {}\n`);
    await fs.writeFile(
      path.join(dir, 'php/Domain/Order.php'),
      `<?php\nnamespace App\\Domain;\nuse App\\Infra\\Db;\nclass Order {}\n`,
    );
    await fs.writeFile(
      path.join(dir, 'solid.config.json'),
      JSON.stringify({
        layers: [{ name: 'php-domain', include: ['php/Domain/**'], disallow: ['php-infra'] }, { name: 'php-infra', include: ['php/Infra/**'] }],
      }),
    );

    const result = await checkSolid({ repoRoot: dir, scanAll: true });
    const byFile = (suffix, ruleId) => result.findings.some((f) => f.file.endsWith(suffix) && f.ruleId === ruleId);

    assert.ok(byFile('a.rs', 'SOLID-D01'), 'Expected Rust cycle SOLID-D01');
    assert.ok(byFile('a.rs', 'SOLID-I03'), 'Expected Rust bloated trait SOLID-I03');
    assert.ok(byFile('a.rs', 'SOLID-D05'), 'Expected Rust env::var SOLID-D05');
    assert.ok(byFile('a.rs', 'SOLID-L01'), 'Expected Rust unimplemented!() SOLID-L01');
    assert.ok(byFile('Client.swift', 'SOLID-I03'), 'Expected Swift bloated protocol SOLID-I03');
    assert.ok(byFile('Client.swift', 'SOLID-D05'), 'Expected Swift ProcessInfo env SOLID-D05');
    assert.equal(result.findings.some((f) => f.file.endsWith('ClientTests.swift')), false, 'Swift Tests file excluded');
    assert.ok(byFile('x.rb', 'SOLID-D01'), 'Expected Ruby cycle SOLID-D01');
    assert.ok(byFile('Order.php', 'SOLID-D02'), 'Expected PHP PSR-4 layer violation SOLID-D02');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
