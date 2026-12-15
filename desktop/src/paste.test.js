import { expect, test } from 'bun:test';
import {
  classifyPasteKeys,
  parseGitIdentity,
  parsePastePayload,
  pastePreviewText,
} from './paste.js';

test('parsePastePayload reads dotenv, JSON, YAML, and a lone value', () => {
  expect(parsePastePayload('NEW=pasted\n')).toEqual({ NEW: 'pasted' });
  expect(parsePastePayload('{"NEW":"fromjson"}')).toEqual({ NEW: 'fromjson' });
  expect(parsePastePayload('NEW: fromyaml\n')).toEqual({ NEW: 'fromyaml' });
  expect(parsePastePayload('lonely-secret', 'NEW')).toEqual({ NEW: 'lonely-secret' });
});

test('parsePastePayload refuses a lone value without a key', () => {
  expect(() => parsePastePayload('lonely-secret')).toThrow('lone paste value requires KEY');
});

test('paste preview lists names and never values', () => {
  const incoming = parsePastePayload('NEW=supersecretvalue\nHELLO=changed\n');
  const { adds, changes } = classifyPasteKeys({ HELLO: 'world' }, incoming);
  const text = pastePreviewText(adds, changes);
  expect(text).toContain('preview 1 add 1 change');
  expect(text).toContain('add NEW');
  expect(text).toContain('change HELLO');
  expect(text).not.toContain('supersecretvalue');
  expect(text).not.toContain('changed');
  expect(text).not.toContain('world');
});

test('parseGitIdentity reads recipient names and email addresses', () => {
  expect(parseGitIdentity('Bob Builder <bob@example.com>')).toEqual({
    name: 'Bob Builder',
    email: 'bob@example.com',
  });
  expect(parseGitIdentity('Bob')).toEqual({ name: 'Bob', email: '' });
});

test('parsePastePayload keeps a multi-line PEM value whole', () => {
  const pem =
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEabc\nXdgdbBwbbvt+Q=\n-----END RSA PRIVATE KEY-----\n';
  expect(() => parsePastePayload(pem)).toThrow('lone paste value requires KEY');
  expect(parsePastePayload(pem, 'KEY')).toEqual({ KEY: pem });
});
