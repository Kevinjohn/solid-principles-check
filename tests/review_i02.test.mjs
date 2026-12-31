import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';

// Check the type evidence for the advisory judgement, including the proposed narrowing.
function checkFixture(source) {
  const options = { strict: true, noEmit: true, skipLibCheck: true, types: [] };
  const host = ts.createCompilerHost(options);
  const read = host.readFile;
  host.readFile = file => file === 'fixture.ts' ? source : read(file);
  const program = ts.createProgram(['fixture.ts'], options, host);
  const diagnostics = ts.getPreEmitDiagnostics(program);
  assert.deepEqual(diagnostics.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')), []);
}

test('I02: a focused permission check must invent an unused app identifier', () => {
  checkFixture(`
    type Token = { app: string; permissions: string[] };
    function canRead(token: Token) {
      return token.permissions.includes('read');
    }
    const full = { app: 'dashboard', permissions: ['read'] };
    canRead(full);
    // @ts-expect-error A focused caller has no reason to supply app.
    canRead({ permissions: ['read'] });

    function narrowed(token: Pick<Token, 'permissions'>) {
      return token.permissions.includes('read');
    }
    narrowed(full);
    narrowed({ permissions: ['read'] });
  `);
});

test('I02 control: the app identifier is required by the operation receiving the token', () => {
  checkFixture(`
    type Token = { app: string; permissions: string[] };
    function canRead(token: Token) {
      return token.app === 'dashboard' && token.permissions.includes('read');
    }
    function forward(token: Token) {
      return canRead(token);
    }
    forward({ app: 'dashboard', permissions: ['read'] });
    // @ts-expect-error The same minimal call fails, but this time app is consumed.
    forward({ permissions: ['read'] });

    function narrowed(token: Pick<Token, 'permissions'>) {
      // @ts-expect-error Narrowing breaks the forwarded call.
      return canRead(token);
    }
  `);
});
