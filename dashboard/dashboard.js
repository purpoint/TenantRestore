const tokens = {
  acme: 'local-acme-task-token',
  globex: 'local-globex-task-token',
};
const names = { acme: 'Acme', globex: 'Globex' };
const $ = (id) => document.getElementById(id);
const filterButtons = [...document.querySelectorAll('[data-filter]')];
const requestButtons = [...document.querySelectorAll('form button, #demo, #refresh-tasks')];
const viewButtons = [...document.querySelectorAll('[data-view]')];
const stageButtons = [...document.querySelectorAll('[data-stage]')];

let company = 'acme';
let view = 'workspace';
let stage = 'import';
let tasks = [];
let preview = [];
let activeBatch = null;
let filter = 'all';
let selected = new Set();
let restored = new Set();
let hasResult = false;
let busy = false;

function element(tag, value, className) {
  const node = document.createElement(tag);
  if (value !== undefined) node.textContent = value;
  if (className) node.className = className;
  return node;
}

function labelStatus(status) {
  const labels = {
    eligible: ['Eligible', 'good'],
    conflict: ['Conflict', 'caution'],
    restored: ['Restored', 'neutral'],
    complete: ['Complete', 'good'],
    open: ['Open', 'neutral'],
  };
  const [label, tone] = labels[status];
  return element('span', label, 'status ' + tone);
}

async function api(path, { method = 'GET', body, csv = false, identity = company } = {}) {
  const headers = { Authorization: 'Bearer ' + tokens[identity] };
  if (body !== undefined) headers['Content-Type'] = csv ? 'text/csv' : 'application/json';
  const response = await fetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : csv ? body : JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.message || data.error || 'Request failed.');
    error.status = response.status;
    throw error;
  }
  return data;
}

function showNotice(message, error = false) {
  const notice = $(view === 'tasks' ? 'task-notice' : 'notice');
  notice.textContent = message;
  notice.dataset.error = String(error);
  notice.hidden = !message;
}

function statusOf(task) {
  return restored.has(task.task_id) ? 'restored' : task.status;
}

function eligibleTasks() {
  return preview.filter((task) => statusOf(task) === 'eligible');
}

function renderSelection() {
  const eligible = eligibleTasks().length;
  $('selection-count').textContent = selected.size + (selected.size === 1 ? ' task selected' : ' tasks selected');
  $('select-all').checked = eligible > 0 && selected.size === eligible;
  $('select-all').indeterminate = selected.size > 0 && selected.size < eligible;
  $('select-all').disabled = busy || eligible === 0;
  $('restore').disabled = busy || selected.size === 0;
}

function emptyRow(message, columns) {
  const row = element('tr');
  const cell = element('td', message, 'empty');
  cell.colSpan = columns;
  row.append(cell);
  return row;
}

function renderPreview() {
  $('preview-caption').textContent = activeBatch
    ? preview.length + (preview.length === 1 ? ' task in this batch. ' : ' tasks in this batch. ') + 'Select the eligible tasks you want to restore.'
    : 'Import a CSV or open a batch to start.';
  $('eligible').textContent = eligibleTasks().length;
  $('conflicts').textContent = preview.filter((task) => statusOf(task) === 'conflict').length;
  filterButtons.forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.filter === filter)));

  const rows = preview.filter((task) => filter === 'all' || statusOf(task) === filter);
  const currentTasks = new Map(tasks.map((task) => [task.id, task]));
  const list = document.createDocumentFragment();
  for (const task of rows) {
    const row = element('tr');
    const selection = element('td');
    const status = statusOf(task);
    if (status === 'eligible') {
      const checkbox = element('input');
      checkbox.type = 'checkbox';
      checkbox.checked = selected.has(task.task_id);
      checkbox.disabled = busy;
      checkbox.setAttribute('aria-label', 'Select ' + task.previous_title);
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) selected.add(task.task_id);
        else selected.delete(task.task_id);
        renderSelection();
      });
      selection.append(checkbox);
    }
    const original = element('td', task.previous_title);
    original.append(element('small', 'v' + task.previous_version + (task.previous_completed ? ' · Complete' : ' · Open')));
    const currentTask = currentTasks.get(task.task_id);
    const current = element('td', currentTask?.title);
    current.append(element('small', 'Imported v' + task.imported_version + ' · Current v' + task.current_version));
    const statusCell = element('td');
    statusCell.append(labelStatus(status));
    row.append(selection, original, current, statusCell);
    list.append(row);
  }
  if (!rows.length) list.append(emptyRow(activeBatch ? 'No tasks in this view.' : 'No batch open yet.', 4));
  $('preview-rows').replaceChildren(list);
  renderSelection();
}

function renderResult() {
  const currentTasks = new Map(tasks.map((task) => [task.id, task]));
  const rows = document.createDocumentFragment();
  let conflicts = 0;
  let applied = 0;
  for (const task of preview) {
    const status = statusOf(task);
    if (status === 'restored') applied++;
    if (status === 'conflict') conflicts++;
    const row = element('tr');
    const current = currentTasks.get(task.task_id);
    const outcome = element('td');
    outcome.append(labelStatus(status));
    if (status === 'conflict') outcome.append(element('small', 'Newer edit kept'));
    row.append(element('td', task.previous_title), element('td', current?.title), outcome);
    rows.append(row);
  }
  $('result-rows').replaceChildren(rows);
  $('result-caption').textContent = applied + ' restored · ' + conflicts + (conflicts === 1 ? ' conflict' : ' conflicts');
  const remaining = eligibleTasks().length;
  $('result-summary').textContent = remaining
    ? remaining + (remaining === 1 ? ' task is still eligible.' : ' tasks are still eligible.')
    : 'No eligible tasks remain in this batch.';
}

function renderTasks() {
  $('tasks-caption').textContent = names[company] + ' · ' + tasks.length + (tasks.length === 1 ? ' task' : ' tasks');
  const list = document.createDocumentFragment();
  for (const task of tasks) {
    const row = element('tr');
    const status = element('td');
    status.append(labelStatus(task.completed ? 'complete' : 'open'));
    const id = element('td');
    id.append(element('code', task.id));
    row.append(element('td', task.title), status, element('td', 'v' + task.version), id);
    list.append(row);
  }
  if (!tasks.length) list.append(emptyRow('Create a task or run the guided demo.', 4));
  $('task-rows').replaceChildren(list);
}

function renderNavigation() {
  $('workspace-view').hidden = view !== 'workspace';
  $('tasks-view').hidden = view !== 'tasks';
  viewButtons.forEach((button) => {
    button.setAttribute('aria-pressed', String(button.dataset.view === view));
    button.disabled = busy;
  });
  for (const button of stageButtons) {
    const step = button.dataset.stage;
    $(step + '-stage').hidden = stage !== step;
    button.disabled = busy || (step === 'review' && !activeBatch) || (step === 'result' && !hasResult);
    if (step === stage) button.setAttribute('aria-current', 'step');
    else button.removeAttribute('aria-current');
  }
}

function render() {
  renderNavigation();
  requestButtons.forEach((button) => { button.disabled = busy; });
  $('company').disabled = busy;
  $('csv-file').disabled = busy;
  $('check-isolation').disabled = busy || !activeBatch;
  $('refresh-preview').disabled = busy || !activeBatch;
  if (view === 'tasks') renderTasks();
  if (view === 'workspace' && stage === 'review') renderPreview();
  if (view === 'workspace' && stage === 'result') renderResult();
}

async function run(action) {
  if (busy) return;
  const previousStage = stage;
  busy = true;
  render();
  try {
    await action();
  } catch (error) {
    showNotice(error.message, true);
  } finally {
    busy = false;
    render();
    if (view === 'workspace' && stage !== previousStage) {
      const heading = $(stage + '-title');
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    }
  }
}

function storageKey() {
  return 'tenantrestore.batch.' + company;
}

function saveBatch() {
  if (activeBatch) {
    localStorage.setItem(storageKey(), JSON.stringify({ id: activeBatch, restored: [...restored], hasResult }));
  }
}

async function fetchTasks() {
  tasks = await api('/tasks');
}

async function openBatch(id, saved = {}) {
  const data = await api('/imports/' + encodeURIComponent(id) + '/restore-preview');
  if (activeBatch !== data.batch_id) {
    selected = new Set();
    restored = new Set(saved.restored);
    hasResult = Boolean(saved.hasResult || restored.size);
    filter = 'all';
  }
  activeBatch = data.batch_id;
  preview = data.tasks;
  const eligible = new Set(eligibleTasks().map((task) => task.task_id));
  selected = new Set([...selected].filter((taskId) => eligible.has(taskId)));
  $('batch-id').value = activeBatch;
  saveBatch();
}

async function openCompany() {
  tasks = [];
  preview = [];
  activeBatch = null;
  filter = 'all';
  selected = new Set();
  restored = new Set();
  hasResult = false;
  stage = 'import';
  $('batch-id').value = '';
  $('csv').value = '';
  $('csv-file').value = '';
  await fetchTasks();
  const saved = JSON.parse(localStorage.getItem(storageKey()) || 'null');
  if (saved) {
    try {
      await openBatch(saved.id, saved);
    } catch (error) {
      if (error.status !== 404) throw error;
      localStorage.removeItem(storageKey());
    }
  }
}

viewButtons.forEach((button) => button.addEventListener('click', () => {
  view = button.dataset.view;
  render();
}));

document.querySelectorAll('[data-stage], [data-stage-link]').forEach((button) => {
  button.addEventListener('click', () => {
    if (busy) return;
    stage = button.dataset.stage || button.dataset.stageLink;
    showNotice('');
    render();
  });
});

$('company').addEventListener('change', () => run(async () => {
  company = $('company').value;
  await openCompany();
  showNotice('You are viewing ' + names[company] + ' tasks.');
}));

$('demo').addEventListener('click', () => run(async () => {
  showNotice('Creating two tasks, importing CSV updates, and making a newer edit…');
  const safe = await api('/tasks', { method: 'POST', body: { title: 'Prepare release notes' } });
  const conflict = await api('/tasks', { method: 'POST', body: { title: 'Review onboarding guide' } });
  const csv = [
    'task_id,title,completed',
    safe.id + ',Incorrect release title,true',
    conflict.id + ',Incorrect guide title,true',
  ].join('\n');
  $('csv').value = csv;
  const batch = await api('/imports', { method: 'POST', body: csv, csv: true });
  await api('/tasks/' + conflict.id, {
    method: 'PATCH',
    body: { title: 'Onboarding guide reviewed by Maya' },
  });
  await openBatch(batch.batch_id);
  await fetchTasks();
  stage = 'review';
  showNotice('Demo ready. One task is eligible and one has a newer edit.');
}));

$('csv-file').addEventListener('change', async () => {
  const file = $('csv-file').files[0];
  if (file) {
    try {
      $('csv').value = await file.text();
      showNotice(file.name + ' is ready to import.');
    } catch {
      showNotice('Could not read the chosen CSV file.', true);
    }
  }
});

$('import-form').addEventListener('submit', (event) => {
  event.preventDefault();
  void run(async () => {
    const batch = await api('/imports', { method: 'POST', body: $('csv').value, csv: true });
    await openBatch(batch.batch_id);
    await fetchTasks();
    stage = 'review';
    showNotice('Imported ' + batch.snapshots.length + ' task updates. Review the preview before restoring.');
  });
});

$('batch-form').addEventListener('submit', (event) => {
  event.preventDefault();
  void run(async () => {
    await openBatch($('batch-id').value.trim());
    await fetchTasks();
    stage = 'review';
    showNotice('Restore preview loaded.');
  });
});

$('check-isolation').addEventListener('click', () => run(async () => {
  const other = company === 'acme' ? 'globex' : 'acme';
  try {
    await api('/imports/' + activeBatch + '/restore-preview', { identity: other });
  } catch (error) {
    if (error.status !== 404) throw error;
    showNotice(names[other] + ' received HTTP 404 for this ' + names[company] + ' batch. The batch remains private to its company.');
    return;
  }
  showNotice('Isolation check failed. The other company could open this batch.', true);
}));

$('refresh-preview').addEventListener('click', () => run(async () => {
  await openBatch(activeBatch);
  await fetchTasks();
  showNotice('Preview refreshed from PostgreSQL.');
}));

$('refresh-tasks').addEventListener('click', () => run(async () => {
  await fetchTasks();
  showNotice(names[company] + ' tasks refreshed.');
}));

$('task-form').addEventListener('submit', (event) => {
  event.preventDefault();
  void run(async () => {
    const task = await api('/tasks', { method: 'POST', body: { title: $('task-title').value.trim() } });
    $('task-title').value = '';
    await fetchTasks();
    showNotice(task.title + ' created at version ' + task.version + '. Use its task ID in your CSV.');
  });
});

filterButtons.forEach((button) => button.addEventListener('click', () => {
  filter = button.dataset.filter;
  renderPreview();
}));

$('select-all').addEventListener('change', () => {
  selected = new Set($('select-all').checked ? eligibleTasks().map((task) => task.task_id) : []);
  renderPreview();
});

$('restore').addEventListener('click', () => run(async () => {
  const result = await api('/imports/' + activeBatch + '/restore', {
    method: 'POST',
    body: { task_ids: [...selected] },
  });
  let count = 0;
  for (const outcome of result.outcomes) {
    if (outcome.status === 'restored') {
      restored.add(outcome.task_id);
      count++;
    }
  }
  hasResult = true;
  saveBatch();
  selected.clear();
  await openBatch(activeBatch);
  await fetchTasks();
  stage = 'result';
  const conflicts = result.outcomes.length - count;
  showNotice(conflicts
    ? 'Restored ' + count + '. Kept ' + conflicts + ' newer changes.'
    : 'Restored ' + count + (count === 1 ? ' task to its original values.' : ' tasks to their original values.'));
}));

void run(openCompany);
