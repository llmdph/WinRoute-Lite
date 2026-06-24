// 代理规则匹配：按目标主机、目标端口决定动作
// 动作：proxy=经上游转发 / direct=直连 / block=阻止
// 规则按顺序匹配，命中第一条即生效；都不命中时交给网关原路通过。

function resolveRuleAction(rules, target) {
  const list = Array.isArray(rules) ? rules : [];
  for (const rule of list) {
    if (matchHosts(rule.hosts, target.host) && matchPorts(rule.ports, target.port)) {
      return rule.action || 'proxy';
    }
  }
  return null;
}

// 主机匹配：支持通配符 *，多个用 ; , 或换行分隔；空/*/any 表示全部
function matchHosts(spec, host) {
  if (isAny(spec)) return true;
  const tokens = splitTokens(spec);
  const target = String(host || '').toLowerCase();
  return tokens.some((token) => wildcardMatch(token.toLowerCase(), target));
}

// 端口匹配：支持列表与区间，如 80,443,8000-9000；空/*/any 表示全部
function matchPorts(spec, port) {
  if (isAny(spec)) return true;
  const num = Number(port);
  const tokens = splitTokens(spec);
  return tokens.some((token) => {
    if (token.includes('-')) {
      const [low, high] = token.split('-').map((value) => Number(value.trim()));
      return num >= low && num <= high;
    }
    return num === Number(token);
  });
}

function isAny(spec) {
  if (!spec) return true;
  const value = String(spec).trim().toLowerCase();
  return value === '' || value === '*' || value === 'any';
}

function splitTokens(spec) {
  return String(spec)
    .split(/[;,\n]/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
}

function wildcardMatch(pattern, value) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp('^' + escaped + '$').test(value);
}

module.exports = { resolveRuleAction };
