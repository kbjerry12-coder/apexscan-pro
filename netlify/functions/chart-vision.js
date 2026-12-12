// Netlify Edge Function · ApexScan AI Chart Vision
// Put this file at netlify/edge-functions/chart-vision.js and set ANTHROPIC_API_KEY in Netlify → Site configuration → Environment variables.
// Optional: CLAUDE_VISION_MODEL (default claude-sonnet-5-5).
const VIS_SCHEMA=`{"bias":"BUY | SELL | WAIT","confidence":0,"instrument":"as shown","timeframe":"as shown","last_price":"as shown","summary":"2-3 plain sentences","trend":{"direction":"up | down | sideways","strength":"weak | moderate | strong","structure":"e.g. lower highs and lower lows since 14:30"},"candles":[{"name":"pattern or candle type","where":"e.g. last 3 candles","meaning":"what it says about buyers/sellers"}],"levels":{"support":["price or description"],"resistance":["price or description"]},"indicators":[{"name":"indicator seen","reading":"what it shows now"}],"qtrend":{"state":"BUY | SELL | not visible","last_signal":"e.g. STRONG BUY 3 candles ago","notes":""},"fakeout":{"risk":"low | moderate | high","why":""},"plan":{"entry":"condition that must happen before entering","invalidation":"what cancels the idea","expiry":"suggested expiry in candles"},"agrees_with_bot":"yes | no | partly | n/a","web_context":[{"point":"one useful fact from the web","url":"source url"}],"warnings":["anything that limits this read"]}`;
const VIS_SYSTEM=`You are ApexScan Vision, a senior technical analyst. You receive a screenshot or phone photo of a price chart from a trader who takes short-expiry CALL/PUT trades, and sometimes live data from the trader's own signal bot.
Read only what is actually visible: instrument, timeframe, latest price, the candle sequence at the right edge, trend structure (higher highs/lows or lower highs/lows), support and resistance, and any indicator overlays (for example a Q-Trend trend line with BUY / SELL / STRONG labels, ZigZag lines, a Trend Speed histogram, moving averages). Name the candle patterns near the right edge and say whether the latest break looks like a fakeout.
If you have a web search tool, run a few targeted searches only where they change the read: scheduled news or the current trading session for the real instrument, or how an unfamiliar visible indicator works. Broker "OTC" pairs (for example Pocket Option OTC) are synthetic feeds that the broker generates, so real-market news does not drive them; say so when the chart is an OTC pair and keep web context to general points.
Never invent prices or levels you cannot read. If the photo is blurry, cropped or not a chart, say so in "warnings" and lower the confidence. No chart read guarantees the next candle: confidence is the strength of the visible evidence, not a win probability, and should rarely exceed 75.
Reply with ONLY one JSON object, with no markdown fences and no text before or after it, in exactly this shape:
${VIS_SCHEMA}`;
function visUserText(ctx,question,web){
 return ["Analyze this chart image.",
  question?`Trader's question: ${String(question).slice(0,500)}`:"",
  ctx?`Live data from the trader's bot (it may be for a different chart than the image, so compare them and set agrees_with_bot): ${JSON.stringify(ctx).slice(0,20000)}`:`No bot data supplied; set agrees_with_bot to "n/a".`,
  `Web search is ${web?"available":"not available"}.`].filter(Boolean).join("\n");
}
function visCollect(resps){
 const src=new Map();let searches=0;
 resps.forEach(r=>(r.content||[]).forEach(b=>{
  if(b.type==="server_tool_use")searches++;
  if(b.type==="web_search_tool_result"&&Array.isArray(b.content))b.content.forEach(x=>{if(x&&x.url&&!src.has(x.url))src.set(x.url,{url:x.url,title:x.title||x.url});});
  if(b.type==="text"&&Array.isArray(b.citations))b.citations.forEach(c=>{if(c&&c.url&&!src.has(c.url))src.set(c.url,{url:c.url,title:c.title||c.url});});
 }));
 const last=resps[resps.length-1]||{},text=(last.content||[]).filter(b=>b.type==="text").map(b=>b.text).join("").trim();
 let analysis=null;const i=text.indexOf("{"),j=text.lastIndexOf("}");
 if(i>=0&&j>i){try{analysis=JSON.parse(text.slice(i,j+1));}catch(e){}}
 return{analysis,text,sources:[...src.values()].slice(0,12),searches,model:last.model||""};
}
async function anthropicVision({key,model,web,image,mime,ctx,question,browser}){
 const tools=web?[{type:"web_search_20250305",name:"web_search",max_uses:4}]:null;
 let useTools=tools,webFailed=false,messages=[{role:"user",content:[{type:"image",source:{type:"base64",media_type:mime,data:image}},{type:"text",text:visUserText(ctx,question,web)}]}];
 const resps=[],headers={"content-type":"application/json","x-api-key":key,"anthropic-version":"2023-06-01"};
 if(browser)headers["anthropic-dangerous-direct-browser-access"]="true";
 for(let turn=0;turn<5;turn++){
  const body={model,max_tokens:3000,system:VIS_SYSTEM,messages};if(useTools)body.tools=useTools;
  const res=await fetch("https://api.anthropic.com/v1/messages",{method:"POST",headers,body:JSON.stringify(body)});
  const j=await res.json().catch(()=>({}));
  if(!res.ok){
   const msg=(j&&j.error&&j.error.message)||`Anthropic API HTTP ${res.status}`;
   if(useTools&&res.status===400&&/tool|web_search/i.test(msg)){useTools=null;webFailed=true;messages=messages.slice(0,1);resps.length=0;continue;}
   throw new Error(msg);
  }
  resps.push(j);
  if(j.stop_reason==="pause_turn"){messages=[...messages,{role:"assistant",content:j.content}];continue;}
  break;
 }
 return{...visCollect(resps),webFailed,web:!!useTools};
}

// ---------------- Netlify Edge Function handler ----------------
// Streams a few keep-alive spaces while Claude reads the image and searches the web, then one JSON line.
// That keeps the connection open past the usual short function time limits.
const env=k=>{try{if(globalThis.Netlify&&Netlify.env)return Netlify.env.get(k);}catch(e){}try{return Deno.env.get(k);}catch(e){}return undefined;};
const MIMES=["image/jpeg","image/png","image/webp","image/gif"];
const reply=(obj,status=200)=>new Response(JSON.stringify(obj),{status,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store"}});
export default async (req)=>{
 if(req.method!=="POST")return reply({error:"Use POST"},405);
 const key=env("ANTHROPIC_API_KEY")||env("CLAUDE_API_KEY");
 if(!key)return reply({error:"ANTHROPIC_API_KEY is not set in Netlify environment variables"},500);
 let b;try{b=await req.json();}catch(e){return reply({error:"Body must be JSON"},400);}
 const image=typeof b.image==="string"?b.image.replace(/^data:[^,]+,/,""):"";
 const mime=MIMES.includes(b.mediaType)?b.mediaType:"image/jpeg";
 if(!image||image.length>7000000||!/^[A-Za-z0-9+/=]+$/.test(image.slice(0,2000)))return reply({error:"Send the chart image as base64 (max ~5 MB)"},400);
 const question=typeof b.question==="string"?b.question.slice(0,500):"";
 const ctx=b.context&&typeof b.context==="object"?b.context:null;
 const web=b.web!==false;
 const model=env("CLAUDE_VISION_MODEL")||"claude-sonnet-5-5";
 const enc=new TextEncoder();
 const stream=new ReadableStream({async start(ctrl){
  const ka=setInterval(()=>{try{ctrl.enqueue(enc.encode(" "));}catch(e){}},4000);
  try{const out=await anthropicVision({key,model,web,image,mime,ctx,question,browser:false});ctrl.enqueue(enc.encode("\n"+JSON.stringify({...out,at:Date.now()})+"\n"));}
  catch(e){ctrl.enqueue(enc.encode("\n"+JSON.stringify({error:String(e&&e.message||e)})+"\n"));}
  finally{clearInterval(ka);ctrl.close();}
 }});
 return new Response(stream,{headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff"}});
};
export const config={path:"/api/chart-vision"};
