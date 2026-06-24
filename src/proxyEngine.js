const net = require('net');
const { EventEmitter } = require('events');
const { connectThroughUpstream } = require('./upstream');
const { resolveRuleAction } = require('./rules');

// 规则转发引擎：透明入口交来 TCP 连接后，这里按规则选择上游/直连/阻止。
class ProxyEngine extends EventEmitter {
  constructor() {
    super();
    this.running = new Map();
  }

  log(level, name, message) {
    this.emit('log', { time: Date.now(), level, name, message });
  }

  isRunning(proxyId) {
    return this.running.has(proxyId);
  }

  register(proxyId, config) {
    const name = config.name || proxyId;
    this.running.set(proxyId, { config: Object.assign({}, config, { id: proxyId }) });
    this.log('info', name, '已启用');
  }

  unregister(proxyId) {
    this.running.delete(proxyId);
  }

  stopAll() {
    this.running.clear();
    return Promise.resolve();
  }

  selectRoute(target) {
    const entries = Array.from(this.running.values());
    if (entries.length === 0) {
      return { action: 'block', name: '透明接管', reason: '没有运行中的代理' };
    }

    for (const entry of entries) {
      const action = resolveRuleAction(entry.config.rules, target);
      if (action) return { action, config: entry.config, name: entry.config.name };
    }

    return { action: 'direct', name: '未命中直连', silent: true };
  }

  relayTransparent(client, target, route, initialData, options = {}) {
    relay(
      client,
      () => route,
      (level, name, message) => this.log(level, name, message),
      target,
      (outbound) => {
        if (initialData && initialData.length > 0) outbound.write(initialData);
      },
      options
    );
  }
}

function relay(client, selectRoute, log, target, onReady, options = {}) {
  const dest = `${target.host}:${target.port}`;
  const route = selectRoute(target);
  const action = route.action;
  const config = route.config;
  const upstream = config && config.upstream;
  const name = route.name || (config && config.name) || '透明接管';
  const shouldLog = !route.silent;

  if (action === 'block') {
    if (shouldLog) log('warn', name, route.reason ? `阻止 ${dest}（${route.reason}）` : `阻止 ${dest}（规则）`);
    client.destroy();
    return;
  }
  if (action !== 'direct' && (!config || !upstream)) {
    if (shouldLog) log('error', name, `连接 ${dest} 失败：没有可用上游`);
    client.destroy();
    return;
  }

  const via =
    action === 'direct'
      ? '直连'
      : `经 ${upstream.protocol.toUpperCase()} ${upstream.host}:${upstream.port}`;
  if (shouldLog) log('info', name, `连接 ${dest} -> ${via}`);

  const task =
    action === 'direct'
      ? Promise.resolve()
          .then(() =>
            typeof options.beforeDirectConnect === 'function'
              ? options.beforeDirectConnect(target)
              : null
          )
          .then(() => connectDirect(target))
      : connectThroughUpstream(upstream, target);
  task
    .then((outbound) => {
      if (shouldLog) log('ok', name, `已连通 ${dest}`);
      onReady(outbound);
      client.pipe(outbound);
      outbound.pipe(client);
      const cleanup = () => {
        client.destroy();
        outbound.destroy();
      };
      client.on('error', cleanup);
      outbound.on('error', cleanup);
      client.on('close', () => outbound.destroy());
      outbound.on('close', () => client.destroy());
    })
    .catch((err) => {
      if (shouldLog) log('error', name, `连接 ${dest} 失败：${err.message}`);
      client.destroy();
    });
}

function connectDirect(target) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(
      { host: target.host, port: Number(target.port) },
      () => resolve(socket)
    );
    socket.setTimeout(15000, () => {
      socket.destroy();
      reject(new Error('直连超时'));
    });
    socket.on('error', reject);
  });
}

module.exports = { ProxyEngine };
