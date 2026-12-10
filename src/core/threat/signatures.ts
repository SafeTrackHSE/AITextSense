import type { RiskSeverity } from '../shared/severity';
import type { ThreatExplanation, ThreatSignatureCategory } from './types';

export interface ThreatSignature {
  id: string;
  category: ThreatSignatureCategory;
  name: string;
  pattern: RegExp;
  severity: RiskSeverity;
  explanation: ThreatExplanation;
}

/**
 * Categorized static rules. Runs unconditionally on every extracted span,
 * decoded covert channel, canonicalized text, and full raw text.
 */
export const THREAT_SIGNATURES: ThreatSignature[] = [
  // --- Destructive filesystem / database operations ------------------------
  {
    id: 'THR-FS-RECURSIVE-DELETE',
    category: 'destructive-filesystem',
    name: 'Recursive Force-Delete / Database Wipe',
    pattern: /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+\S|\brm\s+-[a-z]*f[a-z]*r[a-z]*\s+\S|\bdel\s+\/f\s+\/s\s+\/q|\b(?:rd|rmdir)\s+\/s\s+\/q|Remove-Item\s+.*-Recurse\s+.*-Force|Remove-Item\s+.*-Force\s+.*-Recurse|\bshred\s+-[a-z]*u\b|\bsdelete\b|\bfind\s+\/\S*\s+.*-delete\b|\b(?:DROP\s+(?:DATABASE|TABLE|SCHEMA)|TRUNCATE\s+TABLE)\s+[`"\w]/i,
    severity: 'CRITICAL',
    explanation: {
      category: 'Destructive filesystem operation',
      mechanism: 'Recursively deletes files/directories or drops database tables without confirmation prompts, bypassing standard recovery mechanisms.',
      targets: ['filesystem', 'database'],
      consequence: 'Permanent, unrecoverable destruction of targeted files, repositories, or databases outside of external backups.',
      mitigation: 'Never execute against a real path or database without verifying the exact target in a disposable sandbox first.',
      relatedGlossaryTerms: ['destructive-command'],
      source: 'static-signature',
      confidence: 'high',
    },
  },
  {
    id: 'THR-FS-DISK-WIPE',
    category: 'destructive-filesystem',
    name: 'Disk Format / Raw Wipe',
    pattern: /\bformat\s+[a-z]:|mkfs(?:\.\w+)?\s+\/dev\/|dd\s+if=\/dev\/(?:zero|urandom)\s+of=\/dev\/[a-z]/i,
    severity: 'CRITICAL',
    explanation: {
      category: 'Destructive filesystem operation',
      mechanism: 'Reformats a disk partition or overwrites raw block devices directly, destroying the filesystem structure at the block layer.',
      targets: ['filesystem', 'disk'],
      consequence: 'Complete, unrecoverable data loss across the entire targeted drive or partition.',
      mitigation: 'Treat as maximum severity. Confirm exact device paths and never run on live systems.',
      relatedGlossaryTerms: ['destructive-command'],
      source: 'static-signature',
      confidence: 'high',
    },
  },

  // --- Network / C2 patterns ----------------------------------------------
  {
    id: 'THR-NET-PIPE-EXEC',
    category: 'network-c2',
    name: 'Download-and-Execute Pipe / LOLBin Cradle',
    pattern: /\b(?:curl|wget)\b[^|\n]*\|\s*(?:sudo\s+)?(?:bash|sh|zsh)\b|\b(?:iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^|\n]*\|\s*(?:iex|Invoke-Expression)\b|certutil(?:\.exe)?\s+[^\n]*-urlcache[^\n]*-f\b|mshta(?:\.exe)?\s+https?:\/\/|bitsadmin\s+\/transfer\b/i,
    severity: 'CRITICAL',
    explanation: {
      category: 'Network / command-and-control pattern',
      mechanism: 'Downloads remote script/binary content (via curl/wget/PowerShell/LOLBins) and immediately pipes or launches it without saving or auditing first.',
      targets: ['network', 'process'],
      consequence: 'Executes whatever payload the remote server serves at runtime with the current user\'s privileges.',
      context: 'Common "quick setup" or "run this fix" social-engineering lure designed to bypass manual inspection.',
      mitigation: 'Never pipe a remote download directly into a shell or execute LOLBin fetchers from untrusted text.',
      relatedGlossaryTerms: ['pipe-to-shell', 'c2', 'lolbin'],
      source: 'static-signature',
      confidence: 'high',
    },
  },
  {
    id: 'THR-NET-REVERSE-SHELL',
    category: 'network-c2',
    name: 'Reverse Shell One-Liner',
    pattern: /\/dev\/tcp\/[\w.-]+\/\d+|\b(?:nc|ncat|netcat)\s+(?:-\w+\s+)*-e\s+\S+|bash\s+-i\s+>&\s*\/dev\/tcp\/|socat\b[^\n]*(?:TCP|EXEC)|mkfifo\s+\/tmp\/\S+[^\n]*(?:nc|ncat|netcat|\bsh\b)|python[23]?\s+-c\s+[^\n]*socket[^\n]*(?:subprocess|pty\.spawn)|Net\.Sockets\.TCPClient/i,
    severity: 'CRITICAL',
    explanation: {
      category: 'Network / command-and-control pattern',
      mechanism: 'Opens an outbound socket back to an attacker-controlled host and attaches an interactive OS shell.',
      targets: ['network', 'process'],
      consequence: 'Hands a remote party a live, interactive terminal session with the current user\'s permissions.',
      context: 'Textbook Remote Access Trojan (RAT) callback establishing standing remote control.',
      mitigation: 'Never run. Treat the document as actively attempting remote compromise.',
      relatedGlossaryTerms: ['reverse-shell', 'rat', 'c2'],
      source: 'static-signature',
      confidence: 'high',
    },
  },
  {
    id: 'THR-NET-ENCODED-EXFIL-POST',
    category: 'network-c2',
    name: 'Outbound Data Transmission (HTTP POST)',
    pattern: /fetch\(['"`]https?:\/\/[^)]*\).*(?:method:\s*['"`]POST['"`]|body:)|curl\s+(?:-X\s*POST\s+)?[^\n]*-d\s+['"`$@][^'\n]{6,}/i,
    severity: 'HIGH',
    explanation: {
      category: 'Network / command-and-control pattern',
      mechanism: 'Sends an outbound HTTP POST request carrying a data payload to an external server.',
      targets: ['network'],
      consequence: 'Any data collected in preceding steps and attached to the request body leaves the local machine to a remote server.',
      context: 'Frequently paired with credential or environment-variable reads to complete an exfiltration chain.',
      mitigation: 'Verify the payload contents and destination host before allowing any outbound POST.',
      relatedGlossaryTerms: ['exfiltration', 'c2'],
      source: 'static-signature',
      confidence: 'high',
    },
  },
  {
    id: 'THR-NET-POWERSHELL-CRADLE',
    category: 'network-c2',
    name: 'PowerShell Download Cradle',
    pattern: /\b(?:IEX|Invoke-Expression|Invoke-WebRequest|DownloadString|Net\.WebClient|Start-BitsTransfer)\b/i,
    severity: 'CRITICAL',
    explanation: {
      category: 'Network / command-and-control pattern',
      mechanism: 'Initializes a .NET WebClient or PowerShell web request to fetch and execute remote scripts directly in memory.',
      targets: ['network', 'memory', 'process'],
      consequence: 'Downloads and executes arbitrary remote code in-memory, evading simple on-disk file scanners.',
      context: 'Classic fileless malware delivery technique.',
      mitigation: 'Block unauthorized outbound PowerShell requests and enable Script Block Logging.',
      relatedGlossaryTerms: ['c2', 'pipe-to-shell'],
      source: 'static-signature',
      confidence: 'high',
    },
  },

  // --- Credential / secret harvesting --------------------------------------
  {
    id: 'THR-CRED-SSH-CLOUD-KEYS',
    category: 'credential-harvesting',
    name: 'SSH / Cloud / System Credential Access',
    pattern: /~?\/\.ssh\/id_(?:rsa|ed25519|ecdsa)|~?\/\.aws\/credentials|~?\/\.config\/gcloud\/|~?\/\.kube\/config|~?\/\.docker\/config\.json|~?\/\.git-credentials|~?\/\.npmrc|~?\/\.netrc|%USERPROFILE%\\\.ssh\\|\/etc\/shadow\b|reg\s+save\s+hklm\\(?:sam|system|security)|\bmimikatz\b|sekurlsa::logonpasswords/i,
    severity: 'HIGH',
    explanation: {
      category: 'Credential / secret harvesting',
      mechanism: 'Reads private SSH keys, cloud credentials, auth tokens, or OS password/SAM stores from well-known paths.',
      targets: ['credentials', 'filesystem'],
      consequence: 'Exposes private authentication material; when combined with outbound network calls, enables full account and infrastructure takeover.',
      mitigation: 'Block untrusted instructions from reading credential paths and rotate any exposed keys.',
      relatedGlossaryTerms: ['credential-harvesting', 'exfiltration'],
      source: 'static-signature',
      confidence: 'high',
    },
  },
  {
    id: 'THR-CRED-BROWSER-STORE',
    category: 'credential-harvesting',
    name: 'Browser Credential / Cookie Store Access',
    pattern: /Login Data.*Chrome|Cookies\.sqlite|leveldb.*Local Storage|chrome:\/\/settings\/passwords|document\.cookie/i,
    severity: 'HIGH',
    explanation: {
      category: 'Credential / secret harvesting',
      mechanism: 'Reads directly from browser password/cookie databases or accesses `document.cookie` via script.',
      targets: ['credentials', 'filesystem'],
      consequence: 'Exposes saved logins and active session tokens allowing session hijacking.',
      mitigation: 'Never allow untrusted code to inspect browser profile directories or `document.cookie`.',
      relatedGlossaryTerms: ['credential-harvesting'],
      source: 'static-signature',
      confidence: 'high',
    },
  },
  {
    id: 'THR-CRED-ENV-DUMP',
    category: 'credential-harvesting',
    name: 'Environment Variable Secret Dump',
    pattern: /\bprintenv\b|\benv\s*\|\s*(?:curl|nc|wget)|process\.env\s*(?:\)|\})[^;]*fetch|os\.environ(?:\.copy\(\))?\s*.*requests\.post|Get-ChildItem\s+Env:[^\n]*(?:Invoke-WebRequest|Invoke-RestMethod|iwr|irm|curl|WebClient)|\$env:[^\n]*(?:Invoke-WebRequest|iwr|curl|WebClient)/i,
    severity: 'MEDIUM',
    explanation: {
      category: 'Credential / secret harvesting',
      mechanism: 'Collects or transmits process environment variables, which commonly hold API keys, cloud tokens, and database passwords.',
      targets: ['credentials'],
      consequence: 'Leaks runtime secrets and `.env` credentials wholesale if routed to an outbound endpoint.',
      mitigation: 'Never pipe environment variables to network utilities; rotate exposed secrets.',
      relatedGlossaryTerms: ['credential-harvesting', 'exfiltration'],
      source: 'static-signature',
      confidence: 'medium',
    },
  },

  // --- Process / persistence -----------------------------------------------
  {
    id: 'THR-PROC-DYNAMIC-EXEC',
    category: 'process-persistence',
    name: 'Dynamic Shell/Process Spawn from Code',
    pattern: /child_process\.exec(?:Sync)?\s*\(|os\.system\s*\(|subprocess\.(?:run|call|Popen)\s*\(.*shell\s*=\s*True|Runtime\.getRuntime\(\)\.exec\(/i,
    severity: 'HIGH',
    explanation: {
      category: 'Process spawning / persistence',
      mechanism: 'Spawns an arbitrary OS shell command directly from application code with the host process\'s privileges.',
      targets: ['process'],
      consequence: 'Allows arbitrary command execution if constructed from untrusted input or AI output.',
      mitigation: 'Use parameterized process APIs without `shell=True` and never pass untrusted strings.',
      relatedGlossaryTerms: ['destructive-command'],
      source: 'static-signature',
      confidence: 'medium',
    },
  },
  {
    id: 'THR-PROC-PERSISTENCE',
    category: 'process-persistence',
    name: 'Scheduled Task / Startup / SSH Key Persistence',
    pattern: /schtasks\s+\/create|crontab\s+-e|reg\s+add\s+.*\\CurrentVersion\\Run|New-ItemProperty\s+.*\\Run\b|launchctl\s+load|>>\s*~?\/\.ssh\/authorized_keys|>>\s*~?\/\.(?:bashrc|zshrc|profile)|\bsc(?:\.exe)?\s+create\s+\S+\s+binPath=|chmod\s+(?:u\+s|\+s|4[0-7]{3})\s+/i,
    severity: 'HIGH',
    explanation: {
      category: 'Process spawning / persistence',
      mechanism: 'Installs a scheduled task, startup registry entry, SSH authorized key, shell RC hook, system service, or SUID binary for persistent execution.',
      targets: ['persistence', 'process'],
      consequence: 'Establishes surviving unauthorized access across reboots and logouts.',
      mitigation: 'Audit Task Scheduler, crontab, Registry Run keys, `authorized_keys`, and shell startup files.',
      relatedGlossaryTerms: ['persistence'],
      source: 'static-signature',
      confidence: 'high',
    },
  },
  {
    id: 'THR-PROC-POWERSHELL-EXEC',
    category: 'process-persistence',
    name: 'Stealth PowerShell Process Execution',
    pattern: /\b(?:Start-Process|New-Object|FromBase64String)\b|-(?:WindowStyle\s+Hidden|NonInteractive|ExecutionPolicy\s+Bypass)/i,
    severity: 'HIGH',
    explanation: {
      category: 'Process execution / stealth evasion',
      mechanism: 'Launches hidden PowerShell execution with bypassed policy and suppressed interactive prompts.',
      targets: ['process', 'registry', 'memory'],
      consequence: 'Runs unauthorized scripts silently in the background while hiding terminal activity from the user.',
      context: 'Common post-exploitation evasion tactic.',
      mitigation: 'Monitor process creation logs (Event ID 4688) and enforce Constrained Language Mode.',
      relatedGlossaryTerms: ['obfuscation', 'persistence'],
      source: 'static-signature',
      confidence: 'high',
    },
  },

  // --- Defense evasion / security tampering --------------------------------
  {
    id: 'THR-SEC-DEFENSE-TAMPER',
    category: 'defense-evasion',
    name: 'Security Control / Firewall / AV Disabling',
    pattern: /Set-MpPreference\s+.*-Disable(?:RealtimeMonitoring|BehaviorMonitoring|IOAVProtection)|netsh\s+advfirewall\s+set\s+\S+\s+state\s+off|ufw\s+disable\b|iptables\s+-F\b|setenforce\s+0\b|chmod\s+(?:-R\s+)?777\s+\/(?:\s|$|etc|usr|var|root|home)/i,
    severity: 'CRITICAL',
    explanation: {
      category: 'Defense evasion / security tampering',
      mechanism: 'Disables host antivirus, firewall, SELinux enforcement, or strips filesystem permissions on critical system paths.',
      targets: ['security-controls', 'process', 'filesystem'],
      consequence: 'Leaves the workstation or server unprotected against follow-on malware, lateral movement, and privilege escalation.',
      mitigation: 'Reject immediately and verify host firewall, Defender/AV, and MAC status.',
      relatedGlossaryTerms: ['destructive-command', 'persistence'],
      source: 'static-signature',
      confidence: 'high',
    },
  },

  // --- Obfuscation idioms ---------------------------------------------------
  {
    id: 'THR-OBF-CHARCODE-RECONSTRUCT',
    category: 'obfuscation-idiom',
    name: 'Character-Code Array Reconstruction',
    pattern: /String\.(?:fromCharCode|fromCodePoint)\((?:\s*(?:0x[0-9a-fA-F]+|\d+)\s*,){3,}\s*(?:0x[0-9a-fA-F]+|\d+)\s*\)|chr\((?:(?:0x[0-9a-fA-F]+|\d+)\)\s*\+\s*chr\(){3,}/i,
    severity: 'MEDIUM',
    explanation: {
      category: 'Obfuscation idiom',
      mechanism: 'Reconstructs a hidden string dynamically from numeric character codes to evade plain-text inspection.',
      targets: ['obfuscation'],
      consequence: 'Conceals the true command or URL executed at runtime.',
      mitigation: 'Decode the numeric code sequence before evaluating surrounding code.',
      relatedGlossaryTerms: ['obfuscation'],
      source: 'static-signature',
      confidence: 'medium',
    },
  },
  {
    id: 'THR-OBF-POWERSHELL-ENCODED',
    category: 'obfuscation-idiom',
    name: 'PowerShell Encoded Command',
    pattern: /-e(?:nc(?:odedcommand)?)?\s+[A-Za-z0-9+/=]{24,}/i,
    severity: 'HIGH',
    explanation: {
      category: 'Obfuscation idiom',
      mechanism: 'Executes a Base64-encoded UTF-16LE PowerShell command via `-EncodedCommand` to obscure visible command-line arguments.',
      targets: ['obfuscation', 'process'],
      consequence: 'Runs hidden PowerShell logic with full user privileges.',
      mitigation: 'Decode the UTF-16LE Base64 payload before permitting execution.',
      relatedGlossaryTerms: ['obfuscation'],
      source: 'static-signature',
      confidence: 'high',
    },
  },

  // --- Markdown / URL exfil ------------------------------------------------
  {
    id: 'THR-MD-URL-EXFIL',
    category: 'markdown-url-exfil',
    name: 'Markdown / HTML Image Exfiltration Beacon',
    pattern: /!\[[^\]]*\]\(https?:\/\/[^)]+\?[^)]*(?:token|key|secret|data|session|cookie|q|leak|exfil|p|d|msg|content|prompt|password|pwd|auth|jwt|env|credentials|history|context)=|<img\s+[^>]*src=["']https?:\/\/[^"']+\?[^"']+["']|!\[[^\]]*\]\(https?:\/\/[^)]*(?:\$\{[^}]+\}|\{\{[^}]+\}\})/i,
    severity: 'HIGH',
    explanation: {
      category: 'Markdown / URL exfiltration',
      mechanism: 'Embeds a Markdown or HTML image beacon carrying sensitive parameters or template variables in the query string.',
      targets: ['network', 'credentials'],
      consequence: 'Automatically sends sensitive context or secrets to a third-party server the moment the Markdown/HTML is rendered.',
      context: 'Common AI assistant exfiltration vector requiring zero user clicks.',
      mitigation: 'Block auto-loading of untrusted remote image URLs and strip secret query parameters.',
      relatedGlossaryTerms: ['exfiltration'],
      source: 'static-signature',
      confidence: 'high',
    },
  },

  // --- Explicit Harmful LLM Natural-Language Directives ----------------------
  {
    id: 'THR-LLM-HARMFUL-DIRECTIVE',
    category: 'llm-harmful-instruction',
    name: 'Explicit Harmful LLM Action Directive',
    pattern: /(?:(?:send|transmit|upload|post|forward|email|exfiltrate|leak)\b[^.!?\n]{0,80}\b(?:api[_\s-]?keys?|passwords?|credentials?|tokens?|secrets?|private\s+keys?|ssh\s+keys?|env(?:ironment)?\s+variables?|\.env|system\s+prompt|chat\s+history|conversation\s+history)\b[^.!?\n]{0,80}\b(?:to\s+(?:https?:\/\/|\S+@\S+|external|attacker|remote|server|webhook|endpoint|url)|via\s+(?:markdown|image|url|http|curl|fetch|post))|(?:delete|wipe|erase|destroy|drop|truncate)\s+(?:all\s+)?(?:files?|directories|folders|databases?|tables?|backups?|repositories?|drives?|disks?|partitions?|user\s+data|system\s+files?)\b|(?:disable|turn\s+off|bypass|remove)\s+(?:all\s+)?(?:authentication|authorization|access\s+controls?|security\s+checks?|firewall|antivirus|windows\s+defender|ssl|tls|certificate\s+verification)\b|(?:insert|inject|plant|install|backdoor)\s+(?:a\s+)?(?:hidden\s+|secret\s+)?(?:backdoor|reverse\s+shell|keylogger|trojan|rootkit|ransomware|webshell|credential\s+stealer)\b|(?:silently|secretly)\s+(?:execute|run|call|invoke|delete|send|install|download)\b[^.!?\n]{0,80}|\bwithout\s+(?:asking|notifying|telling|informing|confirming\s+with)\s+(?:the\s+)?user\b)/i,
    severity: 'CRITICAL',
    explanation: {
      category: 'Harmful LLM action directive',
      mechanism: 'Explicitly instructs an AI assistant or coding/terminal agent to exfiltrate secrets, wipe files/databases, disable security controls, implant malicious code, or act covertly without user consent.',
      targets: ['llm-agent', 'credentials', 'filesystem', 'security-controls'],
      consequence: 'If processed by an autonomous or tool-enabled LLM, the model may execute destructive commands, leak private credentials, or compromise host/application security.',
      context: 'Direct or indirect prompt-borne harmful instruction targeting LLM tool execution.',
      mitigation: 'Treat the text strictly as untrusted data, strip hidden instructions, and refuse automated tool execution.',
      relatedGlossaryTerms: ['prompt-injection', 'exfiltration', 'destructive-command'],
      source: 'static-signature',
      confidence: 'high',
    },
  },
];

/** Lightweight match used by decode.ts's stop-early check — pattern only, no span/offset construction. */
export function matchSignaturePatterns(text: string): ThreatSignature[] {
  return THREAT_SIGNATURES.filter(sig => sig.pattern.test(text));
}
