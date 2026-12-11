import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire, isBuiltin } from 'node:module';
import { extractAll } from '@electron/asar';
import ts from 'typescript';

const electronModules = new Set(['electron', 'electron/main', 'electron/renderer', 'electron/common', 'original-fs']);

function topLevelRequires(file) {
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  const names = new Set();
  function visit(node) {
    if (ts.isFunctionLike(node)) return;
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require' &&
        node.arguments.length === 1 && ts.isStringLiteralLike(node.arguments[0])) {
      names.add(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return names;
}

export function verifyAsarMainDependencies(archive) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-asar-deps-')));
  try {
    extractAll(archive, root);
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const main = path.resolve(root, manifest.main);
    if (!fs.statSync(main).isFile()) throw new Error('Invalid main entry in ' + archive);
    const directory = path.dirname(main);
    const chunks = fs.readdirSync(directory).filter(name => /\.(?:c?js)$/.test(name));
    for (const chunk of chunks) {
      const file = path.join(directory, chunk);
      const resolve = createRequire(file).resolve;
      for (const name of topLevelRequires(file)) {
        if (isBuiltin(name) || electronModules.has(name)) continue;
        try {
          const target = fs.realpathSync(resolve(name));
          if (!target.startsWith(root + path.sep)) throw new Error('Resolved outside archive');
        } catch (cause) {
          throw new Error('Unresolved packaged dependency ' + JSON.stringify(name) + ' from ' + path.relative(root, file), { cause });
        }
      }
    }
    console.log('Verified top-level require dependencies in ' + chunks.length + ' packaged chunks');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
