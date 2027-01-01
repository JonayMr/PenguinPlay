const form = document.querySelector('#receiver-form');
const nameInput = document.querySelector('#receiver-name');
const nameCount = document.querySelector('#name-count');
const startButton = document.querySelector('#start-button');
const stopButton = document.querySelector('#stop-button');
const checkButton = document.querySelector('#check-button');
const checksBox = document.querySelector('#checks');
const statusBadge = document.querySelector('#status-badge');
const statusLabel = document.querySelector('#status-label');
const receiverState = document.querySelector('#receiver-state');
const notice = document.querySelector('#notice');
const logList = document.querySelector('#log-list');
const logCount = document.querySelector('#log-count');

let lastLogCount = 0;

function setStatus(running) {
  statusBadge.dataset.state = running ? 'running' : 'stopped';
  statusLabel.textContent = running ? 'READY' : 'STOPPED';
  receiverState.textContent = running ? 'Active and visible' : 'Off';
  startButton.disabled = running;
  stopButton.disabled = !running;
  document.querySelector('.signal-visual').classList.toggle('is-running', running);
}

function renderLogs(logs) {
  if (logs.length === lastLogCount) return;
  lastLogCount = logs.length;
  logCount.textContent = `${logs.length} ${logs.length === 1 ? 'EVENT' : 'EVENTS'}`;
  if (!logs.length) {
    logList.innerHTML = '<p class="empty-log">UxPlay messages will appear here.</p>';
    return;
  }

  const fragment = document.createDocumentFragment();
  logs.slice(-60).forEach(({ time, text }) => {
    const row = document.createElement('p');
    const timestamp = document.createElement('time');
    const message = document.createElement('span');
    timestamp.dateTime = time;
    timestamp.textContent = new Date(time).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    message.textContent = text;
    row.append(timestamp, message);
    fragment.append(row);
  });
  logList.replaceChildren(fragment);
  logList.scrollTop = logList.scrollHeight;
}

function renderChecks(checks) {
  checksBox.replaceChildren();
  checks.forEach((check) => {
    const item = document.createElement('div');
    item.className = 'check-item';
    item.dataset.ok = String(Boolean(check.ok));
    item.dataset.severity = check.severity || 'info';

    const dot = document.createElement('span');
    dot.className = 'check-dot';
    dot.setAttribute('aria-hidden', 'true');

    const body = document.createElement('div');
    const title = document.createElement('span');
    title.className = 'check-title';
    title.textContent = check.title;
    const detail = document.createElement('span');
    detail.className = 'check-detail';
    detail.textContent = check.detail;
    body.append(title, detail);

    item.append(dot, body);

    if (!check.ok && check.fix && check.fix.id) {
      const fixButton = document.createElement('button');
      fixButton.type = 'button';
      fixButton.className = 'check-fix';
      fixButton.textContent = check.fix.label || 'Fix';
      fixButton.addEventListener('click', async () => {
        fixButton.disabled = true;
        fixButton.textContent = 'Fixing…';
        notice.textContent = '';
        try {
          const response = await fetch('/api/fix', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ fix: check.fix.id }),
          });
          const result = await response.json();
          if (!response.ok || !result.ok) throw new Error(result.error || 'Could not apply the fix.');
          notice.textContent = result.message || 'Fix applied.';
          await runChecks();
        } catch (error) {
          notice.textContent = error.message;
          fixButton.disabled = false;
          fixButton.textContent = check.fix.label || 'Fix';
        }
      });
      item.append(fixButton);
    }

    checksBox.append(item);
  });
}

async function runChecks() {
  checkButton.disabled = true;
  notice.textContent = '';
  try {
    const response = await fetch('/api/check', { cache: 'no-store' });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not check requirements.');
    renderChecks(result.checks || []);
    const problems = (result.checks || []).filter((c) => !c.ok);
    if (problems.length === 0) notice.textContent = 'All checks passed. If the iPhone still cannot connect, confirm both devices are on the same Wi-Fi (no client isolation).';
  } catch (error) {
    notice.textContent = error.message;
  } finally {
    checkButton.disabled = false;
  }
}

async function refreshStatus() {
  try {
    const response = await fetch('/api/status', { cache: 'no-store' });
    const status = await response.json();
    setStatus(status.running);
    renderLogs(status.logs);
  } catch {
    notice.textContent = 'Could not reach the local controller.';
  }
}

nameInput.addEventListener('input', () => {
  nameCount.textContent = String(nameInput.value.length);
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  notice.textContent = '';
  startButton.disabled = true;
  try {
    const response = await fetch('/api/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: nameInput.value }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    notice.textContent = 'UxPlay is ready and waiting for an AirPlay connection.';
    await refreshStatus();
  } catch (error) {
    notice.textContent = error.message;
    startButton.disabled = false;
  }
});

stopButton.addEventListener('click', async () => {
  stopButton.disabled = true;
  try {
    await fetch('/api/stop', { method: 'POST' });
    notice.textContent = 'Receiver stopped.';
    await refreshStatus();
  } catch {
    notice.textContent = 'Could not stop the receiver.';
  }
});

checkButton.addEventListener('click', runChecks);

function updateClock() {
  document.querySelector('#clock').textContent = new Intl.DateTimeFormat('en-US', { hour: '2-digit', minute: '2-digit' }).format(new Date());
}

updateClock();
refreshStatus();
setInterval(updateClock, 15000);
setInterval(refreshStatus, 1500);
