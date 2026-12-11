import { mkdtempSync, writeFileSync, symlinkSync, chmodSync } from "node:fs";
import { join } from "node:path";import{tmpdir}from'node:os';
import{it,expect}from'vitest';import{maintenanceStatus}from'./discovery-maintenance.ts';
it('private external hold is fail-closed when expired, malformed, linked or public',()=>{
 const root=mkdtempSync(join(tmpdir(),'maintenance-hold-')),path=join(root,'hold');
 expect(maintenanceStatus(path).closed).toBe(false);
 writeFileSync(path,JSON.stringify({schemaVersion:1,leaseId:'a'.repeat(64),expiresAt:1}),{mode:0o600});
 expect(maintenanceStatus(path)).toMatchObject({closed:true,leaseHash:expect.stringMatching(/^[a-f0-9]{64}$/)});
 const linked=join(root,'linked');symlinkSync(path,linked);expect(maintenanceStatus(linked)).toMatchObject({closed:true,leaseHash:null});
 chmodSync(path,0o644);expect(maintenanceStatus(path)).toMatchObject({closed:true,leaseHash:null});
 chmodSync(path,0o600);writeFileSync(path,'{}');expect(maintenanceStatus(path)).toMatchObject({closed:true,leaseHash:null});
});
