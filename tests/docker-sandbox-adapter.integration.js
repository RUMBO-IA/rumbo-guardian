'use strict';
const assert=require('node:assert/strict');
const {createDockerCodeModeRuntime}=require('../docker-code-mode-runtime-v1.js');
const calls=[];
const dispatcher={
 listTools(){return [{name:'mcp.echo',effect:'read'}];},
 async dispatch(proposal){calls.push(proposal);return {decision:'ALLOW',stage:'executed',executed:true,invocationAttempted:true,effectOutcome:'SUCCEEDED',receipt:{tool:proposal.tool,actionId:proposal.action.id},value:proposal.input.value};}
};
const toolCatalog=[{name:'mcp.echo',effect:'read',inputSchema:{type:'object',properties:{value:{type:'string',minLength:1}},required:['value'],additionalProperties:false},outputSchema:{type:'object',properties:{value:{type:'string'}},required:['value'],additionalProperties:false}}];
(async()=>{
 const runtime=createDockerCodeModeRuntime({dispatcher,toolCatalog,sandboxOptions:{timeoutMs:15000}});
 const code=String.raw`const schema=JSON.parse(await capabilities.describeToolJson(JSON.stringify({name:'mcp.echo'})));
const reply=JSON.parse(await capabilities.invokeToolJson(JSON.stringify({tool:'mcp.echo',action:{id:'probe-1',effect:'read'},input:{value:'safe'}})));
const fs=require('node:fs');const os=require('node:os');
let readonly=false;try{fs.writeFileSync('/etc/rumbo-code-mode-probe','x')}catch(e){readonly=e.code==='EROFS'}
let tmp=false;try{fs.writeFileSync('/tmp/rumbo-test','x');tmp=true}catch{}
return {schema:schema.decision,reply:reply.decision,uid:process.getuid(),interfaces:Object.keys(os.networkInterfaces()),readonly,tmp,dockerSocket:fs.existsSync('/var/run/docker.sock')};
`;
 const out=await runtime.runCode({language:'javascript',code});
 assert.equal(out.decision,'ALLOW');
 assert.equal(out.executionOutcome,'COMPLETED');
 assert.equal(out.result.schema,'ALLOW');
 assert.equal(out.result.reply,'ALLOW');
 assert.equal(out.result.uid,65532);
 assert.deepEqual(out.result.interfaces,['lo']);
 assert.equal(out.result.readonly,true);
 assert.equal(out.result.tmp,true);
 assert.equal(out.result.dockerSocket,false);
 assert.equal(out.toolCalls.length,1);
 assert.equal(calls.length,1);
 console.log(JSON.stringify({status:'PASS',result:out.result,toolCalls:out.toolCalls.length,dispatcherCalls:calls.length,adapterId:out.adapterId,sandboxImage:runtime.sandboxImage}));
})().catch(e=>{console.error(e.stack||e);process.exitCode=1;});