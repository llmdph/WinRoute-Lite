const { EventEmitter } = require('events');
const { execFile, spawn } = require('child_process');
const dns = require('dns').promises;
const net = require('net');
const fs = require('fs');

const DEFAULT_TRANSPARENT_PORT = 10900;
const MAPPING_TTL_MS = 30000;
const MAPPING_WAIT_MS = 300;
const FIRST_PACKET_PEEK_MS = 180;

class TransparentEngine extends EventEmitter {
  constructor(proxyEngine) {
    super();
    this.proxyEngine = proxyEngine;
    this.server = null;
    this.child = null;
    this.port = DEFAULT_TRANSPARENT_PORT;
    this.mappings = new Map();
    this.connections = new Set();
    this.configKey = '';
    this.mappingTimer = null;
    this.stdoutBuffer = '';
    this.pendingReady = null;
    this.lastHelperError = null;
  }

  log(level, name, message) {
    this.emit('log', { time: Date.now(), level, name, message });
  }

  async start(options) {
    const config = await buildRuntimeConfig(options);
    await ensureAdmin();
    const nextKey = JSON.stringify({
      filter: config.filter,
      port: config.transparentPort,
      scriptPath: config.scriptPath,
      helperPath: config.helperPath,
      windivertDir: config.windivertDir,
    });

    await this.ensureServer(config.transparentPort);
    if (this.child && this.configKey === nextKey) return;

    await this.stopHelper();
    this.configKey = nextKey;
    await this.startHelper(config);
  }

  async stop() {
    await this.stopHelper();
    await this.closeServer();
    this.mappings.clear();
    clearInterval(this.mappingTimer);
    this.mappingTimer = null;
    this.configKey = '';
    this.lastHelperError = null;
  }

  ensureServer(port) {
    if (this.server && this.port === port) return Promise.resolve();
    return this.closeServer().then(
      () =>
        new Promise((resolve, reject) => {
          const server = net.createServer((client) => this.handleConnection(client));
          const fail = (err) => {
            this.server = null;
            reject(err);
          };
          server.once('error', fail);
          server.listen(port, '0.0.0.0', () => {
            server.removeListener('error', fail);
            server.on('error', (err) => this.log('error', '透明入口', err.message));
            this.server = server;
            this.port = server.address().port;
            this.log('info', '透明入口', '已启动');
            if (!this.mappingTimer) {
              this.mappingTimer = setInterval(() => this.sweepMappings(), 5000);
            }
            resolve();
          });
        })
    );
  }

  closeServer() {
    if (!this.server) {
      this.destroyConnections();
      return Promise.resolve();
    }
    const server = this.server;
    this.server = null;
    this.destroyConnections();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        this.log('info', '透明入口', '已停止');
        resolve();
      };
      server.close(finish);
      setTimeout(finish, 300);
    });
  }

  startHelper(config) {
    const payload = Buffer.from(JSON.stringify(config), 'utf8').toString('base64');
    const helperExe = config.helperPath && fsExists(config.helperPath);
    const child = helperExe
      ? spawn(
          config.helperPath,
          [
            '--filter-base64',
            Buffer.from(config.filter, 'utf8').toString('base64'),
            '--transparent-port',
            String(config.transparentPort),
          ],
          {
            cwd: config.windivertDir,
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
          }
        )
      : spawn(
          'powershell.exe',
          ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', config.scriptPath, '-ConfigBase64', payload],
          {
            cwd: config.windivertDir,
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
          }
        );
    this.child = child;
    this.stdoutBuffer = '';
    this.lastHelperError = null;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        settle(new Error('WinDivert helper 启动超时'));
      }, 5000);
      const settle = (err) => {
        if (this.pendingReady !== ready) return;
        clearTimeout(timer);
        this.pendingReady = null;
        if (err) reject(err);
        else resolve();
      };
      const ready = { child, settle };
      this.pendingReady = ready;

      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => this.handleHelperOutput(chunk));
      child.stderr.on('data', (chunk) => {
        const text = String(chunk || '').trim();
        if (text) this.log('error', 'WinDivert', text);
      });
      child.on('error', (err) => {
        this.log('error', 'WinDivert', err.message);
        settle(err);
      });
      child.on('exit', (code) => {
        if (this.child === child) this.child = null;
        const err = code && code !== 0
          ? new Error(this.lastHelperError || `helper 已退出：${code}`)
          : null;
        if (err) this.log('error', 'WinDivert', err.message);
        settle(err || new Error('helper 已退出'));
      });
    });
  }

  stopHelper() {
    if (!this.child) return Promise.resolve();
    const child = this.child;
    this.child = null;
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      child.once('exit', finish);
      child.kill();
      setTimeout(() => {
        if (!child.killed) child.kill('SIGKILL');
        finish();
      }, 800);
    });
  }

  handleHelperOutput(chunk) {
    this.stdoutBuffer += String(chunk || '');
    const lines = this.stdoutBuffer.split(/\r?\n/);
    this.stdoutBuffer = lines.pop() || '';
    for (const line of lines) {
      const text = line.trim();
      if (!text) continue;
      let data = null;
      try {
        data = JSON.parse(text);
      } catch (err) {
        this.log('info', 'WinDivert', text);
        continue;
      }
      if (data.type === 'ready') {
        this.log('ok', 'WinDivert', '透明接管已启动');
        if (this.pendingReady) this.pendingReady.settle();
      } else if (data.type === 'mapping') {
        this.addMapping(data);
      } else if (data.type === 'log') {
        this.log(data.level || 'info', data.name || 'WinDivert', data.message || '');
      } else if (data.type === 'error') {
        this.lastHelperError = formatHelperError(data);
        this.log('error', data.name || 'WinDivert', this.lastHelperError);
        if (this.pendingReady) this.pendingReady.settle(new Error(this.lastHelperError));
      }
    }
  }

  addMapping(data) {
    const clientHost = normalizeAddress(data.clientHost);
    const clientPort = Number(data.clientPort);
    const targetHost = normalizeAddress(data.targetHost);
    const targetPort = Number(data.targetPort);
    if (!clientHost || !clientPort || !targetHost || !targetPort) return;
    const entry = {
      clientHost,
      clientPort,
      targetHost,
      targetPort,
      expiresAt: Date.now() + MAPPING_TTL_MS,
    };
    this.mappings.set(mappingKey(clientHost, clientPort), entry);
    this.mappings.set(mappingKey(targetHost, clientPort), entry);
  }

  sweepMappings() {
    const now = Date.now();
    for (const [key, entry] of this.mappings) {
      if (entry.expiresAt <= now) this.mappings.delete(key);
    }
  }

  handleConnection(client) {
    this.connections.add(client);
    client.once('close', () => this.connections.delete(client));
    client.on('error', () => client.destroy());

    const clientHost = normalizeAddress(client.remoteAddress);
    const clientPort = Number(client.remotePort);
    this.waitForMapping(clientHost, clientPort, MAPPING_WAIT_MS).then((mapping) => {
      if (client.destroyed) return;
      if (!mapping) {
        this.log('warn', '透明入口', `找不到原始目标：${clientHost}:${clientPort}`);
        client.destroy();
        return;
      }

      const connectTarget = {
        host: mapping.targetHost,
        port: mapping.targetPort,
      };
      const addressRoute = this.proxyEngine.selectRoute(connectTarget);
      if (addressRoute.action !== 'direct') {
        this.proxyEngine.relayTransparent(client, connectTarget, addressRoute, null, {
          beforeDirectConnect: (target) => this.allowDirect(target),
        });
        return;
      }

      peekFirstChunk(client, FIRST_PACKET_PEEK_MS).then((firstChunk) => {
        if (client.destroyed) return;
        const sniffedHost = parseHttpHost(firstChunk) || parseTlsSni(firstChunk);
        const matchTarget = {
          host: sniffedHost || mapping.targetHost,
          port: mapping.targetPort,
        };
        const route = this.proxyEngine.selectRoute(matchTarget);
        this.proxyEngine.relayTransparent(client, connectTarget, route, firstChunk, {
          beforeDirectConnect: (target) => this.allowDirect(target),
        });
      });
    });
  }

  destroyConnections() {
    for (const socket of Array.from(this.connections)) {
      socket.destroy();
    }
    this.connections.clear();
  }

  findMapping(host, port) {
    return this.mappings.get(mappingKey(host, port)) || null;
  }

  waitForMapping(host, port, timeoutMs) {
    const existing = this.findMapping(host, port);
    if (existing) return Promise.resolve(existing);
    const start = Date.now();
    return new Promise((resolve) => {
      const tick = () => {
        const mapping = this.findMapping(host, port);
        if (mapping || Date.now() - start >= timeoutMs) {
          resolve(mapping);
          return;
        }
        setTimeout(tick, 20);
      };
      setTimeout(tick, 20);
    });
  }

  allowDirect(target) {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) return Promise.resolve();
    if (net.isIP(target.host) !== 4) return Promise.resolve();
    const port = normalizePort(target.port);
    if (!port) return Promise.resolve();
    return new Promise((resolve) => {
      this.child.stdin.write(`bypass ${target.host} ${port}\n`, () => {
        setTimeout(resolve, 15);
      });
    });
  }
}

async function buildRuntimeConfig(options) {
  const state = options.state || {};
  const transparentPort = normalizePort(options.transparentPort) || DEFAULT_TRANSPARENT_PORT;
  const interceptFilter = buildInterceptFilter(state);
  const exclusions = await buildUpstreamExclusions(state);
  const filterParts = [
    'ip',
    'tcp',
    '!impostor',
    `((${[
      'outbound',
      '!loopback',
      interceptFilter,
      `tcp.DstPort != ${transparentPort}`,
      `ip.DstAddr != 127.0.0.1`,
      ...exclusions,
    ].join(' and ')}) or (tcp.SrcPort == ${transparentPort} or tcp.DstPort == ${transparentPort}))`,
  ];
  return {
    scriptPath: options.scriptPath,
    helperPath: options.helperPath,
    windivertDir: options.windivertDir,
    transparentPort,
    transparentAddress: '0.0.0.0',
    filter: filterParts.join(' and '),
  };
}

function fsExists(filePath) {
  try {
    fs.accessSync(filePath);
    return true;
  } catch (err) {
    return false;
  }
}

function buildInterceptFilter(state) {
  const rules = [];
  for (const server of state.servers || []) {
    for (const proxy of server.proxies || []) {
      if (!proxy.running || proxy.status === 'disabled') continue;
      for (const rule of proxy.rules || []) {
        const action = rule.action || 'proxy';
        if (action === 'direct') continue;
        rules.push(rule);
      }
    }
  }
  if (rules.length === 0) return 'false';
  const filters = rules.map((rule) => {
    const hostFilter = buildHostFilter(rule.hosts);
    const portFilter = buildPortFilter(rule.ports);
    if (hostFilter === 'false' || portFilter === 'false') return null;
    if (hostFilter === 'true' && portFilter === 'true') return 'true';
    return `(${hostFilter} and ${portFilter})`;
  }).filter(Boolean);
  if (filters.length === 0) return 'false';
  if (filters.some((item) => item === 'true')) return 'true';
  return '(' + Array.from(new Set(filters)).join(' or ') + ')';
}

function buildHostFilter(spec) {
  if (!spec || String(spec).trim() === '' || String(spec).trim() === '*') return 'true';
  const parts = String(spec)
    .split(/[;,\n]/)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => buildIPv4Filter(part))
    .filter(Boolean);
  return parts.length ? '(' + parts.join(' or ') + ')' : 'false';
}

function buildIPv4Filter(pattern) {
  const raw = String(pattern || '').trim();
  if (!/^[\d.*]+$/.test(raw)) return null;
  const parts = raw.split('.');
  if (parts.length > 4) return null;
  while (parts.length < 4) parts.push('*');
  const low = [];
  const high = [];
  for (const part of parts) {
    if (part === '*') {
      low.push(0);
      high.push(255);
      continue;
    }
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
    low.push(value);
    high.push(value);
  }
  const lowIp = low.join('.');
  const highIp = high.join('.');
  if (lowIp === highIp) return `ip.DstAddr == ${lowIp}`;
  return `(ip.DstAddr >= ${lowIp} and ip.DstAddr <= ${highIp})`;
}

function buildPortFilter(spec) {
  if (!spec || String(spec).trim() === '' || String(spec).trim() === '*') return 'true';
  const parts = String(spec)
    .split(/[;,\n]/)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      if (part.includes('-')) {
        const [low, high] = part.split('-').map((value) => normalizePort(value));
        if (!low || !high) return null;
        return `(tcp.DstPort >= ${Math.min(low, high)} and tcp.DstPort <= ${Math.max(low, high)})`;
      }
      const port = normalizePort(part);
      return port ? `tcp.DstPort == ${port}` : null;
    })
    .filter(Boolean);
  return parts.length ? '(' + parts.join(' or ') + ')' : 'false';
}

async function buildUpstreamExclusions(state) {
  const result = [];
  const seen = new Set();
  for (const server of state.servers || []) {
    for (const proxy of server.proxies || []) {
      const port = normalizePort(proxy.port);
      if (!port || !server.host) continue;
      const ips = await resolveIPv4(server.host).catch(() => []);
      for (const ip of ips) {
        const key = `${ip}:${port}`;
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(`(ip.DstAddr != ${ip} or tcp.DstPort != ${port})`);
      }
    }
  }
  return result;
}

async function resolveIPv4(host) {
  const value = String(host || '').trim();
  if (net.isIP(value) === 4) return [value];
  const rows = await dns.lookup(value, { all: true, family: 4 });
  return rows.map((row) => row.address);
}

function peekFirstChunk(socket, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (chunk) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.removeListener('data', onData);
      resolve(chunk || Buffer.alloc(0));
    };
    const onData = (chunk) => {
      socket.pause();
      finish(chunk);
    };
    const timer = setTimeout(() => finish(Buffer.alloc(0)), timeoutMs);
    socket.once('data', onData);
  });
}

function parseHttpHost(buffer) {
  if (!buffer || buffer.length < 8) return null;
  const head = buffer.slice(0, Math.min(buffer.length, 4096)).toString('latin1');
  if (!/^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS|CONNECT) /i.test(head)) return null;
  const match = /\r\nhost:\s*([^\r\n]+)/i.exec(head);
  if (!match) return null;
  return stripHostPort(match[1].trim());
}

function parseTlsSni(buffer) {
  if (!buffer || buffer.length < 9 || buffer[0] !== 0x16) return null;
  try {
    let offset = 5;
    if (buffer[offset] !== 0x01) return null;
    offset += 4;
    offset += 2 + 32;
    if (offset >= buffer.length) return null;
    const sessionLength = buffer[offset];
    offset += 1 + sessionLength;
    if (offset + 2 > buffer.length) return null;
    const cipherLength = buffer.readUInt16BE(offset);
    offset += 2 + cipherLength;
    if (offset >= buffer.length) return null;
    const compressionLength = buffer[offset];
    offset += 1 + compressionLength;
    if (offset + 2 > buffer.length) return null;
    const extensionsEnd = offset + 2 + buffer.readUInt16BE(offset);
    offset += 2;
    while (offset + 4 <= buffer.length && offset + 4 <= extensionsEnd) {
      const type = buffer.readUInt16BE(offset);
      const length = buffer.readUInt16BE(offset + 2);
      offset += 4;
      if (type === 0x0000) {
        let sniOffset = offset + 2;
        while (sniOffset + 3 <= offset + length) {
          const nameType = buffer[sniOffset];
          const nameLength = buffer.readUInt16BE(sniOffset + 1);
          sniOffset += 3;
          if (nameType === 0 && sniOffset + nameLength <= buffer.length) {
            return buffer.slice(sniOffset, sniOffset + nameLength).toString('utf8');
          }
          sniOffset += nameLength;
        }
      }
      offset += length;
    }
  } catch (err) {
    return null;
  }
  return null;
}

function stripHostPort(host) {
  const value = String(host || '').trim();
  if (value.startsWith('[')) return value.slice(1, value.indexOf(']'));
  return value.split(':')[0];
}

function normalizeAddress(value) {
  const text = String(value || '').trim();
  if (text.startsWith('::ffff:')) return text.slice(7);
  return text;
}

function mappingKey(host, port) {
  return `${host}:${port}`;
}

function normalizePort(port) {
  const value = Number(port);
  if (!Number.isInteger(value) || value <= 0 || value > 65535) return null;
  return value;
}

function ensureAdmin() {
  if (process.platform !== 'win32') {
    return Promise.reject(new Error('WinDivert 透明接管仅支持 Windows'));
  }
  const script =
    '$id=[Security.Principal.WindowsIdentity]::GetCurrent();' +
    '$p=New-Object Security.Principal.WindowsPrincipal($id);' +
    'if($p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)){exit 0}else{exit 1}';
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true },
      (error) => {
        if (error) {
          reject(new Error('WinDivert 透明接管需要管理员权限，请以管理员身份运行 WinRoute Lite'));
          return;
        }
        resolve();
      }
    );
  });
}

function formatHelperError(data) {
  const code = Number(data && data.code);
  const message = String(data && data.message ? data.message : '');
  if (code === 2 || message === 'WINDIVERT_FILES_MISSING' || message === 'WINDIVERT_DLL_NOT_FOUND') {
    return '找不到 WinDivert.dll / WinDivert64.sys，请确认 assets/windivert/x64 文件完整';
  }
  if (code === 5 || message === 'WINDIVERT_NEEDS_ADMIN') {
    return 'WinDivert 透明接管需要管理员权限，请以管理员身份运行 WinRoute Lite';
  }
  if (code === 87 || message === 'WINDIVERT_FILTER_INVALID') {
    return 'WinDivert 过滤规则无效，请检查规则里的主机和端口';
  }
  if (code === 577 || message === 'WINDIVERT_DRIVER_SIGNATURE_BLOCKED') {
    return 'Windows 阻止加载 WinDivert 驱动签名，请检查系统驱动签名或安全启动策略';
  }
  if (code === 654 || message === 'WINDIVERT_DRIVER_VERSION_CONFLICT') {
    return '系统中已加载不兼容的 WinDivert 驱动，请停止并删除旧 WinDivert 服务后重试';
  }
  if (code === 1275 || message === 'WINDIVERT_DRIVER_BLOCKED') {
    return 'WinDivert 驱动被系统或安全软件阻止加载';
  }
  if (code === 1753 || message === 'WINDIVERT_BFE_DISABLED') {
    return 'Base Filtering Engine 服务未运行，请启用 Windows BFE 服务';
  }
  if (message === 'WINDIVERT_DLL_ARCH_MISMATCH') {
    return 'WinDivert.dll 架构不匹配，请使用 x64 版本';
  }
  return message || 'WinDivert helper 启动失败';
}

module.exports = { TransparentEngine, DEFAULT_TRANSPARENT_PORT };
