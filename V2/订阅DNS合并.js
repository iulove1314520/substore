/**
 * Sub-Store 文件前置脚本：从原始订阅恢复各家节点的专属 DNS 与节点相关 hosts 映射。
 * 文件来源继续选择单条订阅或组合订阅，本脚本放在「自用覆写v3」之前。
 * - 节点域名通过原订阅 hosts 映射到另一域名时，直接改写对应节点的 server 为最终目标域名，并把专属 DNS 绑定到目标域名。
 * - 节点域名或专属 DNS 域名通过原订阅 hosts 映射到 IP 时，将对应条目合并到输出 hosts。
 * - 只补充精确节点域名的 proxy-server-nameserver-policy，不重新执行节点脚本。
 * 依赖 Sub-Store 的 $file、$substore.read 和 produceArtifact({ includeRaw: true })。
 */
const DNS_MERGE_SETTINGS = {
  // 通常留空，自动读取文件所选来源；手动指定时填写单条订阅的内部名称。
  subscriptions: [],
};

// 与自用覆写v3保持一致：公共 DNS 不作为机场专属 DNS 继承。
const DNS_MERGE_PUBLIC_MARKERS = [
  "223.5.5.5", "223.6.6.6", "119.29.29.29", "1.12.12.12", "120.53.53.53",
  "114.114.114.114", "180.76.76.76", "1.2.4.8", "116.116.116.116", "101.226.4.6",
  "123.125.81.6", "180.184.1.1", "180.184.2.2",
  "2400:3200::1", "2400:3200:baba::1", "2402:4e00::", "2400:da00::6666",
  "1.1.1.1", "1.0.0.1", "8.8.8.8", "8.8.4.4", "9.9.9.9", "149.112.112.112",
  "208.67.222.222", "208.67.220.220", "94.140.14.14", "94.140.15.15",
  "76.76.2.0", "76.76.10.0", "185.228.168.9", "185.228.169.9", "77.88.8.8", "77.88.8.1",
  "156.154.70.1", "156.154.71.1", "2606:4700:4700::1111", "2606:4700:4700::1001",
  "2001:4860:4860::8888", "2001:4860:4860::8844", "2620:fe::fe", "2620:fe::9",
  "2620:119:35::35", "2620:119:53::53", "2a10:50c0::bad1:ff", "2a10:50c0::ad1:ff",
  "2a10:50c0::bad2:ff", "2a10:50c0::ad2:ff", "2a0d:2a00:1::2", "2a0d:2a00:2::2",
  "2a02:6b8::feed:0ff", "2a02:6b8:0:1::feed:0ff", "2610:a1:1018::1", "2610:a1:1019::1",
  "alidns", "doh.pub", "dot.pub", "dns.pub", "dnspod", "dns.baidu", "dns.google",
  "dns.cloudflare", "dns.apple", "cloudflare-dns", "quad9", "opendns", "nextdns",
  "adguard", "one.one.one.one",
];
const DNS_MERGE_PUBLIC_REGEX = new RegExp(DNS_MERGE_PUBLIC_MARKERS.map((marker) => {
  const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (/^\d+(?:\.\d+){3}$/.test(marker)) return "(?:^|[^\\d.])" + escaped + "(?=$|[^\\d.])";
  if (marker.includes(":")) return "(?:^|[^0-9a-f:])" + escaped + "(?=$|[^0-9a-f:])";
  return escaped;
}).join("|"), "i");

const DNS_MERGE_SNI_TYPES = new Set(["trojan", "hysteria", "hysteria2", "tuic", "anytls", "mieru"]);
const DNS_MERGE_SERVERNAME_TLS_TYPES = new Set(["vmess", "vless"]);
const DNS_MERGE_OPT_TLS_SNI_TYPES = new Set(["http", "socks5"]);
const DNS_MERGE_MAX_HOST_HOPS = 8;

async function main(config) {
  if (!dnsMergeIsObject(config) || !Array.isArray(config.proxies)) {
    throw new Error("DNS合并：请在已有节点的 mihomo 配置文件中使用。");
  }
  const file = typeof $file === "object" && $file ? $file : {};
  const source = dnsMergeSources(file);
  const finalDomains = dnsMergeDomains(config.proxies);
  const tracedDomains = new Set();
  const assignments = new Map();
  const hostRewrites = new Map();
  const hostDecisions = new Map();
  const hostIps = new Map();

  for (const name of source.names) {
    let artifact;
    try {
      artifact = await produceArtifact({
        type: "subscription", name: name, platform: "mihomo", produceType: "raw",
        includeRaw: true, noFlow: true, ignoreFailedRemoteSub: "disabled",
        proxy: file.proxy || source.proxy,
      });
    } catch (error) {
      // 底层异常可能包含带令牌的 URL，向外只报告订阅名称。
      throw new Error("DNS合并：读取单条订阅「" + name + "」的原始内容失败，请检查来源和后端日志。");
    }
    if (!dnsMergeIsObject(artifact) || !Array.isArray(artifact.raw)) {
      throw new Error("DNS合并：当前 Sub-Store 未返回原始内容（includeRaw），请更新后端后重试。");
    }
    if (artifact.raw.length === 0 || artifact.raw.some((raw) => typeof raw !== "string" || !raw.trim())) {
      throw new Error("DNS合并：单条订阅「" + name + "」返回了空原始内容，未继续生成配置。");
    }
    for (let index = 0; index < artifact.raw.length; index += 1) {
      const raw = artifact.raw[index].replace(/^\uFEFF/, "");
      // URI/base64 节点订阅没有 YAML DNS；不把它们当成损坏的 Clash 配置。
      if (!/(?:^|\n)(?:dns|hosts|proxies|proxy-providers)\s*:/.test(raw) && !raw.trim().startsWith("{")) continue;
      let original;
      try {
        original = ProxyUtils.yaml.safeLoad(raw);
      } catch (error) {
        throw new Error("DNS合并：单条订阅「" + name + "」第 " + (index + 1) + " 份原始配置的 YAML 无法解析。");
      }
      if (!dnsMergeIsObject(original)) continue;
      const domains = dnsMergeDomains(original.proxies);
      const dns = dnsMergeIsObject(original.dns) ? original.dns : {};
      const hosts = dns["use-hosts"] === false || !dnsMergeIsObject(original.hosts) ? {} : original.hosts;
      for (const domain of domains) {
        const resolvedHost = dnsMergeResolveHost(hosts, domain, name);
        const targetDomain = resolvedHost.targetDomain;
        const inFinalOriginal = finalDomains.has(domain);
        const inFinalTarget = targetDomain !== domain && finalDomains.has(targetDomain);
        if (!inFinalOriginal && !inFinalTarget) continue;

        let effectiveDomain = domain;
        if (inFinalOriginal) {
          tracedDomains.add(domain);
          const decisionKey = resolvedHost.ips
            ? "ips:" + dnsMergeKey(resolvedHost.ips)
            : targetDomain !== domain
              ? "domain:" + targetDomain
              : "none";
          const prevDecision = hostDecisions.get(domain);
          if (prevDecision && prevDecision.key !== decisionKey) {
            throw new Error("DNS合并：节点域名 " + domain + " 在「" + prevDecision.name + "」与「" + name + "」中对应不同 hosts 映射，无法按域名区分。");
          }
          hostDecisions.set(domain, { name: name, key: decisionKey });
          if (resolvedHost.ips) {
            dnsMergeRecordHostIp(hostIps, domain, resolvedHost.ips, name, "节点域名");
          } else if (targetDomain !== domain) {
            hostRewrites.set(domain, { name: name, target: targetDomain });
            effectiveDomain = targetDomain;
          }
        } else {
          // 前置节点脚本已自行按 hosts 将 server 改为目标域名时，仍可自动溯源专属 DNS。
          tracedDomains.add(targetDomain);
          effectiveDomain = targetDomain;
        }

        const resolvers = dnsMergeResolversForChain(dns, resolvedHost.chain);
        if (resolvers.length === 0) continue;
        const previous = assignments.get(effectiveDomain);
        if (previous && dnsMergeKey(previous.resolvers) !== dnsMergeKey(resolvers)) {
          throw new Error("DNS合并：节点域名 " + effectiveDomain + " 在「" + previous.name + "」与「" + name + "」中对应不同 DNS，无法按域名区分。");
        }
        assignments.set(effectiveDomain, { name: name, resolvers: resolvers });

        // 专属 DNS 服务器本身为域名且原订阅 hosts 为其配置了静态 IP 时，一并保留给内核引导解析。
        for (const resolver of resolvers) {
          const resolverHost = dnsMergeResolverHost(resolver);
          if (!resolverHost) continue;
          const resolvedDnsHost = dnsMergeResolveHost(hosts, resolverHost, name);
          if (!resolvedDnsHost.ips) continue;
          dnsMergeRecordHostIp(hostIps, resolverHost, resolvedDnsHost.ips, name, "DNS 域名");
        }
      }
    }
  }

  const currentDns = dnsMergeIsObject(config.dns) ? config.dns : {};
  // v3 会把输入中的全局专属 DNS 补给所有未匹配节点；多机场时拒绝这种不明确的输入。
  if (source.names.length > 1 && dnsMergePrivateResolvers(currentDns).length > 0) {
    throw new Error("DNS合并：输入已有全局专属 DNS，请移除前置操作写入的全局专属 DNS，仅保留按域名限定的策略。");
  }
  const policy = Object.assign({}, currentDns["proxy-server-nameserver-policy"] || {});
  for (const [domain, assignment] of assignments) {
    if (Object.prototype.hasOwnProperty.call(policy, domain) && dnsMergeKey(dnsMergeNormalize(policy[domain])) !== dnsMergeKey(assignment.resolvers)) {
      throw new Error("DNS合并：节点域名 " + domain + " 与文件已有 DNS 策略冲突，未覆盖原配置。");
    }
    policy[domain] = assignment.resolvers;
  }

  const nextHosts = dnsMergeBuildHosts(config.hosts, hostIps);
  const rewritten = dnsMergeRewriteProxies(config.proxies, hostRewrites);
  const untraced = Array.from(finalDomains).filter((domain) => !tracedDomains.has(domain)).length;
  if (untraced > 0) {
    $substore.info("DNS合并：有 " + untraced + " 个最终节点域名未在原 YAML 中找到，未推断其专属 DNS；请检查节点脚本是否改写了 server。");
  }
  $substore.info(
    "DNS合并：已检查 " + source.names.length + " 条订阅，为 " + assignments.size + " 个节点域名恢复 DNS 策略" +
    (rewritten.count > 0 ? "，按 hosts 改写 " + hostRewrites.size + " 个节点域名（" + rewritten.count + " 个节点）" : "") +
    (hostIps.size > 0 ? "，合并 " + hostIps.size + " 条 hosts IP 映射" : "") + "。"
  );
  if (assignments.size === 0 && rewritten.count === 0 && hostIps.size === 0) return config;
  const next = Object.assign({}, config);
  if (rewritten.count > 0) next.proxies = rewritten.proxies;
  if (assignments.size > 0) {
    next.dns = Object.assign({}, currentDns, { "proxy-server-nameserver-policy": policy });
  }
  if (hostIps.size > 0) next.hosts = nextHosts;
  return next;
}

function dnsMergeSources(file) {
  let names = DNS_MERGE_SETTINGS.subscriptions.slice();
  let proxy;
  if (names.length === 0 && file.sourceName) {
    if (file.sourceType === "subscription") {
      names = [file.sourceName];
    } else if (!file.sourceType || file.sourceType === "collection") {
      const collections = $substore.read("collections") || [];
      const collection = collections.find((item) => item.name === file.sourceName);
      if (!collection) throw new Error("DNS合并：找不到文件所选的组合订阅，请检查来源名称。");
      names = (collection.subscriptions || []).slice();
      proxy = collection.proxy;
      const tags = collection.subscriptionTags || [];
      if (tags.length > 0) {
        for (const sub of $substore.read("subs") || []) {
          if (Array.isArray(sub.tag) && sub.tag.some((tag) => tags.includes(tag))) names.push(sub.name);
        }
      }
    }
  }
  names = Array.from(new Set(names.filter((name) => typeof name === "string" && name.length > 0)));
  if (names.length === 0) {
    throw new Error("DNS合并：文件来源请选择单条订阅或组合订阅；也可在 subscriptions 数组中填写单条订阅内部名称。");
  }
  return { names: names, proxy: proxy };
}

function dnsMergeDomains(proxies) {
  const domains = new Set();
  for (const proxy of Array.isArray(proxies) ? proxies : []) {
    if (!proxy || typeof proxy.server !== "string") continue;
    const domain = dnsMergeNormalizeDomain(proxy.server);
    if (domain && !dnsMergeIsIp(domain)) domains.add(domain);
  }
  return domains;
}

function dnsMergeResolversForChain(dns, chain) {
  // 节点专用策略优先于普通策略；沿 hosts 映射链优先查最终目标域名，再回退到原域名。
  const ordered = chain.slice().reverse();
  for (const key of ["proxy-server-nameserver-policy", "nameserver-policy"]) {
    for (const domain of ordered) {
      const selected = dnsMergePolicyResolvers(dns[key], domain);
      if (selected.length > 0) return selected;
    }
  }
  return dnsMergePrivateResolvers(dns);
}

function dnsMergePolicyResolvers(policyTable, domain) {
  let selected = [];
  let selectedScore = -1;
  let ambiguous = false;
  for (const [pattern, value] of Object.entries(dnsMergeIsObject(policyTable) ? policyTable : {})) {
    const score = dnsMergeMatchScore(pattern, domain);
    const resolvers = dnsMergeNormalize(value);
    if (score < 0 || resolvers.length === 0) continue;
    if (score > selectedScore) {
      selected = resolvers;
      selectedScore = score;
      ambiguous = false;
    } else if (score === selectedScore && dnsMergeKey(selected) !== dnsMergeKey(resolvers)) {
      ambiguous = true;
    }
  }
  if (ambiguous) throw new Error("DNS合并：节点域名 " + domain + " 匹配到优先级相同、DNS 不同的策略，请先明确原订阅规则。");
  return selected;
}

function dnsMergeResolveHost(hosts, domain, subName) {
  const chain = [domain];
  const visited = new Set([domain]);
  let current = domain;
  for (let hop = 0; hop < DNS_MERGE_MAX_HOST_HOPS; hop += 1) {
    const entry = dnsMergeLookupHost(hosts, current, subName);
    if (!entry) return { targetDomain: current, ips: null, chain: chain };
    if (entry.kind === "ips") return { targetDomain: current, ips: entry.ips, chain: chain };
    if (visited.has(entry.domain)) {
      throw new Error("DNS合并：订阅「" + subName + "」的 hosts 存在循环映射：" + chain.concat(entry.domain).join(" -> "));
    }
    visited.add(entry.domain);
    chain.push(entry.domain);
    current = entry.domain;
  }
  if (dnsMergeLookupHost(hosts, current, subName)) {
    throw new Error("DNS合并：订阅「" + subName + "」的 hosts 映射超过最大跳数：" + domain);
  }
  return { targetDomain: current, ips: null, chain: chain };
}

function dnsMergeLookupHost(hosts, domain, subName) {
  let selected = null;
  let selectedKey = "";
  let selectedScore = -1;
  let ambiguous = false;
  for (const [pattern, value] of Object.entries(dnsMergeIsObject(hosts) ? hosts : {})) {
    const score = dnsMergeMatchScore(pattern, domain);
    const parsed = dnsMergeParseHostValue(value);
    if (score < 0 || !parsed) continue;
    const valueKey = parsed.kind === "ips" ? "ips:" + dnsMergeKey(parsed.ips) : "domain:" + parsed.domain;
    if (score > selectedScore) {
      selected = parsed;
      selectedKey = valueKey;
      selectedScore = score;
      ambiguous = false;
    } else if (score === selectedScore && selectedKey !== valueKey) {
      ambiguous = true;
    }
  }
  if (ambiguous) {
    throw new Error("DNS合并：订阅「" + subName + "」的 hosts 中域名 " + domain + " 匹配到优先级相同、目标不同的映射。");
  }
  return selected;
}

function dnsMergeParseHostValue(value) {
  const items = (Array.isArray(value) ? value : [value])
    .filter((item) => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean);
  if (items.length === 0) return null;
  if (items.every(dnsMergeIsIp)) {
    return { kind: "ips", ips: Array.from(new Set(items)) };
  }
  if (items.length === 1) {
    const domain = dnsMergeNormalizeDomain(items[0]);
    if (domain && !dnsMergeIsIp(domain) && domain.includes(".")) {
      return { kind: "domain", domain: domain };
    }
  }
  return null;
}

function dnsMergeRewriteProxies(proxies, hostRewrites) {
  if (hostRewrites.size === 0) return { proxies: proxies, count: 0 };
  let count = 0;
  const next = proxies.map((proxy) => {
    if (!proxy || typeof proxy.server !== "string") return proxy;
    const normalized = dnsMergeNormalizeDomain(proxy.server);
    const rewrite = hostRewrites.get(normalized);
    if (!rewrite) return proxy;
    count += 1;
    const originalServer = proxy.server.trim().replace(/\.$/, "");
    const copy = Object.assign({}, proxy, { server: rewrite.target });
    const type = typeof proxy.type === "string" ? proxy.type.toLowerCase() : "";
    const hasSni = Boolean(proxy.sni || proxy.servername);
    if (!hasSni && originalServer) {
      if (DNS_MERGE_SNI_TYPES.has(type)) {
        copy.sni = originalServer;
      } else if (DNS_MERGE_SERVERNAME_TLS_TYPES.has(type) && proxy.tls === true) {
        copy.servername = originalServer;
      } else if (DNS_MERGE_OPT_TLS_SNI_TYPES.has(type) && proxy.tls === true) {
        copy.sni = originalServer;
      }
    }
    return copy;
  });
  return { proxies: next, count: count };
}

function dnsMergeRecordHostIp(hostIps, domain, ips, subName, label) {
  const prev = hostIps.get(domain);
  if (prev && dnsMergeKey(prev.ips) !== dnsMergeKey(ips)) {
    throw new Error("DNS合并：" + label + " " + domain + " 在「" + prev.name + "」与「" + subName + "」中对应不同 hosts 映射，无法按域名区分。");
  }
  hostIps.set(domain, { name: subName, ips: ips });
}

function dnsMergeBuildHosts(currentHosts, hostIps) {
  const result = Object.assign({}, dnsMergeIsObject(currentHosts) ? currentHosts : {});
  if (hostIps.size === 0) return result;
  const existingKeys = new Map();
  for (const key of Object.keys(result)) {
    existingKeys.set(dnsMergeNormalizeDomain(key), key);
  }
  for (const [domain, entry] of hostIps) {
    const existingKey = existingKeys.get(domain);
    if (existingKey !== undefined) {
      const parsed = dnsMergeParseHostValue(result[existingKey]);
      if (!parsed || parsed.kind !== "ips" || dnsMergeKey(parsed.ips) !== dnsMergeKey(entry.ips)) {
        throw new Error("DNS合并：域名 " + domain + " 与文件已有 hosts 映射冲突，未覆盖原配置。");
      }
      continue;
    }
    result[domain] = entry.ips.length === 1 ? entry.ips[0] : entry.ips.slice();
  }
  return result;
}

function dnsMergeResolverHost(resolver) {
  const withoutTag = String(resolver || "").split("#")[0].trim();
  if (!withoutTag) return "";
  const schemeIndex = withoutTag.indexOf("://");
  let authority = schemeIndex >= 0 ? withoutTag.slice(schemeIndex + 3) : withoutTag;
  authority = authority.split(/[/?]/)[0].trim();
  if (!authority || authority.startsWith("[")) return "";
  const colonIndex = authority.lastIndexOf(":");
  const host = colonIndex > 0 && /^\d+$/.test(authority.slice(colonIndex + 1))
    ? authority.slice(0, colonIndex)
    : authority;
  const normalized = dnsMergeNormalizeDomain(host);
  if (!normalized || dnsMergeIsIp(normalized) || !normalized.includes(".")) return "";
  return normalized;
}

function dnsMergeNormalizeDomain(value) {
  return String(value || "").trim().replace(/\.$/, "").toLowerCase();
}

function dnsMergeIsIp(value) {
  const text = String(value || "").trim();
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(text)) {
    return text.split(".").every((part) => Number(part) <= 255);
  }
  return text.includes(":") && /^[0-9a-f:.]+$/i.test(text);
}

function dnsMergePrivateResolvers(dns) {
  const values = dnsMergeNormalize([].concat(dns.nameserver || [], dns["proxy-server-nameserver"] || []));
  return values.filter((value) => {
    const lower = value.toLowerCase();
    return !DNS_MERGE_PUBLIC_REGEX.test(lower) &&
      !/^(?:system(?::\/\/)?|dhcp:\/\/.*|rcode:\/\/.*)$/.test(lower) &&
      !/(?:127\.0\.0\.1|localhost|\[::1\])/.test(lower) &&
      !(typeof dns.listen === "string" && dns.listen && lower.includes(dns.listen.toLowerCase()));
  });
}

function dnsMergeMatchScore(pattern, domain) {
  let best = -1;
  for (const part of pattern.toLowerCase().split(",").map((item) => item.trim().replace(/\.$/, ""))) {
    let matched;
    let priority = 0;
    if (part.startsWith("+.")) {
      const suffix = part.slice(2);
      matched = domain === suffix || domain.endsWith("." + suffix);
    } else if (part.startsWith(".")) {
      matched = domain !== part.slice(1) && domain.endsWith(part);
    } else if (part.includes("*")) {
      const labels = part.split(".");
      const domainLabels = domain.split(".");
      matched = labels.length === domainLabels.length && labels.every((label, index) => label === "*" || label === domainLabels[index]);
      priority = 1;
    } else {
      matched = part === domain;
      priority = 2;
    }
    if (matched) best = Math.max(best, part.split(".").filter((label) => label && label !== "+" && label !== "*").length * 10 + priority);
  }
  return best;
}

function dnsMergeNormalize(value) {
  const values = Array.isArray(value) ? value : [value];
  return Array.from(new Set(values.filter((item) => typeof item === "string").map((item) => {
    const text = item.trim();
    const index = text.indexOf("#");
    if (index < 0) return text;
    return text.slice(0, index).trim() + (/direct|直连/i.test(text.slice(index + 1)) ? "#DIRECT" : "");
  }).filter(Boolean)));
}

function dnsMergeKey(values) {
  return JSON.stringify(values.slice().sort());
}

function dnsMergeIsObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
