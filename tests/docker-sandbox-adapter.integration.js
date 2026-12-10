'use strict';
const assert=require('node:assert/strict');
const {createGuardianReadOnlyCodeModeRuntime}=require('../openai-publication/rumbo-guardian/code-mode-runtime.js');
(async()=>{
 const runtime=createGuardianReadOnlyCodeModeRuntime({sandboxOptions:{timeoutMs:15000}});
 const code=String.raw`const schema=JSON.parse(await capabilities.describeToolJson(JSON.stringify({name:'analyze_url'})));
const url=JSON.parse(await capabilities.invokeToolJson(JSON.stringify({tool:'analyze_url',action:{id:'mcp-url-1',effect:'read'},input:{url:'https://example.com'}})));
const signal=JSON.parse(await capabilities.invokeToolJson(JSON.stringify({tool:'explain_signal',action:{id:'mcp-signal-1',effect:'read'},input:{code:'urgency'}})));
const ledger=JSON.parse(await capabilities.invokeToolJson(JSON.stringify({tool:'verify_ledger',action:{id:'mcp-ledger-1',effect:'read'},input:{ledger:{history:[]}}})));
const textResult=JSON.parse(await capabilities.invokeToolJson(JSON.stringify({tool:'analyze_text',action:{id:'mcp-text-1',effect:'read'},input:{text:'Your account is locked. Send your password immediately.'}})));
const fs=require('node:fs');const os=require('node:os');
let readonly=false;try{fs.writeFileSync('/etc/rumbo-code-mode-probe','x')}catch(e){readonly=e.code==='EROFS'}
let tmp=false;try{fs.writeFileSync('/tmp/rumbo-test','x');tmp=true}catch{}
return {schemaTitle:schema.tool.title,description:schema.tool.description,urlScore:url.data.score,url:url.data.url,signalSupported:signal.data.supported,ledgerValid:ledger.data.valid,textAnalyzed:Boolean(textResult.data&&typeof textResult.data==='object'),uid:process.getuid(),interfaces:Object.keys(os.networkInterfaces()),readonly,tmp,dockerSocket:fs.existsSync('/var/run/docker.sock')};
`;
 const out=await runtime.runCode({language:'javascript',code});
 assert.equal(out.decision,'ALLOW');
 assert.equal(out.executionOutcome,'COMPLETED');
 assert.equal(out.result.schemaTitle,'Analyze suspicious URL');
 assert.equal(typeof out.result.urlScore,'number');
 assert.equal(out.result.url,'https://example.com');
 assert.equal(out.result.signalSupported,true);
 assert.equal(out.result.ledgerValid,true);
 assert.equal(out.result.textAnalyzed,true);
 assert.equal(out.result.uid,65532);
 assert.deepEqual(out.result.interfaces,['lo']);
 assert.equal(out.result.readonly,true);
 assert.equal(out.result.tmp,true);
 assert.equal(out.result.dockerSocket,false);
 assert.equal(out.toolCalls.length,4);
 assert.deepEqual(out.toolCalls.map(x=>x.tool),['analyze_url','explain_signal','verify_ledger','analyze_text']);
 console.log(JSON.stringify({status:'PASS',result:out.result,toolCalls:out.toolCalls.length,adapterId:out.adapterId,sandboxImage:runtime.sandboxImage}));
})().catch(e=>{console.error(e.stack||e);process.exitCode=1;});