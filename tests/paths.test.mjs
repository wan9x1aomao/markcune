import assert from 'node:assert/strict';
import { isInside, normalizePath, pathKey, portablePath, samePath } from '../src/paths.js';

// Windows verbatim & drive/UNC paths fold case and strip \\?\ prefixes.
assert.equal(portablePath('\\\\?\\C:\\Docs\\note.md'), 'C:\\Docs\\note.md');
assert.equal(portablePath('\\\\?\\UNC\\server\\share\\note.md'), '\\\\server\\share\\note.md');
assert.equal(pathKey('\\\\?\\C:\\Docs\\Note.md'), pathKey('c:/docs/note.md'));
assert.equal(pathKey('\\\\?\\UNC\\Server\\Share\\Docs\\'), pathKey('\\\\server\\share\\docs'));
assert.equal(samePath('\\\\?\\C:\\Docs\\Note.md', 'C:\\docs\\note.md'), true);

// Linux / POSIX paths stay case-sensitive so sibling folders like Docs/ and docs/ never collide.
assert.notEqual(pathKey('/home/user/Docs'), pathKey('/home/user/docs'));
assert.equal(samePath('/home/user/Docs/a.md', '/home/user/docs/a.md'), false);
assert.equal(isInside('/home/user/Docs/a.md', '/home/user/Docs'), true);
assert.equal(isInside('/home/user/docs/a.md', '/home/user/Docs'), false);

// normalizePath resolves relative segments without corrupting Windows UNC prefixes.
assert.equal(normalizePath('/a/b/../c.png'), '/a/c.png');
assert.equal(normalizePath('C:\\docs\\sub\\..\\assets\\a.png'), 'C:/docs/assets/a.png');
assert.equal(normalizePath('\\\\server\\share\\docs\\..\\img.png'), '//server/share/img.png');
assert.equal(normalizePath('\\\\?\\UNC\\server\\share\\docs\\img.png'), '//server/share/docs/img.png');
assert.equal(normalizePath('\\\\server\\share\\..\\..\\img.png'), '//server/share/img.png');

console.log('paths ok');
