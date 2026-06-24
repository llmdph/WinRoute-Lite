const state = {
  accessMode: 'local',
  transparentPort: 10900,
  servers: [],
};
let selectedServerId = null;
let editingServerId = null; // null=新增

const el = (id) => document.getElementById(id);

function applyState(next) {
  if (next && next.servers) {
    state.servers = next.servers;
  }
  if (next && next.accessMode) {
    state.accessMode = next.accessMode;
  }
  if (next && next.transparentPort) {
    state.transparentPort = next.transparentPort;
  }
  if (selectedServerId && !state.servers.find((s) => s.id === selectedServerId)) {
    selectedServerId = null;
  }
  render();
}

async function refresh() {
  const data = await window.api.getState();
  applyState(data);
}

// 统一处理 IPC 返回结果
function handleResult(result) {
  if (!result) return;
  if (result.ok === false) {
    showToast(result.error || '操作失败', true);
  }
  if (result.state) applyState(result.state);
}

function render() {
  renderAccessPanel();
  renderServers();
  renderContent();
}

function renderAccessPanel() {
  el('modeLocalBtn').classList.add('active');

  const status = el('accessStatus');
  const statusInfo = getAccessStatusText();
  status.textContent = statusInfo.text;
  status.className = 'status-chip ' + statusInfo.className;
}

function getAccessStatusText() {
  const anyRunning = getAllProxies().some(({ proxy }) => proxy.running);
  if (anyRunning) return { text: '运行中', className: 'ok' };
  return { text: '未运行', className: 'idle' };
}

function getAllProxies() {
  const result = [];
  for (const server of state.servers) {
    for (const proxy of server.proxies || []) {
      result.push({ server, proxy });
    }
  }
  return result;
}

function renderServers() {
  const list = el('serverList');
  list.innerHTML = '';
  for (const server of state.servers) {
    const runningCount = (server.proxies || []).filter((p) => p.running).length;
    const li = document.createElement('li');
    li.className = 'server-item' + (server.id === selectedServerId ? ' active' : '');
    li.innerHTML = `
      <span class="name">${escapeHtml(server.name)}</span>
      <span class="meta">
        <span class="dot ${runningCount > 0 ? 'on' : ''}"></span>
        ${escapeHtml(server.host)} · ${server.proxies.length} 代理 · ${runningCount} 运行
      </span>`;
    li.addEventListener('click', () => {
      selectedServerId = server.id;
      render();
    });
    list.appendChild(li);
  }
}

function renderContent() {
  const server = state.servers.find((s) => s.id === selectedServerId);
  if (!server) {
    el('serverHeader').classList.add('hidden');
    el('proxyTableWrap').classList.add('hidden');
    el('emptyHint').classList.remove('hidden');
    return;
  }
  el('emptyHint').classList.add('hidden');
  el('serverHeader').classList.remove('hidden');
  el('proxyTableWrap').classList.remove('hidden');

  el('serverName').textContent = server.name;
  el('serverHost').textContent = server.host;
  el('masterToggle').checked = !!server.masterOn;

  const tbody = el('proxyTbody');
  tbody.innerHTML = '';
  for (const proxy of server.proxies) {
    const tr = document.createElement('tr');
    if (proxy.status === 'disabled') tr.className = 'disabled';
    const account = proxy.authEnabled && proxy.username ? escapeHtml(proxy.username) : '—';
    tr.innerHTML = `
      <td>${escapeHtml(proxy.name)}</td>
      <td><span class="tag">${proxy.protocol.toUpperCase()}</span></td>
      <td>${proxy.port}</td>
      <td>${account}</td>
      <td></td>
      <td></td>`;

    // 启用小开关
    const statusTd = tr.children[4];
    statusTd.appendChild(buildSwitch(proxy.status === 'enabled', 'small', async (checked) => {
      handleResult(await window.api.setProxyStatus(server.id, proxy.id, checked ? 'enabled' : 'disabled'));
    }));

    // 操作
    const opTd = tr.children[5];
    const rulesBtn = document.createElement('button');
    rulesBtn.className = 'btn btn-light btn-sm';
    rulesBtn.textContent = `规则(${(proxy.rules || []).length})`;
    rulesBtn.addEventListener('click', () => openRulesModal(server.id, proxy));
    const editBtn = document.createElement('button');
    editBtn.className = 'btn btn-light btn-sm';
    editBtn.style.marginLeft = '6px';
    editBtn.textContent = '编辑';
    editBtn.addEventListener('click', () => openProxyModal(server.id, proxy));
    const delBtn = document.createElement('button');
    delBtn.className = 'btn btn-danger-light btn-sm';
    delBtn.style.marginLeft = '6px';
    delBtn.textContent = '删除';
    delBtn.addEventListener('click', async () => {
      if (confirm(`确认删除代理「${proxy.name}」?`)) {
        handleResult(await window.api.deleteProxy(server.id, proxy.id));
      }
    });
    opTd.appendChild(rulesBtn);
    opTd.appendChild(editBtn);
    opTd.appendChild(delBtn);

    tbody.appendChild(tr);
  }
}

function buildSwitch(checked, sizeClass, onChange, disabled) {
  const label = document.createElement('label');
  label.className = 'switch ' + (sizeClass || '');
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = checked;
  if (disabled) input.disabled = true;
  const slider = document.createElement('span');
  slider.className = 'slider';
  input.addEventListener('change', () => onChange(input.checked));
  label.appendChild(input);
  label.appendChild(slider);
  return label;
}

/* ---------- 服务器弹窗 ---------- */
function openServerModal(server) {
  editingServerId = server ? server.id : null;
  el('serverModalTitle').textContent = server ? '编辑服务器' : '添加服务器';
  el('serverInputName').value = server ? server.name : '';
  el('serverInputHost').value = server ? server.host : '';
  el('serverModal').classList.remove('hidden');
}

el('addServerBtn').addEventListener('click', () => openServerModal(null));
el('editServerBtn').addEventListener('click', () => {
  const server = state.servers.find((s) => s.id === selectedServerId);
  if (server) openServerModal(server);
});
el('serverSaveBtn').addEventListener('click', async () => {
  const name = el('serverInputName').value.trim();
  const host = el('serverInputHost').value.trim();
  if (!host) return showToast('请填写服务器地址', true);
  if (editingServerId) {
    handleResult(await window.api.updateServer(editingServerId, { name: name || host, host }));
  } else {
    const result = await window.api.addServer({ name: name || host, host });
    handleResult(result);
    if (result && result.ok && result.state) {
      const created = result.state.servers[result.state.servers.length - 1];
      if (created) selectedServerId = created.id;
      render();
    }
  }
  closeModal('serverModal');
});

el('deleteServerBtn').addEventListener('click', async () => {
  const server = state.servers.find((s) => s.id === selectedServerId);
  if (!server) return;
  if (confirm(`确认删除服务器「${server.name}」及其全部代理?`)) {
    handleResult(await window.api.deleteServer(server.id));
  }
});

el('masterToggle').addEventListener('change', async (e) => {
  if (!selectedServerId) return;
  handleResult(await window.api.toggleMaster(selectedServerId, e.target.checked));
});

/* ---------- 代理弹窗 ---------- */
let editingProxyId = null;
function openProxyModal(serverId, proxy) {
  selectedServerId = serverId;
  editingProxyId = proxy ? proxy.id : null;
  el('proxyModalTitle').textContent = proxy ? '编辑代理' : '添加代理';
  el('proxyInputName').value = proxy ? proxy.name : '';
  el('proxyInputPort').value = proxy ? proxy.port : '';
  el('proxyInputProtocol').value = proxy ? proxy.protocol : 'socks5';
  el('proxyInputAuthEnabled').checked = proxy ? proxy.authEnabled : false;
  el('proxyInputUser').value = proxy ? proxy.username : '';
  el('proxyInputPass').value = proxy ? proxy.password : '';
  toggleAuthFields();
  el('proxyModal').classList.remove('hidden');
}

el('addProxyBtn').addEventListener('click', () => {
  if (selectedServerId) openProxyModal(selectedServerId, null);
});
el('proxyInputAuthEnabled').addEventListener('change', toggleAuthFields);
function toggleAuthFields() {
  el('authFields').style.display = el('proxyInputAuthEnabled').checked ? 'flex' : 'none';
}

el('proxySaveBtn').addEventListener('click', async () => {
  const payload = {
    name: el('proxyInputName').value.trim(),
    port: el('proxyInputPort').value.trim(),
    protocol: el('proxyInputProtocol').value,
    authEnabled: el('proxyInputAuthEnabled').checked,
    username: el('proxyInputUser').value.trim(),
    password: el('proxyInputPass').value,
  };
  if (!payload.name || !payload.port) return showToast('请填写代理名称和端口', true);
  if (editingProxyId) {
    handleResult(await window.api.updateProxy(selectedServerId, editingProxyId, payload));
  } else {
    handleResult(await window.api.addProxy(selectedServerId, payload));
  }
  closeModal('proxyModal');
});

/* ---------- 规则弹窗 ---------- */
let rulesProxyId = null;
let rulesDraft = [];

function openRulesModal(serverId, proxy) {
  selectedServerId = serverId;
  rulesProxyId = proxy.id;
  rulesDraft = (proxy.rules || []).map((rule) => ({
    hosts: rule.hosts || '',
    ports: rule.ports || '',
    action: rule.action || 'proxy',
  }));
  el('rulesProxyName').textContent = proxy.name;
  renderRules();
  el('rulesModal').classList.remove('hidden');
}

function renderRules() {
  const tbody = el('rulesTbody');
  tbody.innerHTML = '';
  rulesDraft.forEach((rule, index) => {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td><input type="text" placeholder="127.0.0.1; 10.0.*" value="${escapeHtml(rule.hosts)}" data-field="hosts" data-index="${index}" /></td>
      <td><input type="text" placeholder="任意" value="${escapeHtml(rule.ports)}" data-field="ports" data-index="${index}" /></td>
      <td>
        <select data-field="action" data-index="${index}">
          <option value="proxy">代理转发</option>
          <option value="direct">直连</option>
          <option value="block">阻止</option>
        </select>
      </td>
      <td><button class="rule-del" data-del="${index}" title="删除">×</button></td>`;
    tr.querySelector('select').value = rule.action;
    tbody.appendChild(tr);
  });

  tbody.querySelectorAll('input, select').forEach((input) => {
    input.addEventListener('input', (e) => {
      const idx = Number(e.target.dataset.index);
      rulesDraft[idx][e.target.dataset.field] = e.target.value;
    });
  });
  tbody.querySelectorAll('[data-del]').forEach((btn) => {
    btn.addEventListener('click', () => {
      rulesDraft.splice(Number(btn.dataset.del), 1);
      renderRules();
    });
  });
}

el('addRuleBtn').addEventListener('click', () => {
  rulesDraft.push({ hosts: '', ports: '', action: 'proxy' });
  renderRules();
});

el('rulesSaveBtn').addEventListener('click', async () => {
  const fields = {
    rules: rulesDraft,
  };
  handleResult(await window.api.updateProxy(selectedServerId, rulesProxyId, fields));
  closeModal('rulesModal');
});

/* ---------- 通用 ---------- */
document.querySelectorAll('[data-close]').forEach((btn) => {
  btn.addEventListener('click', () => closeModal(btn.dataset.close));
});
function closeModal(id) {
  el(id).classList.add('hidden');
}

let toastTimer = null;
function showToast(message, isError) {
  const toast = el('toast');
  toast.textContent = message;
  toast.className = 'toast' + (isError ? ' error' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.add('hidden'), 2600);
}

/* ---------- 运行日志 ---------- */
window.api.onState((nextState) => applyState(nextState));
window.api.onLog((entry) => appendLog(entry));

function appendLog(entry) {
  const body = el('logBody');
  const atBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 40;
  const line = document.createElement('div');
  line.className = 'log-line ' + (entry.level || 'info');
  const time = new Date(entry.time || Date.now()).toLocaleTimeString('zh-CN', { hour12: false });
  line.innerHTML =
    `<span class="ts">${time}</span>` +
    `<span class="nm">[${escapeHtml(entry.name || '')}]</span>` +
    `<span class="msg">${escapeHtml(entry.message || '')}</span>`;
  body.appendChild(line);
  while (body.childElementCount > 500) body.removeChild(body.firstChild);
  if (atBottom) body.scrollTop = body.scrollHeight;
}

el('clearLogBtn').addEventListener('click', () => {
  el('logBody').innerHTML = '';
});

function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

refresh();
