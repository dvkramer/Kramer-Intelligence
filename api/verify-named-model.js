import {generateText, tool, stepCountIs} from "ai";
import {createGoogle} from "@ai-sdk/google";
import {z} from "zod";
export default async function(req,res){
 if(process.env.VERCEL_ENV!=="preview")return res.status(404).end();
 const model=String(req.query.model||"");
 if(!["gemini-3.6-flash","gemini-3.1-flash-lite","gemma-4-26b-a4b-it"].includes(model))return res.status(400).end();
 if(!process.env.GEMINI_API_KEY)return res.status(503).json({error:"preview key unavailable"});
 const google=createGoogle({apiKey:process.env.GEMINI_API_KEY});
 let calls=0;
 try{
 const result=await generateText({model:google.interactions(model),system:"You are a test assistant. Follow the instruction.",prompt:model.startsWith("gemma")?"Call echo with the value acorn, then repeat its returned value.":"Reply with acorn.",providerOptions:{google:{thinkingLevel:model.startsWith("gemma")?"high":"medium",store:false,background:false}},tools:{echo:tool({description:"Return the supplied value",inputSchema:z.object({text:z.string()}),execute:async({text})=>{calls++;return {text}}})},stopWhen:stepCountIs(3),maxRetries:0,maxOutputTokens:1024,abortSignal:AbortSignal.timeout(50_000)});
 return res.status(200).json({model,ok:/acorn/i.test(result.text||""),finish:result.finishReason,calls});
 }catch(e){return res.status(200).json({model,ok:false,status:e.statusCode??e.cause?.statusCode??null,type:e.name,message:typeof e.message==="string"?e.message.replace(/AIza[\w-]+/g,"[redacted]").slice(0,300):null})}
}
