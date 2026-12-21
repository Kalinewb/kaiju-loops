import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UNEXPECTED, listenProblem, portFrom } from '../server/start-errors.ts';

test('portFrom uses 3210 when PORT is unset or blank', () => {
  assert.equal(portFrom(undefined), 3210);
  assert.equal(portFrom(''), 3210);
  assert.equal(portFrom('   '), 3210);
});

test('portFrom accepts the ends of the port range', () => {
  assert.equal(portFrom('0'), 0);
  assert.equal(portFrom('65535'), 65535);
});

test('portFrom returns null for anything that is not a port number', () => {
  for (const value of ['65536', '-1', '3.5', 'abc', '1e2x']) {
    assert.equal(portFrom(value), null, value);
  }
});

test('a busy port names the port and says what to do', () => {
  assert.equal(
    listenProblem('EADDRINUSE', 'localhost', 3210),
    'VibMngr did not start: port 3210 is already in use. VibMngr may already be running; close the other one or set PORT to another number.',
  );
});

test('a refused port names the port and suggests another', () => {
  assert.equal(
    listenProblem('EACCES', 'localhost', 80),
    'VibMngr did not start: this computer does not let it use port 80. Set PORT to another number, such as 3210.',
  );
});

test('a bad port number says what PORT should be', () => {
  assert.equal(
    listenProblem('ERR_SOCKET_BAD_PORT', 'localhost', 99999),
    'VibMngr did not start: PORT is not a port number. Set PORT to a number from 1 to 65535, or remove it.',
  );
});

test('a bad address names the host', () => {
  for (const code of ['EADDRNOTAVAIL', 'ENOTFOUND', 'EAI_AGAIN']) {
    assert.equal(
      listenProblem(code, '10.9.8.7', 3210),
      'VibMngr did not start: HOST is set to "10.9.8.7", which is not an address of this computer. Remove HOST, then start VibMngr again.',
      code,
    );
  }
});

test('an unknown or missing code gives the unexpected message', () => {
  assert.equal(listenProblem('EWHATEVER', 'localhost', 3210), UNEXPECTED);
  assert.equal(listenProblem(undefined, 'localhost', 3210), UNEXPECTED);
});

test('every message is plain: no error code, errno or stack words', () => {
  const codes = ['EADDRINUSE', 'EACCES', 'ERR_SOCKET_BAD_PORT', 'EADDRNOTAVAIL', 'ENOTFOUND', 'EAI_AGAIN', 'EOTHER', undefined];
  const messages = [UNEXPECTED, ...codes.map((c) => listenProblem(c, 'example-host', 3210))];
  for (const message of messages) {
    assert.doesNotMatch(message, /\b(E[A-Z]{3,}|ERR_[A-Z_]+)\b/, message);
    assert.doesNotMatch(message, /errno|stack|trace|exception|syscall|\bat\s+\S+:\d+/i, message);
  }
});
