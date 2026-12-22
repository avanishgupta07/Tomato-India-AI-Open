import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { fail } from './errors.ts';
export type Role = 'customer'|'restaurant'|'rider'|'admin';
export type Principal = { sub:string; role:Role };
export type Point = {lat:number;lng:number};
export const statuses = ['PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED'] as const;
export type Status = typeof statuses[number];
export function point(v: any): Point {
 if (!v || typeof v.lat!=='number' || typeof v.lng!=='number' || !Number.isFinite(v.lat) || !Number.isFinite(v.lng) || Math.abs(v.lat)>85.05112878 || Math.abs(v.lng)>180) fail(400,'INVALID_LOCATION','lat/lng must be finite and inside Redis GEO bounds');
 return {lat:v.lat,lng:v.lng};
}
export function cents(v: unknown): number {
 if (typeof v!=='number' || !Number.isFinite(v) || v<=0 || v>=1e10 || Math.abs(v*100-Math.round(v*100))>0.0001) fail(400,'INVALID_AMOUNT','Amount must be positive, with at most two decimal places');
 return Math.round(v*100);
}
function canonical(v:any):string {
 if(v===null||typeof v!=='object') return JSON.stringify(v);
 if(Array.isArray(v)) return '['+v.map(canonical).join(',')+']';
 return '{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}';
}
export const hashBody=(v:unknown)=>createHash('sha256').update(canonical(v)).digest('hex');
export function verifySignature(raw:Buffer, header:unknown, secret:string, now=Math.floor(Date.now()/1000)) {
 if(typeof header!=='string') fail(401,'INVALID_SIGNATURE','Missing signature');
 const m=/^t=(\d+),v1=([a-fA-F0-9]{64})$/.exec(header);
 if(!m || Math.abs(now-Number(m[1]))>300) fail(401,'INVALID_SIGNATURE','Invalid or stale signature');
 const expected=createHmac('sha256',secret).update(m[1]+'.').update(raw).digest();
 if(!timingSafeEqual(expected,Buffer.from(m[2],'hex'))) fail(401,'INVALID_SIGNATURE','Invalid signature');
}
export function haversine(a:Point,b:Point):number {
 const r=Math.PI/180, dlat=(b.lat-a.lat)*r, dlng=(b.lng-a.lng)*r;
 const x=Math.sin(dlat/2)**2+Math.cos(a.lat*r)*Math.cos(b.lat*r)*Math.sin(dlng/2)**2;
 return 6371*2*Math.asin(Math.sqrt(Math.min(1,x)));
}
export function eta(status:Status, rider:Point|null,pickup:Point,delivery:Point):number|null {
 if(status==='DELIVERED') return 0;
 if(!rider || !['READY','PICKED_UP'].includes(status)) return null;
 const km=status==='READY'?haversine(rider,pickup)+haversine(pickup,delivery):haversine(rider,delivery);
 return Math.max(1,Math.ceil(km*1.3/22*60+(status==='READY'?2:0)));
}
export function legalTransition(from:Status,to:Status,role:Role,paid:boolean,assigned:boolean):boolean {
 if(to==='CANCELLED') return from==='PLACED'&&['customer','restaurant','admin'].includes(role) ||
 ['ACCEPTED','READY'].includes(from)&&['restaurant','admin'].includes(role);
 if(from==='PLACED'&&to==='ACCEPTED') return paid&&['restaurant','admin'].includes(role);
 if(from==='ACCEPTED'&&to==='READY') return ['restaurant','admin'].includes(role);
 if(from==='READY'&&to==='PICKED_UP'||from==='PICKED_UP'&&to==='DELIVERED') return assigned&&['rider','admin'].includes(role);
 return false;
}
