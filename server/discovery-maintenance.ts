/** Short external-maintenance hold. A private owner-created file closes ALL new registry
 * sends/prestarts before the external transaction drains and stops the service. Expiry never
 * reopens admission: stale/invalid leases fail closed until external recovery removes them.
 */
import { constants, closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { DATA_DIR } from "./config.ts";
export const MAINTENANCE_FILE = join(DATA_DIR, "discovery-maintenance-v1.json");
export function maintenanceStatus(path = MAINTENANCE_FILE): { capability: string; closed: boolean; leaseHash: string | null } {
  try {
    const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
    try {
      const st=fstatSync(fd); if(!st.isFile()||st.nlink!==1||st.size>1024||(st.mode&0o077)!==0||(process.getuid&&st.uid!==process.getuid()))throw Error();
      const v=JSON.parse(readFileSync(fd,'utf8'));
      if(Object.keys(v).sort().join(',')!=="expiresAt,leaseId,schemaVersion"||v.schemaVersion!==1||!/^[a-f0-9]{64}$/.test(v.leaseId)||!Number.isSafeInteger(v.expiresAt))throw Error();
      return {capability:"discovery-maintenance-v1",closed:true,leaseHash:createHash('sha256').update(JSON.stringify([v.leaseId,v.expiresAt])).digest('hex')};
    } finally {closeSync(fd);}
  } catch(e) {
    if((e as NodeJS.ErrnoException).code==='ENOENT')return{capability:"discovery-maintenance-v1",closed:false,leaseHash:null};
    return{capability:"discovery-maintenance-v1",closed:true,leaseHash:null};
  }
}
export function assertMaintenanceOpen(): void {if(maintenanceStatus().closed)throw new Error("External maintenance admission is closed; no provider start");}
