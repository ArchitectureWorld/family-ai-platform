import { test } from 'node:test';
import assert from 'node:assert/strict';
import { switchWorkbenchView, scenePath } from './navigation.mjs';

test('switching views keeps the personal document mounted and defers the home page', () => {
  const panels = Object.fromEntries(['personal', 'management', 'home'].map(id => [id,{hidden:true}]));
  const frames = { personal: {src:''}, home:{src:''} };
  assert.equal(switchWorkbenchView('personal', panels, frames), 'personal');
  assert.equal(frames.personal.src, '/family/personal/');
  assert.equal(frames.home.src, '');
  frames.personal.src = '/family/personal/#retained';
  assert.equal(switchWorkbenchView('management', panels, frames), 'management');
  assert.equal(panels.personal.hidden, true);
  assert.equal(switchWorkbenchView('home', panels, frames), 'home');
  assert.equal(frames.home.src, '/admin/home/3d/');
  switchWorkbenchView('personal', panels, frames);
  assert.equal(frames.personal.src, '/family/personal/#retained');
  assert.equal(panels.personal.hidden, false);
});

test('only a real choice opens a scene and each scene has its own address', () => {
  assert.equal(scenePath('north'), null);
  assert.equal(scenePath('unknown'), null);
  assert.equal(scenePath('interior'), './scene.html?area=interior');
  assert.equal(scenePath('south'), './scene.html?area=south');
});
