import {
  classifyPasteKeys,
  parseGitIdentity,
  parsePastePayload,
  pastePreviewText,
} from './paste.js';
import { buttonFeedback, icon, iconButton } from './icons.js';
import { appendSetupKeyTree, renderKeyRows } from './keys-view.js';
import { isStructuredFormat, nestLeaves } from './tree.js';
import { showWhatsNew } from './whatsnew.js';
/* eslint-disable max-lines -- Project orchestration stays in one browser entrypoint. */

const invoke = invokeOverHTTP;
const THEME_KEY = 'sopsdeck-theme';
const INSPECTOR_KEY = 'sopsdeck-inspector';
const RECENTS_KEY = 'sopsdeck-recents';
const TREE_FOLDERS_KEY = 'sopsdeck-tree-folders';
const TREE_PROJECTS_KEY = 'sopsdeck-tree-projects';
const TREE_LIMIT = 8;
const PROJECT_REFRESH_MS = 3000;
let unusedKeys = new Set();

async function invokeOverHTTP(cmd, args = {}) {
  const response = await fetch('/invoke', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cmd, ...args }),
  });
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload.error || response.statusText);
  }

  return payload.result;
}

const treeEl = () => document.getElementById('tree');
const keysEl = () => document.getElementById('keys');
const emptyEl = () => document.getElementById('empty-state');
const crumbEl = () => document.getElementById('breadcrumb');
const headlineEl = () => document.getElementById('headline');
const sublineEl = () => document.getElementById('subline');
const errorEl = () => document.getElementById('error');
const projectErrorStateEl = () => document.getElementById('project-error-state');
const gitErrorEl = () => document.getElementById('git-error');
const saveErrorEl = () => document.getElementById('save-error');
const accessErrorEl = () => document.getElementById('access-error');
const publishErrorEl = () => document.getElementById('publish-error');
const badgeEl = () => document.getElementById('badge');
const saveEl = () => document.getElementById('save');
const fileLockEl = () => document.getElementById('file-lock');
const copyFileEl = () => document.getElementById('copy-file');
const fileHistoryEl = () => document.getElementById('file-history');

const projects = [];
let selected = null;
let rows = [];
let revealed = false;
let access = [];
let accessFormOpen = false;
let focusedProject = false;
let projectConfig = { path: '', name: '' };
let account = {
  name: '',
  email: '',
  publicKey: '',
  hasIdentity: false,
};
let integration = {
  scope: 'repo',
  repo: '',
  org: '',
  environment: '',
  prefix: '',
  visibility: 'all',
};
let composerFocus = false;
let pendingPaste = null;
const treeShowAll = new Set();
let openFileRequest = 0;
const refreshingProjects = new Map();
const projectVersions = new Map();

function setLoading(kind, loading) {
  const element = document.getElementById(`${kind}-skeleton`);
  if (element) element.hidden = !loading;
  const content = document.getElementById(kind === 'file' ? 'keys' : kind);
  if (content) content.hidden = loading;
}

function setProjectLoading(loading, path = '', message) {
  const dialog = document.getElementById('project-loading-dialog');
  if (!dialog) return;
  const name = path.split('/').findLast(Boolean) || 'project';
  document.getElementById('project-loading-title').textContent = loading
    ? `Opening ${name}`
    : 'Opening project';
  document.getElementById('project-loading-copy').textContent =
    message || 'Scanning folders and finding configuration files…';
  if (loading && !dialog.open) dialog.showModal();
  if (!loading && dialog.open) dialog.close();
}

function messageOf(err) {
  if (err instanceof Error) return err.message;
  return String(err);
}

function jsonValue(obj, key, fallback = '') {
  if (!obj || !Object.hasOwn(obj, key)) return fallback;
  return obj[key];
}

function accountFrom(raw = {}) {
  return {
    name: raw.name || '',
    email: raw.email || '',
    publicKey: raw.publicKey || jsonValue(raw, 'public_key'),
    hasIdentity: Boolean(raw.hasIdentity ?? jsonValue(raw, 'has_identity')),
  };
}

function withDialog(dialog, setup) {
  return new Promise((resolve) => {
    const ac = new AbortController();
    const { signal } = ac;
    let finished = false;
    const finish = (value) => {
      if (finished) return;
      finished = true;
      ac.abort();
      if (dialog.open) dialog.close();
      resolve(value);
    };

    dialog.addEventListener('close', () => finish(null), { signal });
    setup({ signal, finish });
  });
}

function skipBoot() {
  return new URLSearchParams(location.search).has('empty');
}

async function copyText(text, button) {
  if (!button) return writeClipboard(text);
  const copied = await withBusy(button, '', () => writeClipboard(text));
  buttonFeedback(button, copied ? 'Copied' : 'Copy failed', copied);
  return copied;
}

async function writeClipboard(text) {
  const value = String(text);
  let nativeError;
  try {
    await invoke('copy_text', { text: value });
    return true;
  } catch (err) {
    nativeError = err;
    // The server-side clipboard command may be unavailable in a browser-only setup.
  }

  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }

    const area = document.createElement('textarea');
    area.value = value;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    try {
      area.select();
      if (!document.execCommand('copy')) throw new Error('Clipboard access is unavailable');
      return true;
    } finally {
      area.remove();
    }
  } catch {
    const detail = nativeError ? `: ${messageOf(nativeError)}` : '';
    showError(`Could not copy to the clipboard${detail}`);
    return false;
  }
}

function currentPasteKeys() {
  const out = {};
  for (const row of visibleRows()) {
    if (row.key) out[row.key] = row.value;
  }

  return out;
}

function applyPastePairs(pairs) {
  for (const key of Object.keys(pairs).sort()) {
    const value = pairs[key];
    const existing = rows.find((r) => !r.deleted && r.key === key);
    if (existing) {
      existing.value = value;
      if (selected && isStructuredFormat(formatOf(selected.path))) existing.encrypted = true;
      continue;
    }

    rows.push({
      key,
      value,
      origKey: '',
      origValue: '',
      added: true,
      deleted: false,
      revealed: true,
      encrypted: true,
      origEncrypted: false,
    });
  }
}

function renderPasteChrome(box) {
  if (!pendingPaste) return;
  const preview = document.createElement('div');
  preview.className = 'paste-preview';
  if (pendingPaste.kind === 'bulk') {
    preview.dataset.testid = 'paste-preview';
    const body = document.createElement('pre');
    body.textContent = pastePreviewText(pendingPaste.adds, pendingPaste.changes);
    const confirm = document.createElement('button');
    confirm.type = 'button';
    confirm.className = 'tool';
    confirm.dataset.testid = 'paste-confirm';
    confirm.textContent = 'Apply paste';
    confirm.addEventListener('click', () => {
      applyPastePairs(pendingPaste.pairs);
      pendingPaste = null;
      renderKeys();
    });
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'tool';
    cancel.dataset.testid = 'paste-cancel';
    cancel.textContent = 'Cancel';
    cancel.addEventListener('click', () => {
      pendingPaste = null;
      renderKeys();
    });
    const actions = document.createElement('div');
    actions.className = 'paste-preview-actions';
    actions.append(confirm, cancel);
    preview.append(body, actions);
    box.append(preview);
    return;
  }

  preview.dataset.testid = 'paste-key-prompt';
  const input = document.createElement('input');
  input.type = 'text';
  input.dataset.testid = 'paste-key-name';
  input.placeholder = 'Key for paste';
  input.autocomplete = 'off';
  input.spellcheck = false;
  const apply = () => {
    const key = input.value.trim();
    if (!key) return;
    applyPastePairs({ [key]: pendingPaste.value });
    pendingPaste = null;
    renderKeys();
  };

  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    apply();
  });
  const confirm = document.createElement('button');
  confirm.type = 'button';
  confirm.className = 'tool';
  confirm.dataset.testid = 'paste-key-apply';
  confirm.textContent = 'Add';
  confirm.addEventListener('click', apply);
  preview.append(input, confirm);
  box.append(preview);
}

function applyLoneToFocused(input, text) {
  const line = input.closest('[data-testid="key-row"]');
  const name = line?.querySelector('[data-testid="key-name"]')?.value;
  const row = rows.find((r) => !r.deleted && r.key === name);
  if (!row) return;
  row.value = text;
  row.revealed = true;
  renderKeys();
}

function onEditorPaste(event) {
  if (!selected) return;
  const box = keysEl();
  if (!box || box.hidden) return;
  const { target } = event;
  if (!(target instanceof Node) || !box.contains(target)) return;

  const text = event.clipboardData?.getData('text/plain') ?? '';
  if (!text.trim()) return;

  if (target instanceof HTMLElement && target.dataset.testid === 'key-value') {
    event.preventDefault();
    applyLoneToFocused(target, text);
    return;
  }

  try {
    const pairs = parsePastePayload(text);
    if (Object.keys(pairs).length === 0) return;
    event.preventDefault();
    const { adds, changes } = classifyPasteKeys(currentPasteKeys(), pairs);
    pendingPaste = { kind: 'bulk', pairs, adds, changes };
    renderKeys();
  } catch (err) {
    if (err?.code !== 'LONE_KEY') {
      if (text.trim().startsWith('{')) event.preventDefault();
      return;
    }

    event.preventDefault();
    pendingPaste = { kind: 'lone', value: text };
    renderKeys();
  }
}

function parseComposerLine(text) {
  const line = String(text || '')
    .split('\n')[0]
    .trim();
  if (!line) return null;
  const eq = line.indexOf('=');
  if (eq === -1) {
    return { key: line, value: '' };
  }

  return { key: line.slice(0, eq).trim(), value: line.slice(eq + 1) };
}

function rowDirty(row) {
  return Boolean(
    row.deleted ||
    row.added ||
    row.key !== row.origKey ||
    row.value !== row.origValue ||
    Boolean(row.encrypted) !== Boolean(row.origEncrypted),
  );
}

function refreshUnusedBadge(kind, row) {
  const existing = kind.querySelector('.unused');
  if (row.unused && !row.added && !row.deleted) {
    if (existing) return;
    const badge = document.createElement('span');
    badge.className = 'unused';
    badge.textContent = ' unused';
    kind.append(badge);
  } else if (existing) {
    existing.remove();
  }
}

function visibleRows() {
  const structured = selected && isStructuredFormat(formatOf(selected.path));
  return rows.filter((row) => !row.deleted && (!structured || row.encrypted));
}

function clearErrors() {
  for (const el of [errorEl(), gitErrorEl(), saveErrorEl(), accessErrorEl(), publishErrorEl()]) {
    if (!el) continue;
    el.hidden = true;
    el.textContent = '';
  }
}

function showError(msg, region = 'editor') {
  clearProjectError();
  clearErrors();
  if (!msg) return;
  const el =
    {
      git: gitErrorEl(),
      save: saveErrorEl(),
      access: accessErrorEl(),
      publish: publishErrorEl(),
    }[region] ?? errorEl();
  el.hidden = false;
  el.textContent = msg;
}

function clearProjectError() {
  const state = projectErrorStateEl();
  if (!state) return;
  state.hidden = true;
  document.getElementById('project-error-details').textContent = '';
  if (projects.length === 0) showEmpty('No Project yet. Add a folder from disk.');
}

function showProjectError(err) {
  clearErrors();
  clearProjectError();
  const message = messageOf(err);
  const parsing = message.includes('invalid dotenv input line');
  const manifest = message.includes('read .sopsdeck.toml:');
  document.getElementById('project-error-title').textContent = manifest
    ? 'Couldn’t read the Project Manifest'
    : parsing
      ? 'Couldn’t read a dotenv file'
      : 'Couldn’t open this project';
  document.getElementById('project-error-copy').textContent = manifest
    ? 'Fix .sopsdeck.toml on disk, then retry. Your files and local identity have not been reset.'
    : parsing
      ? 'One of the selected environment files has a value Sopsdeck can’t parse. Fix the file and try adding the project again.'
      : 'Sopsdeck couldn’t finish setting up the project. Fix the issue and try again.';
  document.getElementById('project-error-details').textContent = message;
  document.getElementById('project-error-retry').disabled = !projectConfig.path;
  projectErrorStateEl().hidden = false;
  showEmpty('');
}

function setStatus(kind, text) {
  const el = document.getElementById(`${kind}-status`);
  if (!el) return;
  el.hidden = !text;
  el.textContent = text || '';
}

function formatOf(path) {
  const base = path.split('/').pop() || path;
  if (base === '.env' || base.startsWith('.env.') || base.toLowerCase().endsWith('.env')) {
    return 'dotenv';
  }

  if (base.toLowerCase().endsWith('.json')) return 'json';
  if (base.toLowerCase().endsWith('.yaml') || base.toLowerCase().endsWith('.yml')) return 'yaml';
  return 'unknown';
}

function titleOf(name) {
  if (name.startsWith('.env.')) {
    const rest = name.slice(5);
    return rest.charAt(0).toUpperCase() + rest.slice(1);
  }

  return name;
}

function parentLabel(path) {
  const parts = path.split('/').filter(Boolean);
  if (parts.length < 2) return path;
  return `~/${parts.at(-2)}`;
}

function safeRel(rel, name) {
  const raw = String(rel || name || '').replaceAll('\\', '/');
  const cleaned = raw
    .split('/')
    .filter((part) => part && part !== '.' && part !== '..')
    .join('/');
  return cleaned || name || '';
}

function fileLabel(rel, name) {
  const cleaned = safeRel(rel, name);
  const parts = cleaned.split('/');
  return parts.at(-1) || cleaned;
}

function fileDir(rel, name) {
  const parts = safeRel(rel, name).split('/');
  if (parts.length < 2) return '';
  return parts.slice(0, -1).join('/');
}

function readJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function rememberRecent(project) {
  const items = readJSON(RECENTS_KEY, []).filter(
    (item) => item && item.path && item.path !== project.path,
  );
  items.unshift({ path: project.path, name: project.name });
  localStorage.setItem(RECENTS_KEY, JSON.stringify(items.slice(0, TREE_LIMIT)));
}

function removeProject(project) {
  const index = projects.findIndex((item) => item.path === project.path);
  if (index === -1) return;
  projects.splice(index, 1);
  localStorage.setItem(
    RECENTS_KEY,
    JSON.stringify(readJSON(RECENTS_KEY, []).filter((item) => item?.path !== project.path)),
  );
  if (selected?.project.path === project.path) {
    selected = null;
    rows = [];
    resetEditorChrome();
  }

  renderTree();
  renderWorkspace();
}

function displayPath(project, file) {
  const name = project?.name || 'project';
  return `~/${name}/${safeRel(file.rel, file.name)}`;
}

function dirtyCount() {
  return rows.filter((r) => rowDirty(r)).length;
}

function setFileNote(text) {
  const el = document.getElementById('file-note');
  if (!el) return;
  el.hidden = !text;
  el.textContent = text || '';
}

function showEmpty(message) {
  const empty = emptyEl();
  empty.hidden = !message;
  empty.textContent = message || '';
}

function showAccessGate(show) {
  const gate = document.getElementById('access-gate');
  if (!gate) return;
  gate.hidden = !show;
}

function isMissingAccess(err) {
  return /no access/i.test(messageOf(err));
}

function accessRequestMessage() {
  const file = selected?.rel || selected?.name || selected?.path || 'this Managed File';
  const project = selected?.project?.name || projectConfig.name || 'this Project';
  const who = account.name ? `${account.name}${account.email ? ` <${account.email}>` : ''}` : 'me';
  return `Hi — please grant me Access to ${file} in ${project}.

Name: ${who}
Age public key:
${account.publicKey || '(create an Age identity in Sopsdeck first)'}

You can add this key in Sopsdeck (Access → Add recipient) if you have Access to the file.`;
}

function resetEditorChrome() {
  selected = null;
  rows = [];
  revealed = false;
  badgeEl().hidden = true;
  keysEl().hidden = true;
  keysEl().replaceChildren();
  document.getElementById('meta-path').textContent = '—';
  document.getElementById('meta-format').textContent = '—';
  document.getElementById('meta-enc').textContent = '—';
  saveEl().disabled = true;
  fileLockEl().disabled = true;
  setFileLockState(true);
  copyFileEl().disabled = true;
  fileHistoryEl().disabled = true;
  access = [];
  accessFormOpen = false;
  integration = {
    scope: 'repo',
    repo: '',
    org: '',
    environment: '',
    prefix: '',
    visibility: 'all',
  };
  renderIntegrationSummary();
  renderAccess();
  setStatus('file', '');
  setFileNote('');
  showAccessGate(false);
}

function renderWorkspace() {
  if (projects.length === 0) {
    resetEditorChrome();
    renderTree();
    crumbEl().textContent = 'Add a project folder to begin';
    headlineEl().textContent = 'Sopsdeck';
    sublineEl().textContent = 'Encrypted files stay on this machine';
    showEmpty('No Project yet. Add a folder from disk.');
    return;
  }

  const project = selected?.project ?? projects[0];
  if (!selected && (!project.files || project.files.length === 0)) {
    resetEditorChrome();
    crumbEl().textContent = `~/${project.name}`;
    headlineEl().textContent = project.name;
    sublineEl().textContent = 'No Managed Files in this Project';
    showEmpty('This Project has no Managed Files.');
  }
}

function currentTheme() {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem(THEME_KEY, theme);
  const btn = document.getElementById('theme-toggle');
  if (!btn) return;
  const next = theme === 'dark' ? 'light' : 'dark';
  btn.replaceChildren(icon(theme === 'dark' ? 'sun' : 'moon'));
  btn.setAttribute('aria-label', `Switch to ${next} theme`);
}

function readInspectorState() {
  try {
    const raw = JSON.parse(localStorage.getItem(INSPECTOR_KEY) || '{}');
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function writeInspectorState(state) {
  const collapsed = {};
  for (const [id, value] of Object.entries(state)) {
    if (value) collapsed[id] = true;
  }

  localStorage.setItem(INSPECTOR_KEY, JSON.stringify(collapsed));
}

function applyInspectorCollapsed(section, collapsed) {
  const toggle = section.querySelector('.inspect-toggle');
  section.classList.toggle('collapsed', collapsed);
  if (toggle) toggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
}

function initInspector() {
  const stored = readInspectorState();
  for (const section of document.querySelectorAll('.inspect-section[data-section]')) {
    const id = section.dataset.section;
    const toggle = section.querySelector('.inspect-toggle');
    if (!toggle) continue;
    applyInspectorCollapsed(section, Boolean(stored[id]));
    toggle.prepend(icon('chevron'));
    toggle.addEventListener('click', () => {
      const next = !section.classList.contains('collapsed');
      applyInspectorCollapsed(section, next);
      stored[id] = next;
      writeInspectorState(stored);
    });
  }
}

function toggleReveal() {
  setRevealed(!revealed);
}

function groupFiles(files) {
  const groups = new Map();
  const sorted = [...files].sort((a, b) =>
    safeRel(a.rel, a.name).localeCompare(safeRel(b.rel, b.name)),
  );
  for (const file of sorted) {
    const dir = fileDir(file.rel, file.name);
    const list = groups.get(dir) || [];
    list.push(file);
    groups.set(dir, list);
  }

  return groups;
}

function folderStorageKey(projectPath, dir) {
  return `${projectPath}\n${dir}`;
}

function projectCollapsed(path, index) {
  const stored = readJSON(TREE_PROJECTS_KEY, {});
  if (Object.hasOwn(stored, path)) return Boolean(stored[path]);
  return index > 0;
}

function appendManagedFile(parent, project, file) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'file' + (selected && file.path === selected.path ? ' selected' : '');
  btn.dataset.testid = 'managed-file';
  btn.textContent = fileLabel(file.rel, file.name);
  btn.addEventListener('click', () => openFile(project, file));
  parent.append(btn);
}

function appendFileGroup(parent, project, dir, files) {
  const key = folderStorageKey(project.path, dir);
  const stored = readJSON(TREE_FOLDERS_KEY, {});
  const collapsed = Boolean(dir && stored[key]);
  let body = parent;
  if (dir) {
    const folder = document.createElement('div');
    folder.className = 'tree-folder' + (collapsed ? ' collapsed' : '');
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'tree-folder-toggle';
    toggle.dataset.testid = 'tree-folder';
    toggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    toggle.append(icon('chevron'), dir);
    toggle.addEventListener('click', () => {
      const next = readJSON(TREE_FOLDERS_KEY, {});
      if (collapsed) {
        delete next[key];
      } else {
        next[key] = true;
      }

      localStorage.setItem(TREE_FOLDERS_KEY, JSON.stringify(next));
      renderTree();
    });
    folder.append(toggle);
    body = document.createElement('div');
    body.className = 'files';
    folder.append(body);
    parent.append(folder);
    if (collapsed) return;
  }

  const showAll = treeShowAll.has(key);
  const visible = showAll ? files : files.slice(0, TREE_LIMIT);
  for (const file of visible) appendManagedFile(body, project, file);
  if (!showAll && files.length > TREE_LIMIT) {
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'tree-show-more';
    more.dataset.testid = 'tree-show-more';
    more.textContent = `Show ${files.length - TREE_LIMIT} more`;
    more.addEventListener('click', () => {
      treeShowAll.add(key);
      renderTree();
    });
    body.append(more);
  }
}

function renderRecents(nav) {
  if (focusedProject) return;
  const items = readJSON(RECENTS_KEY, []).filter((item) => item?.path && item?.name);
  if (items.length === 0) return;
  const wrap = document.createElement('div');
  wrap.className = 'recents';
  wrap.dataset.testid = 'recents';
  const title = document.createElement('div');
  title.className = 'kicker';
  title.textContent = 'Recents';
  wrap.append(title);
  for (const item of items) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'recent-project';
    btn.dataset.testid = 'recent-project';
    btn.textContent = item.name;
    btn.addEventListener('click', async () => {
      try {
        await addProjectFromPath(item.path);
      } catch (err) {
        showProjectError(err);
      }
    });
    wrap.append(btn);
  }

  nav.append(wrap);
}

function renderTree() {
  const nav = treeEl();
  nav.replaceChildren();
  const kicker = document.getElementById('sidebar-kicker');
  if (kicker) kicker.textContent = focusedProject ? 'Project' : 'Projects';
  renderRecents(nav);
  for (const [index, project] of projects.entries()) {
    const collapsed = projectCollapsed(project.path, index);
    const wrap = document.createElement('div');
    wrap.className = 'tree-project' + (collapsed ? ' collapsed' : '');
    const header = document.createElement('div');
    header.className = 'project-header';
    const title = document.createElement('button');
    title.type = 'button';
    title.className = 'project';
    title.dataset.testid = 'tree-project';
    title.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    const copy = document.createElement('span');
    copy.className = 'project-copy';
    const name = document.createElement('span');
    name.className = 'project-name';
    name.textContent = project.name;
    const hint = document.createElement('span');
    hint.className = 'project-path';
    hint.textContent = parentLabel(project.path);
    copy.append(name, hint);
    title.append(icon('chevron'), copy);
    title.addEventListener('click', () => {
      const next = readJSON(TREE_PROJECTS_KEY, {});
      next[project.path] = !collapsed;
      localStorage.setItem(TREE_PROJECTS_KEY, JSON.stringify(next));
      renderTree();
    });
    header.append(title);
    if (!focusedProject) {
      const actions = document.createElement('span');
      actions.className = 'project-actions';
      const move = iconButton('move-project', 'Choose a new Project path', 'folder', async () => {
        try {
          const path = pickProjectFolder();
          if (!path || path === project.path) return;
          await addProjectFromPath(path);
          removeProject(project);
        } catch (err) {
          showProjectError(err);
        }
      });
      const remove = iconButton('remove-project', 'Remove Project', 'trash', () =>
        removeProject(project),
      );
      actions.append(move, remove);
      header.append(actions);
    }

    wrap.append(header);
    if (!collapsed) {
      const files = document.createElement('div');
      files.className = 'files';
      const groups = groupFiles(project.files || []);
      const dirs = [...groups.keys()].sort((a, b) => a.localeCompare(b));
      for (const dir of dirs) {
        appendFileGroup(files, project, dir, groups.get(dir));
      }

      wrap.append(files);
    }

    nav.append(wrap);
  }
}

async function openFile(project, file) {
  const request = ++openFileRequest;
  setLoading('file', true);
  selected = { project, ...file };
  pendingPaste = null;
  access = [];
  accessFormOpen = false;
  renderAccess();
  revealed = false;
  renderTree();
  crumbEl().textContent = displayPath(project, file);
  headlineEl().textContent = titleOf(file.name);
  showError('');
  showEmpty('');
  setFileNote('');
  showAccessGate(false);
  setStatus('file', '');
  badgeEl().hidden = true;
  document.getElementById('meta-path').textContent = displayPath(project, file);
  document.getElementById('meta-format').textContent = formatOf(file.path);
  document.getElementById('meta-enc').textContent = 'age + SOPS';
  try {
    const pairs = await invoke('get_managed_file', { path: file.path });
    if (request !== openFileRequest) return;
    const structured = isStructuredFormat(formatOf(file.path));
    rows = pairs.map((p) => {
      const encrypted = structured ? Boolean(p.encrypted) : true;
      return {
        key: p.key,
        value: p.value,
        origKey: p.key,
        origValue: p.value,
        added: false,
        deleted: false,
        revealed: false,
        unused: false,
        encrypted,
        origEncrypted: encrypted,
      };
    });
    fileLockEl().disabled = false;
    copyFileEl().disabled = false;
    fileHistoryEl().disabled = project.gitRoot === '';
    fileHistoryEl().title =
      project.gitRoot === '' ? 'History requires a Git repository' : 'File history';
    const status = await invoke('get_managed_file_status', { path: file.path });
    if (request !== openFileRequest) return;
    setFileLockState(Boolean(status.locked));
    document.getElementById('meta-enc').textContent = status.locked
      ? 'age + SOPS (locked)'
      : 'plaintext (unlocked)';
    setFileNote(
      file.name === 'eas.json'
        ? 'eas.json is supported. Unlock it before running EAS directly, or use sopsdeck run.'
        : '',
    );
    renderKeys();
    loadUnusedKeys(file.path, request);
    await Promise.all([
      loadPublishMapping(file.path),
      loadAccess(file.path),
      loadProjectConfig(project.path),
    ]);
    if (request !== openFileRequest) return;
    renderEncryptedFields();
  } catch (err) {
    if (request !== openFileRequest) return;
    rows = [];
    keysEl().replaceChildren();
    saveEl().disabled = true;
    showEmpty('');
    renderEncryptedFields();
    if (isMissingAccess(err)) {
      showAccessGate(true);
      try {
        await Promise.all([loadAccess(file.path), loadProjectConfig(project.path)]);
      } catch {
        // Access list is optional when the file cannot be decrypted.
      }

      if (request !== openFileRequest) return;
    } else {
      showError(messageOf(err));
    }
  } finally {
    if (request === openFileRequest) setLoading('file', false);
  }
}

async function copyFileContents() {
  if (!selected) return;
  try {
    const contents = await invoke('get_managed_file_contents', { path: selected.path });
    await copyText(contents, copyFileEl());
  } catch (err) {
    showError(messageOf(err));
  }
}

function setFileLockState(locked) {
  const button = fileLockEl();
  if (!button) return;
  button.replaceChildren(icon(locked ? 'unlock' : 'lock'));
  const action = locked ? 'Unlock' : 'Lock';
  button.setAttribute('aria-label', `${action} file`);
  button.title = `${action} file`;
  button.dataset.locked = locked ? 'true' : 'false';
  const badge = badgeEl();
  if (!badge) return;
  if (!selected) {
    badge.hidden = true;
    return;
  }

  badge.hidden = false;
  badge.textContent = locked ? 'Locked' : 'Unlocked';
  badge.classList.toggle('unlocked', !locked);
}

function setRevealed(value) {
  revealed = value;
  for (const row of rows) row.revealed = revealed;
  renderKeys();
}

async function unlockFileOnDisk() {
  if (!selected) return;
  if (dirtyCount()) {
    showError('Encrypt & save before Unlock');
    return;
  }

  showError('');
  try {
    await withBusy(fileLockEl(), 'Unlocking…', () =>
      invoke('unlock_managed_file', { path: selected.path }),
    );
    await openFile(selected.project, selected);
    setRevealed(true);
    setStatus('file', 'Plaintext is now on disk');
  } catch (err) {
    showError(messageOf(err));
  }
}

async function lockFileOnDisk() {
  if (!selected) return;
  if (dirtyCount()) {
    showError('Encrypt & save before Lock');
    return;
  }

  showError('');
  try {
    await withBusy(fileLockEl(), 'Locking…', () =>
      invoke('lock_managed_file', { path: selected.path }),
    );
    await openFile(selected.project, selected);
    setRevealed(false);
    setStatus('file', 'Encrypted on disk');
  } catch (err) {
    showError(messageOf(err));
  }
}

function toggleFileLock() {
  if (fileLockEl().dataset.locked === 'true') {
    return unlockFileOnDisk();
  }

  return lockFileOnDisk();
}

function historyItems(text) {
  return String(text || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const space = line.indexOf(' ');
      return {
        rev: space === -1 ? line : line.slice(0, space),
        subject: space === -1 ? line : line.slice(space + 1),
      };
    });
}

async function showFileHistory() {
  if (!selected) return;
  const dialog = document.getElementById('file-history-dialog');
  const list = document.getElementById('file-history-list');
  const preview = document.getElementById('file-history-preview');
  list.replaceChildren();
  preview.hidden = true;
  dialog.showModal();
  try {
    const items = historyItems(await invoke('history_managed_file', { path: selected.path }));
    if (items.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'save-note';
      empty.textContent = 'No Git history for this file yet.';
      list.append(empty);
      return;
    }

    for (const item of items) {
      const li = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = `${item.rev} ${item.subject}`;
      button.addEventListener('click', async () => {
        try {
          const pairs = await invoke('get_managed_file', { path: selected.path, at: item.rev });
          preview.hidden = false;
          preview.textContent =
            pairs.map((pair) => `${pair.key}=${pair.value}`).join('\n') ||
            'No secrets in this revision';
        } catch (err) {
          showError(messageOf(err));
        }
      });
      li.append(button);
      list.append(li);
    }
  } catch (err) {
    const error = document.createElement('li');
    error.className = 'control-error';
    error.textContent = messageOf(err);
    list.append(error);
  }
}

async function showSecretHistory(row) {
  if (!selected) return;
  const dialog = document.getElementById('secret-history-dialog');
  const list = document.getElementById('secret-history-list');
  const preview = document.getElementById('secret-history-preview');
  document.getElementById('secret-history-heading').textContent = row.key;
  list.replaceChildren();
  preview.hidden = true;
  dialog.showModal();
  try {
    const items = historyItems(await invoke('history_managed_file', { path: selected.path }));
    for (const item of items) {
      const li = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = `${item.rev} ${item.subject}`;
      button.addEventListener('click', async () => {
        try {
          const pairs = await invoke('get_managed_file', { path: selected.path, at: item.rev });
          const match = pairs.find((pair) => pair.key === row.key);
          preview.hidden = false;
          preview.textContent = match
            ? `${item.rev}\n${row.key}=${match.value}`
            : `${item.rev}\n${row.key} was not present`;
        } catch (err) {
          showError(messageOf(err));
        }
      });
      li.append(button);
      list.append(li);
    }

    if (items.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'save-note';
      empty.textContent = 'No Git history for this file yet.';
      list.append(empty);
    }
  } catch (err) {
    const error = document.createElement('li');
    error.className = 'control-error';
    error.textContent = messageOf(err);
    list.append(error);
  }
}

function renderKeys() {
  if (!selected) {
    keysEl().hidden = true;
    renderWorkspace();
    return;
  }

  const structured = isStructuredFormat(formatOf(selected.path));
  const visible = visibleRows();
  showEmpty(
    visible.length === 0
      ? structured
        ? 'No encrypted paths selected.'
        : 'No keys in this file.'
      : '',
  );
  const box = keysEl();
  box.hidden = false;
  box.replaceChildren();
  renderPasteChrome(box);
  renderKeyRows(box, visible, structured, {
    revealed,
    hasHistory: selected?.project.gitRoot !== '',
    toggleReveal,
    rowDirty,
    refreshUnusedBadge,
    copyText,
    editEncryptedPaths,
    showSecretHistory,
    parseComposerLine,
    deleteRow(row) {
      if (row.added && !row.origKey) {
        rows = rows.filter((item) => item !== row);
      } else {
        row.deleted = true;
      }

      renderKeys();
    },
    toggleRowReveal(row) {
      row.revealed = !row.revealed;
      renderKeys();
    },
    addRow(parsed) {
      rows.push({
        key: parsed.key,
        value: parsed.value,
        origKey: '',
        origValue: '',
        added: true,
        deleted: false,
        revealed: true,
        encrypted: true,
        origEncrypted: false,
      });
      composerFocus = true;
      renderKeys();
    },
    consumeComposerFocus() {
      if (!composerFocus) return false;
      composerFocus = false;
      return true;
    },
    onDirty() {
      saveEl().disabled = dirtyCount() === 0;
      renderEncryptedFields();
    },
  });
  saveEl().disabled = dirtyCount() === 0;
  sublineEl().textContent = `${visible.length} ${visible.length === 1 ? 'secret' : 'secrets'}${dirtyCount() ? ' · unsaved changes' : ''}`;
  renderEncryptedFields();
}

async function addProjectFromPath(path, opts = {}) {
  clearProjectError();
  const select = opts.select !== false;
  // Background loads must not block the editor behind the modal.
  if (select) setProjectLoading(true, path);
  setLoading('tree', true);
  let state;
  try {
    if (select) await loadProjectConfig(path);
    state = await invoke('inspect_project', { path });
    path = state.path || path;
    if (select && !accountComplete()) await openAccountDialog(true, path);
    if (!state.initialized && select) {
      setProjectLoading(false);
      setLoading('tree', false);
      const selectedFiles = await chooseProjectFiles(path, state.candidates || []);
      if (selectedFiles) {
        const count = selectedFiles.length;
        setProjectLoading(
          true,
          path,
          `Initializing ${count} selected file${count === 1 ? '' : 's'}…`,
        );
        setLoading('tree', true);
        await invoke('initialize_project', { path, files: selectedFiles });
        const selectedPaths = new Set(selectedFiles.map((file) => file.path));
        state = {
          initialized: true,
          managed: (state.candidates || [])
            .filter((file) => selectedPaths.has(safeRel(file.rel, file.name)))
            .map((file) => ({ ...file, managed: true })),
          candidates: [],
        };
      }
    }

    const files = state.managed || [];
    const name = path.split('/').findLast(Boolean) || path;
    const existing = projects.findIndex((p) => p.path === path);
    const project = {
      name,
      path,
      files,
      candidates: state.candidates || [],
      gitRoot: state.git_root,
      warnings: state.warnings,
    };
    rememberRecent(project);
    if (existing === -1) {
      projects.push(project);
    } else {
      projects[existing] = project;
    }

    renderTree();
    renderProjectPanel();
    if (files[0] && select) {
      // The file view has its own skeleton; keep the modal from blocking input
      // once the editor is visible.
      setProjectLoading(false);
      await openFile(project, files[0]);
      return;
    }

    if (select && !files[0]) {
      selected = null;
      renderWorkspace();
    }

    if (select) await loadProjectConfig(path);
  } finally {
    if (select) setProjectLoading(false);
    setLoading('tree', false);
  }
}

function avatarURL(kind, seed) {
  const style = kind === 'robot' ? 'voxel-bot' : 'initials';
  return `https://api.dicebear.com/10.x/${style}/svg?seed=${encodeURIComponent(seed || 'Unknown')}`;
}

function renderAvatar(element, kind, seed, alt) {
  element.replaceChildren();
  const image = document.createElement('img');
  image.src = avatarURL(kind, seed);
  image.alt = alt;
  image.loading = 'lazy';
  element.append(image);
}

function renderAccount() {
  const label = account.name || account.email || 'Set up account';
  const button = document.getElementById('account');
  if (button) {
    button.title = `Open account · ${label}`;
    button.setAttribute('aria-label', `Open account · ${label}`);
  }

  const seed = account.name || account.email || 'Account';
  const avatar = document.getElementById('account-avatar');
  if (avatar) renderAvatar(avatar, 'person', seed, label);
  const accountLabel = document.getElementById('account-label');
  if (accountLabel) accountLabel.textContent = label;
  const large = document.getElementById('account-avatar-large');
  if (large) renderAvatar(large, 'person', seed, label);
  const previewName = document.getElementById('account-preview-name');
  if (previewName) previewName.textContent = account.name || 'Not configured';
  const previewEmail = document.getElementById('account-preview-email');
  if (previewEmail) previewEmail.textContent = account.email || 'Configure your Git identity';
  renderAccountKey();
  renderProjectPanel();
}

function renderAccountKey() {
  const keyStatus = document.getElementById('account-key-status');
  if (keyStatus) keyStatus.textContent = account.hasIdentity ? 'Configured' : 'Not configured';
  const createIdentity = document.getElementById('account-create-identity');
  if (createIdentity) {
    createIdentity.hidden = account.hasIdentity;
    createIdentity.disabled = account.hasIdentity;
    createIdentity.textContent = 'Create identity';
  }

  const keyField = document.getElementById('account-key-field');
  const keyInput = document.getElementById('account-public-key');
  const identityActions = document.getElementById('account-identity-actions');
  if (keyField) keyField.hidden = !account.hasIdentity || !account.publicKey;
  if (keyInput) keyInput.value = account.publicKey || '';
  if (identityActions) identityActions.hidden = !account.hasIdentity;
  renderAccountRequest();
}

function renderAccountRequest() {
  const wrap = document.getElementById('account-request');
  const template = document.getElementById('account-request-template');
  if (!wrap || !template) return;
  const ready = Boolean(account.hasIdentity && account.publicKey);
  wrap.hidden = !ready;
  if (ready) template.value = accessRequestMessage();
}

function clearAccountBackup() {
  const backup = document.getElementById('account-backup');
  const key = document.getElementById('account-private-key');
  if (backup) backup.hidden = true;
  if (key) key.value = '';
}

async function showAccountBackup() {
  const key = document.getElementById('account-private-key');
  const backup = document.getElementById('account-backup');
  const identity = await invoke('get_user_identity_backup');
  if (!key || !backup || !document.getElementById('account-dialog').open) return;
  key.value = String(identity || '');
  backup.hidden = false;
}

async function removeAccountIdentity() {
  // eslint-disable-next-line no-alert -- removing a local identity is destructive.
  const confirmed = window.confirm(
    'Remove this machine’s Age identity? It will not revoke file access, and you will need a backup to decrypt again.',
  );
  if (!confirmed) return;
  try {
    await invoke('remove_user_identity');
    account = accountFrom(
      await invoke('get_account', {
        path: selected?.project.path || projects[0]?.path || projectConfig.path || '',
      }),
    );
    clearAccountBackup();
    renderAccount();
    setStatus('account', 'Local identity removed');
  } catch (err) {
    const error = document.getElementById('account-error');
    error.hidden = false;
    error.textContent = messageOf(err);
  }
}

function accountComplete() {
  return Boolean(account.name && account.email && account.hasIdentity);
}

async function openAccountDialog(required = false, path = '') {
  const dialog = document.getElementById('account-dialog');
  const nameInput = document.getElementById('account-name');
  const emailInput = document.getElementById('account-email');
  const error = document.getElementById('account-error');
  const currentPath =
    path || selected?.project.path || projects[0]?.path || projectConfig.path || '';
  try {
    account = accountFrom(await invoke('get_account', { path: currentPath }));
  } catch {
    account = accountFrom();
  }

  nameInput.value = account.name;
  emailInput.value = account.email;
  nameInput.readOnly = Boolean(account.name);
  emailInput.readOnly = Boolean(account.email);
  error.hidden = true;
  document.getElementById('account-status').hidden = true;
  clearAccountBackup();
  document.getElementById('account-later').hidden = !required;
  const saveAccount = document.getElementById('account-save');
  saveAccount.hidden = Boolean(account.name && account.email);
  saveAccount.textContent =
    account.name || account.email ? 'Fill missing Git identity' : 'Save Git identity';
  renderAccount();
  dialog.showModal();
  return withDialog(dialog, ({ signal, finish }) => {
    const finishAccount = (value) => {
      clearAccountBackup();
      finish(value);
    };

    dialog.addEventListener('cancel', () => finishAccount(false), { signal });
    document
      .getElementById('account-cancel')
      .addEventListener('click', () => finishAccount(false), {
        signal,
      });
    document.getElementById('account-later').addEventListener('click', () => finishAccount(false), {
      signal,
    });
    document.getElementById('account-save').addEventListener(
      'click',
      async () => {
        const name = nameInput.value.trim();
        const email = emailInput.value.trim();
        if (!name || !email) {
          error.hidden = false;
          error.textContent = 'Enter the Git name and email used for commits';
          return;
        }

        try {
          account = accountFrom(
            await invoke('configure_account', { path: currentPath, name, email }),
          );
          renderAccount();
          if (required && !accountComplete()) {
            error.hidden = false;
            error.textContent = 'Create an Age identity before managing encrypted files';
            return;
          }

          finishAccount(true);
        } catch (err) {
          error.hidden = false;
          error.textContent = messageOf(err);
        }
      },
      { signal },
    );

    document.getElementById('account-create-identity').addEventListener(
      'click',
      async () => {
        // eslint-disable-next-line no-alert -- identity backup confirmation is a destructive step.
        if (!window.confirm('A private key will appear next. Save it in your password manager.'))
          return;
        try {
          account = accountFrom(await invoke('create_user_identity', { path: currentPath }));
          renderAccount();
          await showAccountBackup();
          setStatus('account', 'Private key ready to back up');
        } catch (err) {
          error.hidden = false;
          error.textContent = messageOf(err);
        }
      },
      { signal },
    );
  });
}

function chosenKeys(keyInputs) {
  return keyInputs.filter((keyInput) => keyInput.checked).map((keyInput) => keyInput.value);
}

export function selectedProjectFiles(rows) {
  return rows
    .map(({ input, keyInputs, allKeys, selectedKeys }) => ({
      path: input.value,
      hasPaths: allKeys.length > 0,
      selected: input.checked,
      keys:
        keyInputs.length > 0
          ? chosenKeys(keyInputs)
          : selectedKeys
            ? [...selectedKeys]
            : input.checked
              ? allKeys
              : [],
    }))
    .filter(({ selected, hasPaths, keys }) => selected && (!hasPaths || keys.length > 0))
    .map(({ path, keys }) => ({ path, keys }));
}

function chooseProjectFiles(path, candidates, opts = {}) {
  const dialog = document.getElementById('setup-project-dialog');
  const list = document.getElementById('setup-project-files');
  const error = document.getElementById('setup-project-error');
  const selection = document.getElementById('setup-project-selection');
  const selectAll = document.getElementById('setup-project-select-all');
  const ignoreAll = document.getElementById('setup-project-ignore-all');
  const search = document.getElementById('setup-project-search');
  const typeFilter = document.getElementById('setup-project-type');
  const rows = [];
  const folders = [];
  const root = { files: [], folders: new Map() };
  list.replaceChildren();
  error.hidden = true;
  search.value = '';
  typeFilter.value = 'all';

  const typeFor = (rel) => {
    const lower = rel.toLowerCase();
    const name = lower.slice(lower.lastIndexOf('/') + 1);
    if (name === '.env' || name.endsWith('.env') || name.startsWith('.env.')) return 'env';
    if (lower.endsWith('.json')) return 'json';
    if (lower.endsWith('.yaml') || lower.endsWith('.yml')) return 'yaml';
    return 'other';
  };

  const labelFor = (type) =>
    ({ env: 'Environment variables', json: 'JSON', yaml: 'YAML', other: 'Other configuration' })[
      type
    ];

  for (const file of candidates) {
    const rel = String(file.rel || file.path || '').replaceAll('\\', '/');
    const parts = rel.split('/').filter(Boolean);
    const name = parts.pop() || rel;
    let node = root;
    let folderPath = '';
    for (const part of parts) {
      folderPath = folderPath ? `${folderPath}/${part}` : part;
      if (!node.folders.has(part)) {
        node.folders.set(part, {
          name: part,
          path: folderPath,
          files: [],
          folders: new Map(),
        });
      }

      node = node.folders.get(part);
    }

    node.files.push({ ...file, rel, name, type: typeFor(rel) });
  }

  const updateSelection = () => {
    let fileCount = 0;
    let pathCount = 0;
    for (const row of rows) {
      const { input, label, state, keyInputs } = row;
      const selectedKeyInputs = keyInputs.filter((keyInput) => keyInput.checked);
      const selectedKeys =
        keyInputs.length > 0
          ? selectedKeyInputs.map((keyInput) => keyInput.value)
          : [...row.selectedKeys];
      if (keyInputs.length > 0) {
        row.selectedKeys.clear();
        for (const key of selectedKeys) row.selectedKeys.add(key);
      }

      row.syncFolders?.();

      const managed = keyInputs.length > 0 ? selectedKeys.length > 0 : input.checked;
      if (managed) fileCount += 1;
      pathCount += selectedKeys.length;
      input.checked = managed;
      input.indeterminate =
        keyInputs.length > 0 && selectedKeys.length > 0 && selectedKeys.length < keyInputs.length;
      label.classList.toggle('is-managed', managed);
      state.textContent =
        keyInputs.length > 0
          ? managed && selectedKeys.length < keyInputs.length
            ? `${selectedKeys.length}/${keyInputs.length}`
            : managed
              ? 'Manage all'
              : 'Ignore'
          : managed
            ? 'Manage'
            : 'Ignore';
    }

    for (const folder of folders) {
      const selectedRows = folder.rows.filter(({ input }) => input.checked);
      const completeRows = selectedRows.filter(({ input }) => !input.indeterminate);
      folder.input.checked = folder.rows.length > 0 && completeRows.length === folder.rows.length;
      folder.input.indeterminate = selectedRows.length > 0 && !folder.input.checked;
    }

    selection.textContent =
      fileCount === 0
        ? 'No paths selected'
        : `${fileCount} file${fileCount === 1 ? '' : 's'} · ${pathCount || 'all'} paths selected`;
  };

  const appendFile = (parent, file) => {
    const rel = file.rel || file.path;
    const entry = document.createElement('div');
    entry.className = 'setup-project-entry';
    entry.dataset.fileType = file.type;
    entry.dataset.fileName = rel.toLowerCase();
    const fileRow = document.createElement('div');
    fileRow.className = 'setup-project-file-row';
    const label = document.createElement('label');
    label.className = 'setup-project-file';
    const input = document.createElement('input');
    const keys = Array.isArray(file.keys) ? file.keys : [];
    const selectedKeys = new Set(file.selectedKeys || (file.managed || opts.manageAll ? keys : []));
    const keyInputsByPath = new Map();
    const folderInputs = new Map();
    const syncFolders = () => {
      for (const { input: folderInput, leaves } of folderInputs.values()) {
        const selectedCount = leaves.filter(({ path }) => selectedKeys.has(path)).length;
        folderInput.checked = leaves.length > 0 && selectedCount === leaves.length;
        folderInput.indeterminate = selectedCount > 0 && selectedCount < leaves.length;
      }
    };

    input.type = 'checkbox';
    input.value = rel;
    input.checked = file.managed === true || opts.manageAll === true || selectedKeys.size > 0;
    input.dataset.testid = 'setup-project-file-toggle';
    const copy = document.createElement('span');
    copy.className = 'setup-project-file-copy';
    const name = document.createElement('strong');
    name.textContent = file.name;
    name.title = rel;
    const meta = document.createElement('small');
    meta.textContent =
      file.problem ||
      (keys.length > 0
        ? `${labelFor(file.type)} · ${keys.length} selectable path${keys.length === 1 ? '' : 's'}`
        : labelFor(file.type));
    copy.append(name, meta);
    const state = document.createElement('span');
    state.className = 'setup-project-file-state';
    label.append(input, copy, state);
    const keyInputs = [];
    const keyList = document.createElement('div');
    keyList.className = 'setup-project-keys';
    keyList.hidden = true;
    const renderKeys = () => {
      if (keyList.childElementCount > 0) return;
      appendSetupKeyTree(keyList, nestLeaves(keys), {
        keyInputs,
        keyInputsByPath,
        folderInputs,
        depth: 0,
        checked: input.checked,
        selectedKeys,
        syncFolders,
        onSelectionChange: updateSelection,
      });
      syncFolders();
      for (const keyInput of keyInputs) keyInput.addEventListener('change', updateSelection);

      let dragSelection = null;
      const setDraggedKey = (keyInput, checked) => {
        keyInput.checked = checked;
        if (checked) selectedKeys.add(keyInput.value);
        else selectedKeys.delete(keyInput.value);
      };

      const keyAt = (event) => {
        const label = event.target.closest('.setup-project-key');
        return label && keyList.contains(label) ? label.querySelector('input') : null;
      };

      const stopDragSelection = () => {
        if (!dragSelection) return;
        dragSelection = null;
        keyList.classList.remove('is-dragging');
        updateSelection();
      };

      keyList.addEventListener('pointerdown', (event) => {
        if (event.button !== 0) return;
        if (event.target.matches('input')) return;
        const keyInput = keyAt(event);
        if (!keyInput) return;
        dragSelection = { checked: !keyInput.checked };
        keyList.classList.add('is-dragging');
        setDraggedKey(keyInput, dragSelection.checked);
        event.preventDefault();
      });
      keyList.addEventListener('pointermove', (event) => {
        if (!dragSelection) return;
        const keyInput = keyAt(event);
        if (keyInput) setDraggedKey(keyInput, dragSelection.checked);
      });
      keyList.addEventListener('pointerup', stopDragSelection);
      keyList.addEventListener('pointercancel', stopDragSelection);
    };

    const setFileSelection = (checked) => {
      input.checked = checked;
      selectedKeys.clear();
      if (checked) for (const key of keys) selectedKeys.add(key);
      for (const keyInput of keyInputs) {
        keyInput.checked = checked;
      }

      updateSelection();
    };

    input.addEventListener('change', () => setFileSelection(input.checked));
    if (keys.length > 0) {
      const disclosure = document.createElement('button');
      disclosure.type = 'button';
      disclosure.className = 'setup-project-file-disclosure';
      disclosure.dataset.testid = 'setup-project-file-disclosure';
      disclosure.setAttribute('aria-expanded', 'false');
      disclosure.setAttribute('aria-label', `Show fields in ${rel}`);
      disclosure.append(icon('chevron'));
      disclosure.addEventListener('click', () => {
        renderKeys();
        updateSelection();
        keyList.hidden = !keyList.hidden;
        disclosure.setAttribute('aria-expanded', keyList.hidden ? 'false' : 'true');
        disclosure.classList.toggle('is-open', !keyList.hidden);
      });
      fileRow.append(disclosure);
    } else {
      const spacer = document.createElement('span');
      spacer.className = 'setup-project-file-disclosure-spacer';
      fileRow.append(spacer);
    }

    fileRow.append(label);
    entry.append(fileRow);
    if (keys.length > 0) entry.append(keyList);
    parent.append(entry);
    rows.push({
      input,
      label,
      state,
      keyInputs,
      allKeys: keys,
      selectedKeys,
      syncFolders,
      entry,
      fileType: file.type,
      searchText: rel.toLowerCase(),
    });
    return rows.at(-1);
  };

  const appendFolder = (parent, node) => {
    const entry = document.createElement('div');
    entry.className = 'setup-project-folder-entry';
    const header = document.createElement('div');
    header.className = 'setup-project-folder-header';
    const disclosure = document.createElement('button');
    disclosure.type = 'button';
    disclosure.className = 'setup-project-folder-disclosure';
    disclosure.dataset.testid = 'setup-project-folder-disclosure';
    disclosure.setAttribute('aria-expanded', 'false');
    disclosure.append(icon('chevron'), node.name);
    const folderInput = document.createElement('input');
    folderInput.type = 'checkbox';
    folderInput.dataset.testid = 'setup-project-folder-toggle';
    folderInput.setAttribute('aria-label', `Manage all files in ${node.path}`);
    const folderLabel = document.createElement('label');
    folderLabel.className = 'setup-project-folder-select';
    folderLabel.title = `Manage all files in ${node.path}`;
    folderLabel.append(folderInput);
    header.append(disclosure, folderLabel);
    const body = document.createElement('div');
    body.className = 'setup-project-folder-body';
    body.hidden = true;
    entry.append(header, body);
    parent.append(entry);

    const folder = {
      node,
      entry,
      body,
      input: folderInput,
      disclosure,
      rows: [],
      collapsed: true,
    };
    folders.push(folder);
    disclosure.addEventListener('click', () => {
      folder.collapsed = !folder.collapsed;
      body.hidden = folder.collapsed;
      disclosure.setAttribute('aria-expanded', folder.collapsed ? 'false' : 'true');
      disclosure.classList.toggle('is-open', !folder.collapsed);
    });
    folderInput.addEventListener('change', () => {
      for (const row of folder.rows) {
        row.input.checked = folderInput.checked;
        row.selectedKeys.clear();
        if (folderInput.checked) for (const key of row.allKeys) row.selectedKeys.add(key);
        for (const keyInput of row.keyInputs) keyInput.checked = folderInput.checked;
      }

      updateSelection();
    });

    const childFolders = [];
    for (const child of [...node.folders.values()].sort((a, b) => a.name.localeCompare(b.name))) {
      childFolders.push(appendFolder(body, child));
    }

    const ownRows = [];
    for (const file of [...node.files].sort((a, b) => a.name.localeCompare(b.name))) {
      ownRows.push(appendFile(body, file));
    }

    folder.rows = [...childFolders.flatMap((child) => child.rows), ...ownRows];
    return folder;
  };

  for (const folder of [...root.folders.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    appendFolder(list, folder);
  }

  for (const file of [...root.files].sort((a, b) => a.name.localeCompare(b.name))) {
    appendFile(list, file);
  }

  const empty = document.createElement('p');
  empty.className = 'save-note setup-project-filter-empty';
  empty.hidden = candidates.length > 0;
  empty.textContent =
    candidates.length === 0
      ? 'No supported configuration files found. You can add one later.'
      : 'No files match this filter.';
  list.append(empty);

  const applyFilter = () => {
    const query = search.value.trim().toLowerCase();
    const type = typeFilter.value;
    let visible = 0;
    for (const row of rows) {
      const matches = (type === 'all' || row.fileType === type) && row.searchText.includes(query);
      row.entry.hidden = !matches;
      if (matches) visible += 1;
    }

    for (const folder of folders) {
      const matches = folder.rows.some((row) => !row.entry.hidden);
      folder.entry.hidden = !matches;
      const expanded = !folder.collapsed || Boolean(query);
      folder.body.hidden = !expanded;
      folder.disclosure.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      folder.disclosure.classList.toggle('is-open', expanded);
    }

    empty.hidden = visible > 0;
  };

  dialog.querySelector('h2').textContent =
    opts.heading || `Initialize ${path.split('/').findLast(Boolean) || path}?`;
  dialog.querySelector('.kicker').textContent = opts.kicker || 'New Project';
  dialog.querySelector('.setup-project-copy').textContent =
    opts.copy ||
    'Choose the files and fields Sopsdeck should manage. Drag across fields to select several at once. Unchecked paths stay untouched.';
  document.getElementById('setup-project-skip').textContent =
    opts.skipLabel || 'Open without initializing';
  document.getElementById('setup-project-init').textContent = opts.action || 'Initialize Project';
  updateSelection();
  applyFilter();
  dialog.showModal();
  return withDialog(dialog, ({ signal, finish }) => {
    search.addEventListener('input', applyFilter, { signal });
    typeFilter.addEventListener('change', applyFilter, { signal });
    selectAll.addEventListener(
      'click',
      () => {
        for (const row of rows) {
          const { input, keyInputs } = row;
          input.checked = true;
          row.selectedKeys.clear();
          for (const key of row.allKeys) row.selectedKeys.add(key);
          for (const keyInput of keyInputs) {
            keyInput.checked = true;
          }
        }

        updateSelection();
      },
      { signal },
    );
    ignoreAll.addEventListener(
      'click',
      () => {
        for (const row of rows) {
          const { input, keyInputs } = row;
          input.checked = false;
          row.selectedKeys.clear();
          for (const keyInput of keyInputs) {
            keyInput.checked = false;
          }
        }

        updateSelection();
      },
      { signal },
    );
    dialog.addEventListener('cancel', () => finish(null), { signal });
    document.getElementById('setup-project-init').addEventListener(
      'click',
      () => {
        const selected = selectedProjectFiles(rows);
        if (opts.allowEmptySelection && rows.length === 1) {
          finish([{ path: rows[0].input.value, keys: selected[0]?.keys || [] }]);
          return;
        }

        finish(selected);
      },
      { signal },
    );
    document.getElementById('setup-project-skip').addEventListener('click', () => finish(null), {
      signal,
    });
  });
}

function pickProjectFolder() {
  // eslint-disable-next-line no-alert -- browsers have no native path picker for local servers.
  return window.prompt('Project folder path', '')?.trim() || null;
}

function buttonLabel(el) {
  return el.querySelector('.btn-label') || el;
}

function decorateButton(id, kind) {
  const el = document.getElementById(id);
  if (!el || el.querySelector('.btn-label')) return;
  const label = document.createElement('span');
  label.className = 'btn-label';
  label.textContent = el.textContent.trim();
  el.replaceChildren(icon(kind), label);
  el.classList.add('has-icon');
}

function decorateChrome() {
  decorateButton('add-file', 'file');
  decorateButton('whats-new', 'spark');
  decorateButton('docs-link', 'book');
  decorateButton('save', 'save');
  decorateButton('grant-access', 'grant');
  for (const [id, kind] of [
    ['file-lock', 'unlock'],
    ['copy-file', 'copy'],
    ['file-history', 'history'],
    ['create-robot', 'robot'],
    ['project-copy-key', 'copy'],
    ['project-account', 'grant'],
    ['edit-project-files', 'edit'],
    ['refresh-project', 'sync'],
  ]) {
    const button = document.getElementById(id);
    if (button) button.append(icon(kind));
  }

  document.querySelector('#github-integration .integration-logo')?.append(icon('github'));
}

async function withBusy(el, label, fn, successLabel = '') {
  el.querySelector('.button-feedback')?.remove();
  delete el.dataset.feedback;
  const textEl = buttonLabel(el);
  const origNodes = label ? [...textEl.childNodes] : [];
  const origDisabled = el.disabled;
  el.setAttribute('aria-busy', 'true');
  el.disabled = true;
  if (label) textEl.textContent = label;
  let result;
  try {
    result = await fn();
  } finally {
    el.removeAttribute('aria-busy');
    if (label) textEl.replaceChildren(...origNodes);
    el.disabled = origDisabled;
  }

  if (successLabel) buttonFeedback(el, successLabel);
  return result;
}

function changePreview(current) {
  const lines = [];
  for (const row of current) {
    if (row.deleted && row.origKey) lines.push(`Remove ${row.origKey}`);
    else if (row.added && row.key) lines.push(`Add ${row.key}`);
    else if (row.key !== row.origKey) lines.push(`Rename ${row.origKey} → ${row.key}`);
    else if (row.value !== row.origValue) lines.push(`Update ${row.key}`);
  }

  return lines.join('\n');
}

function confirmSave(current) {
  const dialog = document.getElementById('save-preview-dialog');
  const renames = current.filter((row) => row.origKey && row.key !== row.origKey && !row.deleted);
  const choices = document.getElementById('rename-reference-choices');
  choices.replaceChildren();
  choices.hidden = renames.length === 0;
  for (const row of renames) {
    const label = document.createElement('label');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.value = row.origKey;
    label.append(checkbox, ` Rewrite references from ${row.origKey} to ${row.key}`);
    choices.append(label);
  }

  document.getElementById('save-preview-copy').textContent =
    `${selected?.name || 'Managed file'} will be encrypted locally.`;
  document.getElementById('save-preview').textContent = changePreview(current);
  dialog.showModal();
  return withDialog(dialog, ({ signal, finish }) => {
    document.getElementById('save-preview-cancel').addEventListener('click', () => finish(null), {
      signal,
    });
    document.getElementById('save-preview-confirm').addEventListener(
      'click',
      () => {
        finish({
          rewriteRefs: new Set(
            [...choices.querySelectorAll('input:checked')].map((input) => input.value),
          ),
        });
      },
      { signal },
    );
  });
}

async function saveFile() {
  if (!selected) return;
  const file = selected;
  showError('');
  const current = rows;
  if (dirtyCount() === 0) return;
  const decision = await confirmSave(current);
  if (!decision) return;
  const toDelete = current.filter((r) => r.deleted && r.origKey);
  const live = current.filter((r) => !r.deleted);
  const toSet = live.filter(
    (r) => r.key && (r.key !== r.origKey || r.value !== r.origValue || r.added),
  );
  try {
    await withBusy(
      saveEl(),
      'Saving…',
      async () => {
        setLoading('file', true);
        for (const row of toDelete) {
          await invoke('del_managed_key', { path: file.path, key: row.origKey });
        }

        for (const row of toSet) {
          const renamed = Boolean(row.origKey) && row.key !== row.origKey;
          if (renamed && decision.rewriteRefs.has(row.origKey)) {
            await invoke('rename_key', {
              path: file.path,
              key: row.origKey,
              value: row.key,
              yes: true,
            });
          } else {
            if (renamed) {
              await invoke('del_managed_key', { path: file.path, key: row.origKey });
            }

            await invoke('set_managed_key', { path: file.path, key: row.key, value: row.value });
          }
        }

        if (isStructuredFormat(formatOf(file.path))) {
          const nextKeys = live.filter((row) => row.encrypted).map((row) => row.key);
          const prevKeys = live
            .filter((row) => row.origEncrypted)
            .map((row) => row.origKey || row.key);
          if ([...nextKeys].sort().join('\0') !== [...prevKeys].sort().join('\0')) {
            await invoke('set_encrypted_keys', { path: file.path, keys: nextKeys });
          }
        }

        const status = await invoke('get_managed_file_status', { path: file.path });
        if (!status.locked) await invoke('lock_managed_file', { path: file.path });
        if (selected?.path === file.path) await openFile(file.project, file);
      },
      'Saved',
    );

    if (selected?.path === file.path) renderKeys();
  } catch (err) {
    if (selected?.path === file.path) setLoading('file', false);
    showError(messageOf(err), 'save');
    saveEl().disabled = dirtyCount() === 0;
  }
}

function currentProject() {
  const selectedPath = selected?.project?.path;
  return (
    projects.find((project) => project.path === selectedPath) ?? selected?.project ?? projects[0]
  );
}

async function addManagedFile() {
  const project = currentProject();
  showError('');
  if (!project) {
    showError('Open a Project first');
    return;
  }

  projectVersions.set(project.path, (projectVersions.get(project.path) || 0) + 1);
  const name = document.getElementById('add-file-name').value;
  try {
    const rel = String(name || '')
      .trim()
      .replaceAll('\\', '/');
    const stateBefore = await invoke('inspect_project', { path: project.path });
    const existing = (stateBefore.candidates || []).find(
      (file) => safeRel(file.rel, file.name) === rel,
    );
    let keys = [];
    if (existing) {
      const selected = await chooseProjectFiles(project.path, [existing], {
        kicker: 'Managed file',
        action: 'Add file',
        heading: `Manage ${rel}?`,
        manageAll: false,
        skipLabel: 'Cancel',
      });
      if (!selected?.length) return;
      keys = selected[0].keys;
    }

    await invoke('add_project_file', { path: project.path, file: rel, keys });
    const state = await invoke('inspect_project', { path: project.path });
    project.files = state.managed || [];
    project.candidates = state.candidates || [];
    project.warnings = state.warnings;
    const idx = projects.findIndex((item) => item.path === project.path);
    if (idx !== -1) projects[idx] = project;
    renderTree();
    const created = project.files.find((file) => safeRel(file.rel, file.name) === rel);
    if (created) {
      await openFile(project, created);
    }

    document.getElementById('add-file-name').value = '';
  } catch (err) {
    showError(messageOf(err));
  }
}

async function refreshProject(project, announce = false) {
  if (!project) return;
  const { path } = project;
  const inFlight = refreshingProjects.get(path);
  if (inFlight) {
    if (!announce) return;
    await inFlight;
    return refreshProject(project, true);
  }

  const version = projectVersions.get(path) || 0;
  const work = (async () => {
    try {
      const state = await invoke('inspect_project', { path });
      if ((projectVersions.get(path) || 0) !== version) return;
      const current = projects.find((item) => item.path === path);
      if (!current) return;
      current.files = state.managed || [];
      current.candidates = state.candidates || [];
      current.gitRoot = state.git_root;
      current.warnings = state.warnings || [];
      renderTree();
      renderProjectPanel();
    } catch (err) {
      if (announce) throw err;
    }
  })();
  refreshingProjects.set(path, work);
  try {
    await work;
  } finally {
    if (refreshingProjects.get(path) === work) refreshingProjects.delete(path);
  }
}

async function editProjectFiles() {
  const project = currentProject();
  if (!project) return;
  const projectPath = project.path;
  const selectedRel =
    selected?.project.path === projectPath ? safeRel(selected.rel, selected.name) : '';
  showError('');
  projectVersions.set(projectPath, (projectVersions.get(projectPath) || 0) + 1);
  try {
    const state = await invoke('inspect_project', { path: projectPath });
    const managed = [
      ...(state.managed || []),
      ...(state.warnings || []).map(({ path, message }) => ({
        path,
        rel: path,
        name: path.split('/').at(-1),
        problem: message,
      })),
    ];
    const candidates = [
      ...managed.map((file) => ({
        ...file,
        managed: true,
        keys: [],
      })),
      ...(state.candidates || []),
    ];
    const choice = await chooseProjectFiles(projectPath, candidates, {
      kicker: 'Managed files',
      heading: 'Manage files in ' + project.name,
      copy: 'Select the files Sopsdeck should manage. Removing a file only removes it from this Project; it does not delete the file.',
      action: 'Apply changes',
      skipLabel: 'Cancel',
    });
    if (!choice) return;

    const before = new Map(managed.map((file) => [safeRel(file.rel, file.name), file]));
    const after = new Map(choice.map((file) => [file.path, file]));
    for (const [rel] of before) {
      if (!after.has(rel)) await invoke('remove_project_file', { path: projectPath, file: rel });
    }

    for (const file of choice) {
      if (!before.has(file.path)) {
        await invoke('add_project_file', { path: projectPath, file: file.path, keys: file.keys });
      }
    }

    const next = await invoke('inspect_project', { path: projectPath });
    project.files = next.managed || [];
    project.candidates = next.candidates || [];
    project.warnings = next.warnings;
    const index = projects.findIndex((item) => item.path === projectPath);
    projects[index] = project;
    const stillSelected =
      selectedRel && project.files.some((file) => safeRel(file.rel, file.name) === selectedRel);
    renderTree();
    if (selected?.project.path === projectPath && selectedRel && !stillSelected) {
      if (project.files[0]) await openFile(project, project.files[0]);
      else {
        resetEditorChrome();
        renderWorkspace();
      }
    }

    renderProjectPanel();
    if (selected) setStatus('file', 'Managed files updated');
  } catch (err) {
    showError(messageOf(err));
  }
}

function renderIntegrationSummary() {
  const el = document.getElementById('github-integration');
  if (!el) return;
  let target;
  if (integration.scope === 'org') {
    target = integration.org ? `organization ${integration.org}` : 'organization not configured';
  } else if (integration.scope === 'environment') {
    target =
      integration.repo && integration.environment
        ? `${integration.repo} / ${integration.environment}`
        : 'repository environment not configured';
  } else {
    target = integration.repo || 'repository not configured';
  }

  const configured = !target.endsWith('not configured');
  el.classList.toggle('configured', configured);
  el.title = `GitHub · ${target}`;
  el.setAttribute('aria-label', `Configure GitHub integration (${target})`);
}

async function loadPublishMapping(path) {
  try {
    const mapping = await invoke('get_sync_mapping', { path });
    integration = {
      scope: mapping?.scope || (mapping?.environment ? 'environment' : 'repo'),
      repo: mapping?.repo || '',
      org: mapping?.org || '',
      environment: mapping?.environment || '',
      prefix: mapping?.prefix || '',
      visibility: mapping?.visibility || 'all',
    };
  } catch {
    integration = {
      scope: 'repo',
      repo: '',
      org: '',
      environment: '',
      prefix: '',
      visibility: 'all',
    };
  }

  renderIntegrationSummary();
}

function syncAccessChrome(empty, fileOpen) {
  const emptyActions = document.getElementById('access-empty-actions');
  const toolbar = document.getElementById('access-toolbar');
  const form = document.querySelector('.access-form');
  const list = document.getElementById('access-list');
  const count = document.getElementById('access-count');
  if (!emptyActions || !toolbar || !form || !list || !count) return false;
  emptyActions.hidden = !(empty && !accessFormOpen && fileOpen);
  toolbar.hidden = empty;
  form.hidden = !fileOpen || (empty && !accessFormOpen);
  list.hidden = empty;
  if (empty && !accessFormOpen) {
    list.replaceChildren();
    return false;
  }

  return true;
}

function renderAccess() {
  const empty = access.length === 0;
  const fileOpen = Boolean(selected);
  if (!syncAccessChrome(empty, fileOpen)) return;
  const list = document.getElementById('access-list');
  const count = document.getElementById('access-count');
  count.textContent = `${access.length} other ${access.length === 1 ? 'recipient' : 'recipients'}`;
  list.replaceChildren();
  if (empty) {
    const note = document.createElement('p');
    note.className = 'save-note access-empty';
    note.textContent = 'No recipients found in this file.';
    list.append(note);
    return;
  }

  for (const recipient of access) {
    const row = document.createElement('div');
    row.className = 'access-row';
    const avatar = document.createElement('span');
    avatar.className = 'identity-avatar identity-avatar-small';
    const nameLabel =
      recipient.name || (recipient.kind === 'robot' ? 'Unnamed robot' : 'Unnamed user');
    renderAvatar(avatar, recipient.kind === 'robot' ? 'robot' : 'person', nameLabel, nameLabel);
    const details = document.createElement('div');
    details.className = 'access-details';
    const name = document.createElement('strong');
    name.textContent = nameLabel;
    details.append(name);
    if (recipient.email) {
      const email = document.createElement('span');
      email.className = 'access-email';
      email.textContent = recipient.email;
      details.append(email);
    }

    if (recipient.kind === 'robot') {
      const badge = document.createElement('span');
      badge.className = 'access-kind';
      badge.textContent = 'robot';
      details.append(badge);
    }

    row.append(avatar, details);
    const remove = iconButton(
      'remove-recipient',
      `Remove access for ${name.textContent}`,
      'trash',
      () => removeRecipient(recipient),
    );
    remove.classList.add('danger');
    row.append(remove);

    list.append(row);
  }
}

async function loadAccess(path) {
  try {
    const recipients = await invoke('list_file_access', { path });
    access = recipients.filter((recipient) => !recipient.self);
  } catch {
    // An unlocked file no longer contains SOPS recipient metadata; keep the last known list.
  }

  renderAccess();
}

async function loadProjectConfig(path) {
  const target = path || selected?.project.path || projects[0]?.path || '';
  try {
    const next = await invoke('get_account', { path: target });
    projectConfig = {
      path: target,
      name: '',
    };
    account = accountFrom(next);
  } catch {
    projectConfig = { path: target, name: '' };
  }

  renderAccount();
  renderAccess();
}

function renderProjectWarnings(project) {
  const warningBox = document.getElementById('project-warnings');
  const warnings = project?.warnings || [];
  warningBox.hidden = warnings.length === 0;
  const warningList = document.getElementById('project-warning-list');
  warningList.replaceChildren();
  for (const warning of warnings) {
    const item = document.createElement('li');
    item.textContent = `${warning.path}: ${warning.message}`;
    warningList.append(item);
  }
}

function renderProjectPanel() {
  const project = currentProject();
  renderProjectWarnings(project);
  const nameEl = document.getElementById('project-panel-name');
  const pathEl = document.getElementById('project-panel-path');
  const identityEl = document.getElementById('project-panel-identity');
  const copyKey = document.getElementById('project-copy-key');
  const refreshStatus = document.getElementById('project-refresh-status');
  if (nameEl) nameEl.textContent = project?.name || '—';
  if (pathEl) pathEl.textContent = project?.path || projectConfig.path || '—';
  if (identityEl) {
    identityEl.textContent = account.name || account.email || 'Not configured';
  }

  if (refreshStatus) {
    const count = project?.candidates?.length || 0;
    refreshStatus.hidden = count === 0;
    refreshStatus.textContent =
      count === 1
        ? '1 unmanaged file found. Use Edit managed files to add it.'
        : `${count} unmanaged files found. Use Edit managed files to add them.`;
  }

  if (copyKey) copyKey.disabled = !account.publicKey;
  renderEncryptedFields();
}

function renderEncryptedFields() {
  const wrap = document.getElementById('file-fields');
  const summary = document.getElementById('encrypted-path-summary');
  if (!wrap || !summary) return;
  const structured = Boolean(selected) && isStructuredFormat(formatOf(selected.path));
  wrap.hidden = !structured;
  if (!structured) {
    summary.textContent = '';
    return;
  }

  const count = rows.filter((row) => !row.deleted && row.encrypted).length;
  summary.textContent = count
    ? `${count} encrypted path${count === 1 ? '' : 's'} selected`
    : 'No encrypted paths selected';
}

async function editEncryptedPaths() {
  if (!selected || !isStructuredFormat(formatOf(selected.path))) return;
  try {
    const pairs = await invoke('get_managed_file', { path: selected.path });
    const deleted = new Set(rows.filter((row) => row.deleted).map((row) => row.key || row.origKey));
    const allKeys = [
      ...new Set([
        ...(pairs || []).map((pair) => pair.key),
        ...rows.filter((row) => !row.deleted && row.key).map((row) => row.key),
      ]),
    ].filter((key) => key && !deleted.has(key));
    const file = {
      name: selected.name,
      rel: safeRel(selected.rel, selected.name),
      keys: allKeys,
      selectedKeys: rows
        .filter((row) => !row.deleted && row.key && row.encrypted)
        .map((row) => row.key),
    };
    const choice = await chooseProjectFiles(selected.project.path, [file], {
      kicker: 'Encrypted paths',
      heading: `Edit encrypted paths in ${selected.name}`,
      copy: 'Choose the fields Sopsdeck should encrypt. Unchecked fields stay plaintext and remain hidden from the editor.',
      action: 'Apply paths',
      allowEmptySelection: true,
      skipLabel: 'Cancel',
    });
    if (!choice?.length) return;
    const nextKeys = new Set(choice[0].keys);
    for (const row of rows) {
      if (!row.deleted && row.key) row.encrypted = nextKeys.has(row.key);
    }

    renderKeys();
    setStatus('file', 'Encrypted paths updated locally; save to apply');
  } catch (err) {
    showError(messageOf(err));
  }
}

async function copyPublicKey(event) {
  if (!account.publicKey) {
    showError('Create an Age identity first');
    return;
  }

  await copyText(account.publicKey, event.currentTarget);
}

async function requestAccess(event) {
  if (!account.publicKey) {
    setStatus('account', 'Create an Age identity first, then copy a request');
    return;
  }

  await copyText(accessRequestMessage(), event.currentTarget);
}

async function addRecipient() {
  if (!selected) return;
  const entered = document.getElementById('recipient-name').value.trim();
  const key = document.getElementById('recipient-key').value.trim();
  const { name, email } = parseGitIdentity(entered);
  if (!name || !key) {
    showError('Enter a name or git identity and an Age public key', 'access');
    return;
  }

  try {
    await withBusy(
      document.getElementById('grant-access'),
      '',
      () =>
        invoke('add_recipient', {
          path: selected.path,
          publicKey: key,
          name,
          email,
          kind: 'person',
        }),
      'Added',
    );
    document.getElementById('recipient-name').value = '';
    document.getElementById('recipient-key').value = '';
    await loadAccess(selected.path);
    setStatus('access', `Access granted to ${name}`);
  } catch (err) {
    showError(messageOf(err), 'access');
  }
}

async function removeRecipient(recipient) {
  if (!selected) return;
  // eslint-disable-next-line no-alert -- removing Access is a destructive confirmation.
  const confirmed = window.confirm(
    `Remove ${recipient.name || 'this recipient'} from this file? It re-encrypts the current file; they may retain old clones and values.`,
  );
  if (!confirmed) return;
  try {
    const result = await invoke('remove_recipient', {
      path: selected.path,
      publicKey: recipient.key,
    });
    accessFormOpen = false;
    await loadAccess(selected.path);
    setStatus('access', result || `Access removed for ${recipient.name || 'recipient'}`);
  } catch (err) {
    showError(messageOf(err), 'access');
  }
}

function openTeamMemberForm() {
  accessFormOpen = true;
  renderAccess();
  document.getElementById('recipient-name').focus();
}

function openRobotDialog() {
  document.getElementById('robot-heading').textContent = 'Create a GitHub Actions identity';
  document.getElementById('robot-copy').textContent =
    'Creates a named Age identity and adds its public key to this file. You’ll get the private key to copy when it’s ready.';
  document.getElementById('robot-name-field').hidden = false;
  document.getElementById('robot-name').value = '';
  document.getElementById('robot-create').hidden = false;
  document.getElementById('robot-success').hidden = true;
  document.getElementById('robot-private-key').value = '';
  document.getElementById('robot-error').hidden = true;
  document.getElementById('robot-status').hidden = true;
  window.robotAccount = null;
  document.getElementById('robot-dialog').showModal();
}

function updateIntegrationFields() {
  const scope = document.getElementById('integration-scope').value;
  document.getElementById('integration-repo-field').hidden = scope === 'org';
  document.getElementById('integration-org-field').hidden = scope !== 'org';
  document.getElementById('integration-environment-field').hidden = scope !== 'environment';
  document.getElementById('integration-visibility-field').hidden = scope !== 'org';
}

function integrationValues() {
  return {
    scope: document.getElementById('integration-scope').value,
    repo: document.getElementById('integration-repo').value.trim(),
    org: document.getElementById('integration-org').value.trim(),
    environment: document.getElementById('integration-environment').value.trim(),
    prefix: document.getElementById('integration-prefix').value.trim(),
    visibility: document.getElementById('integration-visibility').value,
  };
}

function openIntegrationDialog() {
  const dialog = document.getElementById('integration-dialog');
  document.getElementById('integration-scope').value = integration.scope;
  document.getElementById('integration-repo').value = integration.repo;
  document.getElementById('integration-org').value = integration.org;
  document.getElementById('integration-environment').value = integration.environment;
  document.getElementById('integration-prefix').value = integration.prefix;
  document.getElementById('integration-visibility').value = integration.visibility;
  document.getElementById('integration-prune').checked = false;
  document.getElementById('integration-dialog-error').hidden = true;
  document.getElementById('integration-dialog-status').hidden = true;
  updateIntegrationFields();
  dialog.showModal();
}

async function saveIntegrationConfig() {
  if (!selected) return false;
  const next = integrationValues();
  if (next.scope === 'org' && !next.org) throw new Error('Enter a GitHub organization');
  if (next.scope !== 'org' && !next.repo) throw new Error('Enter a GitHub repository');
  if (next.scope === 'environment' && !next.environment)
    throw new Error('Enter a repository environment');
  await invoke('configure_sync_target', { path: selected.path, ...next });
  integration = next;
  renderIntegrationSummary();
  return true;
}

async function syncIntegration() {
  const dialog = document.getElementById('integration-dialog');
  const error = document.getElementById('integration-dialog-error');
  try {
    const result = await withBusy(
      document.getElementById('integration-sync'),
      'Syncing…',
      async () => {
        await saveIntegrationConfig();
        const values = integrationValues();
        return invoke('sync_managed_file', {
          path: selected.path,
          ...values,
          prune: document.getElementById('integration-prune').checked,
        });
      },
      'Synced',
    );
    document.getElementById('integration-dialog-status').hidden = false;
    document.getElementById('integration-dialog-status').textContent = String(result || 'Synced');
    setStatus('publish', 'Synced to GitHub');
  } catch (err) {
    error.hidden = false;
    error.textContent = messageOf(err);
  }

  if (!dialog.open) renderIntegrationSummary();
}

async function createRobotAccount() {
  const name = document.getElementById('robot-name').value.trim();
  if (!name) {
    document.getElementById('robot-error').textContent = 'Name the robot account first';
    document.getElementById('robot-error').hidden = false;
    return;
  }

  try {
    const robot = await invoke('create_robot_identity', { name });
    const privateKey = robot.privateKey || jsonValue(robot, 'private_key');
    if (selected) {
      await invoke('add_recipient', {
        path: selected.path,
        publicKey: robot.publicKey || jsonValue(robot, 'public_key'),
        name: robot.name,
        kind: 'robot',
      });
      await loadAccess(selected.path);
    }

    document.getElementById('robot-heading').textContent = 'Robot identity created';
    document.getElementById('robot-copy').textContent =
      'The public key was added. Copy the private key below into your GitHub Actions secret store.';
    document.getElementById('robot-name-field').hidden = true;
    document.getElementById('robot-private-key').value = privateKey;
    document.getElementById('robot-success').hidden = false;
    document.getElementById('robot-create').hidden = true;
    document.getElementById('robot-status').hidden = false;
    document.getElementById('robot-status').textContent = 'Identity added to this file';
    setStatus('access', `Robot ${name} added`);
  } catch (err) {
    document.getElementById('robot-error').textContent = messageOf(err);
    document.getElementById('robot-error').hidden = false;
  }
}

async function loadUnusedKeys(path, request = openFileRequest) {
  const next = new Set();
  try {
    const list = await invoke('unused', { path });
    if (Array.isArray(list)) for (const key of list) next.add(key);
  } catch {
    // Unused analysis is advisory; never block the editor.
  }

  if (request !== openFileRequest) return;
  unusedKeys = next;
  for (const row of rows) row.unused = unusedKeys.has(row.origKey);
  if (selected?.path === path) renderKeys();
}

async function loadDemoHints() {
  try {
    const response = await fetch('/demo');
    if (!response.ok) return;
    const info = await response.json();
    const input = document.getElementById('recipient-key');
    const nameInput = document.getElementById('recipient-name');
    if (input && info.bobPublicKey) input.value = info.bobPublicKey;
    if (nameInput && info.teammateName) nameInput.value = info.teammateName;
    const extras = Array.isArray(info.projects) ? info.projects : [];
    for (const path of extras) {
      if (!path || projects.some((p) => p.path === path)) continue;
      await addProjectFromPath(path, { select: false });
    }
  } catch {
    // The normal browser server has no /demo endpoint.
  }
}

if (typeof window !== 'undefined')
  window.addEventListener('DOMContentLoaded', async () => {
    decorateChrome();
    document.getElementById('account-dialog').addEventListener('close', clearAccountBackup);
    initInspector();
    renderAccount();
    document.addEventListener('paste', onEditorPaste);
    applyTheme(currentTheme());
    document.getElementById('whats-new').addEventListener('click', () => {
      showWhatsNew((err) => showError(messageOf(err)));
    });
    document.getElementById('whats-new-close').addEventListener('click', () => {
      document.getElementById('whats-new-dialog').close();
    });
    document.getElementById('theme-toggle').addEventListener('click', () => {
      applyTheme(currentTheme() === 'dark' ? 'light' : 'dark');
    });
    document.getElementById('account').addEventListener('click', () => openAccountDialog());
    document.getElementById('project-account').addEventListener('click', () => openAccountDialog());
    document.getElementById('edit-project-files').addEventListener('click', editProjectFiles);
    document.getElementById('refresh-project').addEventListener('click', async () => {
      const button = document.getElementById('refresh-project');
      try {
        await withBusy(button, '', () => refreshProject(currentProject(), true));
        buttonFeedback(button, 'Refreshed');
      } catch (err) {
        showError(messageOf(err));
      }
    });
    document.getElementById('account-copy-key').addEventListener('click', copyPublicKey);
    document.getElementById('account-backup-identity').addEventListener('click', async () => {
      try {
        await showAccountBackup();
        setStatus('account', 'Private key ready to back up');
      } catch (err) {
        showError(messageOf(err));
      }
    });
    document.getElementById('account-copy-private-key').addEventListener('click', async (event) => {
      const key = document.getElementById('account-private-key').value;
      if (key) await copyText(key, event.currentTarget);
    });
    document
      .getElementById('account-remove-identity')
      .addEventListener('click', removeAccountIdentity);
    document.getElementById('project-copy-key').addEventListener('click', copyPublicKey);
    document.getElementById('account-copy-request').addEventListener('click', requestAccess);
    document
      .getElementById('access-gate-account')
      .addEventListener('click', () => openAccountDialog());
    document.getElementById('project-error-dismiss').addEventListener('click', clearProjectError);
    document.getElementById('project-error-retry').addEventListener('click', async () => {
      try {
        await addProjectFromPath(projectConfig.path);
      } catch (err) {
        showProjectError(err);
      }
    });
    document.getElementById('add-file').addEventListener('click', addManagedFile);
    document.getElementById('add-file-name').addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      addManagedFile();
    });
    setInterval(() => {
      if (document.hidden) return;
      for (const project of projects) refreshProject(project);
    }, PROJECT_REFRESH_MS);
    saveEl().addEventListener('click', saveFile);
    fileLockEl().addEventListener('click', toggleFileLock);
    copyFileEl().addEventListener('click', copyFileContents);
    fileHistoryEl().addEventListener('click', showFileHistory);
    document.getElementById('grant-access').addEventListener('click', addRecipient);
    document.getElementById('create-robot').addEventListener('click', openRobotDialog);
    document.getElementById('add-team-member').addEventListener('click', openTeamMemberForm);
    document.getElementById('add-bot-account').addEventListener('click', openRobotDialog);
    document.getElementById('github-integration').addEventListener('click', openIntegrationDialog);
    document
      .getElementById('integration-scope')
      .addEventListener('change', updateIntegrationFields);
    document
      .getElementById('integration-cancel')
      .addEventListener('click', () => document.getElementById('integration-dialog').close());
    document.getElementById('integration-save').addEventListener('click', async () => {
      try {
        await withBusy(
          document.getElementById('integration-save'),
          'Saving…',
          saveIntegrationConfig,
          'Saved',
        );
        document.getElementById('integration-dialog-status').hidden = false;
        document.getElementById('integration-dialog-status').textContent = 'Configuration saved';
      } catch (err) {
        const error = document.getElementById('integration-dialog-error');
        error.hidden = false;
        error.textContent = messageOf(err);
      }
    });
    document.getElementById('integration-sync').addEventListener('click', syncIntegration);
    document
      .getElementById('robot-cancel')
      .addEventListener('click', () => document.getElementById('robot-dialog').close());
    document.getElementById('robot-create').addEventListener('click', createRobotAccount);
    document.getElementById('robot-copy-key').addEventListener('click', async (event) => {
      await copyText(document.getElementById('robot-private-key').value, event.currentTarget);
    });
    document
      .getElementById('file-history-close')
      .addEventListener('click', () => document.getElementById('file-history-dialog').close());
    document
      .getElementById('secret-history-close')
      .addEventListener('click', () => document.getElementById('secret-history-dialog').close());
    renderWorkspace();
    if (skipBoot()) return;
    setProjectLoading(true, '', 'Loading your recent project…');
    setLoading('tree', true);
    try {
      const boot = await invoke('boot_project');
      let demo = false;
      try {
        const response = await fetch('/demo');
        demo = response.ok;
      } catch {
        demo = false;
      }

      focusedProject = Boolean(boot) && !demo;
      document.body.classList.toggle('focused-project', focusedProject);
      await (boot ? addProjectFromPath(boot) : loadProjectConfig(''));
      setProjectLoading(false);
      if (!focusedProject) await loadDemoHints();
    } catch (err) {
      showProjectError(err);
    } finally {
      setProjectLoading(false);
    }
  });
/* eslint-enable max-lines */
