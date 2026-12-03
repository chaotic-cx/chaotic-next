import { posix } from 'node:path';
import { entryHits, lineHits, listRule, regexRule, type Rule, type RuleHit } from './rule';
import { type ScannedLine } from './scanned-line';
import { type Pipeline, type PipelineStage, sendsToNetwork } from './shell-pipeline';
import { functionRegions } from './shell-text';

const SHORTENER_HOSTS = ['bit.ly', 'cutt.ly', 'goo.gl', 'is.gd', 'rb.gy', 't.co', 'tinyurl.com'];
const DDNS_HOSTS = ['ddns.net', 'duckdns.org', 'hopto.org', 'no-ip.com', 'no-ip.org', 'serveo.net', 'zapto.org'];

// HaGeZi's DNS blocklists, refreshed by remoteDataLoader.
const SHORTENER_BLOCKLIST_URL =
  'https://raw.githubusercontent.com/hagezi/dns-blocklists/refs/heads/main/dnsmasq/urlshortener.txt';
const DDNS_BLOCKLIST_URL = 'https://raw.githubusercontent.com/hagezi/dns-blocklists/refs/heads/main/dnsmasq/dyndns.txt';

// abuse.ch's live malware-host feed, refreshed by remoteDataLoader.
const MALWARE_HOST_BLOCKLIST_URL = 'https://urlhaus.abuse.ch/downloads/hostfile/';

/** Parses a dnsmasq blocklist ("local=/host/") into the bare host list it blocks. */
export function dnsmasqHosts(raw: string): string[] {
  const hosts: string[] = [];
  for (const line of raw.split('\n')) {
    const match = line.match(/^local=\/([^/]+)\/$/);
    if (match) {
      hosts.push(match[1]);
    }
  }

  return hosts;
}

/** Parses an abuse.ch hosts-file dump ("127.0.0.1 host") into the bare host list it blocks. */
export function hostsFileHosts(raw: string): string[] {
  const hosts: string[] = [];
  for (const line of raw.split('\n')) {
    const match = line.match(/^(?:\d{1,3}\.){3}\d{1,3}\s+(\S+)\s*$/);
    if (match && !/^(?:\d{1,3}\.){3}\d{1,3}$/.test(match[1])) {
      hosts.push(match[1]);
    }
  }

  return hosts;
}

/**
 * Turns a bare host into a regex source for `listRule`. Dots are escaped, a
 * lookbehind skips matches mid-label ("notduckdns.org" won't hit "duckdns.org"),
 * and the trailing boundary requires a real URL separator or port colon, so
 * subdomains ("myhost.duckdns.org") and "host:8080" still match.
 */
function hostRegexSource(host: string): string {
  return `(?<![a-z0-9-])${host.replace(/\./g, '\\.')}(?=[/:\\s]|$)`;
}

function hostsFromList(hosts: string[]): string[] {
  return hosts.map(hostRegexSource);
}

/** Upload flags whose payload argument points at user-home or credential material. */
const UPLOAD_FLAG = /\b(?:curl|wget)\b[^\n]*\s(?:--upload-file|-T|-F|--form|--post-file)[=\s]/i;
const SENSITIVE_PAYLOAD =
  /(?:^|[\s"'=@])(?:~|\$\{?HOME\}?)|\/home\/[^\s/"']+|\/root\b|[/"'\s]\.(?:ssh|gnupg|aws|password-store)\b|\/etc\/(?:shadow|gshadow|sudoers)\b/i;

/** Archive tools that stream into a later network stage, also through stages such as `| base64 | xargs curl`. */
const ARCHIVE_TOOLS = new Set(['7z', 'gzip', 'tar', 'zip']);
/** Single-file tools that stream into a network stage. They are only suspicious when the file is sensitive. */
const FILE_TOOLS = new Set(['cat', 'cp', 'dd', 'gpg', 'rsync']);

/** Credential, key and browser material that a package build or scriptlet never needs to read. */
const SENSITIVE_READ = new RegExp(
  [
    /\.ssh\b|\bid_(?:rsa|ed25519|ecdsa)\b|authorized_keys/.source,
    /(?:^|[\s"'/~])\.gnupg\b|private-keys-v1\.d|secring\.gpg/.source,
    /\/etc\/(?:shadow|gshadow)\b|\.netrc\b|\.aws\/|\.config\/gh\b|\.kube\/config|\.git-credentials|\.docker\/config\.json/
      .source,
    /\.password-store\b/.source,
    /[/~]\.mozilla\b|\.config\/(?:google-chrome|chromium|BraveSoftware)|[/~]\.librewolf\b/.source,
    /logins\.json|cookies\.sqlite|Login Data|key4\.db/.source,
    /\.electrum\b|wallet\.dat|\.config\/Exodus|\.ethereum\b|\.bitcoin\b/.source,
  ].join('|'),
);
/** Network sends that do not show up as a shell command. */
const NETWORK_API =
  /\/dev\/(?:tcp|udp)\/|\burllib\b|\brequests\.(?:get|post|put)\s*\(|\bsocket\.socket\s*\(|\bhttp\.client\b/;

/**
 * Checks every word, because `if`, `{`, `timeout 5` or a function header can stand before the tool.
 */
function runsTool(stage: PipelineStage, tools: ReadonlySet<string>): boolean {
  return [stage.command, ...stage.args].some((word) => tools.has(posix.basename(word)));
}

function streamsToNetwork(pipeline: Pipeline, sensitive: boolean): boolean {
  const sourceIndex = pipeline.findIndex(
    (stage) => runsTool(stage, ARCHIVE_TOOLS) || (sensitive && runsTool(stage, FILE_TOOLS)),
  );
  return sourceIndex !== -1 && pipeline.slice(sourceIndex + 1).some(sendsToNetwork);
}

function sendsData(line: ScannedLine): boolean {
  return line.matches(NETWORK_API) || line.pipelines.some((pipeline) => pipeline.some(sendsToNetwork));
}

function readsSensitive(line: ScannedLine): boolean {
  return line.matches(SENSITIVE_READ);
}

function exfiltrationInRegion(region: ScannedLine[]): RuleHit | null {
  const reads = region.filter(readsSensitive);
  if (reads.length === 0) return null;

  const sends = region.filter(sendsData);
  if (sends.length === 0) return null;
  if (![...reads, ...sends].some((line) => line.added)) return null;

  const send = sends.find((line) => line.added) ?? sends[0];
  const read = reads[0];
  return {
    line: send.line,
    match: send.text.trim(),
    note: `Reads sensitive material on line ${read.line} and sends data on line ${send.line} in the same function`,
  };
}

export const NETWORK_RULES: Rule[] = [
  regexRule({
    id: 'URL-001',
    name: 'Raw IP address URL',
    severity: 'warning',
    description: 'Downloads from a bare IP address (dotted, hex, integer or IPv6 literal).',
    // Loopback is excluded: http://127.0.0.1 is a local service, not a remote download source.
    pattern:
      /https?:\/\/(?:(?!127\.)(?:\d{1,3}\.){3}\d{1,3}(?=[:/\s"')]|$)|\[(?!::1])[0-9a-f:]+]|0x[0-9a-f]{6,8}\b|\d{8,10}(?=[:/\s"')]|$))/i,
  }),
  listRule({
    id: 'URL-002',
    name: 'URL shortener',
    severity: 'warning',
    description: 'References a URL shortener, which hides the actual download destination.',
    list: hostsFromList(SHORTENER_HOSTS),
    data: {
      url: SHORTENER_BLOCKLIST_URL,
      transform: (raw) => hostsFromList(dnsmasqHosts(raw)),
      cacheKey: 'urlshortener-blocklist',
    },
    informational: true,
  }),
  listRule({
    id: 'URL-003',
    name: 'Dynamic-DNS host',
    severity: 'warning',
    description: 'References a dynamic-DNS hostname. An attacker can rotate the IP address behind it.',
    list: hostsFromList(DDNS_HOSTS),
    data: {
      url: DDNS_BLOCKLIST_URL,
      transform: (raw) => hostsFromList(dnsmasqHosts(raw)),
      cacheKey: 'dyndns-blocklist',
    },
    informational: true,
  }),
  regexRule({
    id: 'URL-004',
    name: 'Punycode host',
    severity: 'warning',
    description: 'Contains an internationalized domain encoded as punycode, commonly used for look-alike domains.',
    pattern: /https?:\/\/(?:[a-z0-9-]+\.)*xn--/i,
  }),
  listRule({
    id: 'URL-005',
    name: 'Known malware host',
    severity: 'critical',
    description: 'Contacts a host that abuse.ch URLhaus currently lists as distributing malware.',
    /**
     * Data-only rule: it stays inert until its first successful blocklist load;
     * the last good payload is persisted and reused while the feed is unreachable.
     */
    list: [],
    data: {
      url: MALWARE_HOST_BLOCKLIST_URL,
      transform: (raw) => hostsFromList(hostsFileHosts(raw)),
      cacheKey: 'urlhaus-hosts',
    },
  }),
  regexRule({
    id: 'CAUR-ONION-URL',
    name: 'Tor onion service URL',
    severity: 'critical',
    description: 'Contacts a Tor hidden service, used for command and control in the 2026 AUR malware campaign.',
    pattern: /\b[a-z2-7]{16,56}\.onion\b/i,
  }),
  regexRule({
    id: 'EXFIL-003',
    name: 'Chat webhook exfiltration',
    severity: 'critical',
    description: 'Contains a Discord, Telegram or Slack webhook URL, a common exfiltration channel.',
    pattern: /discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks|api\.telegram\.org\/bot|hooks\.slack\.com\/services/i,
  }),
  {
    id: 'EXFIL-004',
    name: 'Archive-and-upload exfiltration',
    severity: 'critical',
    description:
      'Streams local files or home-directory material into a network tool, e.g. tar czf - ~ | curl --data-binary @-.',
    check: (file) =>
      lineHits(file, ['code'], (line) => {
        const sensitive = SENSITIVE_PAYLOAD.test(line.text);
        return (
          (sensitive && UPLOAD_FLAG.test(line.text)) ||
          line.pipelines.some((pipeline) => streamsToNetwork(pipeline, sensitive))
        );
      }),
  },
  {
    id: 'CAUR-EXFIL-FUNCTION',
    name: 'Sensitive read and network send in one function',
    severity: 'critical',
    description:
      'Reads SSH keys, cloud credentials, browser data or wallets and sends data over the network inside the same function, also when the two steps are on different lines.',
    check(file) {
      if (!file.isInScope(['code'])) return [];

      return functionRegions(file.maskedLines.filter((line) => !line.isComment))
        .map(exfiltrationInRegion)
        .filter((hit) => hit !== null);
    },
  },
  regexRule({
    id: 'CRYPTO-001',
    name: 'Mining pool connection',
    severity: 'critical',
    description: 'References a mining pool protocol or host, indicating cryptomining activity.',
    pattern: /\bstratum\+(?:tcp|ssl|udp):\/\//i,
  }),
  regexRule({
    id: 'CRYPTO-002',
    name: 'Cryptominer binary reference',
    severity: 'warning',
    description: 'References a known cryptominer executable; a pool URL or wallet address confirms mining.',
    pattern: /\b(?:xmrig|minerd|cpuminer|ethminer|xmr-stak|nbminer|srbminer|teamredminer|t-rex|wildrig)\b/i,
  }),
  regexRule({
    id: 'CAUR-MONERO-WALLET',
    name: 'Monero wallet address',
    severity: 'critical',
    description: 'Contains a Monero payment address. Attackers use Monero for mining payouts or ransom demands.',
    // Base58 alphabet (no 0, O, I, l); standard addresses start with 4, subaddresses with 8.
    pattern: /\b[48][1-9A-HJ-NP-Za-km-z]{94}\b/,
  }),
  regexRule({
    id: 'ENV-001',
    name: 'LD_PRELOAD manipulation',
    severity: 'critical',
    buildStepSeverity: 'warning',
    description: 'Sets or uses LD_PRELOAD to inject shared objects into other processes.',
    // CAUR-LDSO-PRELOAD reports lines that name /etc/ld.so.preload.
    pattern: /^(?!.*\/etc\/ld\.so\.preload\b).*\bLD_PRELOAD\b/,
  }),
  regexRule({
    id: 'ENV-002',
    name: 'PATH overwrite',
    severity: 'warning',
    description: 'Overwrites PATH, which can shadow system binaries like sudo with malicious copies.',
    pattern: /^\s*(?:export\s+)?PATH=(?!.*\$\{?pkgdir}?)/,
    informational: true,
  }),
  regexRule({
    id: 'HIDDEN-002',
    name: 'Execution from world-writable directory',
    severity: 'warning',
    description:
      'Writes or executes scripts in world-writable /tmp, /var/tmp or /dev/shm, where the 2026 campaign staged its payload.',
    pattern: /\/(?:tmp|var\/tmp|dev\/shm)\/[^\s"']*\.(?:sh|py|pl|bin)\b|\/(?:tmp|var\/tmp|dev\/shm)\/\.[^\s"']+/,
  }),
  regexRule({
    id: 'INSTALL-003',
    name: 'Network access in install scriptlet',
    severity: 'warning',
    description: 'Install scriptlets must not touch the network; downloaded content cannot be verified by pacman.',
    pattern: /\b(?:curl|wget|ncat|nc)\b/,
    scopes: ['install'],
    skipQuoted: true,
  }),
  {
    id: 'NET-001',
    name: 'Unencrypted HTTP URL',
    severity: 'info',
    description: 'Downloads a package source over plain HTTP. An attacker can change the artifact on the way.',
    informational: true,

    /**
     * Only the source= entries are judged; a plain-http url= homepage says
     * nothing about how the build artifacts are fetched.
     */
    check: (file) => entryHits(file, (entry) => entry.url.startsWith('http://')),
  },
];
