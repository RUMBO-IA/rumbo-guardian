/* RUMBO Code Mode V1: schema-on-demand, host-mediated, fail-closed. */
'use strict';
const crypto = require('node:crypto');
const Runtime = require('./agent-capability-runtime-v5.js');
const { canonicalizeJcs } = require('./jcs-canonicalize-v8.js');
const MAX_CODE_BYTES = 64 * 1024;
const MAX_SCHEMA_BYTES = 256 * 1024;
const SECRET_FIELD_MARKERS = Object.freeze(['password','passwd','token','secret','cookie','api_key','apikey','authorization','credential','private_key','access_key']);
function isRecord(value){if(!value||typeof value!=='object'||Array.isArray(value))return false;const p=Object.getPrototypeOf(value);return p===Object.prototype||p===null;}
function secretFieldPath(value,path='$',seen=new Set()){if(value===null||typeof value!=='object')return null;if(seen.has(value))return `${path}:cyclic_value`;seen.add(value);try{if(Array.isArray(value)){for(let i=0;i<value.length;i++){const f=secretFieldPath(value[i],`${path}[${i}]`,seen);if(f)return f;}return null;}for(const key of Object.keys(value)){const normalized=key.toLowerCase().replace(/[^a-z0-9_]/g,'');if(SECRET_FIELD_MARKERS.some(m=>normalized.includes(m)))return `${path}.${key}:secret_field_rejected`;const d=Object.getOwnPropertyDescriptor(value,key);if(!d||typeof d.get==='function'||typeof d.set==='function')return `${path}.${key}:accessor_property`;const f=secretFieldPath(d.value,`${path}.${key}`,seen);if(f)return f;}return null;}finally{seen.delete(value);}}
function deny(stage,reason){return JSON.stringify({decision:'DENY',stage,reason,executed:false,invocationAttempted:false,effectOutcome:'NOT_ATTEMPTED',receipt:null});}

function validateSchemaValue(value,schema,path,depth){
  path = path === undefined ? '$' : path;
  depth = depth === undefined ? 0 : depth;
  if(depth>64)return path+':schema_depth_exceeded';
  if(!isRecord(schema))return path+':invalid_schema';
  const allowed=new Set(['type','properties','required','additionalProperties','items','enum','const','minLength','maxLength','minimum','maximum','minItems','maxItems','description','title','$schema']);
  for(const key of Object.keys(schema))if(!allowed.has(key))return path+':unsupported_schema_keyword:'+key;
  if(Object.prototype.hasOwnProperty.call(schema,'const')&&canonicalizeJcs(value)!==canonicalizeJcs(schema.const))return path+':const_mismatch';
  if(Array.isArray(schema.enum)&&!schema.enum.some(x=>canonicalizeJcs(value)===canonicalizeJcs(x)))return path+':enum_mismatch';
  const type=schema.type;
  if(typeof type==='string'){
    const valid=type==='object'?isRecord(value):type==='array'?Array.isArray(value):type==='string'?typeof value==='string':type==='number'?typeof value==='number'&&Number.isFinite(value):type==='integer'?typeof value==='number'&&Number.isSafeInteger(value):type==='boolean'?typeof value==='boolean':type==='null'?value===null:false;
    if(!valid)return path+':type_mismatch:'+type;
  }else if(type!==undefined)return path+':unsupported_schema_type';
  if(typeof value==='string'){if(Number.isInteger(schema.minLength)&&value.length<schema.minLength)return path+':min_length';if(Number.isInteger(schema.maxLength)&&value.length>schema.maxLength)return path+':max_length';}
  if(typeof value==='number'){if(typeof schema.minimum==='number'&&value<schema.minimum)return path+':minimum';if(typeof schema.maximum==='number'&&value>schema.maximum)return path+':maximum';}
  if(Array.isArray(value)){if(Number.isInteger(schema.minItems)&&value.length<schema.minItems)return path+':min_items';if(Number.isInteger(schema.maxItems)&&value.length>schema.maxItems)return path+':max_items';if(schema.items!==undefined)for(let i=0;i<value.length;i++){const error=validateSchemaValue(value[i],schema.items,path+'['+i+']',depth+1);if(error)return error;}}
  if(isRecord(value)){
    const properties=schema.properties===undefined?Object.create(null):schema.properties;
    if(!isRecord(properties))return path+':invalid_properties_schema';
    const required=schema.required===undefined?[]:schema.required;
    if(!Array.isArray(required)||!required.every(x=>typeof x==='string')||new Set(required).size!==required.length)return path+':invalid_required_schema';
    for(const key of required)if(!Object.prototype.hasOwnProperty.call(value,key))return path+'.'+key+':required';
    for(const key of Object.keys(value)){if(Object.prototype.hasOwnProperty.call(properties,key)){const error=validateSchemaValue(value[key],properties[key],path+'.'+key,depth+1);if(error)return error;}else if(schema.additionalProperties===false)return path+'.'+key+':additional_property';else if(isRecord(schema.additionalProperties)){const error=validateSchemaValue(value[key],schema.additionalProperties,path+'.'+key,depth+1);if(error)return error;}}
  }
  return null;
}
function createCatalog(dispatcher,toolCatalog){
  if(!dispatcher||typeof dispatcher.listTools!=='function'||typeof dispatcher.dispatch!=='function')throw new Error('dispatcher_required');
  if(!Array.isArray(toolCatalog))throw new Error('tool_catalog_required');
  Runtime.assertDataOnly(toolCatalog);
  const registered=dispatcher.listTools();
  if(!Array.isArray(registered))throw new Error('dispatcher_tool_list_invalid');
  const registeredByName=new Map();
  for(const tool of registered){if(!isRecord(tool)||typeof tool.name!=='string'||!tool.name||typeof tool.effect!=='string'||!tool.effect)throw new Error('dispatcher_tool_definition_invalid');if(registeredByName.has(tool.name))throw new Error('duplicate_dispatcher_tool');registeredByName.set(tool.name,tool);}
  const catalog=new Map();
  for(const item of toolCatalog){
    if(!isRecord(item)||typeof item.name!=='string'||!item.name||typeof item.effect!=='string'||!item.effect)throw new Error('tool_catalog_entry_invalid');
    if(catalog.has(item.name))throw new Error('duplicate_catalog_tool');
    if(!Object.prototype.hasOwnProperty.call(item,'inputSchema')||!isRecord(item.inputSchema))throw new Error('tool_input_schema_required');
    if(item.outputSchema!==undefined&&!isRecord(item.outputSchema))throw new Error('tool_output_schema_invalid');
    const registeredTool=registeredByName.get(item.name);
    if(!registeredTool)throw new Error('catalog_tool_not_registered');
    if(registeredTool.effect!==item.effect)throw new Error('catalog_effect_mismatch');
    const secretPath=secretFieldPath({inputSchema:item.inputSchema,...(item.outputSchema?{outputSchema:item.outputSchema}:{})});
    if(secretPath)throw new Error('tool_schema_'+secretPath);
    const descriptor={name:item.name,effect:item.effect,inputSchema:Runtime.cloneData(item.inputSchema),...(item.outputSchema!==undefined?{outputSchema:Runtime.cloneData(item.outputSchema)}:{})};
    const canonical=canonicalizeJcs(descriptor);
    if(Buffer.byteLength(canonical,'utf8')>MAX_SCHEMA_BYTES)throw new Error('tool_schema_too_large');
    descriptor.schemaSha256=crypto.createHash('sha256').update(canonical,'utf8').digest('hex');
    catalog.set(item.name,Object.freeze(descriptor));
  }
  if(catalog.size!==registeredByName.size)throw new Error('tool_catalog_incomplete');
  for(const name of registeredByName.keys())if(!catalog.has(name))throw new Error('tool_schema_missing');
  return catalog;
}
function createCodeModeRuntime(options={}){const catalog=createCatalog(options.dispatcher,options.toolCatalog);const describeToolJson=async raw=>{let req;try{req=Runtime.parseJsonWire(raw,'tool_description_request');}catch(e){return deny('tool_description_wire_validation',String(e.message||e));}if(!isRecord(req)||Object.keys(req).length!==1||typeof req.name!=='string'||!req.name)return deny('tool_description_validation','tool_name_required');const d=catalog.get(req.name);if(!d)return deny('tool_description_lookup','unknown_tool');return JSON.stringify({decision:'ALLOW',stage:'tool_description',metadataTrust:'UNTRUSTED_SCHEMA_METADATA',tool:Runtime.cloneData(d)});};const base=options.sandboxAdapter;const adapter=base?{id:base.id,attest:input=>base.attest(input),run:input=>{const caps=input.capabilities;const wrapped=Object.freeze({...caps,describeToolJson,invokeToolJson:async raw=>{let proposal;try{proposal=Runtime.parseJsonWire(raw,'tool_proposal');}catch(e){return deny('tool_wire_validation',String(e.message||e));}if(!isRecord(proposal))return deny('tool_wire_validation','tool_proposal_must_be_object');const secret=secretFieldPath(proposal.input);if(secret)return deny('tool_input_secret_guard',secret);const descriptor=catalog.get(proposal.tool);if(!descriptor)return deny('tool_wire_validation','unknown_tool');const schemaError=validateSchemaValue(proposal.input,descriptor.inputSchema,'$input');if(schemaError)return deny('tool_input_schema_validation',schemaError);return caps.invokeToolJson(raw);}});return base.run({...input,capabilities:wrapped});}}:null;const runtime=Runtime.createCapabilityRuntime({dispatcher:options.dispatcher,sandboxAdapter:adapter,trustedSandboxAdapterIds:options.trustedSandboxAdapterIds,verifySandboxAttestation:options.verifySandboxAttestation});return Object.freeze({async runCode(req={}){try{Runtime.assertDataOnly(req);}catch(e){return{decision:'DENY',stage:'code_request_validation',reason:String(e.message||e),executed:false,executionOutcome:'NOT_ATTEMPTED',toolCalls:[]};}if(!isRecord(req)||req.language!=='javascript')return{decision:'DENY',stage:'code_request_validation',reason:'unsupported_language',executed:false,executionOutcome:'NOT_ATTEMPTED',toolCalls:[]};if(typeof req.code!=='string'||!req.code.trim())return{decision:'DENY',stage:'code_request_validation',reason:'code_required',executed:false,executionOutcome:'NOT_ATTEMPTED',toolCalls:[]};if(Buffer.byteLength(req.code,'utf8')>MAX_CODE_BYTES)return{decision:'DENY',stage:'code_request_validation',reason:'code_too_large',executed:false,executionOutcome:'NOT_ATTEMPTED',toolCalls:[]};return runtime.runUntrustedCode({language:'javascript',code:req.code});},dispatchProposal:runtime.dispatchProposal,policyVersion:'RUMBO_CODE_MODE_V1',catalogSize:catalog.size});}
module.exports={MAX_CODE_BYTES,MAX_SCHEMA_BYTES,validateSchemaValue,createCodeModeRuntime};,depth=0){
  if(depth>64)return `${path}:schema_depth_exceeded`;
  if(!isRecord(schema))return `${path}:invalid_schema`;
  const allowed=new Set(['type','properties','required','additionalProperties','items','enum','const','minLength','maxLength','minimum','maximum','minItems','maxItems','description','title','$schema']);
  for(const key of Object.keys(schema))if(!allowed.has(key))return `${path}:unsupported_schema_keyword:${key}`;
  if(Object.prototype.hasOwnProperty.call(schema,'const')&&canonicalizeJcs(value)!==canonicalizeJcs(schema.const))return `${path}:const_mismatch`;
  if(Array.isArray(schema.enum)&&!schema.enum.some(x=>canonicalizeJcs(value)===canonicalizeJcs(x)))return `${path}:enum_mismatch`;
  const type=schema.type;
  if(typeof type==='string'){
    const valid=type==='object'?isRecord(value):type==='array'?Array.isArray(value):type==='string'?typeof value==='string':type==='number'?typeof value==='number'&&Number.isFinite(value):type==='integer'?typeof value==='number'&&Number.isSafeInteger(value):type==='boolean'?typeof value==='boolean':type==='null'?value===null:false;
    if(!valid)return `${path}:type_mismatch:${type}`;
  }else if(type!==undefined)return `${path}:unsupported_schema_type`;
  if(typeof value==='string'){if(Number.isInteger(schema.minLength)&&value.length<schema.minLength)return `${path}:min_length`;if(Number.isInteger(schema.maxLength)&&value.length>schema.maxLength)return `${path}:max_length`;}
  if(typeof value==='number'){if(typeof schema.minimum==='number'&&value<schema.minimum)return `${path}:minimum`;if(typeof schema.maximum==='number'&&value>schema.maximum)return `${path}:maximum`;}
  if(Array.isArray(value)){if(Number.isInteger(schema.minItems)&&value.length<schema.minItems)return `${path}:min_items`;if(Number.isInteger(schema.maxItems)&&value.length>schema.maxItems)return `${path}:max_items`;if(schema.items!==undefined)for(let i=0;i<value.length;i++){const error=validateSchemaValue(value[i],schema.items,`${path}[${i}]`,depth+1);if(error)return error;}}
  if(isRecord(value)){
    const properties=schema.properties===undefined?Object.create(null):schema.properties;
    if(!isRecord(properties))return `${path}:invalid_properties_schema`;
    const required=schema.required===undefined?[]:schema.required;
    if(!Array.isArray(required)||!required.every(x=>typeof x==='string')||new Set(required).size!==required.length)return `${path}:invalid_required_schema`;
    for(const key of required)if(!Object.prototype.hasOwnProperty.call(value,key))return `${path}.${key}:required`;
    for(const key of Object.keys(value)){if(Object.prototype.hasOwnProperty.call(properties,key)){const error=validateSchemaValue(value[key],properties[key],`${path}.${key}`,depth+1);if(error)return error;}else if(schema.additionalProperties===false)return `${path}.${key}:additional_property`;else if(isRecord(schema.additionalProperties)){const error=validateSchemaValue(value[key],schema.additionalProperties,`${path}.${key}`,depth+1);if(error)return error;}}
  }
  return null;
}
function createCatalog(dispatcher,toolCatalog){if(!dispatcher||typeof dispatcher.listTools!=='function'||typeof dispatcher.dispatch!=='function')throw new Error('dispatcher_required');if(!Array.isArray(toolCatalog))throw new Error('tool_catalog_required');Runtime.assertDataOnly(toolCatalog);const registered=dispatcher.listTools();if(!Array.isArray(registered))throw new Error('dispatcher_tool_list_invalid');const byName=new Map();for(const t of registered){if(!isRecord(t)||typeof t.name!=='string'||!t.name||typeof t.effect!=='string'||!t.effect)throw new Error('dispatcher_tool_definition_invalid');if(byName.has(t.name))throw new Error('duplicate_dispatcher_tool');byName.set(t.name,t);}const catalog=new Map();for(const item of toolCatalog){if(!isRecord(item)||typeof item.name!=='string'||!item.name||typeof item.effect!=='string'||!item.effect)throw new Error('tool_catalog_entry_invalid');if(catalog.has(item.name))throw new Error('duplicate_catalog_tool');if(!Object.prototype.hasOwnProperty.call(item,'inputSchema')||!isRecord(item.inputSchema))throw new Error('tool_input_schema_required');if(item.outputSchema!==undefined&&!isRecord(item.outputSchema))throw new Error('tool_output_schema_invalid');const reg=byName.get(item.name);if(!reg)throw new Error('catalog_tool_not_registered');if(reg.effect!==item.effect)throw new Error('catalog_effect_mismatch');const secret=secretFieldPath({inputSchema:item.inputSchema,...(item.outputSchema?{outputSchema:item.outputSchema}:{})});if(secret)throw new Error(`tool_schema_${secret}`);const d={name:item.name,effect:item.effect,inputSchema:Runtime.cloneData(item.inputSchema),...(item.outputSchema!==undefined?{outputSchema:Runtime.cloneData(item.outputSchema)}:{})};const canonical=canonicalizeJcs(d);if(Buffer.byteLength(canonical,'utf8')>MAX_SCHEMA_BYTES)throw new Error('tool_schema_too_large');d.schemaSha256=crypto.createHash('sha256').update(canonical,'utf8').digest('hex');catalog.set(item.name,Object.freeze(d));}if(catalog.size!==byName.size)throw new Error('tool_catalog_incomplete');for(const name of byName.keys())if(!catalog.has(name))throw new Error('tool_schema_missing');return catalog;}
function createCodeModeRuntime(options={}){const catalog=createCatalog(options.dispatcher,options.toolCatalog);const describeToolJson=async raw=>{let req;try{req=Runtime.parseJsonWire(raw,'tool_description_request');}catch(e){return deny('tool_description_wire_validation',String(e.message||e));}if(!isRecord(req)||Object.keys(req).length!==1||typeof req.name!=='string'||!req.name)return deny('tool_description_validation','tool_name_required');const d=catalog.get(req.name);if(!d)return deny('tool_description_lookup','unknown_tool');return JSON.stringify({decision:'ALLOW',stage:'tool_description',metadataTrust:'UNTRUSTED_SCHEMA_METADATA',tool:Runtime.cloneData(d)});};const base=options.sandboxAdapter;const adapter=base?{id:base.id,attest:input=>base.attest(input),run:input=>{const caps=input.capabilities;const wrapped=Object.freeze({...caps,describeToolJson,invokeToolJson:async raw=>{let proposal;try{proposal=Runtime.parseJsonWire(raw,'tool_proposal');}catch(e){return deny('tool_wire_validation',String(e.message||e));}if(!isRecord(proposal))return deny('tool_wire_validation','tool_proposal_must_be_object');const secret=secretFieldPath(proposal.input);if(secret)return deny('tool_input_secret_guard',secret);return caps.invokeToolJson(raw);}});return base.run({...input,capabilities:wrapped});}}:null;const runtime=Runtime.createCapabilityRuntime({dispatcher:options.dispatcher,sandboxAdapter:adapter,trustedSandboxAdapterIds:options.trustedSandboxAdapterIds,verifySandboxAttestation:options.verifySandboxAttestation});return Object.freeze({async runCode(req={}){try{Runtime.assertDataOnly(req);}catch(e){return{decision:'DENY',stage:'code_request_validation',reason:String(e.message||e),executed:false,executionOutcome:'NOT_ATTEMPTED',toolCalls:[]};}if(!isRecord(req)||req.language!=='javascript')return{decision:'DENY',stage:'code_request_validation',reason:'unsupported_language',executed:false,executionOutcome:'NOT_ATTEMPTED',toolCalls:[]};if(typeof req.code!=='string'||!req.code.trim())return{decision:'DENY',stage:'code_request_validation',reason:'code_required',executed:false,executionOutcome:'NOT_ATTEMPTED',toolCalls:[]};if(Buffer.byteLength(req.code,'utf8')>MAX_CODE_BYTES)return{decision:'DENY',stage:'code_request_validation',reason:'code_too_large',executed:false,executionOutcome:'NOT_ATTEMPTED',toolCalls:[]};return runtime.runUntrustedCode({language:'javascript',code:req.code});},dispatchProposal:runtime.dispatchProposal,policyVersion:'RUMBO_CODE_MODE_V1',catalogSize:catalog.size});}
module.exports={MAX_CODE_BYTES,MAX_SCHEMA_BYTES,createCodeModeRuntime};