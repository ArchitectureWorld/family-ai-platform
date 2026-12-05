import { scenePath } from '/admin/assets/unified/navigation.mjs';

const title = { north: '北露台平面', interior: '室内 3D', south: '南露台 3D' };
const plan = document.querySelector('#home-plan');
const scene = document.querySelector('#home-scene');
const feedback = document.querySelector('#home-feedback');
const buttons = [...document.querySelectorAll('[data-area]')];
let activeArea = 'north';
let activeFrame;
let deadline;

function update(text, retry) {
  feedback.replaceChildren(document.createTextNode(text));
  if (retry) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = '重试';
    button.addEventListener('click', () => select(activeArea));
    feedback.append(button);
  }
}

function select(area) {
  activeArea = area;
  clearTimeout(deadline);
  activeFrame = undefined;
  scene.replaceChildren();
  for (const button of buttons) button.setAttribute('aria-pressed', String(button.dataset.area === area));
  const destination = scenePath(area);
  plan.hidden = destination !== null;
  scene.hidden = destination === null;
  if (!destination) {
    update('已显示北露台平面。');
    requestAnimationFrame(draw);
    return;
  }
  update('正在后台加载' + title[area] + '…');
  const frame = document.createElement('iframe');
  frame.title = title[area];
  frame.src = destination;
  activeFrame = frame;
  scene.append(frame);
  deadline = setTimeout(() => {
    if (frame === activeFrame) update('模型仍在加载，可切回平面图。', true);
  }, 35000);
}

for (const button of buttons) button.addEventListener('click', () => select(button.dataset.area));
window.addEventListener('message', event => {
  if (event.origin !== location.origin || !activeFrame || event.source !== activeFrame.contentWindow ||
      event.data?.channel !== 'family-home-3d' || event.data?.area !== activeArea) return;
  if (event.data.state === 'ready') {
    clearTimeout(deadline);
    update(title[activeArea] + '已加载。可拖动旋转或缩放。');
  } else if (event.data.state === 'error') {
    clearTimeout(deadline);
    update(title[activeArea] + '暂时无法打开。', true);
  }
});

const geometry = JSON.parse(document.querySelector('#north-data').textContent);
const coordinates = [...geometry.strokes, ...geometry.dimensions].flat();
const xs = coordinates.map(point => point[0]), ys = coordinates.map(point => point[1]);
const bounds = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
function draw() {
  if (plan.hidden || !plan.clientWidth || !plan.clientHeight) return;
  const [x0, y0, x1, y1] = bounds;
  const width = plan.clientWidth, height = plan.clientHeight;
  const density = Math.min(devicePixelRatio || 1, 2);
  const scale = Math.max(0, Math.min((width - 26) / (x1 - x0), (height - 32) / (y1 - y0)));
  const x = (width - (x1 - x0) * scale) / 2;
  const y = (height - (y1 - y0) * scale) / 2;
  const coord = ([px, py]) => [x + (px - x0) * scale, y + (y1 - py) * scale];
  plan.width = Math.round(width * density);
  plan.height = Math.round(height * density);
  const ctx = plan.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(density, 0, 0, density, 0, 0);
  for (const [paths, color, weight] of [[geometry.dimensions, '#788571', .8], [geometry.strokes, '#294e3c', 1.25]]) {
    ctx.strokeStyle = color;
    ctx.lineWidth = weight;
    for (const [start,...rest] of paths) {
      if (!start || !rest.length) continue;
      ctx.beginPath();
      ctx.moveTo(...coord(start));
      for (const point of rest) ctx.lineTo(...coord(point));
      ctx.stroke();
    }
  }
  ctx.font = (width < 500 ? '10px' : '13px') + ' system-ui, sans-serif';
  ctx.fillStyle = '#294e3c';
  for (const label of geometry.annotations) ctx.fillText(label.text, ...coord(label.at));
  plan.dataset.drawn = 'true';
}
new ResizeObserver(draw).observe(plan);
draw();
