import { chromium } from "playwright";
const UA="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const urls=["https://roobet.com/ru/sports/soccer-1","https://roobet.com/ru/sports/basketball-2"];
const ctx=await chromium.launchPersistentContext("./data/profiles/roobet",{headless:true,viewport:{width:1536,height:1400},userAgent:UA,locale:"ru-RU",args:["--disable-blink-features=AutomationControlled","--no-sandbox"]});
for(const u of urls){
  const page=ctx.pages()[0]??await ctx.newPage();
  await page.goto(u,{waitUntil:"domcontentloaded",timeout:45000});
  await page.waitForTimeout(15000);
  const s=await page.evaluate(()=>{
    const t=document.body?.innerText??"";
    const dec=t.match(/\b\d+[.,]\d{2}\b/g)??[];
    const odds=dec.map(d=>Number(d.replace(",","."))).filter(n=>n>=1.01&&n<=300);
    return {len:t.length,odds:odds.length,sample:odds.slice(0,12),head:t.slice(0,300).replace(/\n+/g," | ")};
  });
  console.log(u,"->",JSON.stringify(s));
}
await ctx.close();
