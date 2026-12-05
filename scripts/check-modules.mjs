import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SourceTextModule } from 'node:vm';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'js');
const modules = new Map();
for (const file of readdirSync(root).filter(name => name.endsWith('.js')).sort()) {
  const path = join(root, file);
  const identifier = pathToFileURL(path).href;
  modules.set(identifier, new SourceTextModule(readFileSync(path, 'utf8'), { identifier }));
}
const dependencies = new Map();
for (const [id, mod] of modules) {
  dependencies.set(id, mod.dependencySpecifiers.map(specifier => {
    const resolved = new URL(specifier, id).href;
    assert.ok(modules.has(resolved), `${fileURLToPath(id)} 引用了不存在的模块 ${specifier}`);
    return resolved;
  }));
}
for (const mod of modules.values()) {
  if (mod.status === 'unlinked') {
    await mod.link((specifier, referencingModule) => modules.get(new URL(specifier, referencingModule.identifier).href));
  }
}
const visited = new Set();
const visiting = [];
function visit(id) {
  const cycleStart = visiting.indexOf(id);
  assert.equal(cycleStart, -1, `静态模块循环依赖：${[...visiting.slice(Math.max(0, cycleStart)), id].map(url => fileURLToPath(url)).join(' -> ')}`);
  if (visited.has(id)) return;
  visiting.push(id);
  for (const dependency of dependencies.get(id)) visit(dependency);
  visiting.pop();
  visited.add(id);
}
for (const id of modules.keys()) visit(id);
console.log(`PASS ${modules.size} 个模块语法与 import/export 链接检查，无静态循环依赖`);
