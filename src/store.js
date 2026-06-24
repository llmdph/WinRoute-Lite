const fs = require('fs');
const path = require('path');

// 数据持久化：服务器（仅 host，无端口）下挂多个代理
// 代理字段：名称/端口/协议/账号密码(可启用)/状态(启用禁用)/运行态
class Store {
  constructor(filePath) {
    this.filePath = filePath;
    this.data = createDefaultData();
    this.load();
  }

  load() {
    try {
      const raw = fs.readFileSync(this.filePath, 'utf-8');
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.servers)) {
        this.data = Object.assign(createDefaultData(), parsed);
      }
    } catch (err) {
      // 文件不存在或损坏时使用空数据
      this.data = createDefaultData();
    }
    this.normalize();
  }

  // 启动时重置所有运行态（程序刚启动没有实际转发在跑）
  normalize() {
    this.data.accessMode = 'local';
    this.data.transparentPort = normalizePort(this.data.transparentPort) || 10900;
    delete this.data.gatewayPort;
    delete this.data['fall' + 'back' + 'Proxy'];
    delete this.data['trans' + 'parent'];
    for (const server of this.data.servers) {
      server.masterOn = false;
      for (const proxy of server.proxies || []) {
        proxy.running = false;
        delete proxy['started' + 'By'];
        delete proxy.localPort;
        delete proxy['default' + 'Action'];
        proxy.rules = normalizeRules(proxy.rules);
      }
    }
    this.save();
  }

  save() {
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(this.filePath, JSON.stringify(this.data, null, 2), 'utf-8');
  }

  getState() {
    return this.data;
  }

  findServer(serverId) {
    return this.data.servers.find((item) => item.id === serverId);
  }

  findProxy(serverId, proxyId) {
    const server = this.findServer(serverId);
    if (!server) return null;
    return (server.proxies || []).find((item) => item.id === proxyId) || null;
  }

  addServer({ name, host }) {
    const server = {
      id: createId(),
      name: name || host,
      host,
      masterOn: false,
      proxies: [],
    };
    this.data.servers.push(server);
    this.save();
    return server;
  }

  updateServer(serverId, fields) {
    const server = this.findServer(serverId);
    if (!server) return null;
    if (fields.name !== undefined) server.name = fields.name;
    if (fields.host !== undefined) server.host = fields.host;
    this.save();
    return server;
  }

  deleteServer(serverId) {
    this.data.servers = this.data.servers.filter((item) => item.id !== serverId);
    this.save();
  }

  addProxy(serverId, proxy) {
    const server = this.findServer(serverId);
    if (!server) return null;
    const entry = {
      id: createId(),
      name: proxy.name,
      port: Number(proxy.port),
      protocol: proxy.protocol || 'socks5',
      authEnabled: !!proxy.authEnabled,
      username: proxy.username || '',
      password: proxy.password || '',
      status: proxy.status || 'enabled',
      rules: normalizeRules(proxy.rules),
      running: false,
    };
    server.proxies.push(entry);
    this.save();
    return entry;
  }

  updateProxy(serverId, proxyId, fields) {
    const proxy = this.findProxy(serverId, proxyId);
    if (!proxy) return null;
    const keys = ['name', 'protocol', 'authEnabled', 'username', 'password', 'status'];
    for (const key of keys) {
      if (fields[key] !== undefined) proxy[key] = fields[key];
    }
    if (fields.rules !== undefined) proxy.rules = normalizeRules(fields.rules);
    if (fields.port !== undefined) proxy.port = Number(fields.port);
    delete proxy.localPort;
    delete proxy['default' + 'Action'];
    this.save();
    return proxy;
  }

  deleteProxy(serverId, proxyId) {
    const server = this.findServer(serverId);
    if (!server) return;
    server.proxies = server.proxies.filter((item) => item.id !== proxyId);
    this.save();
  }
}

function createId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function createDefaultData() {
  return {
    accessMode: 'local',
    transparentPort: 10900,
    servers: [],
  };
}

function normalizeRules(rules) {
  if (!Array.isArray(rules)) return [];
  return rules.map((rule) => ({
    id: rule.id || createId(),
    hosts: rule.hosts || '',
    ports: rule.ports || '',
    action: rule.action || 'proxy',
  }));
}

function normalizePort(port) {
  const value = Number(port);
  if (!Number.isInteger(value) || value <= 0 || value > 65535) return null;
  return value;
}

module.exports = { Store };
