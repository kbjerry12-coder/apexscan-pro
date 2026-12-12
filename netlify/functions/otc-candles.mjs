// APEXSCAN PRO — OTCharts historical candles
// 30s is the canonical source. 1m history contains only complete pairs of consecutive 30s bars.
const BASE_TF=30,MAX_CANDLES=500,SUPPORTED_TF=new Set([30,60]);

function normalizeCandle(x){
 if(!x||typeof x!=="object"||Array.isArray(x))return null;
 let raw=x.time??x.timestamp??x.ts??x.t??x.date??x.startTime??x.start_time??x.from;
 if(typeof raw==="string"&&Number.isNaN(Number(raw)))raw=Date.parse(raw);
 let time=Number(raw);if(time>1e12)time=Math.floor(time/1000);else time=Math.floor(time);
 const c={time,open:Number(x.open??x.o),high:Number(x.high??x.h),low:Number(x.low??x.l),close:Number(x.close??x.c)};
 if(!Number.isFinite(time)||time<=0||![c.open,c.high,c.low,c.close].every(Number.isFinite)||
    c.high<Math.max(c.open,c.close,c.low)||c.low>Math.min(c.open,c.close,c.high))return null;
 return c;
}
function findCandleArray(payload){
 const queue=[payload],seen=new Set(),keys=["candles","data","history","results","result","items","records"];
 while(queue.length){
  const n=queue.shift();if(!n||typeof n!=="object"||seen.has(n))continue;seen.add(n);
  if(Array.isArray(n)){if(n.slice(0,10).some(normalizeCandle))return n;continue;}
  for(const k of keys)if(n[k]&&typeof n[k]==="object")queue.push(n[k]);
 }
 return[];
}
function inspect(rows){
 const seen=new Set(),d={raw:rows.length,invalid:0,duplicates:0,disorder:0},valid=[];let prev=null;
 for(const raw of rows){
  const c=normalizeCandle(raw);if(!c){d.invalid++;continue;}
  if(seen.has(c.time))d.duplicates++;seen.add(c.time);
  if(prev!=null&&c.time<prev)d.disorder++;prev=c.time;valid.push(c);
 }
 const map=new Map();for(const c of valid)map.set(c.time,c);
 return{rows:[...map.values()].sort((a,b)=>a.time-b.time),diagnostics:d};
}
function aggregateCompleteMinutes(src,nowSec){
 const groups=new Map();
 for(const c of src){const t=Math.floor(c.time/60)*60;if(!groups.has(t))groups.set(t,[]);groups.get(t).push(c);}
 const out=[];
 for(const [time,bars] of [...groups].sort((a,b)=>a[0]-b[0])){
  if(time+60>nowSec)continue;
  const m=new Map(bars.map(c=>[c.time,c])),a=m.get(time),b=m.get(time+30);
  if(!a||!b)continue;
  out.push({time,open:a.open,high:Math.max(a.high,b.high),low:Math.min(a.low,b.low),close:b.close});
 }
 return out;
}
function json(data,status=200){return Response.json(data,{status,headers:{"Cache-Control":"no-store, no-cache, must-revalidate",Pragma:"no-cache",Expires:"0"}});}
export default async function handler(request){
 if(request.method!=="GET")return new Response("Method not allowed",{status:405,headers:{Allow:"GET","Content-Type":"text/plain; charset=utf-8"}});
 const key=process.env.OTCHARTS_API_KEY;
 if(!key)return json({success:false,error:"OTCHARTS_API_KEY is missing from Netlify."},500);
 const p=new URL(request.url).searchParams,symbol=(p.get("symbol")||"EURUSD_otc").trim(),tf=Number(p.get("tf")||BASE_TF),requested=Number(p.get("limit")||MAX_CANDLES);
 if(!/^[A-Z0-9#]+_otc$/i.test(symbol))return json({success:false,error:"Invalid OTC symbol.",symbol},400);
 if(!SUPPORTED_TF.has(tf))return json({success:false,error:"Unsupported timeframe. Use tf=30 or tf=60.",supportedTimeframes:[...SUPPORTED_TF]},400);
 if(!Number.isFinite(requested)||requested<=0)return json({success:false,error:"Invalid candle limit."},400);
 const limit=Math.min(MAX_CANDLES,Math.max(30,Math.floor(requested)));
 const upstream=new URL("https://otcharts.com/v1/candles");
 upstream.searchParams.set("venue","otc");upstream.searchParams.set("symbol",symbol);upstream.searchParams.set("tf",String(BASE_TF));
 upstream.searchParams.set("limit",String(tf===60?Math.min(MAX_CANDLES,limit*2+4):limit));
 try{
  const response=await fetch(upstream,{method:"GET",headers:{Authorization:`Bearer ${key}`,Accept:"application/json","Cache-Control":"no-cache"},signal:AbortSignal.timeout(20000)});
  const raw=await response.text();let payload;
  try{payload=raw?JSON.parse(raw):{};}catch{return json({success:false,error:"OTCharts returned invalid JSON.",upstreamStatus:response.status,responsePreview:raw.slice(0,800)},502);}
  if(!response.ok)return json({success:false,error:payload?.error||payload?.message||`OTCharts HTTP ${response.status}`,upstreamStatus:response.status,symbol,details:payload},502);
  const inspected=inspect(findCandleArray(payload)),normalized=inspected.rows;
  if(!normalized.length)return json({success:false,error:`OTCharts returned no usable OHLC candles for ${symbol}.`,symbol,responseKeys:payload&&typeof payload==="object"?Object.keys(payload):[],responsePreview:JSON.stringify(payload).slice(0,1000),dataQuality:inspected.diagnostics},502);
  const serverTime=Date.now(),nowSec=Math.floor(serverTime/1000);
  const built=tf===30?normalized:aggregateCompleteMinutes(normalized,nowSec),candles=built.slice(-limit);
  if(!candles.length)return json({success:false,error:`OTCharts has not supplied enough complete 30-second bars to build ${tf}-second candles for ${symbol}.`,symbol,upstreamCount:normalized.length,dataQuality:inspected.diagnostics},502);
  return json({success:true,symbol,timeframe:tf,interval:`${tf}s`,scannerTimeframe:BASE_TF,scannerInterval:`${BASE_TF}s`,
   candleSource:tf===30?"otcharts_historical_30s":"otcharts_30s_complete_pairs_aggregated_60s",
   historicalContextTimeframe:BASE_TF,requestedLimit:limit,upstreamCount:normalized.length,count:candles.length,candles,
   dataQuality:inspected.diagnostics,firstCandleTime:candles[0].time,lastCandleTime:candles.at(-1).time,serverTime});
 }catch(err){return json({success:false,error:err?.message||"OTCharts connection failed.",type:err?.name||"NetworkError",symbol},502);}
}
