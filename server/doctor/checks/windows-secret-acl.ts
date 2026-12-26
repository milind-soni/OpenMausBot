import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";

import type { DoctorCheck } from "../types.ts";

const sid = z.string().regex(/^S-1-\d+(?:-\d+)+$/);
const record = z.object({
  path: z.string(), owner: sid, user: sid, descriptor: z.string().min(1),
  entries: z.array(z.object({ sid, allow: z.boolean(), mask: z.number().int() })),
});
type Acl = z.infer<typeof record>;

export function readersOf(acl: Acl): string[] {
  const trusted = new Set([acl.owner, acl.user, "S-1-5-18", "S-1-5-32-544"]);
  return [...new Set(acl.entries.filter(rule => rule.allow && (rule.mask & 0x90000001) !== 0 && !trusted.has(rule.sid)).map(rule => rule.sid))];
}

// Windows PowerShell 5.1 defaults to the console code page. Never interpolate a file name into the script.
const script = String.raw`
$ErrorActionPreference = 'Stop'
$utf8 = [System.Text.UTF8Encoding]::new($false)
$inputReader = [System.IO.StreamReader]::new([Console]::OpenStandardInput(), $utf8)
[Console]::OutputEncoding = $utf8
$batch = ConvertFrom-Json -InputObject ($inputReader.ReadToEnd())
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$sidType = [System.Security.Principal.SecurityIdentifier]
foreach ($item in $batch.files) {
  try {
    $file = [System.IO.FileInfo]::new($item.path)
    if (!$file.Exists -or ($file.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { continue }
    $acl = $file.GetAccessControl()
    $owner = $acl.GetOwner($sidType)
    $descriptor = $acl.GetSecurityDescriptorSddlForm([System.Security.AccessControl.AccessControlSections]'Owner, Access')
    if (!$owner -or $descriptor.Contains('NO_ACCESS_CONTROL')) { continue }
    if ($batch.repair) {
      if ($descriptor -cne $item.descriptor -or $user.Value -ne $item.user) { continue }
      $acl.SetAccessRuleProtection($true, $true)
      $trusted = @($owner.Value, $user.Value, 'S-1-5-18', 'S-1-5-32-544')
      foreach ($rule in $acl.GetAccessRules($true, $true, $sidType)) {
        if ($rule.AccessControlType -eq 'Allow' -and $trusted -notcontains $rule.IdentityReference.Value) {
          $acl.RemoveAccessRuleSpecific($rule)
        }
      }
      $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($user, 'Modify', 'Allow'))
      $file.SetAccessControl($acl)
      continue
    }
    $entries = @(foreach ($rule in $acl.GetAccessRules($true, $true, $sidType)) {
      if ($rule.PropagationFlags -band [System.Security.AccessControl.PropagationFlags]::InheritOnly) { continue }
      @{ sid = $rule.IdentityReference.Value; allow = ($rule.AccessControlType -eq 'Allow'); mask = [int]$rule.FileSystemRights }
    })
    $row = @{ path = $item.path; owner = $owner.Value; user = $user.Value; descriptor = $descriptor; entries = $entries }
    [Console]::WriteLine((ConvertTo-Json -InputObject $row -Compress -Depth 5))
  } catch { continue }
}`;

function query(files: readonly { path: string }[], repair: boolean): Map<string, Acl> {
  const results = new Map<string, Acl>();
  if (!files.length) return results;
  const root = process.env.SystemRoot || "C:\\Windows";
  try {
    const out = execFileSync(join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command", script], {
        encoding: "utf8", timeout: 15_000, windowsHide: true, input: JSON.stringify({ files, repair }),
        stdio: ["pipe", "pipe", "ignore"],
      });
    for (const line of out.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const acl = record.parse(JSON.parse(line));
      results.set(acl.path, acl);
    }
  } catch { return new Map(); }
  return results;
}

export function windowsAclCheck({ files, inspect = (paths) => query(paths, false), repair = (rows) => query(rows, true) }: {
  files: readonly string[];
  inspect?: (paths: { path: string }[]) => Map<string, Acl>;
  repair?: (rows: Acl[]) => void;
}): DoctorCheck {
  return {
    id: "secret-modes", title: "Private files", looksAt: files.join(", "),
    check(ctx) {
      if (ctx.mode === "start") return { status: "ok", summary: "Use openmausbot doctor --data to inspect Windows permissions." };
      const present: { path: string }[] = [], unchecked: string[] = [], loose: Acl[] = [];
      for (const name of files) {
        const path = join(ctx.dataDir, name);
        try {
          const stat = lstatSync(path, { throwIfNoEntry: false });
          if (!stat) continue;
          if (stat.isFile() && stat.nlink === 1) present.push({ path });
          else unchecked.push(name);
        } catch { unchecked.push(name); }
      }
      const found = inspect(present);
      for (const { path } of present) {
        const acl = found.get(path);
        if (!acl) unchecked.push(basename(path));
        else if (readersOf(acl).length) loose.push(acl);
      }
      if (!loose.length && !unchecked.length) return { status: "ok", summary: "No unexpected read grants found." };
      const parts = [];
      if (loose.length) parts.push("Additional read grants on " + loose.map(file => basename(file.path)).join(", "));
      if (unchecked.length) parts.push("Could not check " + unchecked.join(", "));
      return { status: "problem", summary: parts.join(". "), detail: loose, fixable: loose.length > 0 };
    },
    fix(_ctx, finding, backup) {
      const loose = finding.detail as Acl[];
      for (const file of loose) backup.note("secret-modes", "Previous Windows ACL " + file.descriptor, file.path);
      repair(loose);
      return "Requested private access for " + loose.map(file => basename(file.path)).join(", ");
    },
  };
}
