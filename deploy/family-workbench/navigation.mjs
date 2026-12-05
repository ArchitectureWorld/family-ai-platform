const destinations = { personal: '/family/personal/', home: '/admin/home/3d/' };

export function switchWorkbenchView(view, panels, frames) {
  const selected = Object.hasOwn(panels, view) ? view : 'personal';
  for (const [key, panel] of Object.entries(panels)) panel.hidden = key !== selected;
  const frame = frames[selected];
  if (frame && !frame.src) frame.src = destinations[selected];
  return selected;
}

export function scenePath(area) {
  return area === 'interior' || area === 'south' ? './scene.html?area=' + area : null;
}
