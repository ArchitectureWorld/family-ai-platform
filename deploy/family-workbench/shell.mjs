import { switchWorkbenchView } from './navigation.mjs';

const management = document.querySelector('.admin-shell');
if (management) mount(management);

function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text) node.textContent = text;
  return node;
}

function mount(management) {
  if (document.querySelector('.family-topbar')) return;
  document.title = 'Family AI 工作台';
  document.body.classList.add('family-unified');
  const header = element('header', 'family-topbar');
  const home = element('a', 'family-brand', 'Family AI');
  home.href = '/admin/';
  const nav = element('nav', 'family-tabs');
  nav.setAttribute('aria-label', 'Family AI 工作台');
  const makeFrame = (title) => {
    const frame = element('iframe', 'family-frame');
    frame.title = title;
    frame.referrerPolicy = 'same-origin';
    return frame;
  };
  const personal = element('section', 'family-frame-panel');
  const household = element('section', 'family-frame-panel');
  const frames = { personal: makeFrame('个人工作台'), home: makeFrame('家居 3D') };
  personal.append(frames.personal);
  household.append(frames.home);
  const panels = { personal, management, home: household };
  header.append(home, nav);
  document.body.prepend(header);
  management.before(personal, household);
  const buttons = {};
  const entry = 'family-workbench-view-v1';
  function activate(view) {
    const selected = switchWorkbenchView(view, panels, frames);
    const mode = selected === 'personal' ? 'personal' : 'management';
    for (const [key, button] of Object.entries(buttons)) button.setAttribute('aria-pressed', String(key === mode));
    try { sessionStorage.setItem(entry, selected); } catch { /* optional display preference */ }
  }
  for (const [mode, text] of [['personal', '个人'], ['management', '家庭管理']]) {
    const button = element('button', 'family-tab', text);
    button.type = 'button';
    button.addEventListener('click', () => activate(mode));
    buttons[mode] = button;
    nav.append(button);
  }
  const navigation = management.querySelector('.admin-page-navigation');
  if (navigation) {
    const button = element('button', 'admin-page-button family-home-action', '家居 3D');
    button.type = 'button';
    button.addEventListener('click', () => {
      activate('home');
      household.querySelector('.family-home-back').focus();
    });
    navigation.append(button);
  }
  const back = element('button', 'family-home-back', '返回家庭管理');
  back.type = 'button';
  back.addEventListener('click', () => { activate('management'); navigation?.querySelector('.family-home-action')?.focus(); });
  household.prepend(back);
  let initial;
  try { initial = sessionStorage.getItem(entry); } catch { /* optional display preference */ }
  activate(initial ?? 'personal');
}
