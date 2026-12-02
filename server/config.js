import { spawnSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore } from './store.js';

export const root = fileURLToPath(new URL('../', import.meta.url));
const defaultDataDir = join(root, 'data');
export const dataDir = resolve(process.env.ARCH_ACRE_DATA_DIR || defaultDataDir);
export const databaseFile = join(dataDir, 'arch-acre.sqlite');
export const seedProjects = JSON.parse(readFileSync(new URL('./projects.seed.json', import.meta.url), 'utf8'));

function protectWindowsDataDirectory() {
  if (lstatSync(dataDir).isSymbolicLink()) {
    throw new Error('Set ARCH_ACRE_DATA_DIR to the real private database directory.');
  }
  const script = `
    $ErrorActionPreference = 'Stop'
    $path = $env:ARCH_ACRE_PRIVATE_DATA_PATH
    $acl = Get-Acl -LiteralPath $path
    if ($acl.AreAccessRulesProtected) { exit 0 }
    $acl.SetAccessRuleProtection($true, $false)
    $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    foreach ($id in @($user, 'S-1-5-18', 'S-1-5-32-544')) {
      $sid = [System.Security.Principal.SecurityIdentifier]::new($id)
      $rule = [System.Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
      $acl.SetAccessRule($rule)
    }
    Set-Acl -LiteralPath $path -AclObject $acl
  `;
  const shell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    env: { ...process.env, ARCH_ACRE_PRIVATE_DATA_PATH: dataDir }, windowsHide: true, timeout: 15_000,
  });
  if (result.status !== 0) throw new Error('Could not restrict access to the Windows database directory.');
}

export function openSiteStore() {
  const createdDirectory = mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32' && (createdDirectory || dataDir === defaultDataDir)) {
    protectWindowsDataDirectory();
  }
  const store = openStore(databaseFile, seedProjects);
  if (process.platform !== 'win32') chmodSync(databaseFile, 0o600);
  return store;
}
