/** Calendar schedule in selected IANA time zone; never add a fixed 24h after completion. */
const HOUR = 3_600_000;
export const TIME_PATTERN=/^(?:[01]\d|2[0-3]):[0-5]\d$/;
export function normalizeTimes(input: unknown): string[] {
    if (!Array.isArray(input) || !input.length) throw new Error("Invalid times");
    const times = new Set<string>();
    for (const time of input) {
        if (typeof time !== "string" || !TIME_PATTERN.test(time)) throw new Error("Invalid time");
        times.add(time);
    }
    if (times.size > 24) throw new Error("Daily updates must be between 1 and 24");
    return [...times].sort();
}
export function sameTimes(a: readonly string[], b: readonly string[]): boolean {
    return a.length === b.length && a.every((time, i) => time === b[i]);
}
function formatter(zone: string) {
    return new Intl.DateTimeFormat("en-CA", { timeZone: zone, year:"numeric", month:"2-digit", day:"2-digit", hour:"2-digit", minute:"2-digit", hourCycle:"h23" });
}
function parts(ms: number, format: Intl.DateTimeFormat) {
    const p = format.formatToParts(ms);
    const val = (name: string) => Number(p.find(x => x.type === name)?.value);
    return { y:val("year"), m:val("month"), d:val("day"), h:val("hour"), min:val("minute") };
}
/** Compare a source's date-only UTC key with the owner's local calendar date. */
export function localDateKey(ms:number,zone:string):number {
    const p=parts(ms,formatter(zone));
    return Date.UTC(p.y,p.m-1,p.d);
}
export function sameLocalDay(a: number,b: number,zone: string): boolean {
    const format=formatter(zone),x=parts(a,format),y=parts(b,format);
    return x.y===y.y && x.m===y.m && x.d===y.d;
}
export function localDeadline(now: number, zone: string, time: string, dayOffset = 0): number {
    const format=formatter(zone);
    return deadlineOn(parts(now,format),format,time,dayOffset);
}
function deadlineOn(today: ReturnType<typeof parts>, format: Intl.DateTimeFormat, time: string, dayOffset = 0): number {
    const [h,min]=time.split(":").map(Number);
    const target=Date.UTC(today.y,today.m-1,today.d+dayOffset,h!,min!);
    const wall=(ms:number)=>{
        const p=parts(ms,format);
        return Date.UTC(p.y,p.m-1,p.d,p.h,p.min);
    };
    // Try the pre-transition offset first so a repeated wall minute fires only once.
    const before=target-24*HOUR;
    const estimate=target+(before-wall(before));
    const local=wall(estimate);
    if(local===target)return estimate;
    const adjusted=estimate+(target-local);
    if(wall(adjusted)===target)return adjusted;
    // Spring gap: all missing times coalesce at the first valid minute.
    for(let t=adjusted;t<=estimate;t+=60_000)if(wall(t)>=target)return t;
    throw new Error("Cannot determine daily time");
}
/** Only today's latest elapsed slot is eligible. Search resolved instants, not wall strings, across DST folds. */
export function dailyWindow(now:number,zone:string,times:readonly string[]):{latest:number|null;next:number} {
    const format=formatter(zone),today=parts(now,format);
    let lo=0,hi=times.length,latest:number|null=null,next:number|undefined;
    while(lo<hi){
        const mid=Math.floor((lo+hi)/2),at=deadlineOn(today,format,times[mid]!);
        if(at<=now){latest=at;lo=mid+1;}
        else{next=at;hi=mid;}
    }
    return {latest,next:next??deadlineOn(today,format,times[0]!,1)};
}
export function nextDeadline(now:number,zone:string,times:readonly string[]):number {
    return dailyWindow(now,zone,times).next;
}

/** Explicit common windows in the owner's natural-language interests take precedence. */
export function newsWindowStart(now:number,zone:string,interests:string,lastCovered:number|null):number {
    const format=formatter(zone),date=parts(now,format);
    const explicit=interests.match(/(?:\bfrom\s+|\u4ece|\u81ea)(20\d{2}-\d{2}-\d{2})/i);
    if(explicit){
        const [y,m,d]=explicit[1]!.split("-").map(Number);
        const day=new Date(Date.UTC(y!,m!-1,d!));
        if(day.getUTCFullYear()===y&&day.getUTCMonth()+1===m&&day.getUTCDate()===d){
            const at=deadlineOn({y:y!,m:m!,d:d!,h:0,min:0},format,"00:00");
            if(at<=now)return at;
        }
    }
    const days=interests.match(/(?:\u8fc7\u53bb|\u6700\u8fd1|last\s+)(\d{1,3})(?:\s*\u5929|\s+days?)/i);
    if(days){const count=Number(days[1]);if(count>=1&&count<=365)return now-count*24*HOUR;}
    if(/\u672c\u5468|\u8fd9\u5468|this week/i.test(interests)){
        const weekday=new Date(Date.UTC(date.y,date.m-1,date.d)).getUTCDay();
        return localDeadline(now,zone,"00:00",-((weekday+6)%7));
    }
    if(/\u672c\u6708|\u8fd9\u4e2a\u6708|this month/i.test(interests))return localDeadline(now,zone,"00:00",1-date.d);
    return Math.max(now-72*HOUR,lastCovered===null?now-24*HOUR:lastCovered-HOUR);
}
