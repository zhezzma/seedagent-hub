/** Independent image requests: deliver each success immediately; an inactive view owns no new URLs. */
export async function loadFeedImages(count:number,request:(i:number)=>Promise<Response>,active:()=>boolean,accept:(i:number,url:string)=>void):Promise<void>{
    await Promise.all(Array.from({length:count},async(_,i)=>{
        try{
            const response=await request(i);
            if(!response.ok)return;
            const blob=await response.blob();
            if(active())accept(i,URL.createObjectURL(blob));
        }catch{/* An unavailable image doesn't hide other images. */}
    }));
}
