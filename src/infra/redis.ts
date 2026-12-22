import { Redis } from 'ioredis';
import { config } from '../config.ts';
import type { Point } from '../domain.ts';
export const redis = new Redis(config.redisUrl,{maxRetriesPerRequest:2});
redis.on('error', e=>console.error('Redis command error:',e.message));
export const geoKey='tomato:riders:geo', seenKey='tomato:riders:seen';
export const channel=(id:string)=>'tomato:track:'+id;
export const makeSubscriber=()=>new Redis(config.redisUrl,{maxRetriesPerRequest:null});
export async function ping(id:string,p:Point) {
 const now=Date.now(), result=await redis.multi().geoadd(geoKey,p.lng,p.lat,id).zadd(seenKey,now,id).exec();
 if(!result || result.some(([e])=>e)) throw new Error('Location update failed');
 return now;
}
export async function online(id:string):Promise<boolean> {
 const seen=await redis.zscore(seenKey,id);
 return seen!==null&&Date.now()-Number(seen)<config.offlineSeconds*1000;
}
export async function location(id:string):Promise<(Point&{timestamp:string})|null> {
 // Single atomic snapshot of latest position and last-seen.
 const r=await redis.multi().geopos(geoKey,id).zscore(seenKey,id).exec();
 if(!r||r.some(([e])=>e)) throw new Error('Cannot read location');
 const pos=(r[0][1] as [string,string][]|null)?.[0], seen=r[1][1];
 if(!pos||seen===null||Date.now()-Number(seen)>=config.offlineSeconds*1000) return null;
 return {lng:Number(pos[0]),lat:Number(pos[1]),timestamp:new Date(Number(seen)).toISOString()};
}
export async function nearby(p:Point):Promise<string[]> {
 const ids=await redis.call('GEOSEARCH',geoKey,'FROMLONLAT',p.lng,p.lat,'BYRADIUS',config.radiusKm,'km','ASC') as string[];
 if(!ids.length) return [];
 const seen=await redis.zmscore(seenKey,...ids), cutoff=Date.now()-config.offlineSeconds*1000;
 return ids.filter((_,i)=>seen[i]!==null&&Number(seen[i])>cutoff);
}
