const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const source = fs.readFileSync(require('node:path').join(__dirname, '../src/vendor/VendorWorkspaceShell.tsx'), 'utf8');

test('desktop sidebar preference survives remount and storage errors do not block toggling', () => {
  const initializer = source.match(/const \[collapsed, setCollapsed\] = useState\(\(\) => \{([\s\S]*?)\n  \}\);/)[1];
  const toggle = source.slice(source.indexOf('  function toggleCollapsed()'), source.indexOf('  useEffect('));
  let saved = null, state = false;
  const storage = {getItem: () => saved, setItem: (_key, value) => { saved = value; }};
  const initialize = vm.runInNewContext(`() => {${initializer}}`, {window:{localStorage:storage}});
  const run = vm.runInNewContext(ts.transpileModule(`${toggle}\ntoggleCollapsed;`, {compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText, {window:{localStorage:storage},setCollapsed:fn=>{state=fn(state);}});
  assert.equal(initialize(), false);
  run(); assert.equal(state, true); assert.equal(initialize(), true);
  run(); assert.equal(state, false); assert.equal(initialize(), false);
  storage.getItem = () => {throw Error('denied')}; storage.setItem = () => {throw Error('denied')};
  assert.equal(initialize(), false); run(); assert.equal(state, true);
});

test('mobile drawer and compact rail retain accessible navigation controls', () => {
  assert.match(source, /<Drawer open=\{opened\} onOpenChange=\{setOpened\} swipeDirection="left"/);
  assert.match(source, /<DrawerContent[^>]*finalFocus=\{menuTrigger\}/);
  assert.match(source, /aria-label="Close dashboard navigation"/);
  assert.match(source, /aria-label=\{collapsed \? "Expand sidebar" : "Collapse sidebar"\}/);
  assert.match(source, /\{!compact && <div className="vendor-business-context">/);
  assert.match(source, /vendor-visually-hidden/);
});
