import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { createGzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Reuse the retained viewer source and original models. Release artifacts are
// generated in an empty staging directory, never in the live static directory.
const [source, assets, threeParent, esbuild, output] = process.argv.slice(2);
if ([source, assets, threeParent, esbuild, output].some(x => !x || !x.startsWith('/'))) {
  throw Error('Expected absolute SOURCE ASSETS THREE_PARENT ESBUILD OUTPUT');
}
const here = dirname(fileURLToPath(import.meta.url));
await mkdir(output, {mode:0o750});
const chrome = join(output, 'chrome'), home = join(output, 'home');
await mkdir(chrome, {mode:0o750});
await mkdir(home, {mode:0o750});
for (const name of ['navigation.mjs','shell.mjs','workbench.css']) await copyFile(join(here,name),join(chrome,name));
for (const name of ['home.css','home.mjs']) await copyFile(join(here,name),join(home,name));
const html = await readFile(join(assets,'index.html'),'utf8');
const northPlan = /<script type="application\/json" id="north-data">([^<]+)<\/script>/.exec(html);
if (!northPlan) throw Error('Missing native north plan');
JSON.parse(northPlan[1]);
const homeHtml = await readFile(join(here,'home.html'),'utf8');
await writeFile(join(home,'index.html'),homeHtml.replace('<!-- NORTH_PLAN -->',northPlan[0]));

function replaceOnce(text, pattern, replacement) {
  const next = text.replace(pattern, replacement);
  if (next === text) throw Error('Original viewer no longer matches expected source');
  return next;
}
let viewer = await readFile(join(source,'viewer.mjs'),'utf8');
viewer = replaceOnce(viewer, "import { bindAreaTabs } from './north-view.mjs';", `const area = new URL(location.href).searchParams.get('area');
if (area !== 'interior' && area !== 'south') throw Error('Invalid scene');
function notify(state) { parent.postMessage({channel:'family-home-3d',area,state}, location.origin); }`);
viewer = replaceOnce(viewer, '  bindAreaTabs(stage);', '');
viewer = replaceOnce(viewer, "    stage.dataset.ready = 'false';", "    stage.dataset.ready = 'false';\n    notify('error');");
viewer = replaceOnce(viewer, /  let gltf, terraces;[\s\S]*?  modelRoot\.updateMatrixWorld\(true\);/, `  let model;
  try {
    model = await loadModel(new GLTFLoader(), area === 'south' ? './south.glb' : './interior.glb');
  } catch (err) {
    fail(err instanceof Error ? err.message : '模型加载失败。');
    return;
  }
  const modelRoot = model.scene || (model.scenes && model.scenes[0]);
  if (!modelRoot) {
    fail('模型文件中未包含有效的三维场景。');
    return;
  }
  modelRoot.updateMatrixWorld(true);`);
viewer = replaceOnce(viewer, "  stage.dataset.ready = 'true';", "  stage.dataset.ready = 'true';\n  notify('ready');");
viewer = viewer.replaceAll('Math.min(window.devicePixelRatio || 1, 2)', 'Math.min(window.devicePixelRatio || 1, 1.5)');
viewer = viewer.replace('keyLight.shadow.mapSize.set(2048, 2048);','keyLight.shadow.mapSize.set(1024, 1024);');
const result = spawnSync(esbuild, [
  '--bundle','--minify','--loader=js','--legal-comments=linked','--format=iife',
  '--outfile='+join(home,'viewer.js'),
], {cwd:resolve(threeParent), input:viewer, encoding:'utf8'});
if (result.status !== 0) throw Error(result.stderr || 'Viewer bundle failed');
const scene = html.replace(/    <nav id="area-tabs"[\s\S]*?    <canvas id="viewer-canvas"/,'    <canvas id="viewer-canvas"')
  .replace(/    <header class="hud-header"[\s\S]*?<\/header>/,'')
  .replace(northPlan[0], '')
  .replace('室内剖切三维模型视图','当前区域三维模型视图')
  .replace('拖拽旋转 · 右键平移 · 滚轮缩放 · 方向键微调','拖动旋转 · 双指或滚轮缩放')
  .replace('正在加载室内模型…','正在加载当前区域模型…');
await writeFile(join(home,'scene.html'),scene);
await copyFile(join(assets,'viewer.css'),join(home,'viewer.css'));
for (const name of ['interior.glb','south.glb']) {
  const dest=join(home,name);
  await copyFile(join(assets,name),dest);
  await pipeline(createReadStream(dest),createGzip({level:6}),createWriteStream(dest+'.gz',{flags:'wx',mode:0o640}));
}
