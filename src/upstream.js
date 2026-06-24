const net = require('net');
const { SocksClient } = require('socks');

// 通过上游代理建立到目标地址的 TCP 连接，返回已连通的 socket
// 支持上游协议：socks5 / socks4 / http(CONNECT)
function connectThroughUpstream(upstream, destination) {
  const protocol = (upstream.protocol || 'socks5').toLowerCase();
  if (protocol === 'socks5' || protocol === 'socks4') {
    return connectViaSocks(upstream, destination, protocol === 'socks4' ? 4 : 5);
  }
  if (protocol === 'http' || protocol === 'https') {
    return connectViaHttp(upstream, destination);
  }
  return Promise.reject(new Error('不支持的上游协议: ' + protocol));
}

function connectViaSocks(upstream, destination, type) {
  const options = {
    proxy: {
      host: upstream.host,
      port: Number(upstream.port),
      type,
    },
    command: 'connect',
    destination: {
      host: destination.host,
      port: Number(destination.port),
    },
    timeout: 15000,
  };
  if (upstream.authEnabled && upstream.username) {
    options.proxy.userId = upstream.username;
    options.proxy.password = upstream.password || '';
  }
  return SocksClient.createConnection(options).then((info) => info.socket);
}

function connectViaHttp(upstream, destination) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(
      { host: upstream.host, port: Number(upstream.port) },
      () => {
        const target = `${destination.host}:${destination.port}`;
        let request = `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n`;
        if (upstream.authEnabled && upstream.username) {
          const token = Buffer.from(
            `${upstream.username}:${upstream.password || ''}`
          ).toString('base64');
          request += `Proxy-Authorization: Basic ${token}\r\n`;
        }
        request += 'Connection: keep-alive\r\n\r\n';
        socket.write(request);
      }
    );

    let buffer = Buffer.alloc(0);
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;
      socket.removeListener('data', onData);
      const statusLine = buffer.slice(0, buffer.indexOf('\r\n')).toString();
      const matched = /^HTTP\/\d\.\d\s+(\d{3})/.exec(statusLine);
      if (matched && matched[1] === '200') {
        const rest = buffer.slice(headerEnd + 4);
        if (rest.length > 0) socket.unshift(rest);
        resolve(socket);
      } else {
        socket.destroy();
        reject(new Error('上游 HTTP 代理拒绝: ' + statusLine));
      }
    };

    socket.on('data', onData);
    socket.on('error', reject);
    socket.setTimeout(15000, () => {
      socket.destroy();
      reject(new Error('上游 HTTP 代理连接超时'));
    });
  });
}

module.exports = { connectThroughUpstream };
