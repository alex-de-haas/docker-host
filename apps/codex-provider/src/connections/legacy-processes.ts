import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const processBudget = { timeout: 7_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true } as const;

type ProcessRow = { pid: number; name: string; command: string };

const opaqueName = /^(?:[\[(])?(?:node|codex)(?:\.exe)?(?:[\])])?$/i;

// The private runtime store survives generation reclamation. Match command paths as well
// as native app-server invocations so orphan wrappers remain visible after their parent exits.
export function couldUseLegacyHome(row: ProcessRow, store: string, current: string) {
  if (!Number.isSafeInteger(row.pid) || row.pid < 1) throw new Error("Invalid process inventory.");
  if (row.pid === process.pid) return false;
  if (typeof row.command !== "string" || typeof row.name !== "string") throw new Error("Incomplete process metadata.");
  const normalize = (value: string) => {
    const slashes = value.replaceAll("\\", "/");
    return process.platform === "win32" ? slashes.toLowerCase() : slashes;
  };
  const command = normalize(row.command);
  if (!command.trim()) return opaqueName.test(path.basename(row.name));
  if (opaqueName.test(command.trim())) return true;
  if (command.includes(normalize(store) + "/") && !command.includes(normalize(current) + "/")) return true;
  // An old local provider can use a pinned JS wrapper, a PATH binary or the operator's
  // command override. Its retained probe is either bare app-server or app-server -c ... .
  // This also defers ambiguous matching clients from another install.
  return /(?:^|[\s"'])app-server(?:["']?(?:\s*$|\s+["']?-c(?:["']?\s|=)))/i.test(command);
}

// Checking every unrelated desktop renderer's owner is slow, and an unrelated
// process exiting between enumeration and GetOwnerSid can abort the entire scan.
// Keep a superset of couldUseLegacyHome, including opaque argv and this service.
// The managed store always lives under provider-runtime. No command text is
// interpolated into the script. Both passes share one PowerShell startup and timeout.
export const windowsInventory = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
function Get-HostyProcessSnapshot {
  $rows = @(Get-CimInstance -ClassName Win32_Process -Filter "Name='node.exe' OR Name LIKE 'codex%.exe' OR CommandLine LIKE '%app-server%' OR CommandLine LIKE '%provider-runtime%' OR CommandLine LIKE '%--hosty-attempt%'" | ForEach-Object {
    $command = [string]$_.CommandLine
    # A SYSTEM service such as codex-windows-sandbox-service.exe can deny both argv and
    # GetOwnerSid. Only query opaque executables that couldUseLegacyHome treats as readers.
    $opaqueReader = [string]::IsNullOrWhiteSpace($command) -and $_.Name -match '${opaqueName.source}'
    if ($_.ProcessId -ne $PID -and ($_.ProcessId -eq ${process.pid} -or $opaqueReader -or
        $command -match 'app-server|provider-runtime' -or $command.Trim() -match '${opaqueName.source}')) {
      $owner = Invoke-CimMethod -InputObject $_ -MethodName GetOwnerSid
      if ($owner.ReturnValue -ne 0 -or !$owner.Sid) { throw 'Process owner unavailable' }
      if ($owner.Sid -eq $sid) {
        [PSCustomObject]@{pid=[int]$_.ProcessId; name=[string]$_.Name; command=$command}
      }
    }
  })
  [PSCustomObject]@{rows=$rows}
}
$snapshots = @(Get-HostyProcessSnapshot; Get-HostyProcessSnapshot)
ConvertTo-Json -InputObject $snapshots -Depth 4 -Compress
`;

export function windowsInventoryDrained(stdout: string, store: string, current: string): boolean {
  const snapshots: unknown = JSON.parse(stdout.replace(/^\uFEFF/, ""));
  if (!Array.isArray(snapshots) || snapshots.length !== 2) throw new Error("Incomplete process inventory.");
  for (const snapshot of snapshots) {
    const rows: unknown = snapshot?.rows;
    if (!Array.isArray(rows) || !rows.some(row => row?.pid === process.pid)) throw new Error("Incomplete process inventory.");
    if (rows.some(row => couldUseLegacyHome(row, store, current))) return false;
  }
  return true;
}

async function inventory(): Promise<ProcessRow[]> {
  if (process.platform !== "linux" && process.platform !== "darwin") throw new Error("Unsupported process inventory.");
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("Process owner unavailable.");
  const { stdout } = await run("/bin/ps", ["-ww", "-U", String(uid), "-o", "pid=,stat=,command="], processBudget);
  const rows: ProcessRow[] = [];
  for (const line of stdout.trimEnd().split("\n")) {
    const match = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!match) throw new Error("Incomplete process inventory.");
    if (!match[2]!.startsWith("Z")) rows.push({ pid: Number(match[1]), name: match[3]!.split(" ")[0]!, command: match[3]! });
  }
  if (!rows.some(row => row.pid === process.pid)) throw new Error("Incomplete process inventory.");
  return rows;
}

export async function legacyProcessesDrained(store: string, current: string): Promise<boolean> {
  // Other managed launchers and detached generations are fenced by the caller. Check
  // wrappers and their native handoff twice. Never print argv or return it to a client.
  if (process.platform === "win32") {
    const system = process.env.SystemRoot;
    if (!system || !path.isAbsolute(system)) throw new Error("Windows process inventory unavailable.");
    const ps = path.join(system, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const { stdout } = await run(ps, ["-NoProfile", "-NonInteractive", "-Command", windowsInventory], processBudget);
    return windowsInventoryDrained(stdout, store, current);
  }
  for (let pass = 0; pass < 2; pass++) {
    const rows = await inventory();
    if (rows.some(row => couldUseLegacyHome(row, store, current))) return false;
  }
  return true;
}
